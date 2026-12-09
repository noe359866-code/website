/**
 * Service worker: coordina popup, pestaña activa y documento offscreen.
 *
 * El trabajo pesado (red, OPFS, muxing, chrome.downloads) ocurre en el
 * offscreen; aquí solo se mantiene el estado de los trabajos en
 * chrome.storage.local, para que el popup pueda reabrirse sin perder nada.
 */

import { MSG, STORAGE_KEYS, DEFAULT_SETTINGS, storage, parseVideoId, downloadPath } from '../shared/protocol.js';
import { chalkboard } from '../shared/chalkboard.js';

const MAX_JOBS = 20;

/* ------------------------------------------------------------------ */
/* Estado                                                             */
/* ------------------------------------------------------------------ */

async function readJobs() {
  const { [STORAGE_KEYS.JOBS]: jobs } = await storage.get(STORAGE_KEYS.JOBS);
  return Array.isArray(jobs) ? jobs : [];
}

async function writeJobs(jobs) {
  await storage.set({ [STORAGE_KEYS.JOBS]: jobs.slice(0, MAX_JOBS) });
}

async function updateJob(id, patch) {
  const jobs = await readJobs();
  const next = jobs.map((job) => (job.id === id ? { ...job, ...patch, updatedAt: Date.now() } : job));
  await writeJobs(next);
  return next.find((job) => job.id === id) || null;
}

async function addJob(job) {
  const jobs = await readJobs();
  const next = [job, ...jobs.filter((item) => item.id !== job.id)];
  await writeJobs(next);
  return next;
}

/* ------------------------------------------------------------------ */
/* Pestaña activa                                                     */
/* ------------------------------------------------------------------ */

/** Vídeo de la pestaña activa (o de la pestaña que envió el mensaje). */
async function activeVideo() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) return null;
  const id = parseVideoId(tab.url || '');
  return {
    tabId: tab.id,
    title: tab.title || '',
    url: tab.url || '',
    videoId: id,
  };
}

/* ------------------------------------------------------------------ */
/* Offscreen                                                          */
/* ------------------------------------------------------------------ */

let offscreenCreating = null;

async function hasOffscreen() {
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    return contexts.length > 0;
  }
  // Chrome antiguo: se pregunta al propio documento (responde `ready`).
  try {
    const pong = await chrome.runtime.sendMessage({ [MSG.OFFSCREEN_PING]: true });
    return Boolean(pong?.ready);
  } catch {
    return false;
  }
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return true;
  if (offscreenCreating) {
    await offscreenCreating;
    return true;
  }
  offscreenCreating = chrome.offscreen.createDocument({
    url: 'offscreen/offscreen.html',
    reasons: ['BLOBS'],
    justification: 'Descarga vídeo y audio de YouTube y los une en un archivo MP4.',
  });
  try {
    await offscreenCreating;
  } catch (error) {
    // Ya existía (carrera con otra llamada).
    if (!String(error?.message || error).includes('single offscreen document')) throw error;
  } finally {
    offscreenCreating = null;
  }
  return true;
}

