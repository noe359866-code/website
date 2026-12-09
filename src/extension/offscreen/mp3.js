import { Mp3Encoder } from 'lamejs';

/**
 * Decodifica una pista de audio compatible con Web Audio y la vuelve a codificar
 * como MP3 a 192 kbps. El navegador procesa audio-only; no pasa por mediabunny.
 */
export async function encodeMp3(blob, { signal, onProgress } = {}) {
  if (signal?.aborted) throw new DOMException('Descarga cancelada', 'AbortError');
  const context = new AudioContext({ sampleRate: 44100 });
  try {
    const decoded = await context.decodeAudioData(await blob.arrayBuffer());
    if (signal?.aborted) throw new DOMException('Descarga cancelada', 'AbortError');
    const channels = Math.min(2, Math.max(1, decoded.numberOfChannels));
    const encoder = new Mp3Encoder(channels, decoded.sampleRate, 192);
    const left = decoded.getChannelData(0);
    const right = channels > 1 ? decoded.getChannelData(1) : left;
    const frameSize = 1152;
    const chunks = [];
    const pcmL = new Int16Array(frameSize);
    const pcmR = new Int16Array(frameSize);

    for (let offset = 0; offset < decoded.length; offset += frameSize) {
      if (signal?.aborted) throw new DOMException('Descarga cancelada', 'AbortError');
      const length = Math.min(frameSize, decoded.length - offset);
      for (let i = 0; i < length; i += 1) {
        const l = Math.max(-1, Math.min(1, left[offset + i]));
        const r = Math.max(-1, Math.min(1, right[offset + i]));
        pcmL[i] = l < 0 ? l * 32768 : l * 32767;
        pcmR[i] = r < 0 ? r * 32768 : r * 32767;
      }
      const encoded = channels > 1
        ? encoder.encodeBuffer(pcmL.subarray(0, length), pcmR.subarray(0, length))
        : encoder.encodeBuffer(pcmL.subarray(0, length));
      if (encoded.length) chunks.push(new Uint8Array(encoded));
      if (offset % (frameSize * 64) === 0) {
        onProgress?.(Math.min(0.99, (offset + length) / decoded.length));
        // Yield periodically so cancellation and UI updates remain responsive.
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
    const tail = encoder.flush();
    if (tail.length) chunks.push(new Uint8Array(tail));
    onProgress?.(1);
    return new Blob(chunks, { type: 'audio/mpeg' });
  } finally {
    await context.close().catch(() => {});
  }
}
