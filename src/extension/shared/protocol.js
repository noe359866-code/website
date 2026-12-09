/**
 * Constantes y utilidades compartidas entre el service worker, el popup y el
 * documento offscreen.
 *
 * Todos los módulos del proyecto son ESM y se importan con rutas relativas.
 */

export const MSG = {
  // popup -> background
  GET_STATE: 'get-state',
  PREPARE_VIDEO: 'prepare-video',
  // background -> offscreen: consultar metadatos y calidades
  PREPARE_RUN: 'prepare-run',
  PREPARE_RESULT: 'prepare-result',
  START_DOWNLOAD: 'start-download',
  START_TEST_DOWNLOAD: 'start-test-download',
  CANCEL_JOB: 'cancel-job',
  CLEAR_FINISHED: 'clear-finished',
  OPEN_OPTIONS: 'open-options',
  GET_SETTINGS: 'get-settings',
  SAVE_SETTINGS: 'save-settings',
  // background -> popup (runtime messages)
  STATE_CHANGED: 'state-changed',
  // background <-> offscreen
  OFFSCREEN_PING: 'offscreen-ping',
  JOB_RUN: 'job-run',
  // offscreen -> background: el archivo está listo como blob URL
  DOWNLOAD_FILE: 'download-file',
  // background -> offscreen: liberar la blob URL
  REVOKE_BLOB: 'revoke-blob',
};

export const OFFSCREEN_PATH = 'offscreen/offscreen.html';

export const STORAGE_KEYS = {
  SETTINGS: 'settings',
  JOBS: 'jobs',
  REMEMBERED: 'remembered',
};

export const DEFAULT_SETTINGS = {
  /** 'ask' | 'auto' */
  mode: 'ask',
  /** Itag preferido para vídeo con audio. */
  format: '360',
  /** Guardar solo audio, convertido a MP3. */
  audioOnly: false,
  /** 'mp4' | 'webm' | 'auto' */
  container: 'auto',
  /** 'cookie' | 'auto' | 'visionos' */
  auth: 'cookie',
  /** Descargar siempre máxima resolución disponible en la pestaña. */
  best: false,
  /** Incluir capítulo y momento en registros (pestaña Opciones). */
  diagnostics: true,
  /** Subcarpeta de Descargas donde se guardan los archivos. */
  folder: 'YouTube',
};

/** Colección de itags conocidos y qué representan. */
export const ITAGS = {
  18: { kind: 'muxed', container: 'mp4', height: 360, label: '360p', videoCodec: 'avc1', audioCodec: 'mp4a' },
  22: { kind: 'muxed', container: 'mp4', height: 720, label: '720p', videoCodec: 'avc1', audioCodec: 'mp4a' },
  59: { kind: 'muxed', container: 'mp4', height: 480, label: '480p', videoCodec: 'avc1', audioCodec: 'mp4a' },
  78: { kind: 'muxed', container: 'mp4', height: 480, label: '480p', videoCodec: 'avc1', audioCodec: 'mp4a' },
  134: { kind: 'video', container: 'mp4', height: 360, label: '360p', videoCodec: 'avc1', audioCodec: null },
  135: { kind: 'video', container: 'mp4', height: 480, label: '480p', videoCodec: 'avc1', audioCodec: null },
  136: { kind: 'video', container: 'mp4', height: 720, label: '720p', videoCodec: 'avc1', audioCodec: null },
  137: { kind: 'video', container: 'mp4', height: 1080, label: '1080p', videoCodec: 'avc1', audioCodec: null },
  264: { kind: 'video', container: 'mp4', height: 1440, label: '1440p', videoCodec: 'avc1', audioCodec: null },
  266: { kind: 'video', container: 'mp4', height: 2160, label: '2160p', videoCodec: 'avc1', audioCodec: null },
  298: { kind: 'video', container: 'mp4', height: 720, label: '720p60', videoCodec: 'avc1', audioCodec: null },
  299: { kind: 'video', container: 'mp4', height: 1080, label: '1080p60', videoCodec: 'avc1', audioCodec: null },
  160: { kind: 'video', container: 'mp4', height: 144, label: '144p', videoCodec: 'avc1', audioCodec: null },
  133: { kind: 'video', container: 'mp4', height: 240, label: '240p', videoCodec: 'avc1', audioCodec: null },
  140: { kind: 'audio', container: 'mp4', height: 0, label: 'Audio', videoCodec: null, audioCodec: 'mp4a' },
  139: { kind: 'audio', container: 'mp4', height: 0, label: 'Audio', videoCodec: null, audioCodec: 'mp4a' },
  251: { kind: 'audio', container: 'webm', height: 0, label: 'Audio', videoCodec: null, audioCodec: 'opus' },
  250: { kind: 'audio', container: 'webm', height: 0, label: 'Audio', videoCodec: null, audioCodec: 'opus' },
  249: { kind: 'audio', container: 'webm', height: 0, label: 'Audio', videoCodec: null, audioCodec: 'opus' },
};

