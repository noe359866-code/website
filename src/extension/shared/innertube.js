/**
 * Cliente de InnerTube (API interna de YouTube) para obtener los formatos de
 * un vídeo y descargarlos.
 *
 * Flujo:
 *   1. `player` con cliente visionOS (no exige PO token para los formatos de
 *      vídeo). Si falla, android, ios y web.
 *   2. Se eligen formatos: MP4 con audio (itag 18/22) o pista de vídeo + pista
 *      de audio separadas, que se unen sin recodificar con mediabunny.
 *   3. Las URLs que traen `signatureCipher` se descifran con el sandbox.
 *   4. Descarga con Range: se hace un sondeo de 1 MiB, se deduce el tamaño
 *      total y se transfiere en trozos al OPFS.
 *
 * Solo se piden rangos acotados: googlevideo rechaza peticiones sin límite.
 */

import {
  Input,
  ALL_FORMATS,
  BlobSource,
  EncodedPacketSink,
  Output,
  Mp4OutputFormat,
  EncodedAudioPacketSource,
  EncodedVideoPacketSource,
  BufferTarget,
} from '../vendor/mediabunny.js';
import { ITAGS } from './protocol.js';
import { findClassicSigFunction } from './decipher.js';

/* ------------------------------------------------------------------ */
/* Clientes                                                           */
/* ------------------------------------------------------------------ */

/**
 * Configuración de clientes de InnerTube, en orden de preferencia. visionOS
 * entrega URLs directas (sin PO token) para casi todos los formatos; si falla
 * se prueban el resto.
 */
export const CLIENTS = [
  {
    key: 'visionos',
    name: 'VISIONOS',
    id: 101,
    version: '1.02',
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
    context: {
      deviceMake: 'Apple',
      deviceModel: 'RealityDevice14,1',
      osName: 'visionOS',
      osVersion: '2.0.0.0.21O209',
    },
  },
  {
    key: 'android',
    name: 'ANDROID',
    id: 3,
    version: '21.26.364',
    ua: 'com.google.android.youtube/21.26.364 (Linux; U; Android 11) gzip',
    context: {
      androidSdkVersion: 30,
      osName: 'Android',
      osVersion: '11',
    },
  },
  {
    key: 'ios',
    name: 'IOS',
    id: 5,
    version: '21.26.4',
    ua: 'com.google.ios.youtube/21.26.4 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X;)',
    context: {
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      osName: 'iPhone',
      osVersion: '17.5.1.21F90',
    },
  },
  {
    key: 'web',
    name: 'WEB',
    id: 1,
    version: '2.20260708.00.00',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    context: {},
  },
];

const ORIGIN = 'https://www.youtube.com';

let visitorData = null;

export function setVisitorData(value) {
  if (value) visitorData = value;
}

/** Llama a la API player con un cliente concreto. */
export async function playerRequest(videoId, client) {
  const body = {
    context: {
      client: {
        clientName: client.name,
        clientVersion: client.version,
        hl: 'en',
        timeZone: 'UTC',
        utcOffsetMinutes: 0,
        ...(visitorData ? { visitorData } : {}),
        ...(client.context || {}),
      },
      user: { lockedSafetyMode: false },
      request: {
        useSsl: true,
        internalExperimentFlags: [],
        consistencyTokenJars: [],
      },
    },
    videoId,
    playbackContext: {
      contentPlaybackContext: {
        html5Preference: 'HTML5_PREF_WANTS',
        signatureTimestamp: 0,
      },
    },
    contentCheckOk: true,
    racyCheckOk: true,
  };

  const headers = {
    'Content-Type': 'application/json',
    'X-YouTube-Client-Name': String(client.id),
    'X-YouTube-Client-Version': client.version,
    'X-Goog-Api-Format-Version': '2',
    'User-Agent': client.ua,
  };
  if (visitorData) headers['X-Goog-Visitor-Id'] = visitorData;

  const response = await fetch(`${ORIGIN}/youtubei/v1/player?key=AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8&prettyPrint=false`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    credentials: 'include',
  });
  if (!response.ok) throw new Error(`InnerTube ${client.key}: HTTP ${response.status}`);
  const data = await response.json();
  if (data.videoDetails && data.videoDetails.videoId !== videoId) {
    throw new Error(`InnerTube ${client.key}: respuesta de otro vídeo`);
  }
  return data;
}