/** Envía el trabajo al offscreen y confirma que se ha aceptado. */
async function runOffscreen(job) {
  await ensureOffscreen();
  // El offscreen puede tardar unos ms en registrar su listener tras crearse.
  for (let attempt = 0; attempt < 25; attempt += 1) {
    try {
      const response = await chrome.runtime.sendMessage({ [MSG.JOB_RUN]: job });
      if (response?.accepted) return true;
    } catch {
      /* listener aún no listo */
    }
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  throw new Error('El documento de descargas no respondió');
}

/* ------------------------------------------------------------------ */
/* Descargas                                                          */
/* ------------------------------------------------------------------ */

/**
 * Guarda una blob URL creada en el offscreen. El offscreen no tiene acceso a
 * chrome.downloads (solo a chrome.runtime), así que el SW hace la llamada y
 * vigila el resultado; al terminar pide al offscreen que libere la URL y los
 * archivos temporales.
 */
async function saveBlob(details) {
  const { jobId, blobUrl, fileName, size } = details;
  const downloadId = await new Promise((resolve, reject) => {
    chrome.downloads.download(
      {
        url: blobUrl,
        filename: downloadPath(details.folder, fileName),
        conflictAction: 'uniquify',
        saveAs: false,
      },
      (id) => {
        const error = chrome.runtime.lastError;
        if (error || id === undefined) reject(new Error(error?.message || 'chrome.downloads rechazó el archivo'));
        else resolve(id);
      },
    );
  }).catch((error) => {
    chrome.runtime.sendMessage({ [MSG.REVOKE_BLOB]: true, jobId }).catch(() => {});
    throw error;
  });

  await updateJob(jobId, { status: 'saving', phase: 'save', phaseLabel: 'Guardando archivo', downloadId });
  broadcastState();

  let finalized = false;
  const finish = async (state, item) => {
    if (finalized) return;
    finalized = true;
    chrome.downloads.onChanged.removeListener(onChange);
    if (state === 'complete') {
      await updateJob(jobId, {
        status: 'done',
        phase: 'complete',
        phaseLabel: 'Completado',
        percent: 1,
        fileName: item?.filename || fileName,
        size: item?.fileSize || size,
      });
    } else {
      await updateJob(jobId, { status: 'error', phase: 'error', error: 'La descarga se interrumpió' });
    }
    broadcastState();
    chrome.runtime.sendMessage({ [MSG.REVOKE_BLOB]: true, jobId }).catch(() => {});
  };
  const onChange = (delta) => {
    if (delta.id === downloadId && (delta.state?.current === 'complete' || delta.state?.current === 'interrupted')) {
      chrome.downloads.search({ id: downloadId }, (items) => {
        void finish(delta.state.current, items?.[0]);
      });
    }
  };
  chrome.downloads.onChanged.addListener(onChange);
  // A tiny blob can finish before the onChanged listener is installed. Read
  // the current state after subscribing so that completion cannot be missed.
  chrome.downloads.search({ id: downloadId }, (items) => {
    const item = items?.[0];
    if (item?.state === 'complete' || item?.state === 'interrupted') void finish(item.state, item);
  });

  return { downloadId, fileName };
}

/* ------------------------------------------------------------------ */
/* Acciones                                                           */
/* ------------------------------------------------------------------ */

async function startDownload({ videoId, settings, saveAs = false }) {
  if (!videoId) throw new Error('Abre un vídeo de YouTube para descargarlo');
  const meta = await activeVideo();
  const id = `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const job = {
    id,
    videoId,
    title: meta?.videoId === videoId ? meta.title.replace(/\s*-\s*YouTube$/, '') : videoId,
    status: 'queued',
    phase: 'queued',
    phaseLabel: 'En cola',
    percent: 0,
    received: 0,
    total: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    settings: { ...DEFAULT_SETTINGS, ...(settings || {}) },
    saveAs,
  };
  await addJob(job);
  broadcastState();
  try {
    await runOffscreen(job);
    chalkboard.info('background', `trabajo ${id} (${videoId}) enviado al offscreen`);
  } catch (error) {
    chalkboard.error('background', `trabajo ${id}: ${error?.message}`);
    await updateJob(id, { status: 'error', phase: 'error', error: error?.message || String(error) });
  }
  broadcastState();
  return id;
}

let previewState = { hash: null, info: null, error: null, pending: false };

/** Pide al offscreen metadatos y calidades del vídeo activo (cacheado). */
async function prepareActive(video) {
  const key = video?.videoId || null;
  if (!key) {
    previewState = { hash: null, info: null, error: null, pending: false };
    return previewState;
  }
  if (previewState.hash === key && (previewState.info || previewState.pending)) return previewState;
  previewState = { hash: key, info: null, error: null, pending: true };
  try {
    await ensureOffscreen();
    let response = null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        response = await chrome.runtime.sendMessage({ [MSG.PREPARE_RUN]: { requestId: `p-${Date.now()}-${attempt}`, videoId: key } });
        if (response) break;
      } catch {
        /* listener aún no listo */
      }
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    if (!response) throw new Error('El documento de descargas no respondió');
    previewState = { hash: key, info: response.ok ? response.info : null, error: response.ok ? null : response.error, pending: false };
  } catch (error) {
    previewState = { hash: key, info: null, error: error?.message || String(error), pending: false };
  }
  return previewState;
}

async function getState() {
  const jobs = await readJobs();
  const video = await activeVideo();
  const { [STORAGE_KEYS.SETTINGS]: settings } = await storage.get(STORAGE_KEYS.SETTINGS);
  const preview = await prepareActive(video);
  return {
    jobs,
    video,
    preview: preview.info ? { metadata: preview.info.metadata, formats: preview.info.formatsInfo } : null,
    previewError: preview.error || null,
    previewPending: Boolean(preview.pending),
    settings: { ...DEFAULT_SETTINGS, ...(settings || {}) },
    browser: { downloads: typeof chrome.downloads !== 'undefined' },
  };
}

function broadcastState() {
  chrome.runtime.sendMessage({ [MSG.STATE_CHANGED]: true }).catch(() => {});
}

/* ------------------------------------------------------------------ */
/* Eventos                                                            */
/* ------------------------------------------------------------------ */

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === 'install') {
    const { [STORAGE_KEYS.SETTINGS]: settings } = await storage.get(STORAGE_KEYS.SETTINGS);
    if (!settings) await storage.set({ [STORAGE_KEYS.SETTINGS]: DEFAULT_SETTINGS });
  }
  // El menú contextual permite descargar sin abrir el popup.
  chrome.contextMenus.create({
    id: 'yt-saver-download',
    title: 'Descargar este vídeo con yt-saver',
    contexts: ['link', 'video', 'page'],
    documentUrlPatterns: ['https://www.youtube.com/*'],
  });
  chrome.contextMenus.create({
    id: 'yt-saver-popup',
    title: 'Abrir descargador',
    contexts: ['action'],
  });
});

/** Si el ajuste `mode` es "auto", el icono arranca la descarga al pulsarlo. */
chrome.action.onClicked.addListener(async (tab) => {
  const { [STORAGE_KEYS.SETTINGS]: settings } = await storage.get(STORAGE_KEYS.SETTINGS);
  if (settings?.mode !== 'auto') return;
  const videoId = parseVideoId(tab?.url || '');
  if (!videoId) return;
  await startDownload({ videoId, settings });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'yt-saver-popup') {
    try {
      await chrome.action.openPopup();
    } catch {
      await chrome.runtime.openOptionsPage();
    }
    return;
  }
  if (info.menuItemId !== 'yt-saver-download') return;
  const videoId = parseVideoId(info.linkUrl || info.pageUrl || tab?.url || '');
  if (!videoId) return;
  const { [STORAGE_KEYS.SETTINGS]: settings } = await storage.get(STORAGE_KEYS.SETTINGS);
  await startDownload({ videoId, settings });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const respond = (promise) => {
    promise
      .then((value) => sendResponse({ ok: true, value }))
      .catch((error) => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  };

  if (!message || typeof message !== 'object') return false;

  if (message[MSG.GET_STATE]) return respond(getState());

  if (message[MSG.DOWNLOAD_FILE]) return respond(saveBlob(message[MSG.DOWNLOAD_FILE]));

  if (message[MSG.START_DOWNLOAD]) {
    const { videoId, settings, saveAs } = message[MSG.START_DOWNLOAD];
    return respond(startDownload({ videoId, settings, saveAs }));
  }

  if (message[MSG.START_TEST_DOWNLOAD]) {
    return respond(startDownload({ videoId: message[MSG.START_TEST_DOWNLOAD].videoId, settings: { ...DEFAULT_SETTINGS, format: '360' }, saveAs: true }));
  }

  if (message[MSG.CANCEL_JOB]) {
    return respond(
      chrome.runtime
        .sendMessage({ [MSG.CANCEL_JOB]: true, jobId: message[MSG.CANCEL_JOB].jobId })
        .catch(() => null)
        .then(() => updateJob(message[MSG.CANCEL_JOB].jobId, { status: 'cancelled', phase: 'cancelled', phaseLabel: 'Cancelado' })),
    );
  }

  if (message[MSG.CLEAR_FINISHED]) {
    return respond(
      readJobs().then((jobs) => writeJobs(jobs.filter((job) => job.status === 'running' || job.status === 'queued'))).then(broadcastState),
    );
  }

  if (message[MSG.OPEN_OPTIONS]) {
    return respond(chrome.runtime.openOptionsPage());
  }

  if (message[MSG.GET_SETTINGS]) {
    return respond(storage.get(STORAGE_KEYS.SETTINGS).then(({ settings }) => ({ ...DEFAULT_SETTINGS, ...(settings || {}) })));
  }

  if (message[MSG.SAVE_SETTINGS]) {
    return respond(storage.set({ [STORAGE_KEYS.SETTINGS]: message[MSG.SAVE_SETTINGS] }).then(broadcastState));
  }

  // Eventos del offscreen
  if (message[MSG.STATE_CHANGED] && message.offscreenEvent) {
    const event = message.offscreenEvent;
    const jobId = event.jobId;
    if (!jobId) return false;
    const patch = {};
    if (event.type === 'phase') {
      patch.phase = event.phase;
      patch.phaseLabel = event.label;
      if (event.phase === 'done') patch.status = 'saving';
    } else if (event.type === 'progress') {
      patch.percent = event.percent || 0;
      patch.received = event.received || 0;
      patch.total = event.total || 0;
      patch.speedLabel = event.speedLabel;
    } else if (event.type === 'metadata') {
      patch.metadata = event.metadata;
      patch.quality = event.quality;
      patch.title = event.metadata?.title || patch.title;
    } else if (event.type === 'complete') {
      patch.status = 'done';
      patch.phase = 'complete';
      patch.phaseLabel = 'Completado';
      patch.percent = 1;
      patch.fileName = event.fileName;
      patch.size = event.size;
    } else if (event.type === 'error') {
      patch.status = 'error';
      patch.phase = 'error';
      patch.error = event.error;
    } else if (event.type === 'cancelled') {
      patch.status = 'cancelled';
      patch.phase = 'cancelled';
      patch.phaseLabel = 'Cancelado';
    } else if (event.type === 'saved') {
      patch.fileName = event.fileName;
      patch.downloadId = event.downloadId;
    } else if (event.type === 'job-start') {
      patch.status = 'running';
    }
    updateJob(jobId, patch).then(broadcastState);
    return false;
  }

  return false;
});

// Al instalar/actualizar, las descargas se ponen en marcha aunque el popup se
// cierre; el estado vive en storage.
chrome.runtime.onStartup.addListener(async () => {
  const jobs = await readJobs();
  const stuck = jobs.filter((job) => job.status === 'running' || job.status === 'queued');
  for (const job of stuck) {
    await updateJob(job.id, { status: 'error', phase: 'error', error: 'La descarga se interrumpió al reiniciar el navegador' });
  }
});
