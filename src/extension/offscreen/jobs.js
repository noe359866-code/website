/**
 * Orquestación de un trabajo de descarga. Se ejecuta en el documento offscreen
 * porque necesita `navigator.storage.getDirectory()` (OPFS) y puede vivir más
 * que el service worker.
 *
 * Pasos:
 *   1. Pedir los formatos a InnerTube (con respaldo de clientes).
 *   2. Resolver las URLs (sandbox para la firma y el parámetro `n`).
 *   3. Descargar por rangos al OPFS con progreso; si hacen falta dos pistas,
 *      unirlas con mediabunny antes de guardar.
 *   4. Publicar el archivo como blob URL y pedir al service worker que lo
 *      guarde con chrome.downloads (aquí solo se puede usar chrome.runtime).
 */

import {
  fetchPlayer,
  extractFormats,
  extractMetadata,
  groupFormats,
  selectFormat,
  resolveFormatUrl,
  downloadInChunks,
  probeSize,
  muxTracks,
} from '../shared/innertube.js';
import { encodeMp3 } from './mp3.js';
import { MSG, buildFileName, sanitizeFileName, formatBytes } from '../shared/protocol.js';
import { loadPlayer } from '../shared/player.js';
import { chalkboard } from '../shared/chalkboard.js';

/** Estado en memoria del offscreen. */
const state = {
  active: null, // { id, controller, received, total }
};

function emit(type, payload = {}) {
  const message = { type, at: Date.now(), ...payload };
  if (type === 'phase' || type === 'error') {
    const log = type === 'error' ? chalkboard.error : chalkboard.info;
    log('offscreen', `${payload.jobId || ''} ${type}: ${payload.label || payload.error || ''}`.trim());
  }
  chrome.runtime.sendMessage({ [MSG.STATE_CHANGED]: true, offscreenEvent: message }).catch(() => {});
}

/* ------------------------------------------------------------------ */
/* OPFS                                                               */
/* ------------------------------------------------------------------ */

async function opfsSubdir(name) {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(name, { create: true });
}

async function removeIfExists(dir, name) {
  try {
    await dir.removeEntry(name, { recursive: true });
  } catch {
    /* no existía */
  }
}

/** Destino de escritura por streaming en el OPFS. */
async function opfsSink(fileName) {
  const dir = await opfsSubdir('jobs');
  await removeIfExists(dir, fileName);
  const handle = await dir.getFileHandle(fileName, { create: true });
  const writable = await handle.createWritable();
  return {
    handle,
    write: (bytes) => writable.write(bytes),
    close: async () => {
      try {
        await writable.close();
      } catch {
        /* ya cerrado */
      }
    },
  };
}

/* ------------------------------------------------------------------ */
/* Puente con el sandbox                                              */
/* ------------------------------------------------------------------ */

let sandboxFrame = null;
let sandboxReady = null;
let requestSeq = 0;
const pendingSandbox = new Map();

function ensureSandbox() {
  if (sandboxReady) return sandboxReady;
  sandboxReady = new Promise((resolve, reject) => {
    const frame = document.createElement('iframe');
    frame.id = 'yt-saver-sandbox';
    frame.src = chrome.runtime.getURL('sandbox/solver.html');
    // El iframe es sandbox: no tiene sentido que intente cargar subrecursos
    // fuera de la extensión; la CSP de la página no le afecta.
    frame.setAttribute('aria-hidden', 'true');
    frame.style.display = 'none';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        sandboxReady = null; // permite reintentar en la siguiente descarga
        frame.remove();
        reject(new Error('El solver no respondió'));
      }
    }, 20000);
    window.addEventListener('message', (event) => {
      // Solo el iframe del sandbox de esta extensión.
      if (!frame.contentWindow || event.source !== frame.contentWindow) return;
      const data = event.data;
      if (!data || data.channel !== 'yt-saver-sandbox') return;
      if (data.kind === 'ready' && !settled) {
        settled = true;
        clearTimeout(timer);
        sandboxFrame = frame;
        resolve(frame);
        return;
      }
      if (data.kind === 'result' && pendingSandbox.has(data.requestId)) {
        const pending = pendingSandbox.get(data.requestId);
        pendingSandbox.delete(data.requestId);
        pending(data);
      }
    });
    document.body.appendChild(frame);
  });
  return sandboxReady;
}

