import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  captureAfterChildren,
  captureOptionsFor,
  type CaptureArgs,
} from '../../../src/cli/commands/import/capture-with-other-stacks.js';
import { ObservedBaselineRefusals, captureObservedForImportedResources } from '../../../src/cli/commands/import.js';
import { createCrossStackWriterLoader } from '../../../src/deployment/cross-stack-writers.js';
import { writeAheadRevertAttestations } from '../../../src/cli/commands/drift/revert-attestation.js';
import type { StackDriftReport } from '../../../src/cli/commands/drift/outcome.js';
import { refreshObservedForStack } from '../../../src/cli/commands/state/refresh-observed-stack.js';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { CASES, PARENT, put, withHiddenParent } from '../provisioning/_redacted-sibling-cases.js';

/**
 * go-to-k/cdkd#8931: commands that store a parent's readback while the sibling that hides its
 * value is recorded in another stack.
 */

const TOPIC = 'arn:aws:sns:us-east-1:123456789012:t';
const REGION = 'us-east-1';
const SECRET = 'https://secret.example.com';
const OWN = { Protocol: 'email', Endpoint: 'ops@example.com' };
const LIVE = { Subscription: [OWN, { Protocol: 'https', Endpoint: SECRET }] };

const topic = (observedProperties?: Record<string, unknown>): ResourceState =>
  ({
    physicalId: TOPIC,
    resourceType: 'AWS::SNS::Topic',
    properties: { Subscription: [OWN] },
    ...(observedProperties && { observedProperties }),
  }) as ResourceState;
const subscription = {
  physicalId: `${TOPIC}:1`,
  resourceType: 'AWS::SNS::Subscription',
  properties: {
    TopicArn: TOPIC,
    Protocol: 'https',
    Endpoint: '{{resolve:secretsmanager:s:SecretString}}',
  },
} as unknown as ResourceState;
const stack = (stackName: string, resources: Record<string, ResourceState>): StackState =>
  ({ version: 18, stackName, region: REGION, resources, outputs: {}, lastModified: 0 }) as StackState;

let stacks: Record<string, StackState>;
let unreadable: string[];
let live: Record<string, unknown>;
const saves: StackState[] = [];
const backend = {
  listStacks: async () => Object.keys(stacks).map((stackName) => ({ stackName, region: REGION })),
  getState: async (name: string) => {
    if (unreadable.includes(name)) throw new Error('denied');
    return stacks[name] ? { state: structuredClone(stacks[name]), etag: '"1"' } : null;
  },
  saveState: async (_name: string, _region: string, state: StackState) => {
    saves.push(structuredClone(state));
    return '"2"';
  },
} as unknown as S3StateBackend;
const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
const registry = {
  shouldSkipResource: () => false,
  getProviderFor: () => ({
    provider: { readCurrentState: async (_p: string, logicalId: string, _t: string, own: unknown) =>
        structuredClone(logicalId === 'Hidden' ? own : live) },
    provisionedBy: 'sdk',
  }),
};
const said = (): string => JSON.stringify([log.info, log.warn, log.debug].map((f) => f.mock.calls));

beforeEach(() => {
  saves.length = 0;
  unreadable = [];
  live = LIVE;
  stacks = { S: stack('S', { Topic: topic() }), Other: stack('Other', { Sub: subscription }) };
});

