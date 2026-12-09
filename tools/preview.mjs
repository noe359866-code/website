#!/usr/bin/env node
/**
 * Servidor de previsualización para revisar el popup y la página de opciones en
 * un navegador normal (sin instalar la extensión).
 *
 *   node tools/preview.mjs [puerto]
 *
 * Sirve `dist/` y añade un shim de `chrome.*` con datos de ejemplo para que la
 * interfaz arranque igual que dentro de Chrome. No es la extensión real: los
 * botones de descarga no llegan a YouTube.
 */
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist');
const preloadPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'preview-preload.js');
const port = Number(process.argv[2] || process.env.PORT || 4173);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.mp4': 'video/mp4',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${port}`);
  let pathname = decodeURIComponent(url.pathname);

  if (pathname === '/') {
    res.writeHead(302, { location: '/popup/popup.html' });
    res.end();
    return;
  }
  if (pathname === '/__preview-shim.js') {
    const shim = await readFile(preloadPath).catch(() => '');
    res.writeHead(200, { 'content-type': MIME['.js'], 'cache-control': 'no-store' });
    res.end(shim);
    return;
  }
  if (pathname === '/popup/popup.html' || pathname === '/options/options.html') {
    // inyecta el shim antes del script de la página
    const file = path.join(root, pathname);
    let html = await readFile(file, 'utf8').catch(() => null);
    if (html === null) {
      res.writeHead(404).end('no encontrado');
      return;
    }
    html = html.replace('<script type="module"', '<script src="/__preview-shim.js"></script>\n    <script type="module"');
    res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-store' });
    res.end(html);
    return;
  }

  if (pathname.endsWith('/')) pathname += 'index.html';
  const file = path.join(root, pathname);
  if (!file.startsWith(root)) {
    res.writeHead(403).end('prohibido');
    return;
  }
  const data = await readFile(file).catch(() => null);
  if (!data) {
    res.writeHead(404).end('no encontrado');
    return;
  }
  res.writeHead(200, {
    'content-type': MIME[path.extname(file)] || 'application/octet-stream',
    'cache-control': 'no-store',
  });
  res.end(data);
});

server.listen(port, '0.0.0.0', () => {
  console.log(`[preview] http://localhost:${port}/popup/popup.html`);
  console.log(`[preview] http://localhost:${port}/options/options.html`);
});
