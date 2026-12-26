/**
 * Secrecy: never record flag values or SDK input/output. No relative imports (plain node loads
 * this).
 */
import { appendFileSync } from 'node:fs';

export const SDK_CALL_LOG_ENV = 'CDKD_SDK_CALL_LOG';

const counts = new Map<string, Map<string, number>>();
let exitHookInstalled = false;

function record(entry: unknown): void {
  if (entry === null || typeof entry !== 'object') return;
  const { clientName, commandName } = entry as { clientName?: unknown; commandName?: unknown };
  const client = typeof clientName === 'string' ? clientName : '?';
  const command = typeof commandName === 'string' ? commandName : '?';
  let perClient = counts.get(client);
  if (perClient === undefined) {
    perClient = new Map();
    counts.set(client, perClient);
  }
  perClient.set(command, (perClient.get(command) ?? 0) + 1);
}

export function sdkCallCounts(): Record<string, number> {
  const rows: Array<[string, number]> = [];
  for (const [client, perClient] of counts) {
    for (const [command, n] of perClient) rows.push([[client, command].join('.'), n]);
  }
  return Object.fromEntries(rows.sort(([a], [b]) => (a < b ? -1 : 1)));
}

export function resetSdkCallCounts(): void {
  counts.clear();
}

const noop = (..._args: unknown[]): void => {};

const CALL_LOG_LOGGER = {
  trace: noop,
  debug: noop,
  info: (...args: unknown[]): void => record(args[0]),
  warn: noop,
  error: (...args: unknown[]): void => record(args[0]),
};

/**
 * Without the option table a flag's value looks like a positional, so every non-flag token after a
 * flag is dropped.
 */
export function sanitizedArgv(argv: readonly string[]): string[] {
  const out: string[] = [];
  let afterFlag = false;
  for (const arg of argv) {
    if (arg.startsWith('-') && arg !== '-') {
      afterFlag = true;
      const name = flagName(arg);
      if (name !== undefined) out.push(name);
    } else if (!afterFlag) {
      out.push(arg);
    }
  }
  return out;
}

/** A single-dash token keeps only `-x`: it may carry its value attached. */
function flagName(arg: string): string | undefined {
  if (arg.startsWith('--')) {
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    return /^--[A-Za-z][A-Za-z0-9-]*$/.test(name) ? name : undefined;
  }
  return /^-[A-Za-z]/.test(arg) ? arg.slice(0, 2) : undefined;
}

export function sdkCallLogLine(): string {
  return `${JSON.stringify({
    pid: process.pid,
    argv: sanitizedArgv(process.argv.slice(2)),
    at: new Date().toISOString(),
    counts: sdkCallCounts(),
  })}\n`;
}

export function sdkCallLogConfig(): { logger: typeof CALL_LOG_LOGGER } | undefined {
  const target = process.env[SDK_CALL_LOG_ENV];
  if (target === undefined || target === '') return undefined;
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once('exit', () => {
      try {
        appendFileSync(target, sdkCallLogLine());
      } catch {
        // An unwritable log path must not fail the command.
      }
    });
  }
  return { logger: CALL_LOG_LOGGER };
}

const SILENT_LOGGER = { trace: noop, debug: noop, info: noop, warn: noop, error: noop };

export function quietS3Logger(): typeof CALL_LOG_LOGGER | typeof SILENT_LOGGER {
  return sdkCallLogConfig()?.logger ?? SILENT_LOGGER;
}
