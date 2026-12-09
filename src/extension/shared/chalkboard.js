/**
 * Pequeño sistema de logger con anillos en memoria. Lo usan el background, el
 * offscreen y la página de opciones (a través de mensajes) para poder depurar
 * qué está pasando sin abrir las DevTools de cada contexto.
 */

const MAX_ENTRIES = 300;
const entries = [];

function add(level, scope, message) {
  entries.push({
    time: Date.now(),
    level,
    scope,
    message: typeof message === 'string' ? message : safeString(message),
  });
  if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
  const line = `[yt-saver:${scope}] ${message}`;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

function safeString(value) {
  try {
    if (value instanceof Error) return value.message;
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export const chalkboard = {
  info: (scope, message) => add('info', scope, message),
  warn: (scope, message) => add('warn', scope, message),
  error: (scope, message) => add('error', scope, message),
  dump(nextScope = 'background') {
    return {
      scope: nextScope,
      entries: entries.slice(-200),
    };
  },
  attach(scope) {
    return {
      info: (m) => add('info', scope, m),
      warn: (m) => add('warn', scope, m),
      error: (m) => add('error', scope, m),
    };
  },
};
