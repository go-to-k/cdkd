/**
 * go-to-k/cdkd#7367 (the class of go-to-k/cdkd#4356): a failed CREATE that AWS
 * refused because its name is already taken created nothing, so no site may
 * tell the operator to delete "what was partially created" — the resource
 * holding the name, which after a construct rename is the stack's own.
 *
 * GENERATED over the class's input space: every way an error can reach the
 * failure-time verdict (a name collision AWS reported, each arm of
 * `isNameCollisionErrorFrom`, and the near misses it refuses) × every holder
 * shape in the stack's records. Each case is driven through each site's own
 * entry point: the deploy settle's message, the `--revert-failed` replay's
 * skip (its warning and its recorded event), and the `cdkd rollback` plan
 * label. The `cdkd rollback` plan's left-as-is line is pinned in
 * `tests/unit/cli/commands/rollback.test.ts`.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  classifyFailedOp,
  replayFailedOperations,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  markCreateNameTaken,
  nameTakenCreateFields,
} from '../../../src/deployment/deploy-engine/execute/name-taken-create.js';
import { unaddressableFailedCreateMessage } from '../../../src/deployment/deploy-engine/rollback/applied-nothing.js';
import { failedActionLabel } from '../../../src/cli/commands/rollback/render.js';
import {
  markNameCollision,
  markReplayMayCollide,
} from '../../../src/deployment/retryable-errors.js';
import { markAuxiliaryFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import type { DeploymentEvent } from '../../../src/types/deployment-events.js';
import type { ResourceState } from '../../../src/types/state.js';
import { awsSdkError, ccAlreadyExistsError } from '../_aws-sdk-error.js';
import {
  REVERSE_REPLACEMENT_NAME_KEYS,
  SENT_NAME_REWRITTEN,
} from '../../../src/deployment/replacement-name-holder/name-keys.js';
import { settleReportedCreates } from '../../../src/deployment/deploy-engine/execute/helpers.js';
import { parseRollbackJournal } from '../../../src/types/rollback-journal.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ tag: 'process-global' }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const ID = 'TableB';
const TYPE = 'AWS::DynamoDB::Table';
const NAME = 'my-named-table';

/** The provider wrap DynamoDB throws: AWS's text withheld, the collision relayed. */
const ddbWrap = (cause: Error, logicalId = ID): Error =>
  new ProvisioningError(
    `Failed to create DynamoDB table ${logicalId}: ResourceInUseException. AWS reports that it already exists.`,
    TYPE,
    logicalId,
    undefined,
    cause
  );

/** Errors AWS raised because the name is taken. */
const COLLISIONS: ReadonlyArray<[string, () => Error]> = [
  ['the DynamoDB wrap relaying AWS', () => ddbWrap(awsSdkError(`Table already exists: ${NAME}`, 'ResourceInUseException'))],
  ['an unwrapped SDK error', () => awsSdkError(`Table already exists: ${NAME}`, 'ResourceInUseException')],
  ['Cloud Control AlreadyExists', () => ccAlreadyExistsError(`CREATE failed for ${ID}: exists`, TYPE)],
  ['a declared collision name', () => awsSdkError('A target group with the same name exists', 'DuplicateTargetGroupNameException')],
  [
    'a provider-declared collision (markNameCollision)',
    () =>
      markNameCollision(
        new ProvisioningError(`Failed to create ${ID}: the name is taken`, TYPE, ID, undefined, awsSdkError('Conflict', 'InvalidChangeBatch'))
      ),
  ],
];

/** Errors that do not prove the name was taken by another resource. */
const NOT_COLLISIONS: ReadonlyArray<[string, () => Error]> = [
  ['a validation error', () => awsSdkError('One or more parameter values were invalid', 'ValidationException')],
  ['a negated phrase', () => awsSdkError('The KMS key does not already exist', 'ValidationException')],
  ['cdkd-authored prose', () => new Error(`Table ${NAME} already exists`)],
  ['a collision of ANOTHER logical id', () => ddbWrap(awsSdkError('Table already exists', 'ResourceInUseException'), 'Other')],
  [
    'a replayed attempt (its earlier try may have made it)',
    () => markReplayMayCollide(ddbWrap(awsSdkError('Table already exists', 'ResourceInUseException'))),
  ],
  [
    'an auxiliary write',
    () => markAuxiliaryFailure(awsSdkError('Tag already exists', 'ResourceInUseException'), ID),
  ],
];

