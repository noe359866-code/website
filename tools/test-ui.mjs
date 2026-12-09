#!/usr/bin/env node
/**
 * Comprobación de la interfaz sin navegador: carga `dist/popup` y
 * `dist/options` en jsdom con el shim de `chrome.*` y verifica que el DOM se
 * rellena (título del vídeo, calidades, historial y ajustes).
 *
 *   npm run build && node tools/test-ui.mjs
 *
 * jsdom no está en las dependencias para no engordar el proyecto; si falta,
 * el script lo indica y termina con código 0 (no bloquea el build).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, '../dist');

let JSDOM;
try {
  ({ JSDOM } = await import('jsdom'));
} catch {
  console.log('[ui] jsdom no está instalado (npm i -D jsdom); se omite la comprobación');
  process.exit(0);
}

if (!fs.existsSync(path.join(dist, 'popup/popup.html'))) {
  console.error('[ui] falta dist/: ejecuta `npm run build` antes');
  process.exit(1);
}

const preload = fs.readFileSync(path.join(here, 'preview-preload.js'), 'utf8');
const shim = preload.slice(preload.indexOf('(() => {'));

function load(page) {
  const html = fs.readFileSync(path.join(dist, page), 'utf8');
  const dom = new JSDOM(html.replace('<script type="module"', `<script>${shim}</script><script type="module"`), {
    runScripts: 'dangerously',
    url: `chrome-extension://test/${page}`,
    pretendToBeVisual: true,
  });
  const chain = ['shared/protocol.js', 'shared/chalkboard.js', page.replace('.html', '.js')]
    .map((name) => fs.readFileSync(path.join(dist, name), 'utf8').replace(/^import[\s\S]*?;/gm, '').replace(/^export /gm, ''));
  dom.window.eval(chain.join('\n'));
  return dom;
}

const results = [];
const check = (name, passed, detail = '') => results.push({ name, passed, detail });

const popup = load('popup/popup.html');
await new Promise((resolve) => setTimeout(resolve, 150));
const popupDoc = popup.window.document;
check('popup: título del vídeo', popupDoc.getElementById('video-title').textContent.includes('Cómo se descarga'));
check('popup: calidades del vídeo', popupDoc.querySelectorAll('#quality option').length === 5);
check('popup: calidad elegida', popupDoc.getElementById('quality').value === '1080');
check('popup: historial', popupDoc.querySelectorAll('.job').length === 2);
check('popup: estado', popupDoc.getElementById('status-line').textContent.includes('calidades'));
popup.window.close();

const options = load('options/options.html');
await new Promise((resolve) => setTimeout(resolve, 150));
const optionsDoc = options.window.document;
check('opciones: calidad', optionsDoc.getElementById('format').value === '1080');
check('opciones: carpeta', optionsDoc.getElementById('folder').value === 'YouTube');
check('opciones: historial', optionsDoc.querySelectorAll('.log__item').length === 2);
options.window.close();

let failed = 0;
for (const result of results) {
  console.log(`${result.passed ? '✔' : '✘'} ${result.name}`);
  if (!result.passed) failed += 1;
}
console.log(`[ui] ${results.length - failed}/${results.length} comprobaciones`);
process.exit(failed ? 1 : 0);
