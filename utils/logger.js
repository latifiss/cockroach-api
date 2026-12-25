const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

function compactValue(value) {
  if (value instanceof Error) return value.message;
  if (value && typeof value === 'object') return '[details hidden]';
  return String(value ?? '').replace(/\\s+/g, ' ').trim();
}

function cleanMessage(value) {
  return String(value ?? '')
    .replace(/\\s+/g, ' ')
    .replace(/https?:[/][/]\\S+/g, 'website')
    .replace(/\\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)\\b/g, 'connection problem')
    .trim();
}

function installCompactConsole() {
  if (console.__compactLoggingInstalled) return;

  for (const [method, emoji] of [['error', '❌'], ['warn', '⚠️']]) {
    const original = console[method].bind(console);
    console[method] = (...args) => {
      const message = args
        .map((value) => value instanceof Error ? `${value.name}: ${value.message}` : compactValue(value))
        .filter(Boolean)
        .map(cleanMessage)
        .join(' ')
        .trim();
      if (message) original(message.startsWith(emoji) ? message : emoji + ' ' + message);
    };
  }

  Object.defineProperty(console, '__compactLoggingInstalled', {
    value: true,
    configurable: false,
  });
}

function serializeError(error) {
  if (!(error instanceof Error)) return error;
  return { name: error.name, message: error.message, code: error.code, stack: error.stack };
}

function formatPrettyError(error) {
  if (error instanceof Error) {
    const code = error.code ? ` code=${error.code}` : '';
    const stack = error.stack ? ` stack=${cleanMessage(error.stack)}` : '';
    return ` error=${error.name}: ${cleanMessage(error.message)}${code}${stack}`;
  }
  if (error && typeof error === 'object') {
    const message = error.message || error.errmsg;
    const code = error.code ? ` code=${error.code}` : '';
    return message ? ` error=${cleanMessage(message)}${code}` : '';
  }
  return error == null ? '' : ` error=${cleanMessage(error)}`;
}

function createLogger(options = {}) {
  const requestedLevel = String(options.level || process.env.LOG_LEVEL || 'info').toLowerCase();
  const threshold = requestedLevel === 'off' ? Infinity : LEVELS[requestedLevel] ?? LEVELS.info;
  const sink = options.sink || console;
  const pretty = options.pretty !== false;

  function write(level, message, context = {}) {
    if (LEVELS[level] < threshold) return;
    const plainMessage = cleanMessage(message);

    if (pretty) {
      const source = context.source || context.sourceName;
      const details = source ? ' · ' + cleanMessage(source) : '';
      const errorDetails = level === 'error' ? formatPrettyError(context.error) : '';
      const prefix = { debug: '🔎', info: 'ℹ️', warn: '⚠️', error: '❌' }[level];
      const method = level === 'debug' ? 'log' : level;
      (sink[method] || sink.log).call(sink, prefix + ' ' + plainMessage + details + errorDetails);
      return;
    }

    const record = {
      timestamp: new Date().toISOString(),
      level,
      message: plainMessage,
      ...Object.fromEntries(Object.entries(context).map(([key, value]) => [key, serializeError(value)])),
    };
    const method = level === 'debug' ? 'log' : level;
    (sink[method] || sink.log).call(sink, JSON.stringify(record));
  }

  function banner(title, context = {}) {
    if (LEVELS.info < threshold) return;
    const line = '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━';
    const details = Object.entries(context)
      .map(([key, value]) => key + '=' + compactValue(value))
      .join('  |  ');
    sink.log('');
    sink.log('┏' + line + '┓');
    sink.log('┃ 🧠 ' + String(title).toUpperCase());
    if (details) sink.log('┃ 📊 ' + details);
    sink.log('┗' + line + '┛');
    sink.log('');
  }

  return Object.freeze({
    debug: (message, context) => write('debug', message, context),
    info: (message, context) => write('info', message, context),
    warn: (message, context) => write('warn', message, context),
    error: (message, context) => write('error', message, context),
    banner,
  });
}

module.exports = { createLogger, installCompactConsole };
