/**
 * Solver de la firma / parámetro `n` del reproductor de YouTube.
 *
 * Se carga dentro del iframe "sandbox" declarado en manifest.json
 * (`"sandbox": { "pages": [...] }`): por su CSP especial (`sandbox
 * allow-scripts`) es el único contexto de la extensión que puede evaluar
 * código, y queda aislado del resto de la extensión y de las páginas.
 *
 * Estrategia (probada contra un `base.js` real):
 *
 *   1. El player se ejecuta una sola vez dentro de un ámbito controlado, con
 *      stubs mínimos de `window`/`document`. Antes de cerrar su IIFE se inyecta
 *      un hook que captura las funciones locales del reproductor (las de firma
 *      y las que resuelven `n`), algo imposible desde fuera porque son
 *      privadas.
 *   2. Esas funciones se invocan con URLs ficticias y se leen los valores ya
 *      descifrados con `get("n")` / `get("sig")`.
 *   3. Si el player no se deja ejecutar (por ejemplo por un cambio brusco de
 *      formato), se usa el modo clásico (tabla de operaciones de la firma).
 *
 * Reutiliza utilidades de ../shared/decipher.js.
 */
import {
  findEnclosingIife,
  findCandidateExpressions,
  findDirectNFunction,
  findClassicSigFunction,
  applyClassicSig,
  isValidDeciphered,
} from '../shared/decipher.js';

/* ------------------------------------------------------------------ */
/* Ejecución del player con hook                                      */
/* ------------------------------------------------------------------ */

const FUNC_NAME_SOURCES = [
  // funciones de firma / n detectadas por patrones del código
  (code) => findCandidateExpressions(code, 8).map((c) => c.name),
  (code) => {
    const direct = findDirectNFunction(code);
    return direct ? [direct.name] : [];
  },
  (code) => {
    const classic = findClassicSigFunction(code);
    return classic ? [classic.name] : [];
  },
  // arrays públicos típicos del player (`X = [decipherFn]`)
  () => ['uq'],
];

function collectFunctionNames(code) {
  const names = new Set();
  for (const source of FUNC_NAME_SOURCES) {
    for (const name of source(code)) {
      if (name) names.add(name);
    }
  }
  // algunas versiones usan `var NAME=[fn]` con nombres cortos: busca arrays de tamaño 1
  // que se puedan corresponder con la función n y valida después en ejecución.
  return [...names];
}

/**
 * El player se ejecuta en el ámbito global del iframe (no en un ámbito
 * sintético): así `window`, `document`, `navigator`… son los reales del iframe
 * sandbox, que ya no puede tocar nada del usuario. Solo hay que sustituir los
 * almacenes (prohibidos en un iframe sandbox) y los globales de configuración
 * de YouTube, que el player espera encontrar.
 */
function patchGlobals() {
  const noop = () => {};
  const store = () => {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k),
      clear: () => map.clear(),
      key: (i) => [...map.keys()][i] ?? null,
      get length() {
        return map.size;
      },
    };
  };

  for (const name of ['localStorage', 'sessionStorage']) {
    try {
      Object.defineProperty(window, name, { value: store(), configurable: true, writable: true });
    } catch {
      try {
        window[name] = store();
      } catch {
        /* nada */
      }
    }
  }

  if (!('ytcfg' in window) || !window.ytcfg) {
    const config = { INNERTUBE_CLIENT_NAME: 'WEB', INNERTUBE_CLIENT_VERSION: '2.20260708.00.00' };
    window.ytcfg = {
      data_: config,
      get: (key, fallback) => (key in config ? config[key] : fallback),
      set: (key, value) => {
        config[key] = value;
      },
      getForFeature: () => ({}),
      isReady: () => Promise.resolve(),
      whenReady: () => Promise.resolve(),
      subscribe: noop,
      unsubscribe: noop,
      publish: noop,
      listen: noop,
      loaded: true,
    };
    window.yt = window.yt || {};
    window.yt.config_ = config;
    window.ytcfg.set('WEB_PLAYER_CONTEXT_CONFIGS', { WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH: { enableJs: true } });
  }
}

/** Líneas de hook que exponen las funciones locales del player. */
function hookSource(names, iife) {
  const lines = [];
  for (const name of names) {
    if (!/^[A-Za-z0-9_$]+$/.test(name)) continue;
    lines.push(`try { if (typeof ${name} === "function") __ytSaverHook[${JSON.stringify(name)}] = ${name}; } catch (e) {}`);
  }
  if (iife) {
    lines.push(`try { __ytSaverHook.__namespace = typeof ${iife.param} !== "undefined" ? ${iife.param} : null; } catch (e) {}`);
  }
  return lines.join('\n');
}

