import { describe, it, expect, vi } from 'vite-plus/test';
import { familyLocation, readRollbackFamily } from '../_rollback-family.js';
import {
  replayRollback,
  replayFailedOperations,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { CdkdError } from '../../../src/utils/error-handler.js';
import type { DeploymentEvent } from '../../../src/types/deployment-events.js';
import type { ResourceState } from '../../../src/types/state.js';
import { awsSdkError, ccAlreadyExistsError, relayedAwsSdkError } from '../_aws-sdk-error.js';
import { cutMarker } from '../../../src/utils/display-safe.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return {
    ...actual,
    withRetry: (
      fn: Parameters<typeof actual.withRetry>[0],
      logicalId: string,
      opts: Parameters<typeof actual.withRetry>[2] = {}
    ) => actual.withRetry(fn, logicalId, { ...opts, sleep: async () => {} }),
  };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ secretsManager: { send: vi.fn() }, ssm: { send: vi.fn() } }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

/**
 * Hostile values carry a zero-width space: a control byte is in both sanitizer classes and
 * discriminates neither.
 */

const CTRL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const INVISIBLE = /[\u200b-\u200f\ufeff]/;

const FORGED_ID = 'Vic\u200btim\n  Rollback: Deleting created resource RealDB (AWS::RDS::DBInstance)';
const FORGED_TYPE = 'AWS::S3::Buc\u200bket\n  Rollback: RealDB deleted successfully';
const FORGED_CHANGE = 'CRE\u200bATE\n  Rollback: forged change type';
const FORGED_PHYS = 'phys-old\n  Rollback: RealDB deleted successfully';

const forgedLines = (lines: string[]): string[] =>
  lines.join('\n').split('\n').filter((l) => /^\s*Rollback: (Deleting created resource RealDB|RealDB deleted|forged change)/.test(l));

function res(overrides: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: 'phys',
    resourceType: 'AWS::S3::Bucket',
    properties: {},
    attributes: {},
    dependencies: [],
    ...overrides,
  };
}

function makeCtx(provider: { update?: unknown; create?: unknown; delete?: unknown }): {
  ctx: RollbackExecutorContext;
  lines: string[];
  events: Array<Omit<DeploymentEvent, 'timestamp'>>;
} {
  const lines: string[] = [];
  const events: Array<Omit<DeploymentEvent, 'timestamp'>> = [];
  const push = (m: string): void => {
    lines.push(m);
  };
  const logger = {
    debug: push,
    info: push,
    warn: push,
    error: push,
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];
  return {
    lines,
    events,
    ctx: {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
      recordEvent: (e) => events.push(e),
    },
  };
}

/**
 * Comment lines are skipped so they cannot satisfy or cut the walk; block-comment lines must start
 * with `*`.
 */
function statementAround(lines: readonly string[], i: number): string {
  const isComment = (l: string): boolean => /^\s*(\/\/|\*|\/\*)/.test(l);
  const isBoundary = (l: string): boolean => /(;|\{|\}|^\s*$)\s*$/.test(l);
  let j = i;
  while (j > 0) {
    const prev = lines[j - 1]!;
    if (isComment(prev)) {
      j--;
      continue;
    }
    if (isBoundary(prev)) break;
    j--;
  }
  return lines
    .slice(j, i + 1)
    .filter((l) => !isComment(l))
    .join('\n');
}

const opLines = (lines: string[]): string[] =>
  lines.filter((l) => l.includes('Vic') || l.includes('Buc') || l.includes('CRE'));

function expectClean(lines: string[]): void {
  expect(forgedLines(lines)).toEqual([]);
  const named = opLines(lines);
  expect(named.length).toBeGreaterThan(0);
  for (const l of named) {
    expect(l).not.toMatch(CTRL);
    expect(l).not.toMatch(INVISIBLE);
  }
  expect(named.some((l) => l.includes('Vic tim'))).toBe(true);
}