function rec(logicalId: string, overrides: Partial<ResourceState> = {}): [string, ResourceState] {
  return [
    logicalId,
    {
      physicalId: NAME,
      resourceType: TYPE,
      properties: { TableName: NAME },
      attributes: {},
      dependencies: [],
      ...overrides,
    },
  ];
}

/** Holder shapes in the stack's records; `holder` is who the advice must name. */
const HOLDERS: ReadonlyArray<{
  label: string;
  resources: Record<string, ResourceState>;
  sent: Record<string, unknown> | undefined;
  holder: string | undefined;
}> = [
  { label: 'no record', resources: {}, sent: { TableName: NAME }, holder: undefined },
  { label: 'a renamed construct (recorded name)', resources: Object.fromEntries([rec('TableA')]), sent: { TableName: NAME }, holder: 'TableA' },
  {
    label: 'a renamed construct (physical id only)',
    resources: Object.fromEntries([rec('TableA', { properties: {} })]),
    sent: { TableName: NAME },
    holder: 'TableA',
  },
  {
    label: 'another type of the same name',
    resources: Object.fromEntries([rec('Queue', { resourceType: 'AWS::SQS::Queue', properties: { QueueName: NAME } })]),
    sent: { TableName: NAME },
    holder: undefined,
  },
  {
    label: 'same type, another name',
    resources: Object.fromEntries([rec('TableC', { physicalId: 'other', properties: { TableName: 'other' } })]),
    sent: { TableName: NAME },
    holder: undefined,
  },
  { label: 'no explicit name sent', resources: Object.fromEntries([rec('TableA')]), sent: {}, holder: undefined },
  // The create's OWN logical id never holds its name: a record under it is
  // what the create would have replaced, not a sibling (self-exclusion).
  { label: "a record under the create's own logical id", resources: Object.fromEntries([rec(ID)]), sent: { TableName: NAME }, holder: undefined },
  { label: 'resolution never reached', resources: Object.fromEntries([rec('TableA')]), sent: undefined, holder: undefined },
];

/** The engine's own wrap of a failed provision (`provision.ts`), stamped as it stamps it. */
const engineWrap = (providerError: Error, changeType = 'CREATE'): Error =>
  markCreateNameTaken(
    new ProvisioningError(`Failed to create resource ${ID}`, TYPE, ID, undefined, providerError),
    providerError,
    ID,
    changeType
  );

const OLD_ADVICE = /partially created|attempt reverting|recorded no physical id/;

function ctxFor(): {
  ctx: RollbackExecutorContext;
  warns: string[];
  infos: string[];
  events: Omit<DeploymentEvent, 'timestamp'>[];
} {
  const warns: string[] = [];
  const infos: string[] = [];
  const events: Omit<DeploymentEvent, 'timestamp'>[] = [];
  const logger = {
    debug: vi.fn(),
    info: vi.fn((m: string) => infos.push(m)),
    warn: vi.fn((m: string) => warns.push(m)),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];
  return {
    ctx: {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider: {}, provisionedBy: 'sdk' }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
      recordEvent: (e) => events.push(e),
    },
    warns,
    infos,
    events,
  };
}

/** Every site's text for `op`, each through its own entry point. */
async function siteTexts(op: FailedOperation, state: Record<string, ResourceState>): Promise<Record<string, string>> {
  const { ctx, warns, infos, events } = ctxFor();
  const result = await replayFailedOperations([op], state, 'S', ctx);
  const skip = events.find((e) => e.eventType === 'ROLLBACK_RESOURCE_SKIPPED');
  // A name this stack's own record holds: nothing to revert, so the replay
  // reports at INFO, records no skip and counts no warning.
  if (op.nameHeldBy !== undefined) {
    expect(skip).toBeUndefined();
    expect(result).toMatchObject({ warnings: 0, skipped: 0 });
    expect(warns).toEqual([]);
    return {
      settle: unaddressableFailedCreateMessage(op),
      replayInfo: infos.join('\n'),
      planLabel: failedActionLabel({ op, action: classifyFailedOp(op, state) } as never, false, []),
    };
  }
  return {
    settle: unaddressableFailedCreateMessage(op),
    replayWarn: warns.join('\n'),
    replayEvent: String(skip?.reason),
    planLabel: failedActionLabel({ op, action: classifyFailedOp(op, state) } as never, false, []),
  };
}