describe('state refresh-observed', () => {
  const refresh = async () =>
    refreshObservedForStack(
      'S',
      REGION,
      backend,
      { acquireLock: async () => true, releaseLock: async () => {} } as never,
      registry as never,
      {
        dryRun: false,
        logger: log as never,
        loadOtherStacks: createCrossStackWriterLoader(backend, await backend.listStacks()),
      }
    );

  it('keeps an unreadable stack out of the baseline and counts the resource as failed', async () => {
    unreadable = ['Other'];
    const counts = await refresh();
    expect(counts).toMatchObject({ refreshed: 0, failed: 1 });
    expect(said()).toContain('cdkd state refresh-observed S');
    expect(JSON.stringify(saves)).not.toContain(SECRET);
    expect(said()).not.toContain(SECRET);
  });

  it('leaves out the member another stack hides, when the provider does not', async () => {
    expect(await refresh()).toMatchObject({ refreshed: 1 });
    expect(saves.at(-1)!.resources['Topic']!.observedProperties).toEqual({ Subscription: [OWN] });
  });

  it("refreshes beside this app's own redacted record, whatever stack is unreadable", async () => {
    unreadable = ['Other'];
    stacks['S'] = stack('S', { Topic: topic(), Sub: subscription });
    expect(await refresh()).toMatchObject({ failed: 0 });
    expect(saves.at(-1)!.resources['Topic']!.observedProperties).toEqual({ Subscription: [OWN] });
    expect(said()).not.toContain('not refreshed');
  });

  it('keeps an earlier baseline that is explained, and does not fail for it', async () => {
    unreadable = ['Other'];
    const baseline = { Subscription: [OWN] };
    stacks['S'] = stack('S', { Topic: topic(baseline) });
    expect(await refresh()).toMatchObject({ refreshed: 0, failed: 0 });
    expect(said()).toContain('its earlier baseline was kept');
    for (const saved of saves) expect(saved.resources['Topic']!.observedProperties).toEqual(baseline);
  });

  it('passes the other stack to the read', async () => {
    const contexts: unknown[] = [];
    const provider = {
      readCurrentState: async (...args: unknown[]) => {
        contexts.push(args[4]);
        return { Subscription: [OWN] };
      },
    };
    vi.spyOn(registry, 'getProviderFor').mockReturnValue({ provider, provisionedBy: 'sdk' } as never);
    expect(await refresh()).toMatchObject({ refreshed: 1 });
    expect(JSON.stringify(contexts)).toContain('AWS::SNS::Subscription');
  });
});

const capture = async (
  target: Parameters<typeof captureOptionsFor>[0],
  childrenFollow: boolean,
  args: CaptureArgs
): Promise<ReadonlySet<string>> => {
  const [state, registry, logger, refusals, rebuilt, reconcile, existing] = args;
  const options = await captureOptionsFor(target, state, childrenFollow);
  await captureObservedForImportedResources(
    state, registry, logger, refusals, rebuilt, reconcile, existing, options
  );
  return options.refused;
};

describe('import', () => {
  const target = { stateBackend: backend, logger: log as never, stackName: 'S', region: REGION };
  const args = (state: StackState): CaptureArgs => [
    state,
    registry as never,
    log as never,
    new ObservedBaselineRefusals(),
    new Set(['Topic']),
    // Records what AWS holds in the properties too.
    'reconcile-with-aws',
  ];

  it('leaves out the member another stack hides', async () => {
    const state = stack('S', { Topic: topic() });
    await capture(target, false, args(state));
    expect(state.resources['Topic']!.observedProperties).toEqual({ Subscription: [OWN] });
    expect(JSON.stringify(state) + said()).not.toContain(SECRET);
  });

  it('stores nothing of the readback when the other stack cannot be read', async () => {
    unreadable = ['Other'];
    const state = stack('S', { Topic: topic() });
    await capture(target, false, args(state));
    expect(state.resources['Topic']).not.toHaveProperty('observedProperties');
    expect(state.resources['Topic']!.observedCaptureMissed).toBe(true);
    // So a deploy takes no baseline from before the import (go-to-k/cdkd#9001).
    expect(state.resources['Topic']!.awsReadRecordedKeys).toEqual([]);
    expect(JSON.stringify(state) + said()).not.toContain(SECRET);
  });

  it("captures beside this app's own redacted record, whatever stack is unreadable", async () => {
    unreadable = ['Other'];
    const state = stack('S', { Topic: topic(), Sub: subscription });
    await capture(target, false, args(state));
    expect(state.resources['Topic']!.observedProperties).toEqual({ Subscription: [OWN] });
  });

  it('captures the baseline once the nested children are recorded', async () => {
    delete stacks['Other'];
    const state = stack('S', { Topic: topic() });
    const passed = args(state);
    const pending = await capture(target, true, passed);
    expect([...pending]).toEqual(['Topic']);
    expect(JSON.stringify(state)).not.toContain(SECRET);
    stacks['S~Child'] = stack('S~Child', { Sub: subscription });
    await captureAfterChildren(target, passed, pending, '"1"');
    expect(saves).toHaveLength(1);
    expect(saves[0]!.resources['Topic']!.observedProperties).toEqual({ Subscription: [OWN] });
    expect(saves[0]!.resources['Topic']).not.toHaveProperty('observedCaptureMissed');
    expect(JSON.stringify(saves) + said()).not.toContain(SECRET);
  });
});

