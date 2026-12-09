/**
 * Popup: detecta el vídeo de la pestaña activa, deja elegir calidad y lanza la
 * descarga. El estado de los trabajos viene del service worker y sobrevive al
 * cierre del popup.
 */

import { MSG, send, formatBytes, formatDuration } from '../shared/protocol.js';

const $ = (id) => document.getElementById(id);

const ui = {
  card: $('video-card'),
  thumb: $('thumb-img'),
  badge: $('badge'),
  title: $('video-title'),
  sub: $('video-sub'),
  link: $('video-link'),
  quality: $('quality'),
  qualityField: $('quality-field'),
  hint: $('quality-hint'),
  container: $('container'),
  containerField: $('container-field'),
  outputMode: $('output-mode'),
  download: $('download'),
  downloadLabel: $('download-label'),
  jobs: $('jobs'),
  status: $('status-line'),
  statusDot: $('status-dot'),
  logLink: $('log-link'),
  options: $('options-link'),
  openOptions: $('open-options'),
};

let currentVideo = null;
let currentSettings = null;
let catalog = null;

/* ------------------------------------------------------------------ */
/* Utilidades                                                         */
/* ------------------------------------------------------------------ */

const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

function setStatus(text, tone = 'muted') {
  ui.status.textContent = text;
  ui.status.dataset.tone = tone;
  ui.statusDot.dataset.tone = tone;
}

/* ------------------------------------------------------------------ */
/* Estado                                                           */
/* ------------------------------------------------------------------ */

async function loadState() {
  let state;
  try {
    state = await send(MSG.GET_STATE);
  } catch (error) {
    setStatus(error.message, 'danger');
    return;
  }
  const { video, settings, jobs, preview, previewError, previewPending } = state;
  currentVideo = video;
  currentSettings = settings;
  catalog = preview;
  renderVideo(video, preview?.metadata);
  renderJobs(jobs || []);
  populateQualities(preview, settings);
  ui.container.value = settings.container || 'auto';
  ui.outputMode.value = settings.audioOnly ? 'audio' : 'video';
  updateOutputMode(false);
  if (previewError) setStatus(`no se pudieron leer las calidades: ${previewError}`, 'danger');
  else if (previewPending) setStatus('leyendo calidades…');
  else if (preview) setStatus(`${preview.formats.length} calidades disponibles`, 'ok');
}

function updateOutputMode(save = true) {
  const audioOnly = ui.outputMode.value === 'audio';
  ui.qualityField.hidden = audioOnly;
  ui.containerField.hidden = audioOnly;
  ui.downloadLabel.textContent = audioOnly ? 'Descargar MP3' : 'Descargar vídeo';
  ui.hint.textContent = audioOnly
    ? 'La pista se convierte a MP3 a 192 kbps. El tamaño de la pista se procesa en memoria.'
    : 'Vídeo y audio se descargan y se unen cuando hace falta.';
  if (currentSettings) {
    currentSettings = { ...currentSettings, audioOnly };
    if (save) chrome.runtime.sendMessage({ [MSG.SAVE_SETTINGS]: currentSettings }).catch(() => {});
  }
}

function renderVideo(video, metadata) {
  if (!video?.videoId) {
    ui.card.dataset.empty = 'true';
    ui.title.textContent = 'Abre un vídeo de YouTube';
    ui.sub.textContent = 'La extensión detecta el vídeo de la pestaña activa.';
    ui.link.href = 'https://www.youtube.com';
    ui.link.textContent = 'youtube.com';
    ui.badge.textContent = '—';
    ui.thumb.removeAttribute('src');
    ui.quality.disabled = true;
    ui.download.disabled = true;
    setStatus('sin vídeo activo');
    return;
  }
  delete ui.card.dataset.empty;
  ui.quality.disabled = false;
  ui.download.disabled = false;
  const title = String(metadata?.title || video.title || '').replace(/\s*-\s*YouTube$/, '') || video.videoId;
  ui.title.textContent = title;
  const bits = [metadata?.author, metadata?.duration ? formatDuration(metadata.duration) : null, metadata?.views ? `${Intl.NumberFormat('es-ES').format(metadata.views)} visitas` : null]
    .filter(Boolean);
  ui.sub.textContent = bits.length ? bits.join(' · ') : video.videoId;
  ui.link.href = video.url || `https://www.youtube.com/watch?v=${video.videoId}`;
  ui.link.textContent = 'youtube.com/watch';
  ui.thumb.src = metadata?.thumbnail?.startsWith('http') ? metadata.thumbnail : `https://i.ytimg.com/vi/${video.videoId}/mqdefault.jpg`;
  ui.thumb.alt = title;
  ui.badge.textContent = metadata?.isLive ? 'directo' : 'vídeo';
  setStatus('vídeo detectado', 'ok');
}

