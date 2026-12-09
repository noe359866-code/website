/**
 * Página de opciones: ajustes persistentes, historial de descargas y registro
 * de diagnóstico. Todo se guarda en chrome.storage.local al cambiar.
 */

import { MSG, DEFAULT_SETTINGS, STORAGE_KEYS, storage } from '../shared/protocol.js';
import { chalkboard } from '../shared/chalkboard.js';

const $ = (id) => document.getElementById(id);

const fields = {
  mode: $('mode'),
  format: $('format'),
  container: $('container'),
  audioOnly: $('audio-only'),
  template: $('template'),
  folder: $('folder'),
  best: $('best'),
  diagnostics: $('diagnostics'),
};

let settings = { ...DEFAULT_SETTINGS };

function render() {
  fields.mode.value = settings.mode;
  fields.format.value = String(settings.format);
  fields.container.value = settings.container;
  fields.audioOnly.value = String(Boolean(settings.audioOnly));
  fields.template.value = settings.template || '%(title)s [%(id)s]';
  fields.folder.value = settings.folder || 'YouTube';
  fields.best.checked = Boolean(settings.best);
  fields.diagnostics.checked = Boolean(settings.diagnostics);
}

let saveTimer = null;

async function save(patch = {}) {
  settings = { ...settings, ...patch };
  await storage.set({ [STORAGE_KEYS.SETTINGS]: settings });
  const state = $('save-state');
  state.textContent = 'guardando…';
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    state.textContent = 'cambios guardados';
  }, 400);
}

for (const [key, element] of Object.entries(fields)) {
  element.addEventListener('change', () => {
    if (element.type === 'checkbox') save({ [key]: element.checked });
    else if (key === 'audioOnly') save({ audioOnly: element.value === 'true' });
    else if (key === 'format') save({ format: element.value });
    else save({ [key]: element.value });
  });
}

async function loadSettings() {
  const { [STORAGE_KEYS.SETTINGS]: saved } = await storage.get(STORAGE_KEYS.SETTINGS);
  settings = { ...DEFAULT_SETTINGS, ...(saved || {}) };
  render();
}

/* ------------------------------------------------------------------ */
/* Registro                                                           */
/* ------------------------------------------------------------------ */

const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

async function loadLog() {
  const response = await chrome.runtime.sendMessage({ [MSG.GET_STATE]: true }).catch(() => null);
  const jobs = response?.ok ? response.value.jobs : [];
  const events = chalkboard.dump('options').entries;
  for (const entry of events) console.debug(`[${entry.level}] ${entry.scope}`, entry.message);
  const log = $('log');
  if (!jobs.length) {
    log.innerHTML = '<p class="log__empty">Todavía no hay descargas.</p>';
    return;
  }
  log.innerHTML = jobs
    .slice(0, 12)
    .map((job) => {
      const when = new Date(job.updatedAt || job.createdAt).toLocaleString('es-ES', { dateStyle: 'short', timeStyle: 'short' });
      const tone = job.status === 'error' ? 'danger' : job.status === 'done' ? 'ok' : 'muted';
      const detail =
        job.status === 'error'
          ? job.error
          : job.status === 'done'
            ? `${job.quality || ''} · ${job.fileName || ''}`
            : job.phaseLabel || job.status;
      return `
        <article class="log__item" data-tone="${tone}">
          <span class="log__dot"></span>
          <div class="log__body">
            <p class="log__title">${escapeHtml(job.title)}</p>
            <p class="log__detail">${escapeHtml(detail || '')}</p>
          </div>
          <span class="log__time mono">${escapeHtml(when)}</span>
        </article>`;
    })
    .join('');
}

$('clear-jobs').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ [MSG.CLEAR_FINISHED]: true }).catch(() => {});
  await loadLog();
});

$('clear-cache').addEventListener('click', async () => {
  const root = await navigator.storage?.getDirectory?.().catch(() => null);
  if (root) {
    for await (const [name, handle] of root.entries()) {
      if (name === 'jobs') await root.removeEntry(name, { recursive: true }).catch(() => {});
      else if (handle.kind === 'file' && name.startsWith('yt-player-')) await root.removeEntry(name).catch(() => {});
    }
  }
  const state = $('save-state');
  state.textContent = 'archivos temporales eliminados';
});

loadSettings().catch((error) => {
  $('save-state').textContent = error.message;
});
loadLog().catch(() => {});