/**
 * Obtiene la respuesta del player probando clientes por orden hasta que
 * devuelva formatos con URL utilizable.
 */
export async function fetchPlayer(videoId, preferred = 'cookie') {
  const order = preferred === 'visionos'
    ? ['visionos', 'ios', 'android', 'web']
    : ['visionos', 'android', 'ios', 'web'];
  let last = null;
  for (const key of order) {
    const client = CLIENTS.find((c) => c.key === key);
    if (!client) continue;
    try {
      const data = await playerRequest(videoId, client);
      last = { data, client };
      if (data.playabilityStatus && data.playabilityStatus.status !== 'OK') {
        continue;
      }
      const hasFormats = (data.streamingData?.formats?.length || 0) + (data.streamingData?.adaptiveFormats?.length || 0) > 0;
      if (hasFormats) return { ...last, clientKey: client.key };
    } catch (error) {
      last = { error: error.message };
    }
  }
  const status = last?.data?.playabilityStatus;
  if (status && status.status !== 'OK') {
    const reason = status.reason || status.status;
    throw new Error(`YouTube no permite este vídeo: ${reason}`);
  }
  throw new Error(last?.error || 'No se pudo obtener la información del vídeo');
}

/* ------------------------------------------------------------------ */
/* Análisis de formatos                                               */
/* ------------------------------------------------------------------ */

function parseBitrate(value) {
  const n = Number(value) || 0;
  return n > 100000 ? Math.round(n / 1000) : n;
}

/** Convierte un formato del player en una forma manejable. */
export function normalizeFormat(raw, client) {
  if (!raw) return null;
  const itag = Number(raw.itag);
  const known = ITAGS[itag] || {};
  const mime = String(raw.mimeType || '');
  const container = /webm/.test(mime) ? 'webm' : 'mp4';
  const isAudio = /^audio\//.test(mime);
  const isVideo = /^video\//.test(mime);
  const height = Number(raw.height) || known.height || 0;
  const kind = isAudio ? 'audio' : isVideo ? (raw.audioQuality || raw.audioSampleRate ? 'video' : 'video') : known.kind || 'muxed';
  const hasAudio = isAudio ? false : Boolean(raw.audioQuality) || known.kind === 'muxed';
  return {
    itag,
    kind: isAudio ? 'audio' : hasAudio ? 'muxed' : 'video',
    container,
    mimeType: mime,
    width: Number(raw.width) || 0,
    height,
    fps: Number(raw.fps) || 0,
    label: isAudio ? (known.label || 'Audio') : height ? `${height}p${raw.fps > 30 ? Math.round(raw.fps) : ''}` : known.label || 'Vídeo',
    videoCodec: (raw.mimeType || known.videoCodec || '').replace(/.*codecs="?([^",]+).*/, '$1') || null,
    audioCodec: known.audioCodec || null,
    bitrateKbps: parseBitrate(raw.bitrate),
    size: Number(raw.contentLength) || Number(raw.size) || 0,
    qualityLabel: raw.qualityLabel || '',
    clientKey: client?.key || 'web',
  };
}

/** Extrae y normaliza los formatos de una respuesta del player. */
export function extractFormats(playerData, client) {
  const formats = [];
  const all = [
    ...(playerData.streamingData?.formats || []),
    ...(playerData.streamingData?.adaptiveFormats || []),
  ];
  for (const raw of all) {
    const format = normalizeFormat(raw, client);
    if (format) {
      format.raw = raw;
      formats.push(format);
    }
  }
  return formats;
}

/** Metadatos del vídeo listos para la interfaz. */
export function extractMetadata(playerData) {
  const details = playerData.videoDetails || {};
  const thumbs = details.thumbnail?.thumbnails || [];
  const micro = playerData.microformat?.playerMicroformatRenderer;
  return {
    id: details.videoId,
    title: details.title,
    author: details.author,
    channelId: details.channelId,
    duration: Number(details.lengthSeconds) || 0,
    views: Number(details.viewCount) || 0,
    published: micro?.publishDate || micro?.uploadDate || null,
    thumbnail: thumbs.length ? thumbs[thumbs.length - 1].url : micro?.thumbnail?.thumbnails?.slice(-1)[0]?.url || null,
    isLive: Boolean(details.isLiveContent || playerData.streamingData?.liveStreamability),
  };
}