/**
 * Normaliza una carpeta de descarga: rutas relativas, sin `..`, sin unidades.
 * Chrome rechaza los nombres con rutas absolutas o que salgan del directorio.
 */
export function downloadFolder(folder, fallback = 'YouTube') {
  const parts = String(folder || '')
    .split(/[\\/]+/)
    .map((part) => sanitizeFileName(part, ''))
    .filter((part) => part && part !== '.' && part !== '..');
  if (!parts.length) return fallback;
  return parts.slice(0, 4).join('/');
}

/** Ruta final que recibe chrome.downloads (carpeta + archivo). */
export function downloadPath(folder, fileName) {
  const name = sanitizeFileName(fileName, 'video');
  const dir = downloadFolder(folder);
  return dir ? `${dir}/${name}` : name;
}

/** Plantilla de nombre de archivo, sin la extensión. */
export const FILE_TEMPLATE = '%(title)s [%(id)s]';

/** Devuelve un nombre de archivo seguro para el sistema (sin rutas). */
export function sanitizeFileName(name, fallback = 'video') {
  let out = String(name || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .trim();
  if (out.length > 120) out = out.slice(0, 120).trim();
  if (!out) out = fallback;
  // Windows: nombres reservados
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(out)) out = `${out}_video`;
  return out;
}

export function fitsTemplate(template, data) {
  return String(template || FILE_TEMPLATE).replace(/%\((\w+)\)s/g, (m, key) => {
    const value = data[key];
    return value === undefined || value === null ? '' : String(value);
  });
}

/** Construye el nombre final del archivo. */
export function buildFileName(template, data, container) {
  const base = sanitizeFileName(fitsTemplate(template, data), data.id || 'video');
  const ext = String(container || 'mp4').replace(/^\./, '');
  return `${base}.${ext}`;
}

/** Formatea bytes de forma legible. */
export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = n / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[i]}`;
}

/** Formatea segundos como mm:ss / h:mm:ss. */
export function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (v) => String(v).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

/** Extrae el ID de un vídeo a partir de una URL de YouTube. */
export function parseVideoId(input) {
  if (!input) return null;
  const value = String(input).trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(value)) return value;
  try {
    const url = new URL(value.startsWith('http') ? value : `https://${value}`);
    const host = url.hostname.replace(/^www\.|^m\./, '');
    if (host === 'youtu.be') {
      const id = url.pathname.split('/').filter(Boolean)[0];
      return /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
    }
    if (host === 'youtube.com' || host === 'music.youtube.com' || host === 'youtube-nocookie.com') {
      const v = url.searchParams.get('v');
      if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;
      const parts = url.pathname.split('/').filter(Boolean);
      if (['embed', 'shorts', 'live', 'v'].includes(parts[0]) && /^[a-zA-Z0-9_-]{11}$/.test(parts[1])) {
        return parts[1];
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Envía un mensaje al service worker con la forma del protocolo
 * (`{ [tipo]: payload }`) y devuelve el valor de la respuesta.
 * Lanza un Error con el mensaje del background si la operación falla.
 */
export async function send(type, payload = true) {
  const response = await chrome.runtime.sendMessage({ [type]: payload }).catch((error) => {
    throw new Error(error?.message || 'El service worker no respondió');
  });
  if (!response) throw new Error('El service worker no respondió');
  if (!response.ok) throw new Error(response.error || 'Operación rechazada');
  return response.value;
}

/** Envoltorio de chrome.storage.local con promesas. */
export const storage = {
  async get(keys) {
    return new Promise((resolve) => chrome.storage.local.get(keys, resolve));
  },
  async set(items) {
    return new Promise((resolve) => chrome.storage.local.set(items, resolve));
  },
};

/** Lee la configuración guardada, con valores por defecto. */
export async function readSettings() {
  const { [STORAGE_KEYS.SETTINGS]: saved } = await storage.get(STORAGE_KEYS.SETTINGS);
  return { ...DEFAULT_SETTINGS, ...(saved || {}) };
}
