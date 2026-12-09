#!/usr/bin/env node
/**
 * Prueba de extremo a extremo del solver con un `base.js` REAL.
 *
 *   node tools/test-solver.mjs [ruta/al/base.js]
 *
 * Sin argumento usa la muestra incluida en `tools/fixtures/` (reproductor de
 * 2022, 1,9 MB). El script:
 *
 *   1. Construye el bundle con esbuild (como el build real).
 *   2. Monta un DOM mínimo en un vm de Node y carga el bundle.
 *   3. Envía una tarea de firma + n y comprueba el resultado esperado
 *      (`n=ye`, `sig=654warGS`) y que la ruta no use la tabla clásica.
 */
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectDir = path.resolve(here, '..');
const fixture = process.argv[2] || path.join(here, 'fixtures/base-2022.js');

if (!fs.existsSync(fixture)) {
  console.error(`[test] no existe el reproductor de prueba: ${fixture}`);
  process.exit(1);
}

const bundle = await build({
  entryPoints: [path.join(projectDir, 'src/extension/sandbox/solver.js')],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'chrome110',
  write: false,
  minify: false,
  logLevel: 'silent',
});

const player = fs.readFileSync(fixture, 'utf8');
const messages = [];
const context = { console };
vm.createContext(context);
vm.runInContext(
  `
  this.window = this;
  this.self = this;
  globalThis.__messages = [];
  this.parent = { postMessage: (message) => __messages.push(message) };
  this.addEventListener = (type, fn) => { if (type === 'message') globalThis.__listener = fn; };
  this.document = {
    createElement: () => ({
      style: {}, setAttribute() {}, appendChild() {}, addEventListener() {},
      getContext: () => null, canPlayType: () => 'maybe',
    }),
    documentElement: { style: {} },
    addEventListener() {}, removeEventListener() {},
    querySelector: () => null,
    location: { href: 'https://www.youtube.com/', hostname: 'www.youtube.com' },
  };
  this.location = { href: 'https://www.youtube.com/', hostname: 'www.youtube.com', protocol: 'https:' };
  this.navigator = { userAgent: 'Mozilla/5.0 (Macintosh) Chrome/126.0.0.0 Safari/537.36', languages: ['en-US'] };
  this.performance = { now: () => Date.now() };
  this.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  this.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {} });
  this.history = { pushState() {}, replaceState() {} };
  this.screen = { width: 1280, height: 720 };
`,
  context,
);
Object.assign(context, {
  URL,
  URLSearchParams,
  TextDecoder,
  TextEncoder,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  queueMicrotask,
  Date,
  JSON,
  Math,
  Map,
  Set,
  WeakMap,
  WeakSet,
  Promise,
  Symbol,
  Proxy,
  Reflect,
  ArrayBuffer,
  DataView,
  Uint8Array,
});

vm.runInContext(bundle.outputFiles[0].text, context);
const ready = vm.runInContext('JSON.stringify(__messages[0])', context);
if (!JSON.parse(ready).kind?.includes('ready')) {
  console.error('[test] el solver no anunció ready:', ready);
  process.exit(1);
}

const started = Date.now();
const request = {
  channel: 'yt-saver-sandbox',
  kind: 'solve',
  requestId: 'test-1',
  playerCode: player,
  tasks: [
    // Camino principal: candidato con `alr` (firma + n).
    { id: 1, n: 'Nraw123', sp: 'sig', s: 'SIGraw456' },
    // Solo `n` (como el que lleva cualquier URL de googlevideo).
    { id: 2, n: 'abc123' },
    // Descubrimiento dinámico: sin nombres de candidatos, el constructor URL
    // del namespace resuelve `n` por sí solo.
    { id: 3, n: 'Nraw123', sp: null, s: null, candidates: [] },
  ],
};
vm.runInContext(`__listener(${JSON.stringify({ data: request })})`, context);
const ms = Date.now() - started;

const result = JSON.parse(vm.runInContext('JSON.stringify(__messages[__messages.length - 1])', context));
const [signed, throttled, dynamic] = result.results || [];
const checks = [
  ['ready', true],
  ['resultado ok', result.ok === true],
  ['n descifrado', signed?.n === 'ye'],
  ['firma descifrada', signed?.sig === '654warGS'],
  ['vía candidato (no tabla)', typeof signed?.via === 'string' && signed.via !== 'table'],
  ['segundo n descifrado', throttled?.ok === true && typeof throttled.n === 'string'],
  ['descubrimiento dinámico (n sin candidatos)', dynamic?.ok === true && dynamic.n === 'ye' && String(dynamic.via).startsWith('url:')],
];

let failed = 0;
for (const [name, passed] of checks) {
  console.log(`${passed ? '✔' : '✘'} ${name}`);
  if (!passed) failed += 1;
}
console.log(`[test] ${ms} ms · ${fixture}`);
process.exit(failed ? 1 : 0);
