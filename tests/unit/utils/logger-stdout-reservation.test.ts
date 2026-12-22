import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import {
  ConsoleLogger,
  getLogger,
  isStdoutReservedForPayload,
  releaseStdoutForPayload,
  reserveStdoutForPayload,
} from '../../../src/utils/logger.js';

/** Assert on console methods: Vitest intercepts `console`, so stream spies see nothing. */
describe('ConsoleLogger stdout reservation (issue #2230)', () => {
  let infoSpy: ReturnType<typeof vi.spyOn>;
  let debugSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    releaseStdoutForPayload();
    infoSpy.mockRestore();
    debugSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
    logSpy.mockRestore();
  });

  it('defaults to stdout for info and debug', () => {
    expect(isStdoutReservedForPayload()).toBe(false);

    const logger = new ConsoleLogger('debug', false);
    logger.info('an info line');
    logger.debug('a debug line');
    logger.warn('a warn line');
    logger.error('an error line');

    expect(infoSpy).toHaveBeenCalledTimes(1);
    expect(debugSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it('routes info and debug to stderr once stdout is reserved', () => {
    const logger = new ConsoleLogger('debug', false);
    reserveStdoutForPayload();
    expect(isStdoutReservedForPayload()).toBe(true);

    logger.info('an info line');
    logger.debug('a debug line');

    expect(infoSpy).not.toHaveBeenCalled();
    expect(debugSpy).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
    const lines = errorSpy.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/ INFO {2}an info line$/);
    expect(lines[1]).toMatch(/ DEBUG a debug line$/);
  });

  it('leaves warn and error on stderr unchanged', () => {
    const logger = new ConsoleLogger('debug', false);
    reserveStdoutForPayload();

    logger.warn('a warn line');
    logger.error('an error line');

    expect(warnSpy.mock.calls.map((c: unknown[]) => String(c[0]))).toEqual([
      expect.stringMatching(/ WARN {2}a warn line$/),
    ]);
    expect(errorSpy.mock.calls.map((c: unknown[]) => String(c[0]))).toEqual([
      expect.stringMatching(/ ERROR an error line$/),
    ]);
  });

  it('a child logger created by a helper module inherits the reservation', () => {
    const child = getLogger().child('role-arn');
    reserveStdoutForPayload();

    child.info('Assumed role arn:aws:iam::111122223333:role/x (session expires ...)');

    expect(infoSpy).not.toHaveBeenCalled();
    expect(errorSpy.mock.calls.map((c: unknown[]) => c[0])).toEqual([
      'Assumed role arn:aws:iam::111122223333:role/x (session expires ...)',
    ]);
  });

  it('releasing the reservation puts info back on stdout', () => {
    const logger = new ConsoleLogger('info', false);
    reserveStdoutForPayload();
    releaseStdoutForPayload();
    expect(isStdoutReservedForPayload()).toBe(false);

    logger.info('an info line');

    expect(infoSpy.mock.calls.map((c: unknown[]) => c[0])).toEqual(['an info line']);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe('ConsoleLogger sanitizes EXTRA arguments (issue #3003)', () => {
  let debugSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const rendered = (): string => (debugSpy.mock.calls[0]?.[0] as string) ?? '';

  it('strips the escapes `JSON.stringify` passes through', () => {
    const logger = new ConsoleLogger('debug');

    logger.debug('Lock info:', { owner: 'ok', x: '\u009b31mFAKE', y: 'a\u0085b', z: 'c\u2028d' });

    expect(rendered()).not.toMatch(/[\u0085\u009b\u2028\u2029]/);
    expect(rendered()).toContain('31mFAKE');
    expect(rendered()).toContain('owner');
  });

  it('keeps a benign NON-ASCII value, i.e. uses the denylist not the allowlist', () => {
    // Needs a non-ASCII value (not CJK, which the PR text check rejects): only that separates
    // denylist from allowlist.
    const logger = new ConsoleLogger('debug');

    logger.debug('Lock info:', { owner: 'José-café@host:123', operation: 'deploy' });

    expect(rendered()).toContain('"owner":"José-café@host:123"');
    expect(rendered()).toContain('"operation":"deploy"');
  });

  it('keeps the separator between the message and the arguments', () => {
    const logger = new ConsoleLogger('debug');

    logger.debug('Lock info:', { owner: 'ok' });

    expect(rendered()).toContain('Lock info: {"owner":"ok"}');
  });
});
