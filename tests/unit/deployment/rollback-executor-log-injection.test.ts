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
 * Issue [#3092](https://github.com/go-to-k/cdkd/issues/3092): every line this
 * executor logs about an operation names the operation's `logicalId` /
 * `resourceType` / `changeType`, and those come from `rollback-journal.json` —
 * a sibling of `state.json` in the same bucket, writable by anyone with
 * `s3:PutObject`, validated no more than an unchecked cast. cdkd's output is
 * line-oriented, so an injected newline invents a line that reads like one of
 * the executor's own. The executor runs under `cdkd rollback` AND under the
 * deploy engine's automatic rollback, so these lines print on every failed
 * deploy.
 *
 * Two dimensions per site, as go-to-k/cdkd#3072 established one layer up. The
 * HOLE is the guard dropped; the CLASS is `asciiOnly` swapped for the denylist,
 * which still removes a newline but leaves the invisible formatters — so every
 * hostile value carries a zero-width space, since a control byte is in BOTH
 * classes and discriminates neither. A third arm is the SAME-LINE spoof no
 * allowlist can see — an all-ASCII id carrying the line's own annotation
 * wording — answered by `displayIdent`'s boundary quoting, and a fourth the
 * length cap; both have a case here and a direct one in
 * `tests/unit/utils/display-safe.test.ts`.
 *
 * What is deliberately NOT asserted sanitized: the `reason` strings handed to
 * `ctx.recordEvent`. Those are PERSISTED raw into `deployments/*.jsonl` and
 * `cdkd events` sanitizes them at render (`events.ts`); sanitizing them here
 * would put a display transform on a stored value. Two cases pin that they
 * stay raw, so a future "helpful" wrap is caught rather than absorbed.
 */

const CTRL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const INVISIBLE = /[\u200b-\u200f\ufeff]/;

// A forged line that reads exactly like one of the executor's own.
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
 * The statement enclosing line `i` of `lines`, with comment lines removed.
 *
 * Comment lines are TRANSPARENT: skipped on the walk back to the opener and
 * dropped from the returned text. Two earlier shapes were each defeated by a
 * comment, measured by review: walking raw lines let a `// reason:` comment
 * above an un-wrapped render satisfy the event-reason test, and BLANKING
 * comment lines made one inside a multi-line `logger.info(` read as the blank
 * line that ends a statement, so the opener was never reached.
 *
 * Known limitation: a block comment whose continuation lines do not start
 * with `*` is walked as code, so a boundary line inside one (blank, or ending
 * in `;` / `{` / `}`) still cuts the walk. The executor has no such comment (every block-comment
 * line starts with `*`), and the lines the fences guard also have runtime
 * cases; a new render hidden that way would be caught by neither fence.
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

/** Every line that names the operation, across all four levels. */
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
  // Removed, not censored: the operator still sees what the journal claimed.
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
    // The provider is called with the RAW id and type: sanitizing is display-only.
    expect(del.mock.calls[0]![0]).toBe(FORGED_ID);
    expectClean(lines);
    expect(lines.some((l) => /Deleting created resource "Vic tim/.test(l))).toBe(true);
    expect(lines.some((l) => /Vic tim .*deleted successfully/.test(l))).toBe(true);
  });

  it('the three SKIP paths (already reverted / physical id changed / absent)', async () => {
    const { ctx, lines } = makeCtx({});
    const ops: CompletedOperation[] = [
      // already reverted: UPDATE whose state already holds the previous state
      {
        logicalId: FORGED_ID,
        changeType: 'UPDATE',
        resourceType: FORGED_TYPE,
        physicalId: 'phys',
        previousState: res({ resourceType: FORGED_TYPE, physicalId: 'phys', properties: { a: 1 } }),
      },
      // mismatch: state has a DIFFERENT physical id than journaled
      {
        logicalId: `${FORGED_ID}-2`,
        changeType: 'UPDATE',
        resourceType: FORGED_TYPE,
        physicalId: 'phys-journaled',
        previousState: res({ resourceType: FORGED_TYPE, physicalId: 'phys-old', properties: { a: 1 } }),
      },
      // absent: not in state at all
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
    // `rollbackFailureText` renders per line ONLY the two refusal OBJECTS this
    // module registers, keyed on identity (M7 of the go-to-k/cdkd#3764
    // review): `deploy-engine.ts` throws a `CdkdError` with the same
    // `NAMED_REPLACEMENT_COLLISION` code and the raw AWS text in its message,
    // and a provider call that re-enters the deploy engine can deliver it here
    // with the code intact (the review measured it through a nested-stack
    // UPDATE revert, a route go-to-k/cdkd#3829 replaced). The
    // maintainer's measured payload is driven as that shape, and as an
    // ordinary `Error` and a `CdkdError` with the other owned code, each with
    // a planted newline spelling the genuine remedy's own label — every one
    // must stay a single line. A code-keyed trust passes the first straight
    // through.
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
    // M8 of the go-to-k/cdkd#3764 review: `displaySafe` keeps runs of spaces,
    // and the genuine `To orphan it:` line follows this text directly, so a
    // message padded with spaces wraps on screen into a lookalike row just
    // above it. Every whitespace run collapses to one space, and the text is
    // capped at `displayAwsMessage`'s bound.
    const padded = `Queue already exists${' '.repeat(80)}To orphan it: cdkd rollback --orphan Victim`;
    // M10 and its follow-up: characters that render BLANK but are outside
    // `\s`, interleaved with spaces, one row per code point — zero-width and
    // bidi format characters, U+00AD, U+034F, U+180E, and the one-column blanks
    // U+2800, U+3164, U+FFA0, U+115F / U+1160, and U+FFFB, a format character
    // that is not default-ignorable (the one row only `\p{Cf}` collapses).
    // Listed as NUMBERS, so the test does not share the production regex's
    // spelling or its categories.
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
    // A blank is whitespace or one of the listed code points; two adjacent
    // blanks are a run that renders as padding.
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
      // failed CREATE with no physical id recorded
      // A failed DELETE classifies `skip-failed-noop`, the one failed-op arm
      // that renders `changeType`. A HOSTILE changeType cannot reach it: the
      // classifier routes on the literal, and an unknown one lands on the
      // UPDATE arm, which does not render the field. The hostile changeType is
      // driven through the catch line in the free-form case below instead.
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
    // The only arm a HOSTILE changeType can reach: `classifyRollbackOp` routes
    // an unknown literal to `revert` when a previous state exists, the provider
    // throws, and the catch renders `(${changeType})` beside the SDK message.
    // The message is free prose, so it takes the denylist -- the newline goes
    // and an accented character SURVIVES, which is what makes `asciiOnly` the
    // wrong class for it.
    const update = vi.fn().mockRejectedValue(
      new Error('AccessDenied for caf\u00e9\n  Rollback: RealDB deleted successfully')
    );
    const { ctx, lines } = makeCtx({ update });
    const ops: CompletedOperation[] = [
      // The journal is an unchecked cast, so a hostile changeType is reachable
      // at runtime; it is not expressible in the union type, hence the cast.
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
    // The forged change type is described, not shown: the error text after
    // it can name a `cdkd` command on the same line (go-to-k/cdkd#4214).
    expect(failLine).toContain('Rollback failed for D (a change type that is not a plain identifier): ');
    expect(failLine).not.toContain('CRE');
    expect(failLine).toContain('caf\u00e9');
    expect(forgedLines(lines)).toEqual([]);
  });

  it('an id that sanitizes to NOTHING renders the placeholder, not an empty slot', async () => {
    // `logicalId: '\u200b'` is all invisibles. Without `|| UNRENDERABLE` the
    // line reads `Rollback:  already reverted` -- the id shown as ABSENT while
    // the replay keyed on the raw value. Same fallback as every twin predicate.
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
    // Sanitizing this would put a display transform on a stored value and
    // double it on the way out (`events.ts` runs `safeText` over it).
    expect((orphanEvent as { reason: string }).reason).toContain(FORGED_ID);
  });

  it('an all-ASCII id cannot plant the line\'s own annotation wording -- its boundary is quoted', async () => {
    // The same-line spoof the allowlist cannot see: no newline, no invisible,
    // just cdkd's own wording inside the value. `displayIdent` quotes a value
    // that is not a plain identifier, so the executor's line reads
    // `Rollback: "X (AWS::RDS::DBInstance) -- already reverted" already
    // reverted, skipping` and the reader can see where the id ends.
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
    // A legitimate id on the same arm renders exactly as before -- the quoting
    // is conditional, so no existing line, pin or fixture grep moves.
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
    // `requireRestorableBaseline` renders `${safe(logicalId)}` from its own
    // PARAMETER, so the source fence below -- which matches `${op.<field>}` --
    // cannot see it, and dropping `safe(` from it was measured 0 red across
    // `tests/unit/`. Same structural gap as the readopt case above, on a newer
    // helper; the planted-journal threat model (go-to-k/cdkd#3092) reaches both
    // of these arms, so the render is exercised rather than pattern-matched.
    //
    // Both halves, because they render independently: the SKIP warn (absent
    // bag) and the THROW (present but unusable).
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
    // DESCRIBED, not displayed: the warn's remedy names `cdkd deploy`, and a
    // line that shows an untrusted value carries no command
    // (go-to-k/cdkd#4214). The description is what keeps a same-line spoof
    // from reading as cdkd's own annotation, as the quoting did before.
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
    // Same on the throw render, which is a separate interpolation. The per-op
    // failure line's `Rollback failed for` head describes the id too
    // (go-to-k/cdkd#4214), so no copy of it is left anywhere on the line.
    expect(throwLine).toContain('Cannot roll a logical id that is not a plain identifier back');
    expect(throwLine).not.toContain('Vic');
  });

  it('the readopt-Retain WARN: a field passed through a helper PARAMETER is still sanitized', async () => {
    // The first round's population was every `${op.<field>}` interpolation --
    // and this line escaped it, because `retainedSurvivorMessages()` receives
    // the fields as PARAMETERS and renders them as `${logicalId}`. Reached with
    // no AWS call: a replacement op whose old resource the engine retained,
    // pointing at a state record that carries `UpdateReplacePolicy: Retain`
    // (CDK's default for stateful L2s), so the readopt arm keeps the new
    // resource too and warns about it.
    const { ctx, lines, events } = makeCtx({});
    const ops: CompletedOperation[] = [
      {
        logicalId: FORGED_ID,
        changeType: 'UPDATE',
        resourceType: FORGED_TYPE,
        physicalId: 'phys-new',
        // `prev = op.previousState` -- the alias the first round missed. Its
        // physical id reaches the arm's info line and the warn's stateClause.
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
    // The helper's REASON half is the persisted twin and keeps the raw value.
    const ev = events.find((e) => 'reason' in e && typeof e.reason === 'string');
    expect(ev).toBeDefined();
    expect((ev as { reason: string }).reason).toContain(FORGED_TYPE);
  });

  it('the orphan-retain event RECORD keeps the raw value too', async () => {
    // The second of the three event-bound `reason` strings (the `--orphan`
    // one is pinned above; the reverse-replacement `survivorReason` needs a
    // failed delete of the new resource and is covered by the source-shape
    // count below). `DeletionPolicy: Retain` on a rolled-back CREATE orphans
    // the resource instead of deleting it.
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
    // `safe()` trims, so `\u200bRealDB` and `RealDB` render identically -- and
    // this is a command the user is invited to paste. Two ops: a legitimate
    // `RealDB` and a hostile id that differs from it only by a leading
    // zero-width space. The remedy for the hostile one must not print an id
    // that pastes as the legitimate resource. Reached through the
    // name-collision refusal of a reverse-replacement.
    const create = vi.fn().mockRejectedValue(awsSdkError('Queue already exists'));
    const { ctx, lines } = makeCtx({ create, delete: vi.fn().mockResolvedValue(undefined) });
    const hostile = '\u200bRealDB';
    // The same message names the OLD physical id, also journal-sourced. A
    // planted one that reads as the remedy must not stand as a forged
    // `--orphan RealDB` AHEAD of the guarded one. It spells the remedy's OWN
    // shape — the labelled line — so the case also pins that the forged label
    // never starts a line: a physical id that is not plain is described, not
    // shown (go-to-k/cdkd#4214).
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

    // The planted physical id is described, so everything left is what the
    // executor itself said.
    const remedies = lines.filter((l) => l.includes('cdkd rollback --orphan'));
    expect(remedies).toHaveLength(2);
    for (const l of remedies) {
      expect(l).toContain('(a physical id that is not a plain identifier) collided');
      expect(l).not.toContain('old).');
    }
    const own = remedies;
    // The legitimate op prints its id; the hostile op prints the placeholder.
    //
    // Keyed on the remedy's labelled LAST line, which go-to-k/cdkd#3436 gave
    // it in place of a backtick-WRAPPED mid-sentence form (pasting a backtick
    // span is command SUBSTITUTION; an over-selection of a mid-sentence
    // command passes the next word as the stack argument). The FORGED text in
    // `forgedPhys` spells that same line, so the needles are anchored on the
    // END of the message, where only the executor's own line can be.
    expect(own.some((l) => /\nTo orphan it: cdkd rollback --orphan RealDB$/.test(l))).toBe(true);
    expect(own.some((l) => /\nTo orphan it: cdkd rollback --orphan '<id>'$/.test(l))).toBe(true);
    // The withheld arm's pointer to `cdkd events` is a third literal in the
    // same message, in the prose above the line; only the withheld message
    // carries it.
    expect(own.filter((l) => l.includes('read it from cdkd events and fill the quoted hole'))).toHaveLength(1);
    for (const l of own) expect(l).not.toContain('`cdkd events`');
    // And never the collapsed form that would paste as the legitimate resource,
    // nor a second line carrying the forged label: the planted id is not
    // printed, so `To orphan it:` starts exactly one line per message.
    expect(own.filter((l) => /\nTo orphan it: cdkd rollback --orphan RealDB$/.test(l))).toHaveLength(1);
    for (const l of remedies) expect(l.match(/^To orphan it: /gm)).toHaveLength(1);
  });

  it('the pasted `--orphan` remedy is WITHHELD for a plain id the shell would expand', async () => {
    // `~user` and `=x` are plain identifiers -- `safe()` is the identity on
    // them -- and the user's shell expands both before cdkd sees them. The
    // paste gate is CloudFormation's own logical-id charset, not identity.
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
      // `'<id>'`, not a bare `<id>` with a trailing backtick: the remedy lost
      // its backtick wrapper in go-to-k/cdkd#3436 and the placeholder gained
      // `commandHole`'s quotes, which are what make it inert when pasted.
      expect(l).toContain("--orphan '<id>'");
      expect(l).not.toMatch(/--orphan [~=]/);
    }
    // ...and the message's own text describes each id rather than showing it:
    // the block carries the command, and a block that displays an untrusted
    // value carries no pasteable command (go-to-k/cdkd#3950's S1 rule). The
    // same predicate gates both, so an id is on both or on neither.
    const described =
      'replacement of a resource whose logical id is not a plain CloudFormation logical id (';
    expect(remedies.filter((l) => l.includes(described))).toHaveLength(ids.length);
    for (const id of ids) expect(remedies.some((l) => l.includes(`replacement of ${id} (`))).toBe(false);
  });

  it('the pasted `--orphan` remedy is WITHHELD for a NON-STRING id (the gate must not coerce)', async () => {
    // `parseRollbackJournal` refuses a non-string `logicalId` (issue #3140),
    // but the deploy engine's in-process rollback reaches this executor with
    // ops it built itself, so the executor keeps its own guard. `RegExp.test`
    // coerces (`test(123)` -> "123" passes), and the property lookups coerce
    // the same way, so the op reaches the collision path with state keyed
    // `'123'` -- and the remedy would read `--orphan 123`, a command that
    // pastes but names nothing.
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
    // ...and the prose describes it rather than coercing it (go-to-k/cdkd#3950):
    // `refusalLogicalId` tests the type before its pattern.
    expect(remedies[0]).toContain(
      'Cannot reverse the replacement of a resource whose logical id is not a plain CloudFormation logical id ('
    );
    expect(remedies[0]).not.toContain('replacement of 123');
  });

  it('the retry label handed to withRetry is sanitized where retry.ts renders it', async () => {
    // `withRetry(op, logicalId, ...)` is a cross-module reader: `retry.ts`
    // names the operation in its give-up summary and its per-attempt debug
    // line. Sanitized ONCE at `withRetry`'s entry, so this and every other
    // caller inherit it. Driven with the REAL `withRetry` (the mock above only
    // makes its sleeps instant) and a transient error that exhausts it. Not
    // only flattened: the label is the executor's RENDERING (`safe()`), so it
    // carries the boundary quote -- `retry.ts` keeps the bare allowlist for
    // labels that are not identifiers, and the executor does not rely on it.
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
      // The QUOTE is what pins the executor's half: `retry.ts`'s own allowlist
      // flattens a raw label too, so flattening alone cannot tell "the
      // executor rendered it" from "retry.ts caught it". Only `displayIdent`
      // quotes, and only the executor calls it on this path.
      expect(l).toContain('"Vic tim');
    }
  });

  it('the re-create path hands withRetry the executor\'s rendering too', async () => {
    // `createWithRollbackRetry` is the create-side twin of the update helper
    // the case above drives; round 2 wrapped only the update side (measured by
    // review). A reverse-replacement whose re-create keeps failing transiently
    // exhausts the real `withRetry`, and its retry lines must carry the quote.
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
    // `createWithRollbackRetry` has TWO call sites: the create-first attempt
    // (the case above) and, after a name collision on a resource whose state
    // carries no `UpdateReplacePolicy: Retain`, the delete-new-then-re-create
    // arm. Round 3 wrapped both; only the first had a case (measured: the
    // second site's mutation was 0 red). One collision, then transient
    // failures: the delete releases the name and arm 2's retry lines print.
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
    // The NEW resource's physical id comes from state.json -- same bucket,
    // same trust class -- and the arm's first info line names it. The journal
    // op carries the same value: the classifier routes on the two agreeing
    // (a mismatch is the `physical id changed` skip).
    const hostilePhys = 'phys-new\n  Rollback: RealDB deleted successfully';
    const ops: CompletedOperation[] = [
      {
        logicalId: FORGED_ID,
        changeType: 'UPDATE',
        resourceType: 'AWS::SQS::Queue',
        physicalId: hostilePhys,
        // Both records name the queue `q`: the new one holds it (#3979).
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

    // The arm was reached: the new resource was deleted -- by its RAW physical
    // id, sanitizing is display-only -- and create re-tried.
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
    // The label is a bare ARGUMENT to `withRetry`, not a `${}` interpolation,
    // so the field fence above cannot see it. Each helper renders it once, so
    // a caller cannot forget; and a caller that pre-rendered it would hand a
    // quoted id to the helper, which is harmless today but would make the two
    // twins disagree about who owns the rule.
    const src = readRollbackFamily();
    const helper = (name: string): string => {
      const start = src.indexOf(`async function ${name}(`);
      expect(start).toBeGreaterThan(0);
      const end = src.indexOf('\n}\n', start);
      return src.slice(start, end);
    };
    const update = helper('updateWithRollbackRetry');
    const create = helper('createWithRollbackRetry');
    // Each helper renders the label once into `shownId`, and BOTH of its loops
    // take it (go-to-k/cdkd#6843 gave the update helper its outer loop, and its
    // settle-wait line a fourth use).
    for (const [body, uses] of [
      [update, 4],
      [create, 3],
    ] as const) {
      expect(body).toContain('const shownId = safe(logicalId);');
      expect((body.match(/\bshownId\b/g) ?? []).length).toBe(uses);
      expect(body).not.toMatch(/\n\s*logicalId,\n/);
    }
    expect(create).not.toMatch(/withRetry\(create, logicalId/);
    // callers: the raw id (the third argument), never a pre-rendered one.
    const lineStart = (at: number): string => src.slice(src.lastIndexOf('\n', at - 1) + 1, at);
    const calls = [...src.matchAll(/\b(create|update)WithRollbackRetry\(/g)].filter(
      (m) =>
        !/function\s*$/.test(src.slice(Math.max(0, m.index! - 20), m.index!)) &&
        // a comment spelling the call (with its paren) is not a call site
        !/^\s*(\/\/|\*|\/\*)/.test(lineStart(m.index!))
    );
    // go-to-k/cdkd#6958: the failed-op re-create of a deleted delete-first link is the fifth.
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
    // The static twin of the two free-form cases: every caught-value
    // interpolation in the executor (`describeAwsFailure(<x>).detail`, the
    // go-to-k/cdkd#3361 spelling of `<x>.message : String(<x>)`) must be wrapped, so the
    // reverse-replacement sites no unit case drives (a re-create failure, a
    // delete-new failure) are pinned by shape; the collision `msg` is pinned
    // by shape here too, beside the runtime case above that drives it.
    const src = readRollbackFamily();
    const lines = src.split('\n');
    const free =
      /\$\{(?:(\w+) instanceof Error \? \1\.message : String\(\1\)|describeAwsFailure\(\w+\)\.detail)\}/;
    // The single exception is the `survivorReason` string, which is PERSISTED
    // (an event) -- its render happens in `cdkd events`.
    const offenders: string[] = [];
    lines.forEach((line, i) => {
      if (!free.test(line)) return;
      if (!/\bsurvivorReason\s*=/.test(statementAround(lines, i))) {
        offenders.push(`${familyLocation(i + 1)}: ${line.trim()}`);
      }
    });
    expect(offenders).toEqual([]);
    const wrapped = /\$\{displaySafe\(describeAwsFailure\(\w+\)\.detail\)\}/g;
    // deleteError (warn) -- and the fence proves it read the file. The
    // re-create failure renders through `embeddedFailureText` since
    // go-to-k/cdkd#2319, its text `displaySafe`d at the throw. The two per-op failure lines (rollbackError, revertError) render
    // through `rollbackFailureText`, whose free-form arm is the same wrapped
    // render and whose other arm renders cdkd's OWN two refusals per LINE, so
    // their labelled `To orphan it:` remedy stays a line of its own on the
    // terminal (M1 of the go-to-k/cdkd#3764 review) while every line of it is
    // still sanitized. Both call sites, and both arms, are pinned by shape.
    // Two more since go-to-k/cdkd#6120: the delete of an id a rollback
    // `update()` moved off, and the state save after it settles.
    expect((src.match(wrapped) ?? []).length).toBe(3);
    // Since issue #4037 both call sites reach it through `maskedFailureText`,
    // via `rollbackFailedLine` since go-to-k/cdkd#7635, and so does the
    // inline-policy put-back's failure line (go-to-k/cdkd#4408) and a deferred
    // new-resource delete's (go-to-k/cdkd#5064).
    expect(
      (src.match(/rollbackFailedLine\('(?:failed-op )?', op, (?:rollbackError|revertError), mask, ctx\)/g) ?? []).length
    ).toBe(2);
    // go-to-k/cdkd#8636: plus the UPDATE arm of `rollbackFailedLine` (a marked delete).
    expect((src.match(/(?<!function )maskedFailureText\(\n/g) ?? []).length).toBe(4);
    expect(src).toContain('const text = rollbackFailureText(error);');
    expect(src).toContain('return displaySafe(describeAwsFailure(error).detail);');
    expect(src).toContain('.map((line) => displaySafe(line))');
    // The per-line arm is keyed on IDENTITY, and every one of this module's
    // refusals registers through `ownRemedyError` (M7 of the go-to-k/cdkd#3764
    // review; the unproven-holder refusal is #3979's, the unproven-copy
    // readopt refusal go-to-k/cdkd#4628's, the delete-first-blocked collision
    // refusal go-to-k/cdkd#4690's); no code-keyed trust remains.
    expect(src).toContain('OWN_REMEDY_ERRORS.has(error)');
    // A fifth since go-to-k/cdkd#4690: the collision route's refusal for an op
    // whose old properties name a resource the same deploy took away. A sixth
    // since go-to-k/cdkd#2631: the refusal to re-create an old resource whose
    // delete the deploy did not confirm when the read cannot tell.
    // A seventh since go-to-k/cdkd#5096: a same-id parent whose reversal would
    // take a recorded child with it.
    // An eighth: a same-id re-create whose record cannot say it was reversed.
    // A ninth since go-to-k/cdkd#6393: a live survivor that is not the stack's.
    // A tenth since go-to-k/cdkd#6621: a bucket modified or re-created, undecidable.
    expect((src.match(/ownRemedyError\(\s*markNonRetryable\(\s*new CdkdError\(/g) ?? []).length).toBe(10);
    expect(src).not.toMatch(/OWN_REMEDY_LINE_CODES|\.has\(error\.code\)/);
    // `msg` used to be classified RAW and rendered wrapped. Since issue #3208
    // it is not classified at all: the collision decision moved to the ERROR
    // (`isNameCollisionErrorFrom` walks the cause chain for an exception NAME,
    // which a rendered message cannot carry), leaving the wrapped render as
    // `msg`'s ONLY use (through `collisionText`). That is strictly safer for this file's subject, so all
    // three halves are pinned — the absence too, so a revert to classifying the
    // rendered text cannot pass quietly.
    expect(src).toContain('isNameCollisionErrorFrom(createError, op.logicalId)');
    expect(src).not.toContain('isNameCollisionError(msg)');
    expect(src).toContain('.replace(/[\\s\\p{Cf}\\p{Default_Ignorable_Code_Point}\\u2800]{2,}/gu, \' \')');
    expect(src).toMatch(/return displayAwsMessage\(\s*displaySafe\(msg\)\.replace\(/);
    // Through the op's masker since issue #4037, and inside a JSON boundary
    // since go-to-k/cdkd#4214.
    expect(src).toContain('${collisionLine(mask(msg))}');
    expect(src).toContain('return JSON.stringify(collisionText(maskedMsg));');
  });

  it('a forged OLD type (issue #2668) cannot forge a line through the Type-change renders', async () => {
    // `previousResourceType` / `previousState.resourceType` are journal-sourced
    // like every other field here, and the parser accepts any string. The
    // renders that carry them interpolate LOCALS (`oldType`, `stamped`,
    // `recorded`), which the SOURCE SHAPE fence below cannot see — it matches
    // `${op.<field>}` only — so they need runtime cases.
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
        // The forged newline is folded; the only line breaks a failure line may
        // carry are cdkd's OWN: the labelled remedy line, the collision
        // refusals' `Underlying collision:` line (go-to-k/cdkd#3950) and the
        // unproven-holder refusal's `Collision diagnosis:` line
        // (go-to-k/cdkd#4214), all rendered per line by `rollbackFailureText`.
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

    // The "Reversing replacement ... (NEW -> OLD)" info line, create-first arm.
    const create = vi.fn().mockResolvedValue({ physicalId: 'phys-recreated', attributes: {} });
    const del = vi.fn().mockResolvedValue(undefined);
    const { ctx, lines } = makeCtx({ create, delete: del });
    await replayRollback([typeChangeOp()], newState(), 'S', ctx);
    assertNoForgery(lines, /Reversing replacement of Victim/);

    // A collision across the Type change: the unproven-holder refusal (#3979)
    // renders both types, the forged one included.
    const collide = vi
      .fn()
      .mockRejectedValueOnce(ccAlreadyExistsError('CREATE failed for Victim: Resource already exists.'))
      .mockResolvedValue({ physicalId: 'phys-recreated', attributes: {} });
    const { ctx: ctx2, lines: lines2 } = makeCtx({ create: collide, delete: del });
    const collided = await replayRollback([typeChangeOp()], newState(), 'S', ctx2);
    expect(collided.failures).toBe(1);
    assertNoForgery(lines2, /does not know to share a name space/);

    // The unroutable refusal's "two different types" reason renders BOTH
    // journal sources.
    const { ctx: ctx3, lines: lines3 } = makeCtx({ create, delete: del });
    const refused = await replayRollback(
      [typeChangeOp({ previousResourceType: `${FORGED_OLD_TYPE}-other` })],
      newState(),
      'S',
      ctx3
    );
    expect(refused.failures).toBe(1);
    assertNoForgery(lines3, /two different types/);
    // ...and that refusal's remedy reaches the LOG as a line of its own: the
    // per-op failure line renders this refusal per line rather than folding
    // cdkd's own break into the prose.
    expect(lines3.some((l) => /\nTo orphan it: cdkd rollback --orphan Victim$/.test(l))).toBe(true);
  });

  it('SOURCE SHAPE: a bare journal-field interpolation exists only in an event-bound statement', () => {
    // The per-arm wiring fence, as in go-to-k/cdkd#3072. `safe()` is pinned by
    // the cases above, but ~50 sites wire it separately and a hostile fixture
    // reaches only the arms its classification lands on. Reading the source
    // closes the rest: every bare `${op.logicalId}` / `${op.resourceType}` /
    // `${op.changeType}` must sit inside a statement that builds an event
    // `reason` (persisted raw by design, see the cases above). Anything else is
    // a rendered journal field that escaped the predicate.
    //
    // Comment lines are transparent to the walk (`statementAround`), so a
    // `// reason: ...` comment can neither satisfy nor cut it. The
    // `previewState[op.logicalId]`-style bracket access is not `${...}` and is
    // correctly not matched.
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
    // Exactly the three event statements -- `--orphan` (2 fields), `orphan-
    // retain` (2 fields), `survivorReason` (1 field). A sixth is a new render
    // that escaped; a fourth is one of these being sanitized -- both wrong.
    expect(bareCount).toBe(5);
    // The one rendered bare id -- the pasted `--orphan` remedy -- lives in
    // `orphanRemedy`, which the four refusals call (the cases above drive
    // both of its arms): the guard sits in that helper, on the id itself, and the
    // interpolation that names the id is keyed on the guard's verdict. No
    // `--orphan ${` render exists anywhere else in the file, so a refusal
    // spelling its own remedy again would be a second match here.
    const remedyRenders = [...src.matchAll(/--orphan \$\{[^}]*\}/g)].map((m) => m[0]);
    expect(remedyRenders).toEqual(["--orphan ${pasteable ? logicalId : commandHole('id')}"]);
    expect(src).toContain(
      "const pasteable = typeof logicalId === 'string' && PASTEABLE_LOGICAL_ID.test(logicalId);"
    );
    // Five since go-to-k/cdkd#4690's collision-route refusal; six since
    // go-to-k/cdkd#2631's unproven-survivor refusal.
    // Seven since go-to-k/cdkd#5096's same-id parent refusal.
    // Eight since its undecidable-reversal refusal.
    // go-to-k/cdkd#6393: the foreign-survivor refusal is the ninth.
    // go-to-k/cdkd#6621: the modified-survivor refusal is the tenth.
    expect((src.match(/\borphanRemedy\(op\.logicalId, /g) ?? []).length).toBe(10);
    // The fence sees its input: the wrapped form must be present in numbers.
    // Lowered from 40 by go-to-k/cdkd#4214, which moved the refusal renders
    // beside a command onto describing helpers.
    expect((src.match(/\$\{safe\(op\.(?:logicalId|resourceType|changeType)\)\}/g) ?? []).length)
      .toBeGreaterThan(30);
  });

  it('SOURCE SHAPE: the aliases the first round missed are wrapped', () => {
    // `prev = op.previousState`: its `physicalId` is journal-sourced, and
    // `current = stateResources[op.logicalId]` is state.json-sourced -- same
    // bucket, same `s3:PutObject`, same trust class. On a LOG line either must
    // be wrapped (free-form, so `displaySafe`); inside a throw it reaches the
    // catch's denylist render (the collision message, which carries the pasted
    // remedy, takes `safe()` for both -- pinned below), inside the
    // `stateClause` handed to `retainedSurvivorMessages` the helper wraps the
    // warn copy itself, and inside `survivorReason` it is persisted raw.
    const src = readRollbackFamily();
    const lines = src.split('\n');
    const bareOnLog = lines
      .map((l, i) => [i, l] as const)
      .filter(
        ([, l]) => !/^\s*(\/\/|\*|\/\*)/.test(l) && /\$\{(prev|current)\.physicalId\}/.test(l)
      )
      // a `logger.*(` opener means the statement is a render
      .filter(([i]) => /logger\.(info|warn|error|debug)\(/.test(statementAround(lines, i)))
      .map(([i, l]) => `${familyLocation(i + 1)}: ${l.trim()}`);
    expect(bareOnLog).toEqual([]);
    // And the fence sees its input: the id interpolated into the `stateClause`
    // argument to `retainedSurvivorMessages`, which wraps its warn copy itself
    // (shown through `displayPhysicalId` since go-to-k/cdkd#6716).
    expect(
      lines.filter((l) => /\$\{displayPhysicalId\(prev\.resourceType, prev\.physicalId\)\}/.test(l))
        .length
    ).toBeGreaterThanOrEqual(1);
    // The thrown collision message -- the one carrying the pasted `--orphan`
    // remedy -- names both physical ids only when plain, describing them
    // otherwise (go-to-k/cdkd#4214), never through the denylist. Masked first
    // (issue #4037), so the test reads the MASKED id.
    // A secret id is shown by its display form first (go-to-k/cdkd#6716).
    expect(src).toContain(
      'const oldShown = refusalPhysicalId(\n          mask(String(displayPhysicalId(prev.resourceType, prev.physicalId)))'
    );
    expect(src).toContain(
      'const newShown = refusalPhysicalId(\n          mask(String(displayPhysicalId(current.resourceType, current.physicalId)))'
    );
    expect(src).toContain('(${oldShown}) collided with the');
    expect(src).toContain('(${newShown}), and');
    // And the helper's warn half wraps its parameters.
    expect(src).toContain('`  ⚠ ${safe(logicalId)} (${safe(resourceType)}) has UpdateReplacePolicy');
  });
});
