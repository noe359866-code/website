/**
 * Shim de `chrome.*` para revisar la interfaz fuera de la extensión.
 * Lo inyecta tools/preview.mjs antes de los módulos de cada página.
 */
(() => {
  const demoJob = {
    id: 'demo-1',
    videoId: 'dQw4w9WgXcQ',
    title: 'Cómo se descarga un vídeo de YouTube sin recodificar',
    status: 'running',
    phase: 'download',
    phaseLabel: 'Descargando',
    percent: 0.62,
    received: 68 * 1024 * 1024,
    total: 110 * 1024 * 1024,
    speedLabel: '68 MB de 110 MB',
    quality: '1080p',
    createdAt: Date.now() - 40000,
    updatedAt: Date.now(),
  };
  const doneJob = {
    id: 'demo-0',
    videoId: 'abc12345678',
    title: 'Un tour por el editor de vídeo',
    status: 'done',
    phase: 'complete',
    phaseLabel: 'Completado',
    percent: 1,
    size: 84 * 1024 * 1024,
    quality: '720p',
    fileName: 'YouTube/Un tour por el editor de vídeo.mp4',
    createdAt: Date.now() - 3600e3,
    updatedAt: Date.now() - 3000e3,
  };
  let settings = { mode: 'ask', format: '1080', container: 'auto', auth: 'visionos', best: false, diagnostics: true, folder: 'YouTube' };
  const state = {
    jobs: [demoJob, doneJob],
    video: {
      tabId: 1,
      videoId: 'dQw4w9WgXcQ',
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      title: 'Cómo se descarga un vídeo de YouTube sin recodificar - YouTube',
    },
    preview: {
      metadata: {
        id: 'dQw4w9WgXcQ',
        title: 'Cómo se descarga un vídeo de YouTube sin recodificar',
        author: 'Aula de vídeo',
        duration: 1247,
        views: 184523,
        thumbnail: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
      },
      formats: [
        { height: 2160, label: '2160p', fps: 60, needsMux: true },
        { height: 1440, label: '1440p', fps: 30, needsMux: true },
        { height: 1080, label: '1080p', fps: 30, needsMux: true },
        { height: 720, label: '720p', fps: 30, needsMux: true },
        { height: 360, label: '360p', fps: 30, needsMux: false },
      ],
    },
    previewError: null,
    previewPending: false,
    settings,
    browser: { downloads: true },
  };
  const listeners = [];

  window.chrome = {
    runtime: {
      lastError: null,
      sendMessage: (message, cb) => {
        const key = message && Object.keys(message)[0];
        let value = null;
        if (key === 'get-state') value = { ...state, settings };
        else if (key === 'start-download') {
          const job = { ...demoJob, id: 'demo-' + Date.now(), percent: 0.04, status: 'running', title: 'Nueva descarga de prueba' };
          state.jobs.unshift(job);
          value = job.id;
        } else if (key === 'save-settings') {
          settings = message[key];
          state.settings = settings;
        } else if (key === 'clear-finished') {
          state.jobs = state.jobs.filter((job) => job.status !== 'done' && job.status !== 'error');
        } else if (key === 'cancel-job') {
          state.jobs = state.jobs.map((job) => (job.id === message['cancel-job']?.jobId ? { ...job, status: 'cancelled' } : job));
        }
        const response = { ok: true, value };
        if (cb) setTimeout(() => cb(response), 30);
        return Promise.resolve(response);
      },
      onMessage: { addListener: (fn) => listeners.push(fn) },
      openOptionsPage: () => { window.location.href = '/options/options.html'; },
      getURL: (path) => '/' + path,
    },
    storage: {
      local: {
        get: (keys, cb) => { const out = {}; for (const k of [].concat(keys)) out[k] = k === 'settings' ? settings : null; cb(out); },
        set: (items, cb) => { if (items.settings) settings = items.settings; if (cb) cb(); },
      },
    },
    downloads: { download: () => {}, onChanged: { addListener() {}, removeListener() {} } },
    offscreen: { createDocument: async () => {} },
    tabs: { query: async () => [] },
    contextMenus: { create() {}, onClicked: { addListener() {} } },
    action: { openPopup: async () => {} },
  };

  // Progreso simulado para ver la animación de la barra.
  setInterval(() => {
    const job = state.jobs.find((item) => item.status === 'running');
    if (!job) return;
    job.percent = Math.min(0.99, job.percent + 0.01);
    job.received = (job.total || 1) * job.percent;
    job.speedLabel = (job.received / 1048576).toFixed(0) + ' MB de ' + ((job.total || 1) / 1048576).toFixed(0) + ' MB';
    for (const fn of listeners) fn({ 'state-changed': true });
  }, 1400);
})();
