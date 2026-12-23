import type { Logger, LogLevel } from '../types/config.js';
import { displaySafe, terminalSafe } from './display-safe.js';
import { getLiveRenderer } from './live-renderer.js';
import { currentLogLineMasker, type LogLineMasker } from './log-line-masker.js';
import { registerVerboseRunProbe } from './aws-failure-text.js';
import { getCurrentStackOutputBuffer } from './stack-context.js';
import { isLogMuted } from './log-mute.js';
import { currentWarningSink } from './log-warning-sink.js';

const colors = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
} as const;

let stdoutReservedForPayload = false;

export function reserveStdoutForPayload(): void {
  stdoutReservedForPayload = true;
}

export function releaseStdoutForPayload(): void {
  stdoutReservedForPayload = false;
}

/** Only for writers that bypass ConsoleLogger; commands must call reserveStdoutForPayload instead. */
export function isStdoutReservedForPayload(): boolean {
  return stdoutReservedForPayload;
}

/**
 * Mask keys and string leaves before JSON.stringify escapes them, or a secret holding `"` or `\`
 * no longer matches.
 */
function renderArgs(args: unknown[], mask: LogLineMasker | undefined): string {
  if (mask === undefined) return args.map((a) => JSON.stringify(a)).join(' ');
  const rebuilt = new WeakMap<object, Record<string, unknown>>();
  const replacer = (_key: string, value: unknown): unknown => {
    if (typeof value === 'string') return mask(value);
    if (value instanceof String) return mask(String(value));
    if (typeof value === 'number') {
      const masked = mask(String(value));
      return masked === String(value) ? value : masked;
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    // One copy per object: a fresh copy per visit hides cycles from JSON.stringify and recurses
    // without bound.
    const seen = rebuilt.get(value);
    if (seen !== undefined) return seen;
    const entries = Object.entries(value);
    if (entries.every(([k]) => mask(k) === k)) return value;
    // Null prototype: an own `__proto__` key stays a key.
    const copy = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of entries) {
      let key = mask(k);
      for (let n = 2; Object.hasOwn(copy, key); n++) key = `${mask(k)}#${n}`;
      copy[key] = v;
    }
    rebuilt.set(value, copy);
    return copy;
  };
  return args.map((a) => JSON.stringify(a, replacer)).join(' ');
}

function formatTimestamp(): string {
  const now = new Date();
  return now.toISOString();
}

export class ConsoleLogger implements Logger {
  private level: LogLevel;
  private useColors: boolean;

  constructor(level: LogLevel = 'info', useColors: boolean = true) {
    this.level = level;
    this.useColors = useColors;
  }

  private shouldLog(level: LogLevel): boolean {
    const levels: LogLevel[] = ['debug', 'info', 'warn', 'error'];
    const currentLevelIndex = levels.indexOf(this.level);
    const messageLevelIndex = levels.indexOf(level);
    return messageLevelIndex >= currentLevelIndex;
  }

  private renderBody(message: string, args: unknown[]): string {
    // Mask before sanitizing, or secrets stop matching. JSON.stringify leaves C1 and U+2028 raw,
    // so args need displaySafe.
    const mask = currentLogLineMasker();
    const formattedArgs = args.length > 0 ? ' ' + displaySafe(renderArgs(args, mask)) : '';
    return terminalSafe(mask === undefined ? message : mask(message)) + formattedArgs;
  }

  private formatMessage(level: LogLevel, message: string, ...args: unknown[]): string {
    const body = this.renderBody(message, args);

    if (this.level === 'debug') {
      const timestamp = formatTimestamp();
      const levelStr = level.toUpperCase().padEnd(5);

      if (this.useColors) {
        const levelColor = {
          debug: colors.gray,
          info: colors.blue,
          warn: colors.yellow,
          error: colors.red,
        }[level];

        return `${colors.dim}${timestamp}${colors.reset} ${levelColor}${levelStr}${colors.reset} ${body}`;
      }

      return `${timestamp} ${levelStr} ${body}`;
    }

    if (this.useColors) {
      if (level === 'error') {
        return `${colors.red}${body}${colors.reset}`;
      }
      if (level === 'warn') {
        return `${colors.yellow}${body}${colors.reset}`;
      }
      return body;
    }

    return body;
  }

  /**
   * Buffered lines bypass the stdout reservation: a reserving command using runStackBuffered must
   * route the flush.
   */
  private emit(level: LogLevel, formatted: string): void {
    if (level !== 'error' && isLogMuted()) return;
    const buffer = getCurrentStackOutputBuffer();
    if (buffer) {
      buffer.lines.push(formatted);
      return;
    }
    getLiveRenderer().printAbove(() => {
      if (level === 'error') console.error(formatted);
      else if (level === 'warn') console.warn(formatted);
      else if (stdoutReservedForPayload) console.error(formatted);
      else if (level === 'info') console.info(formatted);
      else console.debug(formatted);
    });
  }

  debug(message: string, ...args: unknown[]): void {
    if (this.shouldLog('debug')) {
      this.emit('debug', this.formatMessage('debug', message, ...args));
    }
  }

  info(message: string, ...args: unknown[]): void {
    if (this.shouldLog('info')) {
      this.emit('info', this.formatMessage('info', message, ...args));
    }
  }

  warn(message: string, ...args: unknown[]): void {
    const sink = currentWarningSink();
    if (sink) sink(this.renderBody(message, args));
    else if (this.shouldLog('warn')) {
      this.emit('warn', this.formatMessage('warn', message, ...args));
    }
  }

  error(message: string, ...args: unknown[]): void {
    if (this.shouldLog('error')) {
      this.emit('error', this.formatMessage('error', message, ...args));
    }
  }

  setLevel(level: LogLevel): void {
    this.level = level;
  }

  getLevel(): LogLevel {
    return this.level;
  }

  child(prefix: string): ChildLogger {
    return new ChildLogger(prefix, this.useColors);
  }
}

class ChildLogger extends ConsoleLogger {
  private readonly prefix: string;

  constructor(prefix: string, useColors: boolean) {
    super('info', useColors);
    this.prefix = prefix;
  }

  private syncLevel(): void {
    if (globalLogger) {
      this.setLevel(globalLogger.getLevel());
    }
  }

  override debug(message: string, ...args: unknown[]): void {
    this.syncLevel();
    super.debug(`[${this.prefix}] ${message}`, ...args);
  }

  override info(message: string, ...args: unknown[]): void {
    this.syncLevel();
    const msg = this.getLevel() === 'debug' ? `[${this.prefix}] ${message}` : message;
    super.info(msg, ...args);
  }

  override warn(message: string, ...args: unknown[]): void {
    this.syncLevel();
    const msg = this.getLevel() === 'debug' ? `[${this.prefix}] ${message}` : message;
    super.warn(msg, ...args);
  }

  override error(message: string, ...args: unknown[]): void {
    this.syncLevel();
    const msg = this.getLevel() === 'debug' ? `[${this.prefix}] ${message}` : message;
    super.error(msg, ...args);
  }
}

let globalLogger: ConsoleLogger | null = null;

registerVerboseRunProbe(() => globalLogger?.getLevel() === 'debug');

export function getLogger(): ConsoleLogger {
  if (!globalLogger) {
    globalLogger = new ConsoleLogger();
  }
  return globalLogger;
}

export function setLogger(logger: ConsoleLogger): void {
  globalLogger = logger;
}