/**
 * Agrupa los formatos por altura de vídeo. Cada grupo indica qué itag de vídeo
 * y de audio habría que descargar (o el "muxed" que ya trae ambos).
 */
export function groupFormats(formats) {
  const muxed = formats.filter((f) => f.kind === 'muxed');
  const videos = formats.filter((f) => f.kind === 'video');
  const audios = formats.filter((f) => f.kind === 'audio');

  const heights = new Set([
    ...videos.map((f) => f.height),
    ...muxed.map((f) => f.height),
  ].filter(Boolean));

  const pickAudio = (container) => {
    const same = audios.filter((f) => f.container === container);
    const pool = same.length ? same : audios;
    return pool.sort((a, b) => (b.bitrateKbps || 0) - (a.bitrateKbps || 0))[0] || null;
  };

  const groups = [...heights]
    .sort((a, b) => b - a)
    .map((height) => {
      const video = videos
        .filter((f) => f.height === height)
        .sort((a, b) => (b.fps - a.fps) || ((a.container === 'mp4' ? -1 : 1) - (b.container === 'mp4' ? -1 : 1)))[0] || null;
      const muxedAtHeight = muxed
        .filter((f) => f.height === height)
        .sort((a, b) => (b.bitrateKbps || 0) - (a.bitrateKbps || 0))[0] || null;
      const container = video?.container || muxedAtHeight?.container || 'mp4';
      const audio = video ? pickAudio(container) : null;
      const size = (video?.size || 0) + (audio?.size || 0);
      return {
        height,
        label: video?.label || muxedAtHeight?.label || `${height}p`,
        fps: video?.fps || 0,
        videoItag: video?.itag || null,
        audioItag: audio?.itag || null,
        muxedItag: muxedAtHeight?.itag || null,
        container,
        videoCodec: video?.videoCodec || null,
        audioCodec: audio?.audioCodec || null,
        size: muxedAtHeight && !video ? muxedAtHeight.size : size,
        needsMux: Boolean(video && audio && !muxedAtHeight),
        available: Boolean(video) || Boolean(muxedAtHeight),
      };
    })
    .filter((group) => group.available);

  const best = groups[0] || null;
  return { groups, muxed, videos, audios, best };
}

/**
 * Elige el grupo según la preferencia. Prioridad: la altura pedida; si no
 * existe, la inmediatamente inferior; si no hay ninguna por debajo, la más
 * baja por encima (nunca la máxima por sorpresa).
 */
export function selectFormat(groups, settings) {
  const { groups: list, best } = groups;
  if (!list.length) return null;
  if (settings.best && best) return best;
  const wanted = Number(settings.format) || 360;
  const exact = list.find((g) => g.height === wanted);
  if (exact) return exact;
  const lower = list.filter((g) => g.height < wanted).sort((a, b) => b.height - a.height)[0];
  if (lower) return lower;
  const higher = list.filter((g) => g.height > wanted).sort((a, b) => a.height - b.height)[0];
  return higher || best || list[0];
}

/* ------------------------------------------------------------------ */
/* Descarga                                                           */
/* ------------------------------------------------------------------ */

/**
 * Descarga una URL con rangos acotados. `onChunk(bytes, received, total)`
 * recibe cada trozo. Devuelve un Blob con el contenido (los vídeos grandes se
 * manejan desde el offscreen con FileSystemWritableFileStream, ver
 * `downloadToWritable`).
 */
export const CHUNK_SIZE = 8 * 1024 * 1024;

