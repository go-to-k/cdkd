import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

// go-to-k/cdkd#9606: Cloud Control answers a read with the identifier alone while the service
// modifies the resource. No reader may take that for properties AWS removed.

const send = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: vi.fn(() => Promise.reject(new Error('not in this test'))) },
  }),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  keysMissingFromIncompleteRead,
  withoutIncompleteBaseline,
  type IncompleteReadEvidence,
} from '../../../src/provisioning/incomplete-cc-read.js';
import { updateLiveModelOf } from '../../../src/provisioning/cloud-control/update-live-read.js';
import { confirmDeleteNotFound } from '../../../src/provisioning/cloud-control/delete-false-not-found.js';
import { TOP_LEVEL_REQUIRED } from '../../../src/provisioning/top-level-required.generated.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import { PRIMARY_IDENTIFIER_SNAPSHOT } from '../../../src/provisioning/primary-identifier-snapshot.generated.js';
import {
  CC_NEVER_READ_PROPERTIES,
  NEVER_READ_PROPERTIES,
} from '../../../src/provisioning/never-read-properties.js';
import { buildReadCurrentStateContext } from '../../../src/deployment/read-current-state-context.js';
import { settleUnsettledPrevious } from '../../../src/deployment/unsettled-convergence.js';
import { readReaderForFreshNoEchoCeiling } from '../../../src/deployment/deploy-engine/masking.js';
import { readOnlyProofReadback } from '../../../src/deployment/rollback-executor/replay-cc-removal-keep.js';
import { IncompleteReadError, type ReadCurrentStateContext } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const RG = 'AWS::ElastiCache::ReplicationGroup';
const ID_ONLY = { ReplicationGroupId: 'rg-1' };
const DECLARED = { ReplicationGroupDescription: 'd', Port: 6379 };
const FULL = { ...ID_ONLY, ...DECLARED, ClusterMode: 'disabled' };
const DESCRIPTION = ['ReplicationGroupDescription'];

const answer = (model: Record<string, unknown>): void => {
  send.mockResolvedValue({ ResourceDescription: { Properties: JSON.stringify(model) } });
};
const read = (context?: ReadCurrentStateContext, properties: Record<string, unknown> = DECLARED) =>
  new CloudControlProvider().readCurrentState('rg-1', 'Cache', RG, properties, context);

beforeEach(() => send.mockReset());

