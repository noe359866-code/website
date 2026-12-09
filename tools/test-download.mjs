#!/usr/bin/env node
import assert from 'node:assert/strict';
import { downloadInChunks } from '../src/extension/shared/innertube.js';

const originalFetch = globalThis.fetch;
try {
  const saved = [];
  globalThis.fetch = async (_url, { headers }) => {
    const [, first, last] = /bytes=(\d+)-(\d+)/.exec(headers.Range);
    const start = Number(first);
    const end = Number(last);
    const bytes = Uint8Array.from({ length: end - start + 1 }, (_, i) => start + i);
    return new Response(bytes, {
      status: 206,
      headers: { 'content-range': `bytes ${start}-${end}/10` },
    });
  };
  const received = await downloadInChunks('https://example.invalid/video', {
    total: 10,
    chunkSize: 4,
    open: async () => ({ write: async (bytes) => saved.push(...bytes), close: async () => {} }),
  });
  assert.equal(received, 10);
  assert.deepEqual(saved, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  console.log('✔ rangos parciales guardados exactamente una vez');

  globalThis.fetch = async () => new Response(new Uint8Array(10), { status: 200 });
  await assert.rejects(
    downloadInChunks('https://example.invalid/no-range', {
      total: 10,
      chunkSize: 4,
      open: async () => ({ write: async () => {}, close: async () => {} }),
    }),
    /no respetó el rango/,
  );
  console.log('✔ rechaza respuestas que ignoran Range');
} finally {
  globalThis.fetch = originalFetch;
}