/** Sondea el tamaño total con una petición Range de 1 MiB. */
export async function probeSize(url, headers = {}, signal) {
  const response = await fetch(url, {
    headers: { ...headers, Range: 'bytes=0-1048575' },
    signal,
  });
  if (response.status !== 206 && response.status !== 200) {
    throw new Error(`HTTP ${response.status} al sondear el archivo`);
  }
  const contentRange = response.headers.get('content-range');
  let total = 0;
  if (contentRange) {
    const match = /\/(\d+)\s*$/.exec(contentRange);
    if (match) total = Number(match[1]);
  }
  if (!total) total = Number(response.headers.get('content-length')) || 0;
  // Do not buffer the probe: servers ignoring Range may return the whole file.
  await response.body?.cancel().catch(() => {});
  if (!total) throw new Error('El servidor no indicó el tamaño del archivo');
  return total;
}

/**
 * Descarga por rangos y escribe en el destino. `open(rangeStart, rangeEnd)`
 * devuelve un objeto con `write(Uint8Array)` y `close()`; así sirve tanto para
 * un Blob en memoria como para un archivo del OPFS.
 */
export async function downloadInChunks(url, { headers = {}, total = 0, onChunk, signal, open, chunkSize = CHUNK_SIZE }) {
  let size = total;
  let received = 0;
  let start = 0;
  const sink = await open();
  try {
    while (start < size) {
      const end = Math.min(start + chunkSize, size) - 1;
      let buffer;
      let lastError;
      // Network hiccups and transient 5xx/429 errors are common on large files.
      // Retry the same byte range, but never accept a server that ignored Range.
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          const response = await fetch(url, {
            headers: { ...headers, Range: `bytes=${start}-${end}` },
            signal,
          });
          if (response.status !== 206) {
            await response.body?.cancel().catch(() => {});
            throw new Error(`HTTP ${response.status}: el servidor no respetó el rango ${start}-${end}`);
          }
          const contentRange = response.headers.get('content-range');
          const match = contentRange && /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRange);
          if (match && (Number(match[1]) !== start || Number(match[2]) !== end || (size && match[3] !== '*' && Number(match[3]) !== size))) {
            await response.body?.cancel().catch(() => {});
            throw new Error(`Rango inesperado recibido para ${start}-${end}`);
          }
          buffer = new Uint8Array(await response.arrayBuffer());
          const expectedLength = end - start + 1;
          if (buffer.byteLength !== expectedLength) throw new Error(`Trozo incompleto (${buffer.byteLength}/${expectedLength} bytes)`);
          if (!size && match && match[3] !== '*') size = Number(match[3]);
          break;
        } catch (error) {
          if (signal?.aborted) throw error;
          lastError = error;
          if (attempt === 3) throw error;
          await new Promise((resolve) => setTimeout(resolve, 300 * (2 ** attempt)));
        }
      }
      if (!buffer) throw lastError || new Error('No se pudo descargar el trozo');
      await sink.write(buffer);
      received += buffer.byteLength;
      start = end + 1;
      if (onChunk) onChunk(buffer.byteLength, received, size);
      if (buffer.byteLength === 0) break;
    }
  } finally {
    await sink.close();
  }
  return received;
}

/* ------------------------------------------------------------------ */
/* Unión (mux) sin recodificar                                        */
/* ------------------------------------------------------------------ */

/** Descarga una URL a un Blob con progreso. */
export async function fetchToBlob(url, { headers, onChunk, signal } = {}) {
  const parts = [];
  const total = await probeSize(url, headers, signal);
  await downloadInChunks(url, {
    headers,
    total,
    signal,
    chunkSize: Math.min(CHUNK_SIZE, 4 * 1024 * 1024),
    onChunk,
    open: async () => ({
      write: async (bytes) => {
        parts.push(bytes);
      },
      close: async () => {},
    }),
  });
  return new Blob(parts, { type: 'application/octet-stream' });
}

/**
 * Copia los paquetes de una pista sin recodificar: se lee con
 * EncodedPacketSink y se añaden al Output tal cual, con el decoderConfig de la
 * primera muestra (patrón verificado con mediabunny 1.66).
 */
async function copyTrack(track, source, onPacket) {
  const sink = new EncodedPacketSink(track);
  const decoderConfig = await track.getDecoderConfig();
  let packet = await sink.getFirstPacket();
  let first = true;
  while (packet) {
    await source.add(packet, first ? { decoderConfig } : undefined);
    first = false;
    if (onPacket) onPacket(packet);
    packet = await sink.getNextPacket(packet);
  }
}

