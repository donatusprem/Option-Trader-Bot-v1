import winston from 'winston';
import path from 'path';
import { fileURLToPath } from 'url';
import { existsSync, mkdirSync } from 'fs';

import { EventEmitter } from 'events';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOG_DIR = path.resolve(__dirname, '../../logs');

export const logEvents = new EventEmitter();

// Ensure log directory exists
if (!existsSync(LOG_DIR)) {
  mkdirSync(LOG_DIR, { recursive: true });
}

const customFormat = winston.format.combine(
  winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss.SSS' }),
  winston.format.errors({ stack: true }),
  winston.format.printf(({ timestamp, level, message, module, ...meta }) => {
    const mod = module ? `[${module}]` : '';
    const extra = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
    return `${timestamp} ${level.toUpperCase().padEnd(5)} ${mod} ${message}${extra}`;
  })
);

const logger = winston.createLogger({
  level: 'debug',
  format: customFormat,
  transports: [
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.colorize(),
        customFormat
      )
    }),
    new winston.transports.File({
      filename: path.join(LOG_DIR, 'error.log'),
      level: 'error',
      maxsize: 5 * 1024 * 1024,
      maxFiles: 5
    }),
    new winston.transports.File({
      filename: path.join(LOG_DIR, 'combined.log'),
      maxsize: 10 * 1024 * 1024,
      maxFiles: 10
    }),
    new winston.transports.File({
      filename: path.join(LOG_DIR, 'trades.log'),
      level: 'info',
      maxsize: 5 * 1024 * 1024,
      maxFiles: 20
    }),
    // Custom transport for real-time dashboard events
    new (class extends winston.Transport {
      log(info, callback) {
        setImmediate(() => {
          logEvents.emit('log', {
            timestamp: info.timestamp,
            level: info.level,
            module: info.module || 'System',
            message: info.message
          });
        });
        callback();
      }
    })()
  ]
});

/**
 * Create a child logger with a module tag.
 * Set LOG_SILENT=1 env var to suppress all console output (used during walk-forward).
 * @param {string} moduleName
 * @returns {winston.Logger}
 */
export function createLogger(moduleName) {
  return logger.child({ module: moduleName });
}

/** Silence / restore console transport for batch runs like walk-forward */
export function setLogSilent(silent) {
  logger.transports.forEach(t => {
    t.silent = silent;
  });
}

export default logger;