/**
 * Ejecuta el player y devuelve el objeto hook con las funciones capturadas.
 */
function executePlayer(code) {
  const names = collectFunctionNames(code);
  const iife = findEnclosingIife(code, names[0] || '') || findEnclosingIife(code, 'Zx');
  const hook = { __names: names };
  const injection = `\n/* hook */\n${hookSource(names, iife)}\n`;

  let source;
  if (iife) {
    source = `${code.slice(0, iife.bodyEnd)}${injection}${code.slice(iife.bodyEnd)}`;
  } else {
    source = `${code}${injection}`;
  }

  patchGlobals();
  window.__ytSaverHook = hook;

  try {
    // eval indirecto ⇒ ámbito global del iframe sandbox (único contexto con
    // permiso de evaluación, declarado en manifest.json → CSP.sandbox).
    // eslint-disable-next-line no-eval
    (0, eval)(source);
  } catch (error) {
    hook.__error = (error && error.message) || String(error);
    hook.__stack = error && error.stack;
  } finally {
    delete window.__ytSaverHook;
  }
  return hook;
}

/* ------------------------------------------------------------------ */
/* Resolución de firma / n                                            */
/* ------------------------------------------------------------------ */

const EMPTY_GUID = 'https://rr3---sn-yt-saver.googlevideo.com/videoplayback';

function readResolved(obj, key) {
  try {
    if (!obj || typeof obj.get !== 'function') return null;
    return obj.get(key);
  } catch {
    return null;
  }
}

/**
 * Invoca una función del player que construye el objeto URL y lee los valores
 * resueltos. Devuelve `{ n, sig }` con los valores que se hayan podido leer.
 */
function invokeCandidate(fn, { n, sp, s, guid = '' }) {
  const sigParam = sp || 'sig';
  const query =
    'expire=1234567890&n=' + encodeURIComponent(n || '') +
    (s ? '&' + sigParam + '=' + encodeURIComponent(s) : '') +
    (guid ? '&' + guid : '');
  const url = `${EMPTY_GUID}?${query}`;
  let obj;
  try {
    obj = fn(url, sigParam, s || '');
  } catch (error) {
    return { error: error && error.message };
  }
  return { n: readResolved(obj, 'n'), sig: s ? readResolved(obj, sigParam) : null };
}

/** Constructores del namespace que imitan a URL (`get`/`set` en el prototipo). */
function urlConstructors(ns) {
  const found = [];
  for (const name of Object.keys(ns)) {
    const value = ns[name];
    if (typeof value !== 'function') continue;
    const proto = value.prototype;
    if (!proto || typeof proto.get !== 'function' || typeof proto.set !== 'function') continue;
    if (typeof proto.get !== 'function' || proto.get.length < 1) continue;
    found.push({ name, ctor: value });
    if (found.length >= 12) break;
  }
  return found;
}

/** Funciones del namespace que descifran cadenas (llevan decodeURIComponent). */
function decodeFunctions(ns) {
  const found = [];
  for (const name of Object.keys(ns)) {
    const value = ns[name];
    if (typeof value !== 'function') continue;
    let source = '';
    try {
      source = Function.prototype.toString.call(value);
    } catch {
      continue;
    }
    if (!source.includes('decodeURIComponent') || source.length > 4000) continue;
    found.push({ name, fn: value });
    if (found.length >= 12) break;
  }
  return found;
}

/**
 * Crea el objeto URL con un constructor del player, invoca sus métodos
 * internos y lee los valores descifrados.
 */
