import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/provisioning/settle-after-own-write.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  OWN_WRITE_REREAD_DELAYS_MS: [0, 0],
}));

import { ObservedCapture } from '../../../src/deployment/deploy-engine/observed-capture.js';
import { withRefreshedObservedBaseline } from '../../../src/deployment/rollback-executor/replay-observed-refresh.js';
import type { ReadCurrentStateContext, ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::SNS::Topic';

const provider = {
  readCurrentState: async (
    _physicalId: string,
    _logicalId: string,
    _resourceType: string,
    _properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ) => {
    context?.unreadKeys?.add('Tags');
    return { TopicName: 't', Tags: [] };
  },
} as unknown as ResourceProvider;

const topic = (): ResourceState => ({
  physicalId: 't',
  resourceType: TYPE,
  properties: { TopicName: 't', Tags: [{ Key: 'a', Value: '1' }] },
});

function expectTagsUnread(record: ResourceState): void {
  expect(record.observedProperties).toHaveProperty('TopicName', 't');
  expect(record.observedProperties).not.toHaveProperty('Tags');
  expect(record.unreadKeysAtCapture).toEqual(['Tags']);
}

describe('a capture settles the keys its read could not answer (#9150)', () => {
  it('deploy', async () => {
    const capture = new ObservedCapture({
      logger: { debug: () => {}, warn: () => {} },
      options: { captureObservedState: true, dryRun: false },
      resolver: {} as never,
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as never,
      printingSecretsFor: () => undefined,
      fingerprintNoEchoValues: () => undefined,
      provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
    });
    const record = topic();
    capture.kickOffObservedCapture(provider, 'Topic', 't', TYPE, record.properties!, {
      afterOwnWrite: true,
    });
    await capture.drainObservedCaptures({ Topic: record }, {});
    expectTagsUnread(record);
  });

  it('rollback', async () => {
    const record = topic();
    const restored = await withRefreshedObservedBaseline(record, {
      provider,
      routedTo: 'sdk',
      op: { logicalId: 'Topic', resourceType: TYPE },
      desiredProps: record.properties,
      restored: record,
      stateResources: {},
      secrets: new Map(),
      noEcho: { substituted: [] },
      mask: (text: string) => text,
      logger: { debug: () => {}, warn: () => {} },
      inScope: <T>(fn: () => T) => fn(),
      capture: undefined,
      publicTokens: new Set(),
      recreated: true,
    } as never);
    expectTagsUnread(restored);
  });

  it('rollback, from the read it keeps when a later one fails', async () => {
    const properties = { TopicName: 't' };
    const before = { ...properties, SignatureVersion: '1', Tags: [{ Key: 'out', Value: '1' }] };
    const forward = { ...properties, SignatureVersion: '2' };
    const record = { ...topic(), properties, observedProperties: before } as ResourceState;
    let reads = 0;
    const resend = vi.fn(async () => ({ physicalId: 't', wasReplaced: false }));
    const late = {
      readCurrentState: async (
        ...[, , , , context]: Parameters<NonNullable<ResourceProvider['readCurrentState']>>
      ) => {
        reads += 1;
        if (reads === 3) {
          context?.unreadKeys?.add('DisplayName');
          throw new Error('Throttling');
        }
        // The first read answers every key, the second one not `Tags`.
        if (reads === 1) return { ...before, SignatureVersion: '2' };
        context?.unreadKeys?.add('Tags');
        return { ...forward };
      },
    } as unknown as ResourceProvider;
    const restored = await withRefreshedObservedBaseline(record, {
      provider: late,
      routedTo: 'sdk',
      op: { logicalId: 'Topic', resourceType: TYPE, properties: forward },
      desiredProps: properties,
      forwardProps: forward,
      applied: true,
      restored: record,
      stateResources: {},
      secrets: new Map(),
      noEcho: { substituted: [] },
      mask: (text: string) => text,
      logger: { debug: () => {}, warn: () => {} },
      inScope: <T>(fn: () => T) => fn(),
      capture: undefined,
      publicTokens: new Set(),
      resend,
    } as never);
    expect(resend).toHaveBeenCalledTimes(1);
    expect(reads).toBe(3);
    // `Tags` keeps the earlier value instead of reading as removed.
    expect(restored.observedProperties).toEqual(before);
    expect(restored.unreadKeysAtCapture).toBeUndefined();
  });

  const rollBackWith = (
    read: (context: ReadCurrentStateContext) => Record<string, unknown>,
    record: ResourceState,
    more: object = {}
  ) =>
    withRefreshedObservedBaseline(record, {
      provider: {
        readCurrentState: async (
          ...[, , , , context]: Parameters<NonNullable<ResourceProvider['readCurrentState']>>
        ) => read(context!),
      } as unknown as ResourceProvider,
      routedTo: 'sdk',
      op: { logicalId: 'Topic', resourceType: TYPE },
      desiredProps: record.properties,
      restored: record,
      stateResources: {},
      secrets: new Map(),
      noEcho: { substituted: [] },
      mask: (text: string) => text,
      logger: { debug: () => {}, warn: () => {} },
      inScope: <T>(fn: () => T) => fn(),
      capture: undefined,
      publicTokens: new Set(),
      ...more,
    } as never);

  // A provider reads an undeclared policy after a write only where the replaced baseline has one.
  const readsRecordedPolicy = ({ previousBaseline }: ReadCurrentStateContext) => ({
    TopicName: 't',
    ...(previousBaseline?.['Policy'] !== undefined && { Policy: 'live' }),
  });

  it('rollback, keeping an undeclared policy the replaced baseline holds', async () => {
    const properties = { TopicName: 't' };
    const observedProperties = { ...properties, Policy: 'live' };
    const record = { ...topic(), properties, observedProperties };
    const inPlace = await rollBackWith(readsRecordedPolicy, record);
    expect(inPlace.observedProperties).toEqual(observedProperties);
    const recreated = await rollBackWith(readsRecordedPolicy, record, { recreated: true });
    expect(recreated.observedProperties).toEqual(properties);
  });

  it('rollback, never warning that the put-back changed a key it could not read', async () => {
    const before = { ...topic().properties, SignatureVersion: '1' };
    const forward = { ...topic().properties, SignatureVersion: '2' };
    const record = { ...topic(), observedProperties: before } as ResourceState;
    const warn = vi.fn();
    let reads = 0;
    const { observedProperties } = await rollBackWith(
      ({ unreadKeys }) => {
        reads += 1;
        if (reads === 1) return { ...before, SignatureVersion: '2' };
        unreadKeys?.add('Tags');
        return { TopicName: 't', SignatureVersion: '1' };
      },
      record,
      {
        op: { logicalId: 'Topic', resourceType: TYPE, properties: forward },
        forwardProps: forward,
        applied: true,
        resend: async () => ({ physicalId: 't', wasReplaced: false }),
        logger: { debug: () => {}, warn },
      }
    );
    expect(reads).toBe(2);
    expect(warn.mock.calls.flat().join()).not.toContain('Tags');
    expect(observedProperties).toEqual(before);
  });
});
