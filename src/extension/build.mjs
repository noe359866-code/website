#!/usr/bin/env node
/**
 * Compila la extensión a `dist/` listo para cargar en Chrome/Edge:
 *
 *   1. SCSS → CSS  (sass, con los tokens de src/lib/styles).
 *   2. Solver  → bundle IIFE (esbuild) inyectado en sandbox/solver.html.
 *   3. Copia HTML, JS ESM, fuentes, iconos, mediabunny y sample-video.
 *   4. Escribe manifest.json con la versión de package.json.
 *   5. Genera yt-saver-extension.zip.
 *
 * `--check` valida el build sin escribir el ZIP.
 * `--watch` recompila al cambiar archivos de src/.
 */
import { build as esbuild } from 'esbuild';
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as sass from 'sass';

const run = promisify(execFile);
const rootDir = path.dirname(fileURLToPath(import.meta.url));
const projectDir = path.resolve(rootDir, '../..');
const srcDir = path.join(rootDir);
const distDir = path.join(projectDir, 'dist');
const zipPath = path.join(projectDir, 'yt-saver-extension.zip');

const args = new Set(process.argv.slice(2));
const checkOnly = args.has('--check');

/* ------------------------------------------------------------------ */
/* Helpers                                                            */
/* ------------------------------------------------------------------ */

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full)));
    else out.push(full);
  }
  return out;
}

async function ensureDir(dir) {
  await mkdir(dir, { recursive: true });
}

async function copyFile(from, to) {
  await ensureDir(path.dirname(to));
  await cp(from, to);
}

async function compileScss(entry, outFile) {
  const result = await sass.compileAsync(entry, {
    style: 'compressed',
    loadPaths: [path.join(projectDir, 'node_modules')],
    silenceDeprecations: ['import'],
  });
  await ensureDir(path.dirname(outFile));
  await writeFile(outFile, result.css);
  return result.css.length;
}

/* ------------------------------------------------------------------ */
/* Manifest                                                           */
/* ------------------------------------------------------------------ */

async function readVersion() {
  const pkg = JSON.parse(await readFile(path.join(projectDir, 'package.json'), 'utf8'));
  return pkg.version || '1.0.0';
}