function tryUrlConstructor(ctor, { n, sp, s }) {
  const sigParam = sp || 'sig';
  const url = `${EMPTY_GUID}?expire=1&n=${encodeURIComponent(n || '')}${s ? `&${sigParam}=${encodeURIComponent(s)}` : ''}`;
  let obj;
  try {
    obj = new ctor(url, true);
  } catch {
    try {
      obj = new ctor(url);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj.get !== 'function') return null;
  // La página de YouTube invoca estos métodos al cargar el vídeo; son los que
  // disparan el descifrado.
  for (const method of Object.getOwnPropertyNames(Object.getPrototypeOf(obj) || {})) {
    if (['constructor', 'get', 'set', 'clone', 'toString', 'toJSON'].includes(method)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(obj), method);
    if (!descriptor || typeof descriptor.value !== 'function') continue;
    try {
      descriptor.value.call(obj);
    } catch {
      /* auxiliares que esperan argumentos */
    }
  }
  const outN = readResolved(obj, 'n');
  const outS = s ? readResolved(obj, sigParam) : null;
  const values = { n: outN, sig: outS };
  if (!outN || !isValidDeciphered(n, outN)) return { ok: false, values };
  if (s && (!outS || !isValidDeciphered(s, outS))) return { ok: false, values };
  return { ok: true, values };
}

function solveWithHook(hook, tasks) {
  const results = [];
  for (const task of tasks) {
    results.push(solveTask(hook, task));
  }
  return results;
}

function solveTask(hook, task) {
  const { id, n, sp, s, guid } = task;
  const attempts = [];

  // 1) candidatos por patrón (función con `alr`)
  for (const name of task.candidates || []) {
    const fn = hook[name];
    if (typeof fn !== 'function') continue;
    const out = invokeCandidate(fn, { n, sp, s, guid });
    attempts.push({ name, ...out });
    const nOk = out.n && isValidDeciphered(n, out.n);
    const sigOk = !s || (out.sig && isValidDeciphered(s, out.sig));
    if (nOk && sigOk) return { id, ok: true, n: out.n, sig: out.sig || null, via: name };
  }

  // 2) El namespace del player: los constructores que copian el aspecto de
  //    URL (con get/set) resuelven `n` y la firma de forma perezosa. No se
  //    fijan nombres: se eligen en ejecución por la forma de su prototipo, que
  //    es lo que sobrevive a los cambios de YouTube.
  const ns = hook.__namespace;
  if (ns && typeof ns === 'object') {
    for (const { name, ctor } of urlConstructors(ns)) {
      const result = tryUrlConstructor(ctor, { n, sp, s });
      if (!result) continue;
      attempts.push({ name, ...result.values });
      if (result.ok) return { id, ok: true, ...result.values, via: `url:${name}` };
    }
    // Funciones sueltas con `decodeURIComponent`: transforman una cadena y
    // devuelven otra (el `n`). Una función de un solo argumento no puede
    // transformar la firma sin saber cuál es, así que solo se usan para `n`.
    if (!s) {
      for (const { name, fn } of decodeFunctions(ns)) {
        if (fn.length !== 1) continue;
        try {
          const out = fn(String(n || ''));
          if (isValidDeciphered(n, out)) return { id, ok: true, n: out, sig: null, via: `fn:${name}` };
          attempts.push({ name, ok: false, n: out });
        } catch {
          /* otra firma */
        }
      }
    }
  }

  // 3) función `n` directa (reproductores que la exponen). No toca la firma:
  //    solo se acepta cuando no se pidió firma.
  const directFn = hook[task.directN];
  if (typeof directFn === 'function') {
    try {
      const out = directFn(n);
      attempts.push({ name: task.directN, n: out });
      if (!s && isValidDeciphered(n, out)) return { id, ok: true, n: out, sig: null, via: task.directN };
    } catch (error) {
      attempts.push({ name: task.directN, error: error && error.message });
    }
  }

  // 4) tabla clásica de operaciones (no necesita el player)
  if (task.classicOps && s) {
    try {
      const sig = applyClassicSig(task.classicOps, s);
      if (isValidDeciphered(s, sig)) return { id, ok: true, n, sig, via: 'table' };
    } catch {
      /* nada */
    }
  }

  return {
    id,
    ok: false,
    error: hook.__error ? `player: ${hook.__error}` : 'no se pudo resolver la firma',
    stack: hook.__stack ? String(hook.__stack).split('\n').slice(0, 4).join(' | ') : undefined,
    attempts,
  };
}

/* ------------------------------------------------------------------ */
/* Canal                                                               */
/* ------------------------------------------------------------------ */

let cachedPlayer = null; // { code, hook }

function planFor(playerCode) {
  const candidates = findCandidateExpressions(playerCode, 8).map((c) => c.name);
  const direct = findDirectNFunction(playerCode);
  const classic = findClassicSigFunction(playerCode);
  return {
    candidates,
    directN: direct ? direct.name : null,
    classicOps: classic ? classic.ops : null,
  };
}

function solveBatch({ playerCode, tasks }) {
  if (!cachedPlayer || cachedPlayer.code !== playerCode) {
    const hook = executePlayer(playerCode);
    cachedPlayer = { code: playerCode, hook, plan: planFor(playerCode) };
  }
  const plan = cachedPlayer.plan;
  const enriched = (tasks || []).map((task) => ({ ...plan, ...task }));
  return solveWithHook(cachedPlayer.hook, enriched);
}

window.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || data.channel !== 'yt-saver-sandbox' || data.kind !== 'solve') return;
  let response;
  try {
    response = { ok: true, results: solveBatch(data) };
  } catch (error) {
    response = { ok: false, error: String((error && error.message) || error) };
  }
  parent.postMessage({ channel: 'yt-saver-sandbox', kind: 'result', requestId: data.requestId, ...response }, '*');
});

parent.postMessage({ channel: 'yt-saver-sandbox', kind: 'ready' }, '*');