/** Envía tareas al sandbox y espera los resultados. */
async function solveWithSandbox(playerCode, tasks) {
  const frame = await ensureSandbox();
  requestSeq += 1;
  const requestId = `solve-${requestSeq}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingSandbox.delete(requestId);
      reject(new Error('El solver tardó demasiado'));
    }, 120000);
    pendingSandbox.set(requestId, (data) => {
      clearTimeout(timer);
      if (!data.ok) reject(new Error(data.error || 'Error del solver'));
      else resolve(data.results);
    });
    frame.contentWindow.postMessage({ channel: 'yt-saver-sandbox', kind: 'solve', requestId, playerCode, tasks }, '*');
  });
}

/* ------------------------------------------------------------------ */
/* Player                                                            */
/* ------------------------------------------------------------------ */

let cachedPlayer = { url: null, code: null };

async function loadPlayerCode(jsUrl) {
  if (cachedPlayer.url === jsUrl && cachedPlayer.code) return cachedPlayer.code;
  const { code } = await loadPlayer(jsUrl);
  cachedPlayer = { url: jsUrl, code };
  return code;
}

/** Crea la función `solve` que usan las utilidades de innertube. */
function makeSolver(playerUrl) {
  let playerCode = null;
  return async ({ n, sp, s }) => {
    if (!playerCode) playerCode = await loadPlayerCode(playerUrl);
    const [result] = await solveWithSandbox(playerCode, [{ id: 1, n, sp, s }]);
    if (!result || !result.ok) throw new Error(result?.error || 'Firma no resuelta');
    return result;
  };
}

/* ------------------------------------------------------------------ */
/* Consulta de metadatos y calidades (para el popup)                  */
/* ------------------------------------------------------------------ */

const videoCache = new Map(); // videoId -> { at, metadata, groups, formatsInfo }

function summarize(groups) {
  return groups.groups.map((group) => ({
    height: group.height,
    label: group.label,
    fps: group.fps,
    needsMux: group.needsMux,
    size: group.size,
    container: group.container,
  }));
}

async function prepareVideo(videoId) {
  const cached = videoCache.get(videoId);
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached;
  const player = await fetchPlayer(videoId, 'visionos');
  const metadata = extractMetadata(player.data);
  const formats = extractFormats(player.data, player.client);
  const groups = groupFormats(formats);
  const info = {
    at: Date.now(),
    metadata,
    formatsInfo: summarize(groups),
    needsMux: groups.groups.some((group) => group.needsMux),
  };
  videoCache.set(videoId, info);
  return info;
}

/* ------------------------------------------------------------------ */
/* Progreso                                                           */
/* ------------------------------------------------------------------ */

function progressReporter(jobId) {
  return (bytes) => {
    if (!state.active) return;
    state.active.received += bytes;
    const total = state.active.total || 0;
    emit('progress', {
      jobId,
      received: state.active.received,
      total,
      percent: total ? Math.min(0.99, state.active.received / total) : 0,
      speedLabel: total
        ? `${formatBytes(state.active.received)} de ${formatBytes(total)}`
        : formatBytes(state.active.received),
    });
  };
}

/* ------------------------------------------------------------------ */
/* Trabajo                                                            */
/* ------------------------------------------------------------------ */

async function runJob(job) {
  const controller = new AbortController();
  state.active = { id: job.id, controller, received: 0, total: 0 };
  const report = progressReporter(job.id);
  let keepFiles = [];

  try {
    emit('phase', { jobId: job.id, phase: 'info', label: 'Consultando YouTube' });
    const player = await fetchPlayer(job.videoId, job.settings?.auth || 'visionos');
    const metadata = extractMetadata(player.data);
    const formats = extractFormats(player.data, player.client);
    if (!formats.length) throw new Error('El vídeo no tiene formatos descargables');

    const audioOnly = Boolean(job.settings?.audioOnly);
    const grouped = groupFormats(formats);
    const chosen = audioOnly ? null : selectFormat(grouped, job.settings || {});
    const audioChoice = audioOnly
      ? formats.filter((format) => format.kind === 'audio').sort((a, b) => (a.container === b.container ? (b.bitrateKbps || 0) - (a.bitrateKbps || 0) : a.container === 'mp4' ? -1 : 1))[0]
      : null;
    if (audioOnly ? !audioChoice : !chosen) throw new Error(audioOnly ? 'YouTube no ofreció una pista de audio compatible' : 'No hay calidades disponibles');
    emit('metadata', { jobId: job.id, metadata, quality: audioOnly ? 'MP3 · 192 kbps' : chosen.label, total: audioOnly ? audioChoice.size : chosen.size });

    const playerUrl = player.data.assets?.js;
    if (!playerUrl) throw new Error('El reproductor no está disponible');
    const solve = makeSolver(playerUrl);

    const byItag = (itag) => formats.find((f) => f.itag === itag) || null;
    const videoFormat = audioOnly ? null : byItag(chosen.videoItag);
    const muxedFormat = audioOnly ? null : byItag(chosen.muxedItag);
    const audioFormat = audioOnly ? audioChoice : byItag(chosen.audioItag);
    const primary = audioOnly ? audioFormat : videoFormat || muxedFormat;
    if (!primary) throw new Error('El formato elegido no está en la respuesta');

    // Las pistas separadas se unen en MP4; el modo audio-only se transcodifica a MP3.
    const container = audioOnly ? 'mp3' : job.settings?.container === 'webm' && primary.container === 'webm' ? 'webm' : 'mp4';
    const fileName = buildFileName(
      job.settings?.template,
      {
        title: metadata.title,
        id: metadata.id,
        author: metadata.author,
        height: chosen?.height || 'audio',
        date: new Date().toISOString().slice(0, 10),
      },
      container,
    );

    emit('phase', { jobId: job.id, phase: 'signature', label: 'Preparando enlaces' });
    const primaryUrl = await resolveFormatUrl(primary, { solve });
    const needsMux = Boolean(videoFormat && audioFormat);
    const audioUrl = needsMux ? await resolveFormatUrl(audioFormat, { solve }) : null;

    // Tamaños reales (los de InnerTube a veces vienen vacíos).
    const primarySize = (await probeSize(primaryUrl).catch(() => 0)) || primary.size || 0;
    const audioSize = needsMux ? (await probeSize(audioUrl).catch(() => 0)) || audioFormat.size || 0 : 0;
    state.active.total = primarySize + audioSize;

    let resultBlob;
    if (!needsMux) {
      emit('phase', { jobId: job.id, phase: 'download', label: audioOnly ? `Descargando audio (${formatBytes(state.active.total)})` : 'Descargando vídeo' });
      const sink = await opfsSink(`${job.id}-media.part`);
      keepFiles.push(`${job.id}-media.part`);
      await downloadInChunks(primaryUrl, {
        total: primarySize,
        signal: controller.signal,
        onChunk: report,
        open: async () => ({ write: sink.write, close: sink.close }),
      });
      resultBlob = await sink.handle.getFile();
      if (audioOnly) {
        emit('phase', { jobId: job.id, phase: 'encode', label: 'Convirtiendo a MP3' });
        resultBlob = await encodeMp3(resultBlob, {
          signal: controller.signal,
          onProgress: (percent) => emit('progress', {
            jobId: job.id,
            percent: Math.min(0.99, 0.85 + percent * 0.14),
            received: state.active.total,
            total: state.active.total,
            speedLabel: `Codificando MP3 · ${Math.round(percent * 100)}%`,
          }),
        });
      }
    } else {
      emit('phase', { jobId: job.id, phase: 'download', label: `Descargando vídeo + audio (${formatBytes(state.active.total)})` });
      const videoSink = await opfsSink(`${job.id}-video.part`);
      const audioSink = await opfsSink(`${job.id}-audio.part`);
      keepFiles.push(`${job.id}-video.part`, `${job.id}-audio.part`);
      await downloadInChunks(primaryUrl, {
        total: primarySize,
        signal: controller.signal,
        onChunk: report,
        open: async () => ({ write: videoSink.write, close: videoSink.close }),
      });
      await downloadInChunks(audioUrl, {
        total: audioSize,
        signal: controller.signal,
        onChunk: report,
        open: async () => ({ write: audioSink.write, close: audioSink.close }),
      });

      emit('phase', { jobId: job.id, phase: 'mux', label: 'Uniendo vídeo y audio' });
      const videoFile = await videoSink.handle.getFile();
      const audioFile = await audioSink.handle.getFile();
      resultBlob = await muxTracks({
        videoBlob: new Blob([await videoFile.arrayBuffer()], { type: primary.mimeType }),
        audioBlob: new Blob([await audioFile.arrayBuffer()], { type: audioFormat.mimeType }),
        signal: controller.signal,
        onProgress: (percent) =>
          emit('progress', {
            jobId: job.id,
            percent: Math.min(0.99, percent),
            received: state.active.total,
            total: state.active.total,
            speedLabel: `Uniendo pistas · ${Math.round(percent * 100)}%`,
          }),
      });
    }

    emit('phase', { jobId: job.id, phase: 'save', label: 'Guardando archivo' });
    const blobUrl = URL.createObjectURL(resultBlob);
    const safeName = sanitizeFileName(fileName);
    const response = await chrome.runtime.sendMessage({
      [MSG.DOWNLOAD_FILE]: {
        jobId: job.id,
        blobUrl,
        fileName: safeName,
        folder: job.settings?.folder || 'YouTube',
        size: resultBlob.size,
      },
    });
    if (!response?.ok) {
      URL.revokeObjectURL(blobUrl);
      throw new Error(response?.error || 'No se pudo guardar el archivo');
    }
    pendingBlobs.set(job.id, { url: blobUrl, files: keepFiles });
    emit('saved', { jobId: job.id, fileName: response.value.fileName, downloadId: response.value.downloadId });
  } catch (error) {
    if (keepFiles.length) {
      const dir = await opfsSubdir('jobs').catch(() => null);
      for (const name of keepFiles) if (dir) await removeIfExists(dir, name).catch(() => {});
    }
    if (controller.signal.aborted) emit('cancelled', { jobId: job.id });
    else emit('error', { jobId: job.id, error: error?.message || String(error) });
  } finally {
    state.active = null;
  }
}

/* ------------------------------------------------------------------ */
/* Canal con el service worker                                        */
/* ------------------------------------------------------------------ */

const pendingBlobs = new Map();

async function releaseJob(jobId) {
  const pending = pendingBlobs.get(jobId);
  if (!pending) return;
  pendingBlobs.delete(jobId);
  URL.revokeObjectURL(pending.url);
  const dir = await opfsSubdir('jobs').catch(() => null);
  if (dir) for (const name of pending.files) await removeIfExists(dir, name).catch(() => {});
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  if (message[MSG.REVOKE_BLOB]) {
    releaseJob(message.jobId).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (message[MSG.JOB_RUN]) {
    const job = message[MSG.JOB_RUN];
    runJob(job);
    sendResponse({ accepted: true });
    return false;
  }
  if (message[MSG.PREPARE_RUN]) {
    const { requestId, videoId } = message[MSG.PREPARE_RUN];
    prepareVideo(videoId)
      .then((info) => sendResponse({ ok: true, info }))
      .catch((error) => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }
  if (message[MSG.OFFSCREEN_PING]) {
    sendResponse({ ready: true, busy: Boolean(state.active) });
    return false;
  }
  if (message[MSG.CANCEL_JOB]) {
    if (state.active && state.active.id === message.jobId) {
      state.active.controller.abort();
      sendResponse({ cancelled: true });
    } else {
      sendResponse({ cancelled: false });
    }
    return false;
  }
  return false;
});

// Aviso de disponibilidad: el service worker espera poder hablar con el
// documento antes de enviarle trabajos.
chrome.runtime.sendMessage({ [MSG.STATE_CHANGED]: true, offscreenReady: true }).catch(() => {});