/**
 * Une una pista de vídeo y una de audio (descargadas por separado) en un MP4
 * sin recodificar. Devuelve un Blob listo para guardar.
 */
export async function muxTracks({ videoBlob, audioBlob, onProgress, signal }) {
  const videoInput = new Input({ source: new BlobSource(videoBlob), formats: ALL_FORMATS });
  const audioInput = new Input({ source: new BlobSource(audioBlob), formats: ALL_FORMATS });
  const videoTrack = await videoInput.getPrimaryVideoTrack();
  const audioTrack = await audioInput.getPrimaryAudioTrack();
  if (!videoTrack) throw new Error('La pista de vídeo no se pudo leer');
  if (!audioTrack) throw new Error('La pista de audio no se pudo leer');

  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
  const videoSource = new EncodedVideoPacketSource(await videoTrack.getCodec());
  const audioSource = new EncodedAudioPacketSource(await audioTrack.getCodec());
  const frameRate = await videoTrack.computePacketStats(60).then((stats) => stats?.averagePacketRate || 0).catch(() => 0);
  output.addVideoTrack(videoSource, frameRate ? { frameRate } : undefined);
  output.addAudioTrack(audioSource);
  await output.start();

  const videoDuration = (await videoTrack.computeDuration()) || 1;
  const audioDuration = (await audioTrack.computeDuration()) || 1;
  const totalDuration = Math.max(videoDuration, audioDuration) || 1;

  if (signal?.aborted) throw new DOMException('Cancelado', 'AbortError');

  await copyTrack(videoTrack, videoSource, (packet) => {
    if (onProgress) onProgress(Math.min(1, (packet.timestamp || 0) / totalDuration) * 0.85);
  });
  if (signal?.aborted) throw new DOMException('Cancelado', 'AbortError');
  await copyTrack(audioTrack, audioSource, (packet) => {
    if (onProgress) onProgress(0.85 + Math.min(1, (packet.timestamp || 0) / totalDuration) * 0.15);
  });

  await output.finalize();
  const buffer = output.target.buffer;
  return new Blob([buffer], { type: 'video/mp4' });
}

/* ------------------------------------------------------------------ */
/* Firma y n                                                          */
/* ------------------------------------------------------------------ */

/** Devuelve las pistas de operaciones clásicas si el player las usa. */
export function classicTable(playerCode) {
  const found = findClassicSigFunction(playerCode);
  return found ? found.ops : null;
}

/**
 * Aplica al formato la URL cifrada (`signatureCipher`) y el `n`, usando el
 * solver del sandbox. Devuelve la URL lista para descargar.
 */
export async function resolveFormatUrl(format, { solve, headers = {} } = {}) {
  const raw = format.raw || {};
  let url = raw.url || null;

  if (!url && raw.signatureCipher) {
    const params = new URLSearchParams(raw.signatureCipher);
    const s = params.get('s');
    const sp = params.get('sp') || 'sig';
    const base = params.get('url');
    if (!s || !base) throw new Error('signatureCipher incompleto');
    const result = await solve({ n: null, sp, s });
    if (!result || !result.sig) throw new Error('No se pudo descifrar la firma');
    const next = new URL(base);
    next.searchParams.set(sp, result.sig);
    url = next.toString();
  }
  if (!url) throw new Error('El formato no tiene URL');

  const parsed = new URL(url);
  if (parsed.searchParams.get('n')) {
    const n = parsed.searchParams.get('n');
    const result = await solve({ n, sp: null, s: null });
    if (result?.n) parsed.searchParams.set('n', result.n);
  }
  return parsed.toString();
}

/** Cabeceras que conviene enviar a googlevideo. */
export function downloadHeaders(format, clientUa) {
  return {
    'User-Agent': clientUa || CLIENTS[0].ua,
    Accept: '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    Referer: 'https://www.youtube.com/',
    Origin: 'https://www.youtube.com',
    'X-Client-Data': '',
    ...(format?.clientKey === 'visionos' ? { 'X-YouTube-Client-Name': '101', 'X-YouTube-Client-Version': '1.02' } : {}),
  };
}

