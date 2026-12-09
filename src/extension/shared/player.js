/**
 * Caché del reproductor de YouTube.
 *
 * Los enlaces de los formatos usan dos mecanismos que dependen del código de
 * `base.js`:
 *   - `signatureCipher` (firma), típico de vídeos con restricciones.
 *   - el parámetro `n`, que limita la velocidad; se aplica a casi todas las
 *     URLs y cambia cuando YouTube actualiza el reproductor.
 *
 * El código se guarda en el almacenamiento de origen (OPFS) para no volver a
 * descargarlo en cada descarga; el `pid` (nombre del archivo del player) forma
 * parte de la clave, así un reproductor nuevo descarta el anterior.
 */

const PREFIX = 'ytplayer-';
const MAX_ENTRIES = 3;
const MAX_BYTES = 8 * 1024 * 1024;

function playerIdFromUrl(url) {
  const match = /\/player\/([^/]+)\//.exec(String(url || ''));
  return match ? match[1] : null;
}

async function root() {
  try {
    return await navigator.storage.getDirectory();
  } catch {
    return null;
  }
}

async function trim(dir) {
  const entries = [];
  for await (const [name, handle] of dir.entries()) {
    if (!name.startsWith(PREFIX) || handle.kind !== 'file') continue;
    const file = await handle.getFile().catch(() => null);
    entries.push({ name, time: file ? file.lastModified : 0, size: file ? file.size : 0 });
  }
  entries.sort((a, b) => b.time - a.time);
  let total = entries.reduce((sum, entry) => sum + entry.size, 0);
  for (let i = MAX_ENTRIES; i < entries.length || total > MAX_BYTES; i += 1) {
    const entry = entries[i];
    if (!entry) break;
    await dir.removeEntry(entry.name).catch(() => {});
    total -= entry.size;
  }
}

export async function readCachedPlayer(url) {
  const id = playerIdFromUrl(url);
  const dir = await root();
  if (!id || !dir) return null;
  try {
    const handle = await dir.getFileHandle(`${PREFIX}${id}.js`);
    const text = await (await handle.getFile()).text();
    return text.length > 1000 ? text : null;
  } catch {
    return null;
  }
}

export async function writeCachedPlayer(url, code) {
  const id = playerIdFromUrl(url);
  const dir = await root();
  if (!id || !dir || !code) return;
  try {
    const handle = await dir.getFileHandle(`${PREFIX}${id}.js`, { create: true });
    const writable = await handle.createWritable();
    await writable.write(code);
    await writable.close();
    await trim(dir);
  } catch {
    /* el caché es solo una optimización */
  }
}

export async function clearPlayerCache() {
  const dir = await root();
  if (!dir) return;
  for await (const [name, handle] of dir.entries()) {
    if (name.startsWith(PREFIX) && handle.kind === 'file') await dir.removeEntry(name).catch(() => {});
  }
}

/** Descarga el player (o lo reutiliza del caché). */
export async function loadPlayer(url, { useCache = true } = {}) {
  if (useCache) {
    const cached = await readCachedPlayer(url);
    if (cached) return { code: cached, cached: true };
  }
  const response = await fetch(url, { credentials: 'omit' });
  if (!response.ok) throw new Error(`No se pudo descargar el reproductor (HTTP ${response.status})`);
  const code = await response.text();
  if (code.length < 1000) throw new Error('El reproductor vino vacío');
  if (useCache) await writeCachedPlayer(url, code);
  return { code, cached: false };
}
