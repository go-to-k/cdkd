/**
 * go-to-k/cdkd#8179: a Cloud Control CREATE of
 * `AWS::CloudFormation::TypeActivation` whose handler activated the type and
 * then reported FAILED with no identifier.
 *
 * The scripted shape is the measured one (us-east-1, 2026-12-12, CloudTrail
 * beside the Cloud Control request status): `ActivateType` succeeded, the
 * handler's `DescribeType` on the new type answered `TypeNotFoundException` in
 * the same second, and the request ended `FAILED` / `InternalFailure` /
 * "Resource Handler Internal Failure" with no `Identifier`. The type's
 * `TimeCreated` read 2.0-2.6 s after the request's acceptance `EventTime`.
 *
 * Driven through `create()` with a mocked Cloud Control client and a mocked
 * registry `DescribeType`, and the verdict alone over its whole input space.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import fc from 'fast-check';

const mockCloudControlSend = vi.fn();
const mockRegistrySend = vi.fn();
const mockLoggerWarn = vi.fn();
const mockLoggerInfo = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
    cloudFormation: { send: vi.fn(() => Promise.reject(new Error('no schema in this test'))) },
    lambda: { send: vi.fn() },
  }),
}));

vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const original = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  class CloudFormationClient {
    send(command: { input: unknown }): Promise<unknown> {
      return mockRegistrySend(command.input);
    }
    destroy(): void {}
  }
  return { ...original, CloudFormationClient };
});

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: mockLoggerInfo,
      warn: mockLoggerWarn,
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { CloudControlOperationFailedError } from '../../../src/provisioning/cloud-control/shared.js';
import {
  CLOCK_SKEW_MS,
  FAILED_CREATE_RECOVERY_TYPES,
  RECOVERY_BOUND_MS,
  RECOVERY_POLL_MS,
  activatedTypeName,
  recoverFailedCreateIdentifier,
  type RegistryTypeRead,
} from '../../../src/provisioning/cloud-control/failed-create-recovery.js';
import { setResolvedResourceTimeouts } from '../../../src/provisioning/resource-timeout-registry.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import {
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
  resetInterruptWatchLatch,
} from '../../../src/provisioning/interrupt-watch.js';

const TYPE = 'AWS::CloudFormation::TypeActivation';
const ALIAS = 'Cdkd::Integ8172::GuardHook';
// Measured (us-east-1, 2026-12-12) on one activation, account masked: the
// Cloud Control create's Identifier and DescribeType's `Arn` (by type name,
// no version) were the same string, `.../type/hook/Cdkd-I8179-Fresh2` both.
// Each side below is spelled from its own read, so a change to what either
// API returns means re-measuring, not editing one constant.
const CC_IDENTIFIER = 'arn:aws:cloudformation:us-east-1:123456789012:type/hook/Cdkd-Integ8172-GuardHook';
const DESCRIBE_TYPE_ARN = 'arn:aws:cloudformation:us-east-1:123456789012:type/hook/Cdkd-Integ8172-GuardHook';
const TYPE_ARN = CC_IDENTIFIER;
const PROPS = {
  PublicTypeArn: 'arn:aws:cloudformation:us-east-1::type/hook/aws-hooks/AWS-Hooks-GuardHook',
  TypeNameAlias: ALIAS,
  AutoUpdate: false,
  ExecutionRoleArn: 'arn:aws:iam::123456789012:role/CdkdCcModelDependentDeletesExample-hookrole',
};
// The request's acceptance (its first progress event's EventTime).
const ACCEPTED = new Date('2026-12-12T14:29:06.000Z');
// Measured: TimeCreated read +2.0 s to +2.6 s after acceptance.
const OURS = new Date(ACCEPTED.getTime() + 2_400);
// An activation that pre-dates the request.
const OLDER = new Date(ACCEPTED.getTime() - 60_000);

type Outcome =
  | { status: 'FAILED'; code: string; identifier?: string; noEventTime?: boolean }
  | { status: 'SUCCESS' };

/** Cloud Control answering the CREATE with `outcome`, and every read-back with the activation. */
function scriptCloudControl(outcome: Outcome): { creates: () => number; sent: () => string[] } {
  const sent: string[] = [];
  mockCloudControlSend.mockImplementation(
    (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const kind = command.constructor.name;
      sent.push(kind);
      if (kind === 'CreateResourceCommand') {
        return Promise.resolve({
          ProgressEvent: {
            RequestToken: 'create-token',
            OperationStatus: 'IN_PROGRESS',
            ...(!(outcome.status === 'FAILED' && outcome.noEventTime === true) && { EventTime: ACCEPTED }),
          },
        });
      }
      if (kind === 'GetResourceRequestStatusCommand') {
        return Promise.resolve({
          ProgressEvent:
            outcome.status === 'SUCCESS'
              ? { Operation: 'CREATE', OperationStatus: 'SUCCESS', Identifier: TYPE_ARN }
              : {
                  Operation: 'CREATE',
                  OperationStatus: 'FAILED',
                  ErrorCode: outcome.code,
                  StatusMessage: 'Resource Handler Internal Failure',
                  ...(outcome.identifier !== undefined && { Identifier: outcome.identifier }),
                },
        });
      }
      if (kind === 'GetResourceCommand') {
        return Promise.resolve({
          ResourceDescription: {
            Identifier: TYPE_ARN,
            Properties: JSON.stringify({ ...PROPS, Arn: TYPE_ARN }),
          },
        });
      }
      return Promise.resolve({});
    }
  );
  return {
    creates: () => sent.filter((k) => k === 'CreateResourceCommand').length,
    sent: () => sent,
  };
}