describe('beside a record that may name another parent', () => {
  it.each(Object.keys(CASES))('neither command stores the member: %s', async (pair) => {
    const [childType, resourceType, key] = pair.split('|') as [string, string, string];
    const c = CASES[pair]!;
    const secret = c.secret ?? 'SECRET-VALUE';
    const whole = c.stranger === undefined;
    live = put(key, whole ? c.live(secret) : [c.stranger, c.live(secret)]);
    const child = { resourceType: childType, physicalId: c.childId ?? 'child-1', properties: c.child('***') };
    for (unreadable of [[], ['Other']]) {
      const resources = () =>
        structuredClone({
          Hidden: withHiddenParent(pair),
          Parent: {
            resourceType,
            physicalId: c.parentId ?? PARENT,
            properties: { ...c.parentProperties, ...(!whole && put(key, [c.stranger])) },
          },
        }) as unknown as Record<string, ResourceState>;
      stacks = { S: stack('S', resources()), Other: stack('Other', { Child: child as unknown as ResourceState }) };
      await refreshObservedForStack(
        'S',
        REGION,
        backend,
        { acquireLock: async () => true, releaseLock: async () => {} } as never,
        registry as never,
        { dryRun: false, logger: log as never, loadOtherStacks: createCrossStackWriterLoader(backend, await backend.listStacks()) }
      );
      const state = stack('S', resources());
      await capture({ stateBackend: backend, logger: log as never, stackName: 'S', region: REGION }, false, [
        state, registry as never, log as never, new ObservedBaselineRefusals(), new Set(['Parent']), 'reconcile-with-aws',
      ]);
      expect(JSON.stringify(state)).not.toContain(secret);
    }
    expect(JSON.stringify(saves) + said()).not.toContain(secret);
  });
});

describe('the save a revert makes before it sends anything', () => {
  it('does not write an older baseline back with the member', async () => {
    const report = {
      stackName: 'S',
      region: REGION,
      etag: '"1"',
      state: stack('S', {
        Topic: { ...topic(LIVE), referenceProvenance: { t: { versionsSent: ['1'] } } } as unknown as ResourceState,
      }),
    } as unknown as StackDriftReport;
    const puts: string[] = [];
    const real = new S3StateBackend(
      {
        config: { region: async () => REGION },
        send: async (cmd: { constructor: { name: string }; input: { Body?: unknown } }) => {
          if (cmd.constructor.name === 'PutObjectCommand') puts.push(String(cmd.input.Body));
          if (cmd.constructor.name !== 'GetObjectCommand') return { ETag: '"2"' };
          const body = JSON.stringify(stacks['Other']);
          return { ETag: '"1"', Body: { transformToString: async () => body } };
        },
      } as never,
      { bucket: 'b', prefix: 'cdkd' }
    );
    vi.spyOn(real, 'ensureClientForBucket').mockResolvedValue(undefined);
    // `cdkd drift` read the other stack through this same backend.
    await real.getState('Other', REGION, { readOnly: true });
    await writeAheadRevertAttestations(report, ['Topic'], real);
    expect(puts).toHaveLength(1);
    expect(puts[0]).not.toContain(SECRET);
  });
});