const cases = [
  ...COLLISIONS.flatMap(([errorLabel, error]) =>
    HOLDERS.map((h) => ({ errorLabel, error, ...h, taken: true }))
  ),
  ...NOT_COLLISIONS.flatMap(([errorLabel, error]) =>
    HOLDERS.map((h) => ({ errorLabel, error, ...h, taken: false }))
  ),
];

describe('a failed CREATE AWS refused for a taken name (go-to-k/cdkd#7367)', () => {
  it('the input space is the one this file means to cover (floors per class)', () => {
    expect(cases.filter((c) => c.taken)).toHaveLength(40);
    expect(cases.filter((c) => !c.taken)).toHaveLength(48);
    expect(cases.filter((c) => c.taken && c.holder !== undefined)).toHaveLength(10);
  });

  it.each(cases.map((c) => [`${c.errorLabel} × ${c.label}`, c] as const))('%s', async (_label, c) => {
    const fields = nameTakenCreateFields({
      error: engineWrap(c.error()),
      logicalId: ID,
      resourceType: TYPE,
      recordsNoResource: true,
      attemptedProperties: c.sent,
      resources: c.resources,
    });
    const op: FailedOperation = { logicalId: ID, changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', ...fields };
    const texts = await siteTexts(op, c.resources);
    for (const [site, text] of Object.entries(texts)) {
      if (!c.taken) {
        expect(fields, site).toEqual({});
        expect(text, site).not.toContain('AWS refused its create');
        continue;
      }
      expect(text, site).toContain('AWS refused its create because another resource already holds its name');
      expect(text, site).not.toMatch(OLD_ADVICE);
      if (c.holder === undefined) {
        // Not proof nothing was made: a lost first request's own resource
        // collides the same way (go-to-k/cdkd#6655).
        expect(text, site).not.toContain('nothing was created');
        expect(text, site).toContain('confirm who holds the name before deleting it');
        expect(text, site).not.toContain('Do not delete');
      } else {
        expect(text, site).toContain('so nothing was created');
        expect(text, site).toContain(`This stack's ${c.holder} holds that name`);
        expect(text, site).toContain('Do not delete or import that resource');
      }
    }
    if (!c.taken) {
      // The generic advice still reaches every site that gave it before.
      expect(texts['settle']).toContain('if it was partially created in AWS, delete it manually');
      expect(texts['replayWarn']).toContain('if it was partially created in AWS, delete it manually');
      expect(texts['replayEvent']).toContain('recorded no physical id');
      expect(texts['planLabel']).toContain('failed CREATE recorded no physical id');
    }
  });

  it('an UPDATE, or the provider error read without the engine stamp, is never read as name-taken', () => {
    const input = {
      logicalId: ID,
      resourceType: TYPE,
      recordsNoResource: true,
      attemptedProperties: { TableName: NAME },
      resources: Object.fromEntries([rec('TableA')]),
    };
    expect(nameTakenCreateFields({ ...input, error: engineWrap(COLLISIONS[0]![1](), 'UPDATE') })).toEqual({});
    expect(nameTakenCreateFields({ ...input, error: COLLISIONS[0]![1]() })).toEqual({});
  });

  it("a nested stack's row is never read as name-taken: its child stack was created", () => {
    const cause = COLLISIONS[0]![1]();
    const wrap = markCreateNameTaken(
      new ProvisioningError(`Failed to create resource ${ID}`, 'AWS::CloudFormation::Stack', ID, undefined, cause),
      cause,
      ID,
      'CREATE'
    );
    expect(
      nameTakenCreateFields({
        error: wrap,
        logicalId: ID,
        resourceType: 'AWS::CloudFormation::Stack',
        recordsNoResource: true,
        attemptedProperties: undefined,
        resources: {},
      })
    ).toEqual({});
  });

  it('a CREATE that recorded a resource is never read as name-taken', () => {
    const fields = nameTakenCreateFields({
      error: engineWrap(COLLISIONS[0]![1]()),
      logicalId: ID,
      resourceType: TYPE,
      recordsNoResource: false,
      attemptedProperties: { TableName: NAME },
      resources: Object.fromEntries([rec('TableA')]),
    });
    expect(fields).toEqual({});
  });

  it('a journal an older binary wrote (no verdict) keeps the generic advice', async () => {
    const op: FailedOperation = { logicalId: ID, changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk' };
    const texts = await siteTexts(op, {});
    expect(texts['settle']).toContain('if it was partially created in AWS, delete it manually');
  });
});

/** A bag with `value` at every `path` (nested objects built as needed). */
function bagWith(entries: ReadonlyArray<[readonly string[], string]>): Record<string, unknown> {
  const bag: Record<string, unknown> = {};
  for (const [path, value] of entries) {
    let cursor = bag;
    for (const segment of path.slice(0, -1)) {
      cursor[segment] ??= {};
      cursor = cursor[segment] as Record<string, unknown>;
    }
    cursor[path[path.length - 1]!] = value;
  }
  return bag;
}

// go-to-k/cdkd#7367 review: a name is the same resource only in the same
// SCOPE (an `AWS::Events::Rule` on another bus, an ECS service in another
// cluster, a schedule in another group, a WebACL of another `Scope`). A
// sibling with the name in another scope, or a scope either side leaves
// undecided, is no holder: the advice then asks to confirm the holder.
describe('the holder must share the name AND its scope (every scoped name key)', () => {
  const scopedTypes = Object.entries(REVERSE_REPLACEMENT_NAME_KEYS).filter(([, key]) => (key.scope ?? []).length > 0);

  it('covers every scoped type, the four flat-name ones included', () => {
    const types = scopedTypes.map(([t]) => t);
    expect(types.length).toBeGreaterThanOrEqual(14);
    for (const t of ['AWS::ECS::Service', 'AWS::Events::Rule', 'AWS::Scheduler::Schedule', 'AWS::WAFv2::WebACL']) {
      expect(types).toContain(t);
    }
  });

  it.each(scopedTypes)('%s', (resourceType, key) => {
    const namePath = key.name[0]!;
    const scopes = key.scope!;
    const holderOf = (sentScopes: Array<string | undefined>, heldScopes: Array<string | undefined>): string | undefined => {
      const bag = (vals: Array<string | undefined>): Record<string, unknown> =>
        bagWith([
          [namePath, NAME],
          ...scopes.flatMap((path, i) => (vals[i] === undefined ? [] : [[path, vals[i]!] as [readonly string[], string]])),
        ]);
      return nameTakenCreateFields({
        error: markCreateNameTaken(
          new ProvisioningError(`Failed to create resource ${ID}`, resourceType, ID, undefined, COLLISIONS[0]![1]()),
          COLLISIONS[0]![1](),
          ID,
          'CREATE'
        ),
        logicalId: ID,
        resourceType,
        recordsNoResource: true,
        attemptedProperties: bag(sentScopes),
        resources: {
          Holder: { physicalId: NAME, resourceType, properties: bag(heldScopes), attributes: {}, dependencies: [] },
        },
      }).nameHeldBy;
    };
    const same = scopes.map((_, i) => `scope-${i}`);
    // Same name, same scope: the sibling holds it.
    expect(holderOf(same, same)).toBe('Holder');
    // A physical id spelling the bare name is no proof for a scoped type: it
    // says nothing about the scope, so a record without its name is no holder.
    const scopeOnly = bagWith(scopes.map((path, i) => [path, same[i]!] as [readonly string[], string]));
    expect(
      nameTakenCreateFields({
        error: markCreateNameTaken(
          new ProvisioningError(`Failed to create resource ${ID}`, resourceType, ID, undefined, COLLISIONS[0]![1]()),
          COLLISIONS[0]![1](),
          ID,
          'CREATE'
        ),
        logicalId: ID,
        resourceType,
        recordsNoResource: true,
        attemptedProperties: bagWith([[namePath, NAME], ...scopes.map((path, i) => [path, same[i]!] as [readonly string[], string])]),
        resources: { Holder: { physicalId: NAME, resourceType, properties: scopeOnly, attributes: {}, dependencies: [] } },
      }).nameHeldBy
    ).toBeUndefined();
    // Same name, each scope moved in turn: another resource.
    for (let i = 0; i < scopes.length; i++) {
      const other = same.map((v, j) => (j === i ? `other-${j}` : v));
      expect(holderOf(same, other), `scope ${scopes[i]!.join('.')} differs`).toBeUndefined();
      // A scope one side leaves unset reads as its default, or is undecided.
      const unsetOnHolder = same.map((v, j) => (j === i ? undefined : v));
      const fallback = key.scopeDefaults?.[i];
      expect(holderOf(same, unsetOnHolder), `scope ${scopes[i]!.join('.')} unset on the holder`).toBeUndefined();
      if (fallback !== undefined) {
        const sentDefault = same.map((v, j) => (j === i ? fallback : v));
        expect(holderOf(sentDefault, unsetOnHolder), `scope ${scopes[i]!.join('.')} defaulted`).toBe('Holder');
      }
    }
  });
});

// go-to-k/cdkd#7367 review: a deadline-failed CREATE whose provider later
// reported its resource names that resource; no "nothing created" verdict may
// ride on it, or the journal parser refuses the whole journal.
it('settleReportedCreates clears the name-taken verdict when it records the reported resource', async () => {
  const failedOp: FailedOperation = {
    logicalId: ID,
    changeType: 'CREATE',
    resourceType: TYPE,
    provisionedBy: 'sdk',
    nameTakenAtCreate: true,
    nameHeldBy: 'TableA',
  };
  await settleReportedCreates(
    { replacementRun: { oldDeletedBeforeCreate: new Set() }, interruptCause: undefined } as never,
    { Resources: { [ID]: { Type: TYPE, Properties: {}, DeletionPolicy: 'Retain' } } } as never,
    [failedOp],
    [{ sink: { report: { physicalId: NAME } } as never, failedOp, refused: false }],
    false
  );
  expect(failedOp.physicalId).toBe(NAME);
  expect(failedOp).not.toHaveProperty('nameTakenAtCreate');
  expect(failedOp).not.toHaveProperty('nameHeldBy');
  const body = JSON.stringify({
    journalVersion: 1,
    stackName: 'S',
    region: 'us-east-1',
    segments: [{ timestamp: 1, reason: 'deploy-failed', initialDeploy: false, operations: [], failedOperations: [failedOp] }],
  });
  expect(() => parseRollbackJournal(body, 'S')).not.toThrow();
});

/** `nameHeldBy` for a create of `resourceType` sending `sent`, beside one sibling record. */
function holderFor(resourceType: string, sent: Record<string, unknown>, held: Record<string, unknown>, physicalId = NAME): string | undefined {
  const cause = COLLISIONS[0]![1]();
  return nameTakenCreateFields({
    error: markCreateNameTaken(
      new ProvisioningError(`Failed to create resource ${ID}`, resourceType, ID, undefined, cause),
      cause,
      ID,
      'CREATE'
    ),
    logicalId: ID,
    resourceType,
    recordsNoResource: true,
    attemptedProperties: sent,
    resources: { Holder: { physicalId, resourceType, properties: held, attributes: {}, dependencies: [] } },
  }).nameHeldBy;
}

// go-to-k/cdkd#7367 final review (M2): a provider that derives the name it
// SENDS (a stack prefix, an ELBv2 shortening) makes the declared names no
// proof: a record declaring `R` (sent as `MyStack-R`) is no holder of a
// create declaring `R` under another prefix choice. Never a holder.
describe('a type whose provider rewrites the sent name never has a holder', () => {
  const types = Object.entries(SENT_NAME_REWRITTEN);
  it('covers the IAM and ELBv2 rewritten-name types', () => {
    expect(types.map(([t]) => t)).toEqual(expect.arrayContaining(['AWS::IAM::Role', 'AWS::ElasticLoadBalancingV2::TargetGroup']));
  });
  it.each(types)('%s', (resourceType, { property }) => {
    const bag = { [property]: 'R' };
    expect(holderFor(resourceType, bag, bag, 'R')).toBeUndefined();
    expect(holderFor(resourceType, bag, bag, 'MyStack-R')).toBeUndefined();
  });
  it('control: an unrewritten type with the same shape does have a holder', () => {
    expect(holderFor(TYPE, { TableName: NAME }, { TableName: NAME })).toBe('Holder');
  });
});

// go-to-k/cdkd#7367 final review (M3): a scope PRESENT but unreadable (masked,
// a `{{resolve:` reference, a non-string) may name any scope; only an ABSENT
// scope reads as its default. Either side unreadable: no holder.
describe('an unreadable scope never reads as the default', () => {
  const scopedTypes = Object.entries(REVERSE_REPLACEMENT_NAME_KEYS).filter(([, key]) => (key.scope ?? []).length > 0);
  const UNREADABLE: ReadonlyArray<[string, unknown]> = [
    ['masked', '***'],
    ['a resolve reference', '{{resolve:ssm:/bus/name}}'],
    ['a non-string', 42],
  ];
  it.each(scopedTypes)('%s', (resourceType, key) => {
    const namePath = key.name[0]!;
    const scopes = key.scope!;
    for (const [i, path] of scopes.entries()) {
      const fallback = key.scopeDefaults?.[i];
      // The other scopes agree; scope i is the subject.
      const agreed = (value: unknown): Record<string, unknown> => {
        const bag = bagWith([[namePath, NAME], ...scopes.flatMap((p, j) => (j === i ? [] : [[p, `scope-${j}`] as [readonly string[], string]]))]);
        let cursor = bag;
        for (const segment of path.slice(0, -1)) {
          cursor[segment] ??= {};
          cursor = cursor[segment] as Record<string, unknown>;
        }
        cursor[path[path.length - 1]!] = value;
        return bag;
      };
      const readable = fallback ?? `scope-${i}`;
      // Control: both sides readable and equal.
      expect(holderFor(resourceType, agreed(readable), agreed(readable)), `${path.join('.')} control`).toBe('Holder');
      for (const [label, value] of UNREADABLE) {
        expect(holderFor(resourceType, agreed(readable), agreed(value)), `${path.join('.')} ${label} on the holder`).toBeUndefined();
        expect(holderFor(resourceType, agreed(value), agreed(readable)), `${path.join('.')} ${label} on the create`).toBeUndefined();
      }
    }
  });
});

// go-to-k/cdkd#7367 review (S5): the FIRST present name path is the name, as
// the provider's `??` reads it. A present but unreadable earlier path leaves
// that side's name unknown; a later path never stands in for it.
describe('an unreadable earlier name path is no name (every multi-path name key)', () => {
  const multiPath = Object.entries(REVERSE_REPLACEMENT_NAME_KEYS).filter(([, key]) => key.name.length > 1);
  const UNREADABLE: ReadonlyArray<[string, unknown]> = [
    ['masked', '***'],
    ['a resolve reference', '{{resolve:ssm:/db/name}}'],
    ['a non-string', 42],
  ];
  it('covers the Glue multi-path types', () => {
    expect(multiPath.map(([t]) => t)).toEqual(expect.arrayContaining(['AWS::Glue::Database', 'AWS::Glue::Table']));
  });
  it.each(multiPath)('%s', (resourceType, key) => {
    // The scope agrees on both sides, so only the name decides.
    const scopes: Array<[readonly string[], string]> = (key.scope ?? []).map((path, i) => [path, `scope-${i}`]);
    const withPaths = (entries: ReadonlyArray<[readonly string[], unknown]>): Record<string, unknown> => {
      const bag = bagWith(scopes);
      for (const [path, value] of entries) {
        let cursor = bag;
        for (const segment of path.slice(0, -1)) {
          cursor[segment] ??= {};
          cursor = cursor[segment] as Record<string, unknown>;
        }
        cursor[path[path.length - 1]!] = value;
      }
      return bag;
    };
    for (let i = 0; i < key.name.length - 1; i++) {
      const later = key.name[i + 1]!;
      // Control: the later path alone, on both sides, holds.
      expect(holderFor(resourceType, withPaths([[later, NAME]]), withPaths([[later, NAME]])), `path ${later.join('.')} control`).toBe('Holder');
      for (const [label, value] of UNREADABLE) {
        const shadowed = withPaths([[key.name[i]!, value], [later, NAME]]);
        expect(holderFor(resourceType, shadowed, withPaths([[later, NAME]])), `${key.name[i]!.join('.')} ${label} on the create`).toBeUndefined();
        expect(holderFor(resourceType, withPaths([[later, NAME]]), shadowed), `${key.name[i]!.join('.')} ${label} on the holder`).toBeUndefined();
      }
    }
  });
});

// go-to-k/cdkd#7367 review (N5): a record a failed update left uncertain on
// its name or scope (`unsettledProperties`) is no evidence of what AWS holds.
describe('a record whose name or scope is unsettled is no holder', () => {
  const holderWithUnsettled = (resourceType: string, bag: Record<string, unknown>, unsettled: string[]): string | undefined => {
    const cause = COLLISIONS[0]![1]();
    return nameTakenCreateFields({
      error: markCreateNameTaken(new ProvisioningError(`Failed to create resource ${ID}`, resourceType, ID, undefined, cause), cause, ID, 'CREATE'),
      logicalId: ID,
      resourceType,
      recordsNoResource: true,
      attemptedProperties: bag,
      resources: {
        Holder: { physicalId: NAME, resourceType, properties: bag, attributes: {}, dependencies: [], unsettledProperties: unsettled } as ResourceState,
      },
    }).nameHeldBy;
  };
  it('the name property unsettled', () => {
    expect(holderWithUnsettled(TYPE, { TableName: NAME }, ['TableName'])).toBeUndefined();
    // Control: another property unsettled leaves the holder.
    expect(holderWithUnsettled(TYPE, { TableName: NAME }, ['BillingMode'])).toBe('Holder');
  });
  it('the scope property unsettled', () => {
    const bag = { Name: NAME, EventBusName: 'bus-a' };
    expect(holderWithUnsettled('AWS::Events::Rule', bag, ['EventBusName'])).toBeUndefined();
    expect(holderWithUnsettled('AWS::Events::Rule', bag, [])).toBe('Holder');
  });
  it('a nested name path unsettled at its top-level property', () => {
    const bag = { DatabaseInput: { Name: NAME } };
    expect(holderWithUnsettled('AWS::Glue::Database', bag, ['DatabaseInput'])).toBeUndefined();
    expect(holderWithUnsettled('AWS::Glue::Database', bag, [])).toBe('Holder');
  });
});

it('a scope absent on both sides matches only for a catalog (#9017)', () => {
  const service = 'AWS::ServiceDiscovery::Service';
  const cause = COLLISIONS[0]![1]();
  const fields = nameTakenCreateFields({
    error: markCreateNameTaken(new ProvisioningError(`Failed to create resource ${ID}`, service, ID, undefined, cause), cause, ID, 'CREATE'),
    logicalId: ID,
    resourceType: service,
    recordsNoResource: true,
    attemptedProperties: { Name: NAME, DnsConfig: { NamespaceId: 'ns-a' } },
    resources: {
      Other: { ...rec('Other')[1], resourceType: service, properties: { Name: NAME, DnsConfig: { NamespaceId: 'ns-b' } } },
    },
    isUnsettled: () => false,
  });
  expect(fields).toEqual({ nameTakenAtCreate: true });
});

// go-to-k/cdkd#7367 review (N6): a sibling this deploy is still writing (an
// in-place rename X -> Y in flight still records X), or one with an unsettled
// mark, is no holder.
it('a sibling with a write in flight or an unsettled mark in this deploy is no holder', () => {
  const cause = COLLISIONS[0]![1]();
  const fieldsWith = (unsettledIds: ReadonlySet<string>) =>
    nameTakenCreateFields({
      error: markCreateNameTaken(new ProvisioningError(`Failed to create resource ${ID}`, TYPE, ID, undefined, cause), cause, ID, 'CREATE'),
      logicalId: ID,
      resourceType: TYPE,
      recordsNoResource: true,
      attemptedProperties: { TableName: NAME },
      resources: Object.fromEntries([rec('TableA')]),
      isUnsettled: (id) => unsettledIds.has(id),
    });
  expect(fieldsWith(new Set(['TableA']))).toEqual({ nameTakenAtCreate: true });
  // Control: another id in flight leaves the holder.
  expect(fieldsWith(new Set(['Other']))).toEqual({ nameTakenAtCreate: true, nameHeldBy: 'TableA' });
});