const notFound = (): Error =>
  Object.assign(new Error(`The type '${ALIAS}' cannot be found.`), { name: 'TypeNotFoundException' });

/** The registry answering each DescribeType with the next of `reads` (the last one repeats). */
function scriptRegistry(reads: Array<Date | 'not-found'>): { calls: () => number } {
  let calls = 0;
  mockRegistrySend.mockImplementation((input: Record<string, unknown>) => {
    if (input['Type'] !== 'HOOK' || input['TypeName'] !== ALIAS) {
      return Promise.reject(new Error(`unexpected registry call ${JSON.stringify(input)}`));
    }
    const read = reads[Math.min(calls, reads.length - 1)]!;
    calls++;
    if (read === 'not-found') return Promise.reject(notFound());
    return Promise.resolve({ Arn: DESCRIBE_TYPE_ARN, TypeName: ALIAS, TimeCreated: read });
  });
  return { calls: () => calls };
}

const warnings = (): string[] => mockLoggerWarn.mock.calls.map((c) => String(c[0]));

describe('a TypeActivation create the handler failed after activating (#8179)', () => {
  let provider: CloudControlProvider;
  let sleeps: number[];

  beforeEach(() => {
    vi.clearAllMocks();
    disarmInterruptWatchForTests();
    resetInterruptWatchLatch();
    setResolvedResourceTimeouts(undefined);
    provider = new CloudControlProvider();
    sleeps = [];
    vi.spyOn(provider, 'sleep').mockImplementation((ms: number) => {
      sleeps.push(ms);
      return Promise.resolve();
    });
  });

  afterEach(() => setResolvedResourceTimeouts(undefined));

  it('adopts the activation this request made, once the registry shows it', async () => {
    const cc = scriptCloudControl({ status: 'FAILED', code: 'InternalFailure' });
    // The handler's own read raced the registry; cdkd's first read can too.
    const registry = scriptRegistry(['not-found', 'not-found', OURS]);
    const result = await provider.create('HookActivation', TYPE, PROPS);
    expect(result.physicalId).toBe(TYPE_ARN);
    expect(registry.calls()).toBe(3);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(2 * RECOVERY_POLL_MS);
    // Never re-activated: one CreateResource, no other write.
    expect(cc.creates()).toBe(1);
    expect(cc.sent().filter((k) => /Delete|Update/.test(k))).toEqual([]);
    expect(warnings().some((w) => w.includes(`this request activated HOOK ${ALIAS}`))).toBe(true);
  });

  it('records the same physical id the successful create records, so rollback and destroy delete it alike', async () => {
    scriptCloudControl({ status: 'SUCCESS' });
    const succeeded = await provider.create('HookActivation', TYPE, PROPS);
    vi.clearAllMocks();
    scriptCloudControl({ status: 'FAILED', code: 'InternalFailure' });
    scriptRegistry([OURS]);
    const adopted = await provider.create('HookActivation', TYPE, PROPS);
    expect(adopted.physicalId).toBe(succeeded.physicalId);
    expect(adopted.attributes?.['Arn']).toBe(succeeded.attributes?.['Arn']);
    // go-to-k/cdkd#8171: the successful create reports what it sent; the adopted
    // one cannot tell what the failed handler applied, so it reports nothing.
    expect(succeeded.sentTopLevelKeys).toBeDefined();
    expect(adopted.sentTopLevelKeys).toBeUndefined();
  });

  it('never adopts an activation that stays older than the request: polls to the bound, names it as unattributed, leaves it', async () => {
    const cc = scriptCloudControl({ status: 'FAILED', code: 'InternalFailure' });
    const registry = scriptRegistry([OLDER]);
    const error = await provider.create('HookActivation', TYPE, PROPS).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(error?.message).toContain('Resource Handler Internal Failure');
    expect(registry.calls()).toBeGreaterThan(2);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(RECOVERY_BOUND_MS);
    const named = warnings().filter(
      (w) =>
        w.includes(`HOOK ${ALIAS} may have been activated by the failed create`) &&
        w.includes('not attributable to this attempt') &&
        w.includes(`last read: activated, TimeCreated ${OLDER.toISOString()}`)
    );
    expect(named).toHaveLength(1);
    expect(warnings().some((w) => w.includes('did not activate it'))).toBe(false);
    expect(cc.creates()).toBe(1);
    expect(cc.sent().filter((k) => /Delete|Update/.test(k))).toEqual([]);
  });

  it("adopts this request's upsert of an existing alias once the registry stops showing the old TimeCreated", async () => {
    scriptCloudControl({ status: 'FAILED', code: 'InternalFailure' });
    const registry = scriptRegistry([OLDER, OLDER, OURS]);
    const result = await provider.create('HookActivation', TYPE, PROPS);
    expect(result.physicalId).toBe(TYPE_ARN);
    expect(registry.calls()).toBe(3);
  });

  it('reports the LAST read: an older activation that then reads not-found is reported as not found', async () => {
    scriptCloudControl({ status: 'FAILED', code: 'InternalFailure' });
    scriptRegistry([OLDER, 'not-found']);
    await expect(provider.create('HookActivation', TYPE, PROPS)).rejects.toThrow(
      'Resource Handler Internal Failure'
    );
    expect(warnings().filter((w) => w.includes('last read: not found'))).toHaveLength(1);
  });

  it('a replayed code whose read fails still names the type and the rule, without removal advice', async () => {
    scriptCloudControl({ status: 'FAILED', code: 'Throttling' });
    mockRegistrySend.mockImplementation(() =>
      Promise.reject(Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' }))
    );
    await expect(provider.create('HookActivation', TYPE, PROPS)).rejects.toThrow();
    const named = warnings().filter(
      (w) => w.includes('could not be read (AccessDeniedException)') && w.includes(`--type-name ${ALIAS}`)
    );
    expect(named).toHaveLength(1);
    expect(named[0]).not.toContain('deactivate-type');
    expect(sleeps).toEqual([]);
  });

  it('a read reporting no TimeCreated is never adopted, and is named', async () => {
    scriptCloudControl({ status: 'FAILED', code: 'InternalFailure' });
    mockRegistrySend.mockImplementation(() => Promise.resolve({ Arn: DESCRIBE_TYPE_ARN, TypeName: ALIAS }));
    await expect(provider.create('HookActivation', TYPE, PROPS)).rejects.toThrow(
      'Resource Handler Internal Failure'
    );
    expect(
      warnings().filter((w) => w.includes('last read: activated, TimeCreated not reported'))
    ).toHaveLength(1);
  });

  it('a request with no acceptance time surfaces the failure and names the type', async () => {
    scriptCloudControl({ status: 'FAILED', code: 'InternalFailure', noEventTime: true });
    const registry = scriptRegistry([OURS]);
    await expect(provider.create('HookActivation', TYPE, PROPS)).rejects.toThrow(
      'Resource Handler Internal Failure'
    );
    expect(registry.calls()).toBe(0);
    expect(warnings().filter((w) => w.includes('reported no acceptance time') && w.includes(ALIAS))).toHaveLength(1);
  });

  it('a name the template does not let cdkd derive surfaces the failure and points at list-types', async () => {
    scriptCloudControl({ status: 'FAILED', code: 'InternalFailure' });
    const registry = scriptRegistry([OURS]);
    await expect(
      provider.create('HookActivation', TYPE, { TypeName: 'Org::Svc::Thing', ExecutionRoleArn: PROPS.ExecutionRoleArn })
    ).rejects.toThrow('Resource Handler Internal Failure');
    expect(registry.calls()).toBe(0);
    expect(
      warnings().filter((w) => w.includes('list-types --visibility PRIVATE --region us-east-1'))
    ).toHaveLength(1);
  });

  it('a throttled attempt the engine replays reads once, gives no deactivate advice, and the replay records the type', async () => {
    scriptCloudControl({ status: 'FAILED', code: 'Throttling' });
    const registry = scriptRegistry(['not-found']);
    await expect(provider.create('HookActivation', TYPE, PROPS)).rejects.toThrow();
    expect(registry.calls()).toBe(1);
    expect(sleeps).toEqual([]);
    // The replay (withRetry re-invokes create) succeeds through the upsert.
    scriptCloudControl({ status: 'SUCCESS' });
    const replay = await provider.create('HookActivation', TYPE, PROPS);
    expect(replay.physicalId).toBe(TYPE_ARN);
    const lines = [...warnings(), ...mockLoggerInfo.mock.calls.map((c) => String(c[0]))];
    expect(lines.some((l) => l.includes('deactivate-type'))).toBe(false);
    // The engine may not replay (its last attempt, an interrupt): the attempt's
    // warning still names the type and the rule.
    expect(
      warnings().filter(
        (l) =>
          l.includes(`describe-type --type HOOK --type-name ${ALIAS} --region us-east-1`) &&
          l.includes(`TimeCreated at or after ${ACCEPTED.toISOString()}`) &&
          l.includes("If the create's retries do not succeed")
      )
    ).toHaveLength(1);
  });

  it('never polls past the enclosing resource deadline', async () => {
    scriptCloudControl({ status: 'FAILED', code: 'InternalFailure' });
    scriptRegistry(['not-found']);
    await withResourceDeadline(
      () => provider.create('HookActivation', TYPE, PROPS).catch(() => undefined),
      { warnAfterMs: 6_000, timeoutMs: 7_000, onTimeout: () => new Error('deadline') }
    );
    const slept = sleeps.reduce((a, b) => a + b, 0);
    expect(slept).toBeGreaterThan(0);
    expect(slept).toBeLessThanOrEqual(7_000);
  });

  it('names the type for a manual check when it never shows within the bound', async () => {
    scriptCloudControl({ status: 'FAILED', code: 'InternalFailure' });
    const registry = scriptRegistry(['not-found']);
    const error = await provider.create('HookActivation', TYPE, PROPS).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(error?.message).toContain('Resource Handler Internal Failure');
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(RECOVERY_BOUND_MS);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThan(RECOVERY_BOUND_MS + RECOVERY_POLL_MS);
    expect(registry.calls()).toBeGreaterThan(2);
    const named = warnings().filter((w) =>
      w.includes(`aws cloudformation describe-type --type HOOK --type-name ${ALIAS} --region us-east-1`)
    );
    expect(named).toHaveLength(1);
  });

  it('bounds the poll by an explicit --resource-timeout (half of it)', async () => {
    setResolvedResourceTimeouts({ perTypeMs: { [TYPE]: 10_000 } });
    scriptCloudControl({ status: 'FAILED', code: 'InternalFailure' });
    scriptRegistry(['not-found']);
    await provider.create('HookActivation', TYPE, PROPS).catch(() => undefined);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(5_000);
  });

  it('a Ctrl-C ends the poll and names the type for a manual check', async () => {
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    try {
      scriptCloudControl({ status: 'FAILED', code: 'InternalFailure' });
      const registry = scriptRegistry(['not-found']);
      vi.spyOn(provider, 'sleep').mockImplementation((ms: number) => {
        sleeps.push(ms);
        if (sleeps.length === 1) process.emit('SIGINT');
        return Promise.resolve();
      });
      await expect(provider.create('HookActivation', TYPE, PROPS)).rejects.toThrow(
        'Resource Handler Internal Failure'
      );
      expect(registry.calls()).toBe(1);
      expect(warnings().filter((w) => w.includes('the wait for it was interrupted'))).toHaveLength(1);
      expect(warnings().filter((w) => w.includes('the wait for it was interrupted'))[0]).toContain(
        `TimeCreated at or after ${ACCEPTED.toISOString()} means this attempt activated it`
      );
    } finally {
      delete interruptWatchTestSeam.commandOwnsInterrupts;
      disarmInterruptWatchForTests();
      resetInterruptWatchLatch();
    }
  });

  it('a registry read cdkd cannot make names the type and fails', async () => {
    scriptCloudControl({ status: 'FAILED', code: 'InternalFailure' });
    mockRegistrySend.mockImplementation(() =>
      Promise.reject(Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' }))
    );
    await expect(provider.create('HookActivation', TYPE, PROPS)).rejects.toThrow(
      'Resource Handler Internal Failure'
    );
    expect(
      warnings().filter((w) => w.includes('could not read it (AccessDeniedException)') && w.includes(ALIAS))
    ).toHaveLength(1);
  });

  it.each(['InvalidRequest', 'AccessDenied', 'AlreadyExists', 'NotFound'])(
    'a %s refusal (nothing was made) reads nothing',
    async (code) => {
      scriptCloudControl({ status: 'FAILED', code });
      const registry = scriptRegistry([OURS]);
      await expect(provider.create('HookActivation', TYPE, PROPS)).rejects.toThrow();
      expect(registry.calls()).toBe(0);
    }
  );
});

describe('activatedTypeName (#8179)', () => {
  it.each([
    [PROPS, { kind: 'HOOK', typeName: ALIAS }],
    // Measured: no alias -> the public name, from the ARN's last segment.
    [{ PublicTypeArn: PROPS.PublicTypeArn }, { kind: 'HOOK', typeName: 'AWS::Hooks::GuardHook' }],
    [
      { PublicTypeArn: 'arn:aws:cloudformation:us-east-1::type/resource/abc123/Org-Svc-Thing' },
      { kind: 'RESOURCE', typeName: 'Org::Svc::Thing' },
    ],
    [{ PublisherId: 'abc123', TypeName: 'Org::Svc::Mod::MODULE', Type: 'MODULE' }, { kind: 'MODULE', typeName: 'Org::Svc::Mod::MODULE' }],
    [{ TypeName: 'Org::Svc::Thing' }, undefined],
  ] as const)('%j -> %j', (props, expected) => {
    expect(activatedTypeName(props as Record<string, unknown>)).toEqual(expected);
  });
});

/**
 * The verdict over its whole input space: adopted iff the type recovers, the
 * FAILED event named no identifier, the code leaves open that the handler
 * acted, and the registry shows a type created no earlier than the request's
 * acceptance (less the clock skew) within the bound.
 */
describe('recoverFailedCreateIdentifier invariant (#8179)', () => {
  const CODES = [
    'InternalFailure',
    'HandlerInternalFailure',
    'ServiceInternalError',
    'NetworkFailure',
    'NotStabilized',
    'ServiceTimeout',
    'GeneralServiceException',
    'Throttling',
    'InvalidRequest',
    'AccessDenied',
    'AlreadyExists',
    'NotFound',
    'ResourceConflict',
    'ServiceLimitExceeded',
  ];
  const AMBIGUOUS = new Set(CODES.slice(0, 8));
  // What the engine replays for these messages (none matches a retry
  // pattern, so only the handler throttle).
  const REPLAYED = new Set(['Throttling']);

  beforeEach(() => {
    disarmInterruptWatchForTests();
    resetInterruptWatchLatch();
    setResolvedResourceTimeouts(undefined);
  });

  it.each([
    [-CLOCK_SKEW_MS - 1, false],
    [-CLOCK_SKEW_MS, true],
    [-1, true],
    [0, true],
  ])('a TimeCreated %i ms from acceptance is adopted: %s', async (offsetMs, adopted) => {
    const result = await recoverFailedCreateIdentifier({
      logicalId: 'HookActivation',
      resourceType: TYPE,
      properties: PROPS,
      error: new CloudControlOperationFailedError('x', TYPE, 'HookActivation', undefined, 'InternalFailure', 'CREATE'),
      acceptedAt: ACCEPTED,
      region: () => Promise.resolve('us-east-1'),
      warn: () => undefined,
      info: () => undefined,
      sleep: () => Promise.resolve(),
      reader: () => Promise.resolve({ arn: TYPE_ARN, timeCreated: new Date(ACCEPTED.getTime() + offsetMs) }),
    });
    expect(result).toBe(adopted ? TYPE_ARN : undefined);
  });

  it.each(['UPDATE', 'DELETE'])('a FAILED %s reads nothing', async (op) => {
    let reads = 0;
    const result = await recoverFailedCreateIdentifier({
      logicalId: 'HookActivation',
      resourceType: TYPE,
      properties: PROPS,
      error: new CloudControlOperationFailedError('x', TYPE, 'HookActivation', undefined, 'InternalFailure', op),
      acceptedAt: ACCEPTED,
      region: () => Promise.resolve('us-east-1'),
      warn: () => undefined,
      info: () => undefined,
      sleep: () => Promise.resolve(),
      reader: () => {
        reads++;
        return Promise.resolve({ arn: TYPE_ARN, timeCreated: OURS });
      },
    });
    expect(result).toBeUndefined();
    expect(reads).toBe(0);
  });

  it('adopts exactly the activations this request made', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(TYPE, 'AWS::CloudFormation::HookVersion', 'AWS::S3::Bucket'),
        fc.constantFrom(...CODES),
        fc.boolean(),
        // TimeCreated relative to the acceptance, in ms.
        // Weighted onto the skew boundary, where a dropped or doubled skew shows.
        fc.oneof(
          fc.integer({ min: -600_000, max: 60_000 }),
          fc.integer({ min: -CLOCK_SKEW_MS - 50, max: 50 }),
          fc.constantFrom(-CLOCK_SKEW_MS - 1, -CLOCK_SKEW_MS, -1, 0)
        ),
        // Reads before the type shows (beyond the bound: never).
        fc.integer({ min: 0, max: 30 }),
        // During those reads: not found, or an older activation (an upsert not yet visible).
        fc.boolean(),
        async (resourceType, code, named, offsetMs, hiddenReads, staleOlder) => {
          let clock = 0;
          let reads = 0;
          const reader = (): Promise<RegistryTypeRead | undefined> => {
            reads++;
            return Promise.resolve(
              reads <= hiddenReads
                ? staleOlder
                  ? { arn: TYPE_ARN, timeCreated: OLDER }
                  : undefined
                : { arn: TYPE_ARN, timeCreated: new Date(ACCEPTED.getTime() + offsetMs) }
            );
          };
          const adopted = await recoverFailedCreateIdentifier({
            logicalId: 'HookActivation',
            resourceType,
            properties: PROPS,
            error: new CloudControlOperationFailedError(
              'CREATE failed for HookActivation: Resource Handler Internal Failure',
              resourceType,
              'HookActivation',
              named ? TYPE_ARN : undefined,
              code,
              'CREATE'
            ),
            acceptedAt: ACCEPTED,
            region: () => Promise.resolve('us-east-1'),
            warn: () => undefined,
            info: () => undefined,
            sleep: (ms) => {
              clock += ms;
              return Promise.resolve();
            },
            reader,
          });
          // The engine replays a handler Throttling: one read, no poll.
          const shows = REPLAYED.has(code)
            ? hiddenReads === 0
            : hiddenReads * RECOVERY_POLL_MS <= RECOVERY_BOUND_MS;
          const expected =
            FAILED_CREATE_RECOVERY_TYPES.has(resourceType) &&
            !named &&
            AMBIGUOUS.has(code) &&
            shows &&
            offsetMs >= -CLOCK_SKEW_MS;
          expect(adopted).toBe(expected ? TYPE_ARN : undefined);
          expect(clock).toBeLessThanOrEqual(REPLAYED.has(code) ? 0 : RECOVERY_BOUND_MS);
        }
      ),
      { numRuns: 400 }
    );
  });
});
