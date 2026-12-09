import { findBlockEnd } from './tokenizer.js';

/**
 * Análisis del reproductor `base.js` de YouTube.
 *
 * El reproductor actual resuelve la firma y el parámetro `n` internamente:
 * construye objetos con la misma interfaz que `URL` y descifra cuando se lee
 * `get("n")` / `get("sig")`. El reproductor antiguo hacía lo mismo mediante una
 * función global que asignaba `alr=yes` y transformaba la firma.
 *
 * Este módulo no ejecuta nada: localiza las funciones implicadas en el texto
 * del player y recorta las definiciones necesarias. La ejecución ocurre en el
 * iframe sandbox (src/extension/sandbox/solver.js), el único contexto que la
 * CSP de la extensión permite usar con `eval` / `new Function`.
 *
 * Todo se prueba con el reproductor real de YouTube (ver tools/test-solver.mjs).
 */

/* ------------------------------------------------------------------ */
/* Utilidades de nombre de archivo del player                          */
/* ------------------------------------------------------------------ */

export function playerIdFromUrl(url) {
  const match = /\/player\/([^/]+)\//.exec(String(url || ''));
  return match ? match[1] : null;
}

/* ------------------------------------------------------------------ */
/* IIFE / namespaces                                                  */
/* ------------------------------------------------------------------ */

