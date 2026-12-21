export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

export function createLogger(level: LogLevel = 'info', silent = false): Logger {
  const minPriority = LEVEL_PRIORITY[level] ?? LEVEL_PRIORITY.info;

  function log(lvl: LogLevel, msg: string, fields?: Record<string, unknown>): void {
    if (silent || LEVEL_PRIORITY[lvl] < minPriority) {
      return;
    }
    const entry: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level: lvl,
      msg,
      ...fields,
    };
    const line = JSON.stringify(entry);
    if (lvl === 'error' || lvl === 'warn') {
      process.stderr.write(line + '\n');
    } else {
      process.stdout.write(line + '\n');
    }
  }

  return {
    debug: (msg, fields) => log('debug', msg, fields),
    info: (msg, fields) => log('info', msg, fields),
    warn: (msg, fields) => log('warn', msg, fields),
    error: (msg, fields) => log('error', msg, fields),
  };
}