function renderJobs(jobs) {
  const active = jobs.some((job) => job.status === 'running' || job.status === 'queued');
  if (active) {
    ui.download.classList.add('primary--busy');
  } else {
    ui.download.classList.remove('primary--busy');
  }
  if (!jobs.length) {
    ui.jobs.innerHTML = '<li class="jobs__empty">Sin descargas en esta sesión.</li>';
    return;
  }
  ui.jobs.innerHTML = jobs
    .slice(0, 4)
    .map((job) => {
      const percent = Math.round(Math.min(1, Math.max(0, job.percent || 0)) * 100);
      const tone = job.status === 'error' ? 'danger' : job.status === 'done' ? 'ok' : 'muted';
      const label =
        job.status === 'error'
          ? job.error || 'error'
          : job.status === 'done'
            ? `${job.quality || ''} · ${formatBytes(job.size || job.total)}`
            : job.speedLabel || job.phaseLabel || 'descargando';
      return `
        <li class="job" data-status="${escapeHtml(job.status)}">
          <div class="job__row">
            <span class="job__title" title="${escapeHtml(job.title)}">${escapeHtml(job.title)}</span>
            <span class="job__pill" data-tone="${tone}">${escapeHtml(String(percent))}%</span>
          </div>
          <div class="job__track"><span class="job__bar" style="width:${percent}%"></span></div>
          <div class="job__row job__row--sub">
            <span class="job__phase">${escapeHtml(label)}</span>
            ${job.status === 'running' ? `<button class="link-button" data-cancel="${escapeHtml(job.id)}">cancelar</button>` : ''}
          </div>
        </li>`;
    })
    .join('');

  for (const button of ui.jobs.querySelectorAll('[data-cancel]')) {
    button.addEventListener('click', async () => {
      const jobId = button.getAttribute('data-cancel');
      await chrome.runtime.sendMessage({ [MSG.CANCEL_JOB]: { jobId } }).catch(() => {});
      await loadState();
    });
  }
}

/* ------------------------------------------------------------------ */
/* Calidades                                                          */
/* ------------------------------------------------------------------ */

const PRESETS = [2160, 1440, 1080, 720, 480, 360, 240, 144];

function populateQualities(preview, settings) {
  const select = ui.quality;
  const previous = String(settings?.format || currentSettings?.format || '360');
  let options;
  if (preview?.formats?.length) {
    options = preview.formats.map((format) => ({
      value: String(format.height),
      label: `${format.label || `${format.height}p`}${format.fps > 30 ? '' : ''}${format.needsMux ? '' : ' · con audio'}`,
    }));
  } else {
    options = PRESETS.map((height) => ({ value: String(height), label: `${height}p` }));
  }
  select.innerHTML = options
    .map((option) => `<option value="${option.value}">${escapeHtml(option.label)}</option>`)
    .join('');
  // Selección: la preferida si está; si no, la inferior más cercana.
  const heights = options.map((option) => Number(option.value)).sort((a, b) => b - a);
  let target = Number(previous);
  if (!heights.includes(target)) {
    target = heights.find((height) => height < Number(previous)) ?? heights[0];
  }
  select.value = String(target);
  const chosen = preview?.formats?.find((format) => String(format.height) === select.value);
  ui.hint.textContent = chosen?.needsMux
    ? 'Vídeo y audio se descargan por separado y se unen sin recodificar.'
    : 'Se descarga un único archivo con vídeo y audio.';
}

/* ------------------------------------------------------------------ */
/* Acciones                                                           */
/* ------------------------------------------------------------------ */

ui.outputMode.addEventListener('change', updateOutputMode);

ui.download.addEventListener('click', async () => {
  if (!currentVideo?.videoId) return;
  const settings = { ...(currentSettings || {}), format: ui.quality.value, container: ui.container.value };
  ui.download.disabled = true;
  ui.downloadLabel.textContent = 'Iniciando…';
  const response = await chrome.runtime
    .sendMessage({ [MSG.START_DOWNLOAD]: { videoId: currentVideo.videoId, settings } })
    .catch(() => null);
  ui.download.disabled = false;
  ui.downloadLabel.textContent = currentSettings?.audioOnly ? 'Descargar MP3' : 'Descargar vídeo';
  if (response?.ok) {
    setStatus('descarga en marcha', 'ok');
    await loadState();
  } else {
    setStatus(response?.error || 'no se pudo iniciar', 'danger');
  }
});

ui.quality.addEventListener('change', async () => {
  const chosen = catalog?.formats?.find((format) => String(format.height) === ui.quality.value);
  if (chosen) {
    ui.hint.textContent = chosen.needsMux
      ? 'Vídeo y audio se descargan por separado y se unen sin recodificar.'
      : 'Se descarga un único archivo con vídeo y audio.';
  }
  const settings = { ...(currentSettings || {}), format: ui.quality.value };
  currentSettings = settings;
  await chrome.runtime.sendMessage({ [MSG.SAVE_SETTINGS]: settings }).catch(() => {});
});

ui.container.addEventListener('change', async () => {
  const settings = { ...(currentSettings || {}), container: ui.container.value };
  currentSettings = settings;
  await chrome.runtime.sendMessage({ [MSG.SAVE_SETTINGS]: settings }).catch(() => {});
});

ui.options.addEventListener('click', (event) => {
  event.preventDefault();
  chrome.runtime.openOptionsPage();
});

ui.openOptions.addEventListener('click', () => chrome.runtime.openOptionsPage());

ui.logLink.addEventListener('click', (event) => {
  event.preventDefault();
  chrome.runtime.openOptionsPage();
});

chrome.runtime.onMessage.addListener((message) => {
  if (message && message[MSG.STATE_CHANGED]) loadState();
});

loadState().catch((error) => setStatus(error.message, 'danger'));
