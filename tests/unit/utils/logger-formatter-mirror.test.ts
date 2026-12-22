import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { ConsoleLogger } from '../../../src/utils/logger.js';
import { renderLikeLogger } from '../../render-like-logger.js';

describe('renderLikeLogger mirrors ConsoleLogger.formatMessage (issue #3003)', () => {
  // Keyed by the `emit` union: with noUncheckedIndexedAccess off, `string` would allow a missing
  // spy.
  let spies: Record<(typeof ARMS)[number]['emit'], ReturnType<typeof vi.spyOn>>;

  beforeEach(() => {
    spies = {
      debug: vi.spyOn(console, 'debug').mockImplementation(() => {}),
      info: vi.spyOn(console, 'info').mockImplementation(() => {}),
      warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
      error: vi.spyOn(console, 'error').mockImplementation(() => {}),
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * One arm per `return` in `formatMessage`: each splices the args separately, so none is
   * redundant.
   */
  const ARMS = [
    { name: 'verbose, colours', loggerLevel: 'debug', emit: 'debug', colors: true },
    { name: 'verbose, no colours', loggerLevel: 'debug', emit: 'debug', colors: false },
    { name: 'compact, colours, error', loggerLevel: 'info', emit: 'error', colors: true },
    { name: 'compact, colours, warn', loggerLevel: 'info', emit: 'warn', colors: true },
    { name: 'compact, colours, info', loggerLevel: 'info', emit: 'info', colors: true },
    { name: 'compact, no colours', loggerLevel: 'info', emit: 'info', colors: false },
  ] as const;

  const realLine = (arm: (typeof ARMS)[number], call: readonly unknown[]): string => {
    const spy = spies[arm.emit];
    spy.mockClear();
    const logger = new ConsoleLogger(arm.loggerLevel, arm.colors);
    (logger[arm.emit] as (m: string, ...a: unknown[]) => void)(
      ...(call as [string, ...unknown[]])
    );
    expect(spy.mock.calls).toHaveLength(1);
    // eslint-disable-next-line no-control-regex
    const stripped = String(spy.mock.calls[0][0]).replace(/\u001b\[[0-9;]*m/g, '');
    if (arm.loggerLevel !== 'debug') return stripped;
    const marker = ` ${arm.emit.toUpperCase().padEnd(5)} `;
    const at = stripped.indexOf(marker);
    return at === -1 ? stripped : stripped.slice(at + marker.length);
  };

  const CSI = String.fromCodePoint(0x9b);
  const ESC = String.fromCodePoint(0x1b);

  /** The lone-`undefined` case is for the `args.length > 0` guard and separator, not the sanitiser. */
  const CASES: ReadonlyArray<readonly [string, readonly unknown[]]> = [
    ['no extra args', ['plain message']],
    ['one object arg', ['Lock info:', { owner: 'ok' }]],
    ['a STRING extra arg', ['m', 'extra']],
    ['undefined between args', ['m', undefined, 1]],
    ['undefined as the last arg', ['m', 1, undefined]],
    ['undefined as the only arg', ['m', undefined]],
    ['several args', ['m', 1, { a: 2 }, 'three']],
    ['a control byte inside an arg', ['Lock info:', { x: `${CSI}31mFAKE` }]],
    ['a control sequence in the MESSAGE', [`a${ESC}[2Jb\nc`]],
    ['a benign non-ASCII value', ['Lock info:', { owner: 'José-café' }]],
  ];

  for (const arm of ARMS) {
    describe(`${arm.name}`, () => {
      for (const [name, call] of CASES) {
        it(`renders the same line as the real logger: ${name}`, () => {
          expect(renderLikeLogger(call)).toBe(realLine(arm, call));
        });
      }
    });
  }

  describe('throws exactly where the real logger throws', () => {
    it('a cyclic argument', () => {
      const cyclic: Record<string, unknown> = {};
      cyclic['self'] = cyclic;

      expect(() => renderLikeLogger(['m', cyclic])).toThrow(TypeError);
      expect(() => new ConsoleLogger('debug').debug('m', cyclic)).toThrow(TypeError);
    });

    it('a bigint argument', () => {
      expect(() => renderLikeLogger(['m', 1n])).toThrow(TypeError);
      expect(() => new ConsoleLogger('debug').debug('m', 1n)).toThrow(TypeError);
    });
  });
});
