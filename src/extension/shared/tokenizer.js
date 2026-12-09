/**
 * Tokenizador mínimo de JavaScript para recortar bloques `{...}` de código
 * minificado. Entiende cadenas, plantillas, comentarios y expresiones
 * regulares (con heurísticas de prefijo), que es todo lo que aparece en
 * `base.js`. No valida sintaxis: para eso está el parser del sandbox.
 */

/* ------------------------------------------------------------------ */
/* Tokenizador                                                        */
/* ------------------------------------------------------------------ */

/**
 * Devuelve el índice final (exclusivo) del bloque `{...}` que empieza en
 * `start`. Entiende cadenas, comentarios y expresiones regulares (el player
 * está minificado y las usa continuamente).
 */
export function findBlockEnd(code, start) {
  let depth = 0;
  let quote = null;
  let esc = false;
  let lineComment = false;
  let blockComment = false;
  let prevSignificant = '';
  let prevWord = '';

  for (let i = start; i < code.length; i += 1) {
    const ch = code[i];

    if (lineComment) {
      if (ch === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (ch === '*' && code[i + 1] === '/') {
        blockComment = false;
        i += 1;
      }
      continue;
    }
    if (quote) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === quote) {
        quote = null;
        prevSignificant = 'str';
      }
      continue;
    }

    if (ch === '/' && depth > 0 && regexAllowed(prevSignificant, prevWord)) {
      i = skipRegex(code, i);
      prevSignificant = 'regex';
      prevWord = '';
      continue;
    }
    if (ch === '/' && code[i + 1] === '/') {
      lineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      blockComment = true;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }

    if (ch === '{') {
      depth += 1;
      prevSignificant = ch;
      prevWord = '';
      continue;
    }
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
      prevSignificant = ch;
      prevWord = '';
      continue;
    }

    if (/[A-Za-z0-9_$]/.test(ch)) {
      let j = i;
      while (j < code.length && /[A-Za-z0-9_$]/.test(code[j])) j += 1;
      prevWord = code.slice(i, j);
      prevSignificant = 'word';
      i = j - 1;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') continue;
    prevSignificant = ch;
    prevWord = '';
  }
  return -1;
}

const REGEX_PREFIX_CHARS = new Set(['', '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '>', '+', '-', '*', '%', '~', '^', '<']);

const REGEX_PREFIX_WORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw',
  'case', 'do', 'else', 'yield', 'await',
]);

function regexAllowed(prevSignificant, prevWord) {
  if (prevSignificant === 'word') return REGEX_PREFIX_WORDS.has(prevWord);
  if (prevSignificant === 'str' || prevSignificant === 'regex') return false;
  return REGEX_PREFIX_CHARS.has(prevSignificant);
}

function skipRegex(code, start) {
  let i = start + 1;
  let inClass = false;
  while (i < code.length) {
    const ch = code[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) {
      i += 1;
      while (i < code.length && /[a-z]/i.test(code[i])) i += 1;
      return i - 1;
    } else if (ch === '\n') {
      return i;
    }
    i += 1;
  }
  return code.length - 1;
}