describe('which reads are incomplete', () => {
  const cc = { baselineFromCloudControl: true };
  it.each<[string, Record<string, unknown>, IncompleteReadEvidence, string[]]>([
    ['the identifier alone, against a full baseline', ID_ONLY, { baseline: FULL, ...cc }, DESCRIPTION],
    ['an empty model, against a full baseline', {}, { baseline: FULL, ...cc }, DESCRIPTION],
    ['a partial read without the key the baseline holds', { ...ID_ONLY, Port: 1 }, { baseline: FULL, ...cc }, DESCRIPTION],
    ['a partial read, and a baseline another route read', { ...ID_ONLY, Port: 1 }, { baseline: FULL }, []],
    ['the identifier alone, and a baseline another route read', ID_ONLY, { baseline: FULL }, DESCRIPTION],
    ['the identifier alone, with no baseline', ID_ONLY, { properties: DECLARED }, DESCRIPTION],
    ['a partial read, with no baseline: the type may never return the key', { ...ID_ONLY, Port: 1 }, { properties: DECLARED }, []],
    ['a baseline that lacks the key too: the type never returns it', ID_ONLY, { baseline: { ...ID_ONLY }, properties: DECLARED, ...cc }, []],
    ['a key cdkd proved the model omits', ID_ONLY, { baseline: FULL, explained: DESCRIPTION, ...cc }, []],
    ['a whole read', FULL, { baseline: FULL, ...cc }, []],
    ['a whole read with other properties removed', { ...ID_ONLY, ...DECLARED }, { baseline: FULL, ...cc }, []],
  ])('%s', async (_name, model, evidence, missing) => {
    expect(await keysMissingFromIncompleteRead(RG, model, evidence)).toEqual(missing);
  });

  it('a required list AWS holds empty is a change, not an incomplete read', async () => {
    const type = 'AWS::WAFv2::IPSet';
    const baseline = { Name: 'n', Id: 'i', Scope: 'REGIONAL', IPAddressVersion: 'IPV4', Addresses: ['10.0.0.0/8'] };
    const { Addresses: _emptied, ...live } = baseline;
    expect(
      await keysMissingFromIncompleteRead(type, live, { baseline, baselineFromCloudControl: true })
    ).toEqual([]);
  });

  it('every registry type: its identifier alone is incomplete exactly when it has another required, readable property', async () => {
    let incomplete = 0;
    const wrong: string[] = [];
    for (const [type, required] of TOP_LEVEL_REQUIRED) {
      const pointers = PRIMARY_IDENTIFIER_SNAPSHOT.get(type);
      if (pointers === undefined) continue;
      const ids = pointers.map((p) => p.split('/')[2]!);
      const model = Object.fromEntries(ids.map((id) => [id, 'x']));
      const baseline = { ...model, ...Object.fromEntries(required.map((key) => [key, 'x'])) };
      const writeOnly = new Set((WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? []).map((path) => path[0]));
      const neverRead = [
        ...(NEVER_READ_PROPERTIES[type] ?? []),
        ...(CC_NEVER_READ_PROPERTIES[type]?.keys ?? []),
      ];
      const expected = required.filter(
        (key) => !ids.includes(key) && !writeOnly.has(key) && !neverRead.includes(key)
      );
      const evidence = { baseline, baselineFromCloudControl: true };
      const got = await keysMissingFromIncompleteRead(type, model, evidence);
      const whole = await keysMissingFromIncompleteRead(type, baseline, evidence);
      if (expected.length > 0) incomplete++;
      if (JSON.stringify(got) !== JSON.stringify(expected) || whole.length > 0) wrong.push(type);
    }
    expect(wrong).toEqual([]);
    expect(incomplete).toBeGreaterThan(500);
  });
});

describe('CloudControlProvider.readCurrentState', () => {
  const recorded = (record: Partial<ResourceState>): ReadCurrentStateContext =>
    buildReadCurrentStateContext(
      { resources: { Cache: { resourceType: RG, physicalId: 'rg-1', provisionedBy: 'cc-api', ...record } } } as unknown as StackState,
      'Cache'
    );

  it.each<[string, ReadCurrentStateContext]>([
    ['drift and refresh-observed, with a baseline', recorded({ properties: DECLARED, observedProperties: FULL })],
    ['drift with no baseline', recorded({ properties: DECLARED })],
    ['the capture after a create', { afterOwnWrite: true }],
    ['the capture after an update', { ...recorded({ observedProperties: FULL }), afterOwnWrite: true, previousBaseline: FULL }],
    ['the auto-refresh of a record without a baseline', { siblings: {} }],
  ])('%s: throws on the identifier alone', async (_name, context) => {
    answer(ID_ONLY);
    const error = await read(context).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IncompleteReadError);
    expect((error as IncompleteReadError).missingKeys).toEqual(DESCRIPTION);
    answer(FULL);
    expect(await read(context)).toEqual(FULL);
  });

  it('answers an existence check, which passes no context', async () => {
    answer(ID_ONLY);
    expect(await read()).toEqual(ID_ONLY);
  });

  it('compares a type whose own writes proved the key is never returned', async () => {
    answer(ID_ONLY);
    const context = recorded({ properties: DECLARED, ccReadModelOmittedKeys: DESCRIPTION });
    expect(await read(context)).toEqual(ID_ONLY);
  });
});