function definesName(body, name) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[;\\n}])\\s*(?:var\\s+|let\\s+|const\\s+)?${esc}\\s*=\\s*(?:function|\\()|function\\s+${esc}\\s*\\(`).test(body);
}

/**
 * Devuelve la IIFE cuyo cuerpo contiene la definición de `name` y que se invoca
 * con un namespace global (`(function (g) {…})(_yt_player)`).
 */
export function findEnclosingIife(code, name) {
  const re = /\(\s*function\s*\(\s*([A-Za-z0-9_$]+)\s*\)\s*\{/g;
  let match;
  while ((match = re.exec(code))) {
    const braceStart = match.index + match[0].length - 1;
    const end = findBlockEnd(code, braceStart);
    if (end < 0) continue;
    const after = code.slice(end, end + 60);
    const call = /^\s*\)\s*\(\s*([A-Za-z0-9_$]+)\s*\)/.exec(after);
    if (!call || call[1] === match[1]) continue;
    const bodyStart = braceStart + 1;
    const bodyEnd = end - 1;
    if (!definesName(code.slice(bodyStart, bodyEnd), name)) continue;
    return { param: match[1], globalName: call[1], bodyStart, bodyEnd };
  }
  return null;
}

/** Todos los namespaces del tipo `(function (p) {…})(NOMBRE)`. */
export function findNamespaces(code) {
  const namespaces = new Map();
  const re = /\(\s*function\s*\(\s*([A-Za-z0-9_$]+)\s*\)\s*\{/g;
  let match;
  while ((match = re.exec(code))) {
    const braceStart = match.index + match[0].length - 1;
    const end = findBlockEnd(code, braceStart);
    if (end < 0) continue;
    const call = /^\s*\)\s*\(\s*([A-Za-z0-9_$]+)\s*\)/.exec(code.slice(end, end + 60));
    if (call && call[1] !== match[1]) namespaces.set(match[1], call[1]);
  }
  return namespaces;
}

/** Preludio para reconstruir el namespace que usa un fragmento. */
export function namespacePrelude(code, source) {
  const namespaces = findNamespaces(code);
  const used = new Set();
  for (const match of String(source).matchAll(/\b([A-Za-z0-9_$]+)\.[A-Za-z0-9_$]+/g)) {
    if (namespaces.has(match[1])) used.add(match[1]);
  }
  return [...used]
    .map((param) => `var ${param} = typeof ${param} !== 'undefined' ? ${param} : {};`)
    .join('\n');
}

/* ------------------------------------------------------------------ */
/* Localización de las funciones de firma                             */
/* ------------------------------------------------------------------ */

const ALR_RE = /set\(\s*["'`]alr["'`]\s*,\s*["'`]yes["'`]\s*\)/;

/** Candidatas a resolver `n`/firma (patrón de delegación a `URL`). */
export function findCandidateExpressions(code, limit = 6) {
  const expressions = [];
  const re = /(?:var\s+|let\s+|const\s+)?([A-Za-z0-9_$]+)\s*=\s*(function[\w\s]*?\([^)]*\)\s*\{)/g;
  let match;
  while ((match = re.exec(code))) {
    const valueStart = match.index + match[0].length - match[2].length;
    const braceStart = valueStart + match[2].length - 1;
    const end = findBlockEnd(code, braceStart);
    if (end < 0) continue;
    const source = code.slice(valueStart, end);
    if (source.length > 6000) continue;
    if (!ALR_RE.test(source)) continue;
    if (!/\bnew\s+[A-Za-z0-9_$.]+\s*\(/.test(source)) continue;
    expressions.push({
      name: match[1],
      source,
      score: (source.includes('decodeURIComponent') ? 2 : 0) + Math.min(source.length / 1000, 1),
    });
  }
  expressions.sort((a, b) => b.score - a.score);
  return expressions.slice(0, limit);
}

export function findNsigCandidates(code, limit = 4) {
  return findCandidateExpressions(code, limit).map(({ name, source }) => ({ name, source }));
}

/** Función `n` "suelta" (reproductores que no delegan). */
export function findDirectNFunction(code) {
  const re = /(?:^|[;\n}])\s*(?:var\s+)?([A-Za-z0-9_$]+)\s*=\s*function\s*\(\s*([A-Za-z0-9_$]+)\s*\)\s*\{/g;
  let match;
  while ((match = re.exec(code))) {
    const braceStart = match.index + match[0].length - 1;
    const end = findBlockEnd(code, braceStart);
    if (end < 0) continue;
    const source = code.slice(match.index, end);
    if (source.length > 8000) continue;
    if (!source.includes('_w8_')) continue;
    return { name: match[1], arg: match[2], source };
  }
  return null;
}

/** Función clásica de firma (split/join con operaciones). */
export function findClassicSigFunction(code) {
  const patterns = [
    /\b([A-Za-z0-9_$]+)&&\(\1=\1\[([A-Za-z0-9_$]+)\]\(decodeURIComponent\(\1\)\)/,
    /([A-Za-z0-9_$]+)\s*=\s*function\(\s*([A-Za-z0-9_$]+)\s*\)\s*\{\s*\2\s*=\s*\2\.split\(\s*""\s*\)/,
    /([A-Za-z0-9_$]+)\s*=\s*function\(\s*([A-Za-z0-9_$]+)\s*\)\s*\{\s*\2\s*=\s*\2\.split\(\s*['"]{2}\s*\)/,
  ];
  let name = null;
  for (const re of patterns) {
    const m = re.exec(code);
    if (m) {
      name = m[1];
      break;
    }
  }
  if (!name) return null;
  const definition = extractSigDefinition(code, name);
  if (!definition) return null;
  const ops = [];
  for (const call of definition.source.matchAll(/([A-Za-z0-9_$]+)\.([A-Za-z0-9_$]+)\(([^()]*)\)/g)) {
    const op = call[2];
    const args = (call[3] || '').split(',').map((v) => v.trim());
    if (op === 'reverse') ops.push({ name: 'reverse' });
    else if (op === 'splice' && args[0] === '0' && args.length >= 2) ops.push({ name: 'rotate', arg: Number(args[1]) });
    else if (op === 'splice' && /^\d+$/.test(args[0])) ops.push({ name: 'splice', arg: Number(args[0]) });
  }
  if (!ops.length) return null; // sin operaciones no es una firma clásica
  return { name, source: definition.source, ops };
}

/**
 * Recorta la definición de la función clásica de firma: `NAME=function(a){…}`.
 * Se busca el primer bloque equilibrado tras la firma de la función.
 */
function extractSigDefinition(code, name) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|[;\\n}])\\s*(?:var\\s+)?${esc}\\s*=\\s*function\\s*\\([^)]*\\)\\s*\\{`);
  const match = re.exec(code);
  if (!match) return null;
  const braceStart = match.index + match[0].length - 1;
  const end = findBlockEnd(code, braceStart);
  if (end < 0) return null;
  const start = match.index + match[0].search(/[A-Za-z0-9_$]/);
  return { source: code.slice(start, end) };
}

/** Aplica la tabla de operaciones clásicas a una firma. */
export function applyClassicSig(ops, sig) {
  const arr = String(sig).split('');
  for (const op of ops) {
    if (op.name === 'reverse') arr.reverse();
    else if (op.name === 'splice') arr.splice(0, op.arg);
    else if (op.name === 'rotate') {
      const rotated = arr.slice(op.arg).concat(arr.slice(0, op.arg));
      arr.length = 0;
      arr.push(...rotated);
    }
  }
  return arr.join('');
}

/** Comprueba que el resultado parezca una firma válida. */
export function isValidDeciphered(original, output) {
  if (!output) return false;
  const text = String(output);
  if (!text.length || text.length > 400) return false;
  if (text.includes('enhanced_except') || text.includes('_w8_')) return false;
  if (original !== undefined && original !== null && text === String(original)) return false;
  return /^[\w\-%.!*'()~]+$/.test(text);
}
