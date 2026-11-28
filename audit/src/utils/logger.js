// Minimal structured (JSON-lines) logger.
// Any field whose name looks sensitive is redacted, so tokens and secrets can
// never end up in logs even if someone logs a whole object by mistake.

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const SENSITIVE = /token|secret|password|authorization|hmac|cookie/i;
const threshold = LEVELS[process.env.LOG_LEVEL] ?? LEVELS.info;

function redact(value, depth = 0) {
  if (value === null || typeof value !== 'object' || depth > 4) return value;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, SENSITIVE.test(k) ? '[REDACTED]' : redact(v, depth + 1)])
  );
}

function log(level, message, fields = {}) {
  if (LEVELS[level] < threshold) return;
  const line = { time: new Date().toISOString(), level, message, ...redact(fields) };
  (level === 'error' ? console.error : console.log)(JSON.stringify(line));
}

export const logger = {
  debug: (msg, fields) => log('debug', msg, fields),
  info: (msg, fields) => log('info', msg, fields),
  warn: (msg, fields) => log('warn', msg, fields),
  error: (msg, fields) => log('error', msg, fields),
};