describe('the other readers of a Cloud Control model', () => {
  const ids = { logicalId: 'Cache', physicalId: 'rg-1', resourceType: RG };
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;

  it('the read before an update has no model, and refuses where the update needs one', async () => {
    answer(ID_ONLY);
    const live = updateLiveModelOf(new CloudControlProvider(), ids, log);
    expect(await live.read()).toBeUndefined();
    await expect(live.readRequired('test it', true)).rejects.toThrow(
      /identifier without ReplicationGroupDescription.*nothing was sent/
    );
    answer(FULL);
    live.invalidate();
    expect(await live.read()).toEqual(FULL);
  });

  it('a delete answered NotFound still sees the resource', async () => {
    answer(ID_ONLY);
    const provider = new CloudControlProvider();
    provider.sleep = () => Promise.resolve();
    expect(await confirmDeleteNotFound.call(provider, RG, 'Cache', 'rg-1', 0, undefined)).toBe('resend');
  });

  it('an unsettled property is not settled from it', async () => {
    answer(ID_ONLY);
    await expect(
      settleUnsettledPrevious({
        ...ids,
        provider: new CloudControlProvider(),
        recordedProperties: DECLARED,
        names: new Set(['Port']),
        previous: { ...DECLARED },
      })
    ).rejects.toThrow(/could not be read to converge it/);
  });

  it('a NoEcho replacement check has no readback', async () => {
    answer(ID_ONLY);
    const provider = new CloudControlProvider();
    const got = await readReaderForFreshNoEchoCeiling(
      {
        providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }) },
        logger: log,
        noEchoCeilingReadbackTimeoutMs: () => 5000,
      } as never,
      'Cache',
      { resourceType: RG, physicalId: 'rg-1', provisionedBy: 'cc-api', properties: DECLARED } as ResourceState,
      new Map()
    );
    expect(got).toEqual({ failure: 'read-failed' });
  });

  it('a rollback proves no removal from it', async () => {
    answer(ID_ONLY);
    const restored = { physicalId: 'rg-1', resourceType: RG, provisionedBy: 'cc-api', properties: DECLARED, observedProperties: FULL };
    await expect(
      readOnlyProofReadback(new CloudControlProvider(), ids, 'rg-1', restored as ResourceState, ['Port'])
    ).rejects.toThrow(/the read is incomplete/);
  });
});

describe('a baseline an earlier version took from an incomplete read', () => {
  const record = {
    physicalId: 'rg-1',
    resourceType: RG,
    provisionedBy: 'cc-api',
    properties: DECLARED,
    observedProperties: ID_ONLY,
    ccUnsetKeysAtCapture: ['ClusterMode'],
  } as unknown as ResourceState;

  it('counts as never captured once a read returns the key', async () => {
    const healed = await withoutIncompleteBaseline(record, FULL);
    expect(healed.observedProperties).toBeUndefined();
    expect(healed.ccUnsetKeysAtCapture).toBeUndefined();
    expect(healed.observedCaptureMissed).toBe(true);
    expect(record.observedProperties).toBe(ID_ONLY);
  });

  it('is kept while every read answers that little, or it held more', async () => {
    expect(await withoutIncompleteBaseline(record, ID_ONLY)).toBe(record);
    const whole = { ...record, observedProperties: FULL };
    expect(await withoutIncompleteBaseline(whole, FULL)).toBe(whole);
    const sdk = { ...record, provisionedBy: 'sdk' as const };
    expect(await withoutIncompleteBaseline(sdk, FULL)).toBe(sdk);
  });
});

describe('every reader without a context is decided', () => {
  /** Asks only whether the resource exists, or never reads through Cloud Control. */
  const NO_VALUES = new Set([
    'deleted-outside-cdkd.ts',
    'held-copy-gone.ts',
    'read-only-attribute-healer.ts',
    'deploy-engine/deploy-flow/destroy-unsettled.ts',
    'rollback-executor/replaced-survivor.ts',
    'rollback-executor/replay-lost-resolvers.ts',
  ]);
  const PASSES_CONTEXT = new Set([
    'deploy-engine/observed-capture.ts',
    'rollback-executor/replay-observed-refresh.ts',
  ]);
  const root = join(__dirname, '../../../src/deployment');
  const readers = (readdirSync(root, { recursive: true }) as string[]).filter(
    (file) => file.endsWith('.ts') && /readCurrentState(\?\.|!)?\(\s*[a-z]/.test(readFileSync(join(root, file), 'utf8'))
  );

  it('finds the readers', () => expect(readers.length).toBeGreaterThanOrEqual(12));

  it.each(readers)('%s', (file) => {
    if (NO_VALUES.has(file) || PASSES_CONTEXT.has(file)) return;
    expect(readFileSync(join(root, file), 'utf8')).toContain('await completeLiveRead(');
  });
});