async function writeManifest(version) {
  const manifest = {
    manifest_version: 3,
    name: 'yt-saver · descargador de YouTube',
    short_name: 'yt-saver',
    description: 'Descarga vídeos de YouTube directamente desde el navegador, con unión de vídeo y audio sin recodificar.',
    version,
    minimum_chrome_version: '116',
    icons: {
      16: 'images/icons/icon-16.png',
      32: 'images/icons/icon-32.png',
      48: 'images/icons/icon-48.png',
      128: 'images/icons/icon-128.png',
    },
    action: {
      default_title: 'yt-saver',
      default_popup: 'popup/popup.html',
      default_icon: {
        16: 'images/icons/icon-16.png',
        32: 'images/icons/icon-32.png',
      },
    },
    options_ui: {
      page: 'options/options.html',
      open_in_tab: true,
    },
    background: {
      service_worker: 'background/service-worker.js',
      type: 'module',
    },
    permissions: ['downloads', 'offscreen', 'storage', 'contextMenus', 'tabs'],
    host_permissions: [
      'https://www.youtube.com/*',
      'https://*.googlevideo.com/*',
      'https://*.ytimg.com/*',
    ],
    sandbox: {
      pages: ['sandbox/solver.html'],
    },
    // Solo la página del solver necesita `eval`: es el contexto aislado donde
    // se ejecuta el reproductor. El resto de la extensión mantiene la CSP
    // por defecto de MV3.
    content_security_policy: {
      sandbox: "sandbox allow-scripts; script-src 'self' 'unsafe-eval'; child-src 'self';",
    },
    web_accessible_resources: [
      {
        resources: ['images/icons/*.png', 'sample/sample-video.mp4'],
        matches: ['https://www.youtube.com/*'],
      },
    ],
  };
  await writeFile(path.join(distDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/* ------------------------------------------------------------------ */
/* Sandbox                                                            */
/* ------------------------------------------------------------------ */

async function buildAudioEncoder() {
  await ensureDir(path.join(distDir, 'offscreen'));
  const result = await esbuild({
    entryPoints: [path.join(srcDir, 'offscreen/mp3.js')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'chrome116',
    outfile: path.join(distDir, 'offscreen/mp3.js'),
    minify: true,
    legalComments: 'inline',
    logLevel: 'silent',
  });
  return result;
}

async function buildSolver() {
  const result = await esbuild({
    entryPoints: [path.join(srcDir, 'sandbox/solver.js')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome110',
    write: false,
    minify: true,
    sourcemap: false,
    legalComments: 'none',
    logLevel: 'silent',
  });
  const code = result.outputFiles[0].text;
  const sandboxDir = path.join(distDir, 'sandbox');
  await ensureDir(sandboxDir);
  await writeFile(path.join(sandboxDir, 'solver.js'), code);
  const html = await readFile(path.join(srcDir, 'sandbox/solver.html'), 'utf8');
  if (!html.includes('<!-- BUILD:SOLVER -->')) throw new Error('solver.html no tiene el marcador BUILD:SOLVER');
  await writeFile(path.join(sandboxDir, 'solver.html'), html);
  return { size: code.length };
}

/* ------------------------------------------------------------------ */
/* Copia de recursos                                                  */
/* ------------------------------------------------------------------ */

async function copyAssets() {
  const jobs = [
    ['popup/popup.html', 'popup/popup.html'],
    ['popup/popup.js', 'popup/popup.js'],
    ['options/options.html', 'options/options.html'],
    ['options/options.js', 'options/options.js'],
    ['offscreen/offscreen.html', 'offscreen/offscreen.html'],
    ['offscreen/jobs.js', 'offscreen/jobs.js'],
    ['background/service-worker.js', 'background/service-worker.js'],
    ['shared/protocol.js', 'shared/protocol.js'],
    ['shared/innertube.js', 'shared/innertube.js'],
    ['shared/decipher.js', 'shared/decipher.js'],
    ['shared/tokenizer.js', 'shared/tokenizer.js'],
    ['shared/chalkboard.js', 'shared/chalkboard.js'],
    ['shared/player.js', 'shared/player.js'],
    ['vendor/mediabunny.js', 'vendor/mediabunny.js'],
    ['../../node_modules/lamejs/LICENSE', 'licenses/lamejs-LICENSE.txt'],
    ['../../src/lib/assets/sample-video.mp4', 'sample/sample-video.mp4'],
  ];
  for (const [from, to] of jobs) {
    await copyFile(path.join(srcDir, from), path.join(distDir, to));
  }
  // iconos y fuentes
  const iconsDir = path.join(projectDir, 'src/lib/images/icons');
  for (const file of await readdir(iconsDir)) {
    await copyFile(path.join(iconsDir, file), path.join(distDir, 'images/icons', file));
  }
  const fontsDir = path.join(projectDir, 'src/lib/assets/fonts');
  for (const file of await readdir(fontsDir)) {
    await copyFile(path.join(fontsDir, file), path.join(distDir, 'assets/fonts', file));
  }
}

/* ------------------------------------------------------------------ */
/* ZIP                                                                */
/* ------------------------------------------------------------------ */

async function makeZip() {
  // `zip` está disponible en Linux/macOS; en Windows se omite con un aviso.
  try {
    await rm(zipPath, { force: true });
    await run('zip', ['-r', '-q', '-9', '../' + path.basename(zipPath), '.'], { cwd: distDir });
    const info = await stat(zipPath);
    return info.size;
  } catch (error) {
    console.warn('[build] no se pudo crear el ZIP:', error.message);
    return 0;
  }
}

/* ------------------------------------------------------------------ */
/* Main                                                               */
/* ------------------------------------------------------------------ */

async function buildAll() {
  const started = Date.now();
  await rm(distDir, { recursive: true, force: true });
  await ensureDir(distDir);

  await compileScss(path.join(projectDir, 'src/lib/styles/app.scss'), path.join(distDir, 'styles/app.css'));
  await compileScss(path.join(srcDir, 'popup/popup.scss'), path.join(distDir, 'styles/popup.css'));
  await compileScss(path.join(srcDir, 'options/options.scss'), path.join(distDir, 'styles/options.css'));
  await compileScss(path.join(srcDir, 'styles/offscreen.scss'), path.join(distDir, 'styles/offscreen.css'));

  const solver = await buildSolver();
  await buildAudioEncoder();
  await copyAssets();
  const manifest = await writeManifest(await readVersion());

  // Mapa de archivos para la página de opciones (tamaños en el pie).
  const files = await walk(distDir);
  const total = (
    await Promise.all(files.map(async (file) => (await stat(file)).size))
  ).reduce((a, b) => a + b, 0);

  let zipSize = 0;
  if (!checkOnly) zipSize = await makeZip();
  else console.log('[build] --check: no se genera el ZIP');

  const ms = Date.now() - started;
  console.log(`[build] ${path.relative(projectDir, distDir)}/ (${files.length} archivos, ${(total / 1024).toFixed(0)} KB) en ${ms} ms`);
  console.log(`[build] solver ${(solver.size / 1024).toFixed(1)} KB · manifest MV3 ${manifest.version}`);
  if (zipSize) console.log(`[build] ${path.basename(zipPath)} (${(zipSize / 1024 / 1024).toFixed(2)} MB)`);
  return { files, total };
}

if (args.has('--watch')) {
  let running = false;
  let pending = false;
  const rebuild = async () => {
    if (running) {
      pending = true;
      return;
    }
    running = true;
    try {
      await buildAll();
    } catch (error) {
      console.error('[build]', error.message);
    }
    running = false;
    if (pending) {
      pending = false;
      await rebuild();
    }
  };
  const { watch } = await import('node:fs');
  await rebuild();
  let timer = null;
  watch(srcDir, { recursive: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(rebuild, 120);
  });
  watch(path.join(projectDir, 'src/lib'), { recursive: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(rebuild, 120);
  });
} else {
  buildAll().catch((error) => {
    console.error('[build] error:', error.message);
    process.exitCode = 1;
  });
}