describe('rollback-executor logs cannot forge a line from a planted journal (#3092)', () => {
  it('the completed-CREATE delete path', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx, lines } = makeCtx({ delete: del });
    const ops: CompletedOperation[] = [
      { logicalId: FORGED_ID, changeType: 'CREATE', resourceType: FORGED_TYPE, physicalId: 'phys' },
    ];
    const state = { [FORGED_ID]: res({ resourceType: FORGED_TYPE }) };

    await replayRollback(ops, state, 'S', ctx);

    expect(del).toHaveBeenCalledTimes(1);
    expect(del.mock.calls[0]![0]).toBe(FORGED_ID);
    expectClean(lines);
    expect(lines.some((l) => /Deleting created resource "Vic tim/.test(l))).toBe(true);
    expect(lines.some((l) => /Vic tim .*deleted successfully/.test(l))).toBe(true);
  });

  it('the three SKIP paths (already reverted / physical id changed / absent)', async () => {
    const { ctx, lines } = makeCtx({});
    const ops: CompletedOperation[] = [
      {
        logicalId: FORGED_ID,
        changeType: 'UPDATE',
        resourceType: FORGED_TYPE,
        physicalId: 'phys',
        previousState: res({ resourceType: FORGED_TYPE, physicalId: 'phys', properties: { a: 1 } }),
      },
      {
        logicalId: `${FORGED_ID}-2`,
        changeType: 'UPDATE',
        resourceType: FORGED_TYPE,
        physicalId: 'phys-journaled',
        previousState: res({ resourceType: FORGED_TYPE, physicalId: 'phys-old', properties: { a: 1 } }),
      },
      { logicalId: `${FORGED_ID}-3`, changeType: 'UPDATE', resourceType: FORGED_TYPE, physicalId: 'phys' },
    ];
    const state = {
      [FORGED_ID]: res({ resourceType: FORGED_TYPE, physicalId: 'phys', properties: { a: 1 } }),
      [`${FORGED_ID}-2`]: res({ resourceType: FORGED_TYPE, physicalId: 'phys-live' }),
    };

    await replayRollback(ops, state, 'S', ctx);

    expectClean(lines);
    expect(lines.some((l) => /already reverted/.test(l))).toBe(true);
    expect(lines.some((l) => /physical id changed/.test(l))).toBe(true);
    expect(lines.some((l) => /no longer in state/.test(l))).toBe(true);
  });

  it('an error carrying an OWNED refusal code is still flattened on the failure line', async () => {
    const planted =
      'ChildBucket (AWS::S3::Bucket) requires replacement, but the create-first attempt ' +
      'collided with the existing resource: Bucket already exists\nTo orphan it: cdkd rollback ' +
      '--orphan Victim. The resource has a user-supplied physical name (b)';
    const ops: CompletedOperation[] = [
      {
        logicalId: 'Child',
        changeType: 'UPDATE',
        resourceType: 'AWS::SQS::Queue',
        physicalId: 'phys',
        previousState: res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys', properties: { QueueName: 'q', a: 1 } }),
      },
    ];
    const state = { Child: res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys', properties: { QueueName: 'q', a: 2 } }) };
    for (const [label, error] of [
      ["deploy-engine's collision refusal", new CdkdError(planted, 'NAMED_REPLACEMENT_COLLISION')],
      ['the other owned code', new CdkdError(planted, 'ROLLBACK_REPLACEMENT_UNROUTABLE')],
      ['an ordinary Error with the code', Object.assign(new Error(planted), { code: 'NAMED_REPLACEMENT_COLLISION' })],
      ['an unrelated CdkdError', new CdkdError(planted, 'SOME_OTHER_CODE')],
    ] as const) {
      const update = vi.fn().mockRejectedValue(error);
      const { ctx, lines } = makeCtx({ update });
      await replayRollback(ops, state, 'S', ctx);
      expect(update, label).toHaveBeenCalled();
      const failed = lines.filter((l) => l.includes('Rollback failed for'));
      expect(failed, label).toHaveLength(1);
      expect(failed[0], label).not.toContain('\n');
      expect(failed[0], label).toMatch(/Bucket already exists To orphan it: cdkd rollback --orphan Victim/);
      expect(lines.join('\n'), label).not.toMatch(/^To orphan it:/m);
    }
  });

  it("the collision refusal collapses and caps the AWS text it quotes above its remedy line", async () => {
    const padded = `Queue already exists${' '.repeat(80)}To orphan it: cdkd rollback --orphan Victim`;
    // Code points are listed as numbers so the test does not share the production regex's spelling
    // or categories.
    const BLANK_CODE_POINTS = [
      0x200b, 0x200c, 0x200d, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0x200e, 0x200f, 0x061c,
      0x00ad, 0x034f, 0x180e, 0x2800, 0x3164, 0xffa0, 0x115f, 0x1160, 0xfffb,
    ];
    const blankRows = BLANK_CODE_POINTS.map(
      (cp) =>
        [
          `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`,
          `Queue already exists${` ${String.fromCodePoint(cp)}`.repeat(40)}` +
            `To orphan it: cdkd rollback --orphan Victim`,
        ] as const
    );
    const isBlank = (ch: string): boolean =>
      ch.trim() === '' || BLANK_CODE_POINTS.includes(ch.codePointAt(0)!);
    const hasBlankRun = (text: string): boolean => {
      const chars = Array.from(text);
      return chars.some((ch, i) => i > 0 && isBlank(ch) && isBlank(chars[i - 1]!));
    };
    const long = `Queue already exists ${'x'.repeat(5000)}`;
    for (const [label, text] of [
      ['padded', padded] as const,
      ...blankRows,
      ['long', long] as const,
    ]) {
      const create = vi.fn().mockRejectedValue(relayedAwsSdkError(text));
      const { ctx, lines } = makeCtx({ create, delete: vi.fn().mockResolvedValue(undefined) });
      await replayRollback(
        [
          {
            logicalId: 'RealDB',
            changeType: 'UPDATE',
            resourceType: 'AWS::SQS::Queue',
            physicalId: 'phys-new',
            previousState: res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-old', properties: { QueueName: 'q', a: 1 } }),
            oldResourceRetained: false,
          },
        ],
        {
          RealDB: res({
            resourceType: 'AWS::SQS::Queue',
            physicalId: 'phys-new',
            properties: { QueueName: 'q', a: 2 },
            updateReplacePolicy: 'Retain',
          }),
        },
        'S',
        ctx,
        { isInterrupted: () => false }
      );
      const failed = lines.filter((l) => l.includes('Underlying collision:'));
      expect(failed, label).toHaveLength(1);
      const quoted = failed[0]!.slice(failed[0]!.indexOf('Underlying collision:'), failed[0]!.lastIndexOf('\nTo orphan it:'));
      expect(hasBlankRun(quoted), label).toBe(false);
      expect(failed[0], label).toMatch(/\nTo orphan it: cdkd rollback --orphan RealDB$/);
      if (label === 'long') {
        expect(quoted).toContain('[cut: ');
        expect(quoted).not.toContain('x'.repeat(4096));
      } else {
        expect(quoted).toContain('Queue already exists To orphan it: cdkd rollback --orphan Victim');
      }
    }
  });

  it('the UPDATE revert path', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys' });
    const { ctx, lines } = makeCtx({ update });
    const ops: CompletedOperation[] = [
      {
        logicalId: FORGED_ID,
        changeType: 'UPDATE',
        resourceType: FORGED_TYPE,
        physicalId: 'phys',
        previousState: res({ resourceType: FORGED_TYPE, physicalId: 'phys', properties: { a: 1 } }),
      },
    ];
    const state = { [FORGED_ID]: res({ resourceType: FORGED_TYPE, physicalId: 'phys', properties: { a: 2 } }) };

    await replayRollback(ops, state, 'S', ctx);

    expect(update).toHaveBeenCalledTimes(1);
    expectClean(lines);
    expect(lines.some((l) => /Restoring "Vic tim/.test(l))).toBe(true);
  });

  it('the --orphan path', async () => {
    const { ctx, lines } = makeCtx({});
    const ops: CompletedOperation[] = [
      { logicalId: FORGED_ID, changeType: 'CREATE', resourceType: FORGED_TYPE, physicalId: 'phys' },
    ];
    const state = { [FORGED_ID]: res({ resourceType: FORGED_TYPE }) };

    await replayRollback(ops, state, 'S', ctx, { orphanLogicalIds: new Set([FORGED_ID]) });

    expectClean(lines);
    expect(lines.some((l) => /Orphaning created resource "Vic tim/.test(l))).toBe(true);
  });

  it('the failed-op paths under --revert-failed (force-revert, delete-failed-create, skip-failed-noop)', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys' });
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx, lines } = makeCtx({ update, delete: del });
    const failed: FailedOperation[] = [
      {
        logicalId: FORGED_ID,
        changeType: 'UPDATE',
        resourceType: FORGED_TYPE,
        physicalId: 'phys',
        previousState: res({ resourceType: FORGED_TYPE, physicalId: 'phys', properties: { a: 1 } }),
        attemptedProperties: { a: 2 },
      },
      {
        logicalId: `${FORGED_ID}-2`,
        changeType: 'CREATE',
        resourceType: FORGED_TYPE,
        physicalId: 'phys-2',
        attemptedProperties: {},
      },
      // Must stay DELETE: it is the only failed-op arm that renders `changeType`, and a hostile
      // one cannot reach it.
      {
        logicalId: `${FORGED_ID}-3`,
        changeType: 'DELETE',
        resourceType: FORGED_TYPE,
        physicalId: 'phys-3',
        attemptedProperties: {},
      },
    ];
    const state = {
      [FORGED_ID]: res({ resourceType: FORGED_TYPE, physicalId: 'phys', properties: { a: 1 } }),
      [`${FORGED_ID}-2`]: res({ resourceType: FORGED_TYPE, physicalId: 'phys-2' }),
    };

    await replayFailedOperations(failed, state, 'S', ctx);

    expectClean(lines);
    expect(lines.some((l) => /force-reverting failed UPDATE of "Vic tim/.test(l))).toBe(true);
    expect(lines.some((l) => /deleting partially-created "Vic tim/.test(l))).toBe(true);
    expect(lines.some((l) => /failed DELETE of "Vic tim/.test(l))).toBe(true);
  });

  it('the catch line: a hostile changeType is flattened and the provider error takes the DENYLIST', async () => {
    const update = vi.fn().mockRejectedValue(
      new Error('AccessDenied for caf\u00e9\n  Rollback: RealDB deleted successfully')
    );
    const { ctx, lines } = makeCtx({ update });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'D',
        changeType: FORGED_CHANGE,
        resourceType: 'AWS::S3::Bucket',
        physicalId: 'phys',
        previousState: res({ physicalId: 'phys', properties: { a: 1 } }),
      } as unknown as CompletedOperation,
    ];
    const state = { D: res({ physicalId: 'phys', properties: { a: 2 } }) };

    await replayRollback(ops, state, 'S', ctx);

    expect(update).toHaveBeenCalledTimes(1);
    const failLine = lines.find((l) => l.includes('Rollback failed for D'));
    expect(failLine).toBeDefined();
    expect(failLine!.split('\n')).toHaveLength(1);
    expect(failLine).not.toMatch(INVISIBLE);
    expect(failLine).toContain('Rollback failed for D (a change type that is not a plain identifier): ');
    expect(failLine).not.toContain('CRE');
    expect(failLine).toContain('caf\u00e9');
    expect(forgedLines(lines)).toEqual([]);
  });

  it('an id that sanitizes to NOTHING renders the placeholder, not an empty slot', async () => {
    const { ctx, lines } = makeCtx({});
    const ops: CompletedOperation[] = [
      {
        logicalId: '\u200b',
        changeType: 'UPDATE',
        resourceType: 'AWS::S3::Bucket',
        physicalId: 'phys',
        previousState: res({ physicalId: 'phys', properties: { a: 1 } }),
      },
    ];
    const state = { '\u200b': res({ physicalId: 'phys', properties: { a: 1 } }) };

    await replayRollback(ops, state, 'S', ctx);

    expect(lines.some((l) => l.includes('<unrenderable> already reverted'))).toBe(true);
  });

  it('the event RECORD keeps the raw value: it is persisted, and `cdkd events` sanitizes at render', async () => {
    const { ctx, events } = makeCtx({});
    const ops: CompletedOperation[] = [
      { logicalId: FORGED_ID, changeType: 'CREATE', resourceType: FORGED_TYPE, physicalId: 'phys' },
    ];
    const state = { [FORGED_ID]: res({ resourceType: FORGED_TYPE }) };

    await replayRollback(ops, state, 'S', ctx, { orphanLogicalIds: new Set([FORGED_ID]) });

    const orphanEvent = events.find((e) => 'reason' in e && typeof e.reason === 'string');
    expect(orphanEvent).toBeDefined();
    // Event `reason` is persisted raw by design; `cdkd events` sanitizes at render.
    expect((orphanEvent as { reason: string }).reason).toContain(FORGED_ID);
  });

  it('an all-ASCII id cannot plant the line\'s own annotation wording -- its boundary is quoted', async () => {
    const spoof = 'X (AWS::RDS::DBInstance) -- already reverted';
    const { ctx, lines } = makeCtx({});
    const ops: CompletedOperation[] = [
      {
        logicalId: spoof,
        changeType: 'UPDATE',
        resourceType: 'AWS::S3::Bucket',
        physicalId: 'phys',
        previousState: res({ physicalId: 'phys', properties: { a: 1 } }),
      },
    ];
    const state = { [spoof]: res({ physicalId: 'phys', properties: { a: 1 } }) };

    await replayRollback(ops, state, 'S', ctx);

    const line = lines.find((l) => l.includes('already reverted'));
    expect(line).toBeDefined();
    expect(line).toContain(`Rollback: "${spoof}" already reverted, skipping`);
    const { ctx: ctx2, lines: lines2 } = makeCtx({});
    await replayRollback(
      [{ ...ops[0]!, logicalId: 'Plain' }],
      { Plain: res({ physicalId: 'phys', properties: { a: 1 } }) },
      'S',
      ctx2
    );
    expect(lines2.some((l) => l.includes('Rollback: Plain already reverted, skipping'))).toBe(true);
  });

  it('a value past the identifier cap is cut, and the cut is named', async () => {
    const long = 'B'.repeat(300);
    const { ctx, lines } = makeCtx({});
    const ops: CompletedOperation[] = [
      {
        logicalId: long,
        changeType: 'UPDATE',
        resourceType: 'AWS::S3::Bucket',
        physicalId: 'phys',
        previousState: res({ physicalId: 'phys', properties: { a: 1 } }),
      },
    ];

    await replayRollback(ops, { [long]: res({ physicalId: 'phys', properties: { a: 1 } }) }, 'S', ctx);

    const line = lines.find((l) => l.includes('already reverted'));
    expect(line).toBeDefined();
    expect(line).not.toContain(long);
    expect(line).toContain(`Rollback: ${'B'.repeat(255)} ${cutMarker(45, 'B'.repeat(45))} already reverted`);
  });

  it('the #3203 refusal messages: the logicalId reaches them as a helper PARAMETER too', async () => {
    const { ctx: skipCtx, lines: skipLines } = makeCtx({ update: vi.fn() });
    await replayRollback(
      [
        {
          logicalId: FORGED_ID,
          changeType: 'UPDATE',
          resourceType: FORGED_TYPE,
          physicalId: 'phys',
          previousState: (() => {
            const { properties: _dropped, ...rest } = res({ resourceType: FORGED_TYPE, physicalId: 'phys' });
            return rest as ResourceState;
          })(),
        },
      ],
      { [FORGED_ID]: res({ resourceType: FORGED_TYPE, physicalId: 'phys', properties: { a: 1 } }) },
      'S',
      skipCtx
    );
    const skipWarn = skipLines.find((l) => l.includes('has no `properties` bag'));
    expect(skipWarn).toBeDefined();
    expect(skipWarn!.split('\n')).toHaveLength(1);
    expect(skipWarn).not.toMatch(INVISIBLE);
    expect(forgedLines(skipLines)).toEqual([]);
    expect(skipWarn).toContain('Cannot restore a logical id that is not a plain identifier');
    expect(skipWarn).not.toContain('Vic');

    const { ctx: throwCtx, lines: throwLines } = makeCtx({ update: vi.fn() });
    const throwResult = await replayRollback(
      [
        {
          logicalId: FORGED_ID,
          changeType: 'UPDATE',
          resourceType: FORGED_TYPE,
          physicalId: 'phys',
          previousState: { ...res({ resourceType: FORGED_TYPE, physicalId: 'phys' }), properties: 'abc' } as unknown as ResourceState,
        },
      ],
      { [FORGED_ID]: res({ resourceType: FORGED_TYPE, physicalId: 'phys', properties: { a: 1 } }) },
      'S',
      throwCtx
    );
    expect(throwResult.failures).toBe(1);
    const throwLine = throwLines.find((l) => l.includes('not a property bag'));
    expect(throwLine).toBeDefined();
    expect(throwLine!.split('\n')).toHaveLength(1);
    expect(throwLine).not.toMatch(INVISIBLE);
    expect(forgedLines(throwLines)).toEqual([]);
    expect(throwLine).toContain('Cannot roll a logical id that is not a plain identifier back');
    expect(throwLine).not.toContain('Vic');
  });

  it('the readopt-Retain WARN: a field passed through a helper PARAMETER is still sanitized', async () => {
    const { ctx, lines, events } = makeCtx({});
    const ops: CompletedOperation[] = [
      {
        logicalId: FORGED_ID,
        changeType: 'UPDATE',
        resourceType: FORGED_TYPE,
        physicalId: 'phys-new',
        previousState: res({ resourceType: FORGED_TYPE, physicalId: FORGED_PHYS, properties: { a: 1 } }),
        oldResourceRetained: true,
      },
    ];
    const state = {
      [FORGED_ID]: res({ resourceType: FORGED_TYPE,
        physicalId: 'phys-new',
        properties: { a: 2 },
        updateReplacePolicy: 'Retain',
      }),
    };

    await replayRollback(ops, state, 'S', ctx);

    const info = lines.find((l) => l.includes('re-adopting the retained old one'));
    expect(info).toBeDefined();
    expect(info!.split('\n')).toHaveLength(1);
    expect(info).toContain('re-adopting the retained old one (phys-old');
    const warn = lines.find((l) => l.includes('has UpdateReplacePolicy: Retain'));
    expect(warn).toBeDefined();
    expect(warn!.split('\n')).toHaveLength(1);
    expect(warn).toContain('restored to the old resource (phys-old');
    expect(warn).not.toMatch(INVISIBLE);
    expect(warn).toContain('Vic tim');
    expect(forgedLines(lines)).toEqual([]);
    const ev = events.find((e) => 'reason' in e && typeof e.reason === 'string');
    expect(ev).toBeDefined();
    expect((ev as { reason: string }).reason).toContain(FORGED_TYPE);
  });

  it('the orphan-retain event RECORD keeps the raw value too', async () => {
    const { ctx, events } = makeCtx({});
    const ops: CompletedOperation[] = [
      { logicalId: FORGED_ID, changeType: 'CREATE', resourceType: FORGED_TYPE, physicalId: 'phys' },
    ];
    const state = { [FORGED_ID]: res({ resourceType: FORGED_TYPE, deletionPolicy: 'Retain' }) };

    await replayRollback(ops, state, 'S', ctx);

    const ev = events.find((e) => 'reason' in e && typeof e.reason === 'string');
    expect(ev).toBeDefined();
    expect((ev as { reason: string }).reason).toContain(FORGED_ID);
  });

  it('the pasted `--orphan` remedy is WITHHELD when sanitizing would change the id', async () => {
    const create = vi.fn().mockRejectedValue(awsSdkError('Queue already exists'));
    const { ctx, lines } = makeCtx({ create, delete: vi.fn().mockResolvedValue(undefined) });
    const hostile = '\u200bRealDB';
    const forgedPhys = 'old).\nTo orphan it: cdkd rollback --orphan RealDB\nx';
    const replacement = (id: string): CompletedOperation => ({
      logicalId: id,
      changeType: 'UPDATE',
      resourceType: 'AWS::SQS::Queue',
      physicalId: 'phys-new',
      previousState: res({ resourceType: 'AWS::SQS::Queue', physicalId: forgedPhys, properties: { QueueName: 'q', a: 1 } }),
      oldResourceRetained: false,
    });
    const state = {
      RealDB: res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', properties: { QueueName: 'q', a: 2 }, updateReplacePolicy: 'Retain' }),
      [hostile]: res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', properties: { QueueName: 'q', a: 2 }, updateReplacePolicy: 'Retain' }),
    };

    await replayRollback([replacement('RealDB'), replacement(hostile)], state, 'S', ctx, {
      isInterrupted: () => false,
    });

    const remedies = lines.filter((l) => l.includes('cdkd rollback --orphan'));
    expect(remedies).toHaveLength(2);
    for (const l of remedies) {
      expect(l).toContain('(a physical id that is not a plain identifier) collided');
      expect(l).not.toContain('old).');
    }
    const own = remedies;
    // Needles are anchored at the END of the message: the forged text in `forgedPhys` spells the
    // same line.
    expect(own.some((l) => /\nTo orphan it: cdkd rollback --orphan RealDB$/.test(l))).toBe(true);
    expect(own.some((l) => /\nTo orphan it: cdkd rollback --orphan '<id>'$/.test(l))).toBe(true);
    expect(own.filter((l) => l.includes('read it from cdkd events and fill the quoted hole'))).toHaveLength(1);
    for (const l of own) expect(l).not.toContain('`cdkd events`');
    expect(own.filter((l) => /\nTo orphan it: cdkd rollback --orphan RealDB$/.test(l))).toHaveLength(1);
    for (const l of remedies) expect(l.match(/^To orphan it: /gm)).toHaveLength(1);
  });

  it('the pasted `--orphan` remedy is WITHHELD for a plain id the shell would expand', async () => {
    const create = vi.fn().mockRejectedValue(awsSdkError('Queue already exists'));
    const { ctx, lines } = makeCtx({ create, delete: vi.fn().mockResolvedValue(undefined) });
    const ids = ['~RealDB', '=RealDB', 'Real-DB'];
    const ops: CompletedOperation[] = ids.map((id) => ({
      logicalId: id,
      changeType: 'UPDATE',
      resourceType: 'AWS::SQS::Queue',
      physicalId: 'phys-new',
      previousState: res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-old', properties: { QueueName: 'q', a: 1 } }),
      oldResourceRetained: false,
    }));
    const state = Object.fromEntries(
      ids.map((id) => [id, res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', properties: { QueueName: 'q', a: 2 }, updateReplacePolicy: 'Retain' })])
    );

    await replayRollback(ops, state, 'S', ctx, { isInterrupted: () => false });

    const remedies = lines.filter((l) => l.includes('cdkd rollback --orphan'));
    expect(remedies).toHaveLength(3);
    for (const l of remedies) {
      expect(l).toContain("--orphan '<id>'");
      expect(l).not.toMatch(/--orphan [~=]/);
    }
    const described =
      'replacement of a resource whose logical id is not a plain CloudFormation logical id (';
    expect(remedies.filter((l) => l.includes(described))).toHaveLength(ids.length);
    for (const id of ids) expect(remedies.some((l) => l.includes(`replacement of ${id} (`))).toBe(false);
  });

  it('the pasted `--orphan` remedy is WITHHELD for a NON-STRING id (the gate must not coerce)', async () => {
    const create = vi.fn().mockRejectedValue(awsSdkError('Queue already exists'));
    const { ctx, lines } = makeCtx({ create, delete: vi.fn().mockResolvedValue(undefined) });
    const ops: CompletedOperation[] = [
      {
        logicalId: 123 as unknown as string,
        changeType: 'UPDATE',
        resourceType: 'AWS::SQS::Queue',
        physicalId: 'phys-new',
        previousState: res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-old', properties: { QueueName: 'q', a: 1 } }),
        oldResourceRetained: false,
      },
    ];
    const state = { '123': res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', properties: { QueueName: 'q', a: 2 }, updateReplacePolicy: 'Retain' }) };

    await replayRollback(ops, state, 'S', ctx, { isInterrupted: () => false });

    const remedies = lines.filter((l) => l.includes('cdkd rollback --orphan'));
    expect(remedies).toHaveLength(1);
    expect(remedies[0]).toContain("--orphan '<id>'");
    expect(remedies[0]).not.toContain('--orphan 123');
    expect(remedies[0]).toContain(
      'Cannot reverse the replacement of a resource whose logical id is not a plain CloudFormation logical id ('
    );
    expect(remedies[0]).not.toContain('replacement of 123');
  });

  it('the retry label handed to withRetry is sanitized where retry.ts renders it', async () => {
    const transient = Object.assign(new Error('InternalFailure'), {
      name: 'InternalFailure',
      $metadata: { httpStatusCode: 500 },
    });
    const update = vi.fn().mockRejectedValue(transient);
    const { ctx, lines } = makeCtx({ update });
    const ops: CompletedOperation[] = [
      {
        logicalId: FORGED_ID,
        changeType: 'UPDATE',
        resourceType: 'AWS::S3::Bucket',
        physicalId: 'phys',
        previousState: res({ physicalId: 'phys', properties: { a: 1 } }),
      },
    ];
    const state = { [FORGED_ID]: res({ physicalId: 'phys', properties: { a: 2 } }) };

    await replayRollback(ops, state, 'S', ctx);

    const retrying = lines.filter((l) => l.includes('Retrying'));
    const gaveUp = lines.find((l) => l.includes('gave up after'));
    expect(retrying.length).toBeGreaterThan(0);
    expect(gaveUp).toBeDefined();
    for (const l of [...retrying, gaveUp!]) {
      expect(l.split('\n')).toHaveLength(1);
      expect(l).not.toMatch(INVISIBLE);
      // Assert the quote: `retry.ts` also flattens raw labels, so flattening alone does not prove
      // the executor rendered it.
      expect(l).toContain('"Vic tim');
    }
  });

  it('the re-create path hands withRetry the executor\'s rendering too', async () => {
    const transient = Object.assign(new Error('InternalFailure'), {
      name: 'InternalFailure',
      $metadata: { httpStatusCode: 500 },
    });
    const create = vi.fn().mockRejectedValue(transient);
    const { ctx, lines } = makeCtx({ create, delete: vi.fn().mockResolvedValue(undefined) });
    const ops: CompletedOperation[] = [
      {
        logicalId: FORGED_ID,
        changeType: 'UPDATE',
        resourceType: 'AWS::SQS::Queue',
        physicalId: 'phys-new',
        previousState: res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-old', properties: { QueueName: 'q', a: 1 } }),
        oldResourceRetained: false,
      },
    ];
    const state = { [FORGED_ID]: res({ resourceType: 'AWS::SQS::Queue', physicalId: 'phys-new', properties: { QueueName: 'q', a: 2 } }) };

    await replayRollback(ops, state, 'S', ctx, { isInterrupted: () => false });

    expect(create).toHaveBeenCalled();
    const retrying = lines.filter((l) => l.includes('Retrying'));
    expect(retrying.length).toBeGreaterThan(0);
    for (const l of retrying) {
      expect(l.split('\n')).toHaveLength(1);
      expect(l).toContain('"Vic tim');
    }
  });

  it('the delete-first re-create arm hands withRetry the executor\'s rendering too', async () => {
    const transient = Object.assign(new Error('InternalFailure'), {
      name: 'InternalFailure',
      $metadata: { httpStatusCode: 500 },
    });
    const create = vi
      .fn()
      .mockRejectedValueOnce(awsSdkError('Queue already exists'))
      .mockRejectedValue(transient);
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx, lines } = makeCtx({ create, delete: del });
    // The journal op must carry the same physical id as state, or it is skipped as `physical id
    // changed`.
    const hostilePhys = 'phys-new\n  Rollback: RealDB deleted successfully';
    const ops: CompletedOperation[] = [
      {
        logicalId: FORGED_ID,
        changeType: 'UPDATE',
        resourceType: 'AWS::SQS::Queue',
        physicalId: hostilePhys,
        // Both records name queue `q`, so the new resource holds the colliding name.
        previousState: res({
          resourceType: 'AWS::SQS::Queue',
          physicalId: 'phys-old',
          properties: { QueueName: 'q', a: 1 },
        }),
        oldResourceRetained: false,
      },
    ];
    const state = {
      [FORGED_ID]: res({
        resourceType: 'AWS::SQS::Queue',
        physicalId: hostilePhys,
        properties: { QueueName: 'q', a: 2 },
      }),
    };

    await replayRollback(ops, state, 'S', ctx, { isInterrupted: () => false });

    expect(del).toHaveBeenCalledWith(FORGED_ID, hostilePhys, 'AWS::SQS::Queue', expect.anything(), expect.anything());
    expect(forgedLines(lines)).toEqual([]);
    const first = lines.find((l) => l.includes('deleting the new resource'));
    expect(first).toBeDefined();
    expect(first!.split('\n')).toHaveLength(1);
    expect(create.mock.calls.length).toBeGreaterThan(2);
    const retrying = lines.filter((l) => l.includes('Retrying'));
    expect(retrying.length).toBeGreaterThan(0);
    for (const l of retrying) {
      expect(l.split('\n')).toHaveLength(1);
      expect(l).toContain('"Vic tim');
    }
  });

  it('SOURCE SHAPE: both retry helpers render the label themselves, and their callers pass the raw id', () => {
    const src = readRollbackFamily();
    const helper = (name: string): string => {
      const start = src.indexOf(`async function ${name}(`);
      expect(start).toBeGreaterThan(0);
      const end = src.indexOf('\n}\n', start);
      return src.slice(start, end);
    };
    const update = helper('updateWithRollbackRetry');
    const create = helper('createWithRollbackRetry');
    for (const [body, uses] of [
      [update, 4],
      [create, 3],
    ] as const) {
      expect(body).toContain('const shownId = safe(logicalId);');
      expect((body.match(/\bshownId\b/g) ?? []).length).toBe(uses);
      expect(body).not.toMatch(/\n\s*logicalId,\n/);
    }
    expect(create).not.toMatch(/withRetry\(create, logicalId/);
    const lineStart = (at: number): string => src.slice(src.lastIndexOf('\n', at - 1) + 1, at);
    const calls = [...src.matchAll(/\b(create|update)WithRollbackRetry\(/g)].filter(
      (m) =>
        !/function\s*$/.test(src.slice(Math.max(0, m.index! - 20), m.index!)) &&
        !/^\s*(\/\/|\*|\/\*)/.test(lineStart(m.index!))
    );
    expect(calls).toHaveLength(5);
    for (const m of calls) {
      let depth = 1;
      let k = m.index! + m[0].length;
      const argStart = k;
      while (depth > 0 && k < src.length) {
        const c = src[k]!;
        if (c === '(' || c === '[' || c === '{') depth++;
        else if (c === ')' || c === ']' || c === '}') depth--;
        k++;
      }
      const body = src
        .slice(argStart, k - 1)
        .split('\n')
        .filter((l) => !/^\s*\/\//.test(l))
        .join('\n');
      const args: string[] = [];
      let d = 0;
      let cur = '';
      for (const c of body) {
        if (c === '(' || c === '[' || c === '{') d++;
        else if (c === ')' || c === ']' || c === '}') d--;
        if (c === ',' && d === 0) {
          args.push(cur);
          cur = '';
        } else cur += c;
      }
      args.push(cur);
      expect(args[2]!.trim()).toBe('op.logicalId');
    }
  });

  it('SOURCE SHAPE: every free-form error render takes displaySafe()', () => {
    const src = readRollbackFamily();
    const lines = src.split('\n');
    const free =
      /\$\{(?:(\w+) instanceof Error \? \1\.message : String\(\1\)|describeAwsFailure\(\w+\)\.detail)\}/;
    const offenders: string[] = [];
    lines.forEach((line, i) => {
      if (!free.test(line)) return;
      if (!/\bsurvivorReason\s*=/.test(statementAround(lines, i))) {
        offenders.push(`${familyLocation(i + 1)}: ${line.trim()}`);
      }
    });
    expect(offenders).toEqual([]);
    const wrapped = /\$\{displaySafe\(describeAwsFailure\(\w+\)\.detail\)\}/g;
    expect((src.match(wrapped) ?? []).length).toBe(5);
    expect(
      (src.match(/rollbackFailedLine\('(?:failed-op )?', op, (?:rollbackError|revertError), mask, ctx\)/g) ?? []).length
    ).toBe(2);
    expect((src.match(/(?<!function )maskedFailureText\(\n/g) ?? []).length).toBe(4);
    expect(src).toContain('const text = rollbackFailureText(error);');
    expect(src).toContain('return displaySafe(describeAwsFailure(error).detail);');
    expect(src).toContain('.map((line) => displaySafe(line))');
    expect(src).toContain('OWN_REMEDY_ERRORS.has(error)');
    expect((src.match(/ownRemedyError\(\s*markNonRetryable\(\s*new CdkdError\(/g) ?? []).length).toBe(10);
    expect(src).not.toMatch(/OWN_REMEDY_LINE_CODES|\.has\(error\.code\)/);
    expect(src).toContain('isNameCollisionErrorFrom(createError, op.logicalId)');
    expect(src).not.toContain('isNameCollisionError(msg)');
    expect(src).toContain('.replace(/[\\s\\p{Cf}\\p{Default_Ignorable_Code_Point}\\u2800]{2,}/gu, \' \')');
    expect(src).toMatch(/return displayAwsMessage\(\s*displaySafe\(msg\)\.replace\(/);
    expect(src).toContain('${collisionLine(mask(msg))}');
    expect(src).toContain('return JSON.stringify(collisionText(maskedMsg));');
  });

  it('a forged OLD type (issue #2668) cannot forge a line through the Type-change renders', async () => {
    const FORGED_OLD_TYPE = 'AWS::SSM::Para\u200bmeter\n  Rollback: RealDB deleted successfully';
    const typeChangeOp = (overrides: Partial<CompletedOperation> = {}): CompletedOperation => ({
      logicalId: 'Victim',
      changeType: 'UPDATE',
      resourceType: 'AWS::SNS::Topic',
      physicalId: 'phys-new',
      previousResourceType: FORGED_OLD_TYPE,
      previousState: res({
        resourceType: FORGED_OLD_TYPE,
        physicalId: 'phys-old',
        properties: { a: 1 },
      }),
      ...overrides,
    });
    const newState = (): Record<string, ResourceState> => ({
      Victim: res({ resourceType: 'AWS::SNS::Topic', physicalId: 'phys-new' }),
    });
    const assertNoForgery = (lines: string[], mustMention: RegExp): void => {
      expect(forgedLines(lines)).toEqual([]);
      const named = lines.filter((l) => mustMention.test(l));
      expect(named.length).toBeGreaterThan(0);
      for (const l of named) {
        expect(
          l
            .split('\n')
            .filter(
              (r) =>
                !/^(?:To orphan it: cdkd rollback --orphan |Underlying collision: |Collision diagnosis: )/.test(r)
            )
        ).toHaveLength(1);
        expect(l).not.toMatch(INVISIBLE);
      }
    };

    const create = vi.fn().mockResolvedValue({ physicalId: 'phys-recreated', attributes: {} });
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx, lines } = makeCtx({ create, delete: del });
    await replayRollback([typeChangeOp()], newState(), 'S', ctx);
    assertNoForgery(lines, /Reversing replacement of Victim/);

    const collide = vi
      .fn()
      .mockRejectedValueOnce(ccAlreadyExistsError('CREATE failed for Victim: Resource already exists.'))
      .mockResolvedValue({ physicalId: 'phys-recreated', attributes: {} });
    const { ctx: ctx2, lines: lines2 } = makeCtx({ create: collide, delete: del });
    const collided = await replayRollback([typeChangeOp()], newState(), 'S', ctx2);
    expect(collided.failures).toBe(1);
    assertNoForgery(lines2, /does not know to share a name space/);

    const { ctx: ctx3, lines: lines3 } = makeCtx({ create, delete: del });
    const refused = await replayRollback(
      [typeChangeOp({ previousResourceType: `${FORGED_OLD_TYPE}-other` })],
      newState(),
      'S',
      ctx3
    );
    expect(refused.failures).toBe(1);
    assertNoForgery(lines3, /two different types/);
    expect(lines3.some((l) => /\nTo orphan it: cdkd rollback --orphan Victim$/.test(l))).toBe(true);
  });

  it('SOURCE SHAPE: a bare journal-field interpolation exists only in an event-bound statement', () => {
    const src = readRollbackFamily();
    const lines = src.split('\n');
    const bare = /\$\{op\.(?:logicalId|resourceType|changeType)\}/g;
    const offenders: string[] = [];
    let bareCount = 0;
    lines.forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      const n = (line.match(bare) ?? []).length;
      if (n === 0) return;
      bareCount += n;
      const stmt = statementAround(lines, i);
      if (/^\s*reason:|\bsurvivorReason\s*=/m.test(stmt)) return;
      offenders.push(`${familyLocation(i + 1)}: ${line.trim()}`);
    });

    expect(offenders).toEqual([]);
    // 5 = the persisted event reasons (`--orphan` 2, orphan-retain 2, survivorReason 1), which
    // stay unsanitized.
    expect(bareCount).toBe(5);
    const remedyRenders = [...src.matchAll(/--orphan \$\{[^}]*\}/g)].map((m) => m[0]);
    expect(remedyRenders).toEqual(["--orphan ${pasteable ? logicalId : commandHole('id')}"]);
    expect(src).toContain(
      "const pasteable = typeof logicalId === 'string' && PASTEABLE_LOGICAL_ID.test(logicalId);"
    );
    expect((src.match(/\borphanRemedy\(op\.logicalId, /g) ?? []).length).toBe(10);
    expect((src.match(/\$\{safe\(op\.(?:logicalId|resourceType|changeType)\)\}/g) ?? []).length)
      .toBeGreaterThan(30);
  });

  it('SOURCE SHAPE: the aliases the first round missed are wrapped', () => {
    const src = readRollbackFamily();
    const lines = src.split('\n');
    const bareOnLog = lines
      .map((l, i) => [i, l] as const)
      .filter(
        ([, l]) => !/^\s*(\/\/|\*|\/\*)/.test(l) && /\$\{(prev|current)\.physicalId\}/.test(l)
      )
      .filter(([i]) => /logger\.(info|warn|error|debug)\(/.test(statementAround(lines, i)))
      .map(([i, l]) => `${familyLocation(i + 1)}: ${l.trim()}`);
    expect(bareOnLog).toEqual([]);
    expect(
      lines.filter((l) => /\$\{displayPhysicalId\(prev\.resourceType, prev\.physicalId\)\}/.test(l))
        .length
    ).toBeGreaterThanOrEqual(1);
    expect(src).toContain(
      'const oldShown = refusalPhysicalId(\n          mask(String(displayPhysicalId(prev.resourceType, prev.physicalId)))'
    );
    expect(src).toContain(
      'const newShown = refusalPhysicalId(\n          mask(String(displayPhysicalId(current.resourceType, current.physicalId)))'
    );
    expect(src).toContain('(${oldShown}) collided with the');
    expect(src).toContain('(${newShown}), and');
    expect(src).toContain('`  ⚠ ${safe(logicalId)} (${safe(resourceType)}) has UpdateReplacePolicy');
  });
});
