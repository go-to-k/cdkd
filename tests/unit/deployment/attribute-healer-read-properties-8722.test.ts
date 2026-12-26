/**
 * go-to-k/cdkd#8722: the healers' `readProperties`: the provider's
 * `readCurrentState` for a record this deploy LOADED, once per record per
 * run, never throwing; `undefined` for a Cloud Control record, a provider
 * without the read, a resource gone, or a failed read.
 */
import { NO_HELD_NOECHO } from '../../../src/deployment/held-noecho-references.js';
import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/intrinsic-function-resolver.js')>()),
  getAccountInfo: vi.fn(async () => ({ accountId: '123456789012', region: 'us-east-1', partition: 'aws' })),
}));

import { AttributeHealer } from '../../../src/deployment/deploy-engine/attribute-healer.js';
import {
  createReadOnlyAttributeHealerFactory,
  readRecordProperties,
} from '../../../src/deployment/read-only-attribute-healer.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource/read-state.js';
import type { ResourceState } from '../../../src/types/state.js';

const record = (over: Partial<ResourceState> = {}): ResourceState =>
  ({
    physicalId: 'i-1',
    resourceType: 'AWS::EC2::Instance',
    properties: { ImageId: 'ami-1' },
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
    ...over,
  }) as unknown as ResourceState;

function healerOver(provider: object, baseline: Record<string, ResourceState>, debug: (m: string) => void = () => undefined) {
  return new AttributeHealer({
    providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as never,
    baseline,
    stackRegion: 'us-east-1',
    logger: { debug },
    resolvedSecretsOf: () => undefined,
    namingSecrets: () => ({}) as never,
  });
}

describe('readRecordProperties (#8722)', () => {
  it('answers the read, and undefined for every case it cannot', async () => {
    const live = { Tenancy: 'default' };
    const reading = { readCurrentState: vi.fn(async () => live) };
    await expect(readRecordProperties({ provider: reading as never, logicalId: 'X', resource: record() })).resolves.toEqual(live);
    expect(reading.readCurrentState).toHaveBeenCalledWith('i-1', 'X', 'AWS::EC2::Instance', { ImageId: 'ami-1' });
    await expect(
      readRecordProperties({ provider: reading as never, logicalId: 'X', resource: record({ provisionedBy: 'cc-api' }) })
    ).resolves.toBeUndefined();
    await expect(readRecordProperties({ provider: {} as never, logicalId: 'X', resource: record() })).resolves.toBeUndefined();
    const gone = { readCurrentState: vi.fn(async () => RESOURCE_NOT_FOUND) };
    await expect(readRecordProperties({ provider: gone as never, logicalId: 'X', resource: record() })).resolves.toBeUndefined();
    const failing = { readCurrentState: vi.fn(async () => Promise.reject(new Error('AccessDenied'))) };
    await expect(readRecordProperties({ provider: failing as never, logicalId: 'X', resource: record() })).resolves.toBeUndefined();
    await expect(
      readRecordProperties({ provider: reading as never, logicalId: 'X', resource: record({ physicalId: '' as never }) })
    ).resolves.toBeUndefined();
  });
});

describe('AttributeHealer.readProperties (#8722)', () => {
  it('reads a record once, and again once this deploy rewrote it; a record created this run is read too', async () => {
    const loaded = record();
    const provider = { readCurrentState: vi.fn(async () => ({ Tenancy: 'default' })) };
    const healer = healerOver(provider, { X: loaded });
    await expect(healer.readProperties('X', loaded, 'App')).resolves.toEqual({ Tenancy: 'default' });
    await expect(healer.readProperties('X', loaded, 'App')).resolves.toEqual({ Tenancy: 'default' });
    expect(provider.readCurrentState).toHaveBeenCalledTimes(1);
    // A record this deploy wrote (a new attributes object): read again.
    await expect(healer.readProperties('X', record({ attributes: {} }), 'App')).resolves.toEqual({ Tenancy: 'default' });
    expect(provider.readCurrentState).toHaveBeenCalledTimes(2);
    // Created in this run (not in the baseline at all).
    await expect(healer.readProperties('New', record({ physicalId: 'i-2' }), 'App')).resolves.toEqual({ Tenancy: 'default' });
    expect(provider.readCurrentState).toHaveBeenCalledTimes(3);
  });

  it('names a successful read once in the debug log (the integ arm greps it), and a failed one not at all', async () => {
    const loaded = record();
    const debug = vi.fn();
    const healer = healerOver({ readCurrentState: vi.fn(async () => ({ Tenancy: 'default' })) }, { X: loaded }, debug);
    await healer.readProperties('X', loaded, 'App');
    await healer.readProperties('X', loaded, 'App');
    expect(debug.mock.calls.filter((c) => /Read the current properties of X \(AWS::EC2::Instance\)/.test(String(c[0])))).toHaveLength(1);
    const quiet = vi.fn();
    await healerOver({}, { X: loaded }, quiet).readProperties('X', loaded, 'App');
    expect(quiet).not.toHaveBeenCalled();
  });

  it('never throws', async () => {
    const loaded = record();
    const healer = healerOver({ readCurrentState: async () => Promise.reject(new Error('boom')) }, { X: loaded });
    await expect(healer.readProperties('X', loaded, 'App')).resolves.toBeUndefined();
  });
});

describe('the read-only (cdkd diff) healer reads properties too (#8722)', () => {
  it('in the stack region, once per record', async () => {
    const provider = { readCurrentState: vi.fn(async () => ({ Tenancy: 'default' })) };
    const regions: string[] = [];
    const factory = createReadOnlyAttributeHealerFactory({
      getProvider: () => provider as never,
      inRegion: async (region, fn) => {
        regions.push(region);
        return fn();
      },
    });
    const healer = factory('App', 'eu-west-1');
    await expect(healer.readProperties!('X', record())).resolves.toEqual({ Tenancy: 'default' });
    await expect(healer.readProperties!('X', record())).resolves.toEqual({ Tenancy: 'default' });
    expect(provider.readCurrentState).toHaveBeenCalledTimes(1);
    expect(regions).toEqual(['eu-west-1']);
  });
});

describe('the read-only healer never throws synchronously (#8722)', () => {
  it('a routing throw resolves undefined', async () => {
    const factory = createReadOnlyAttributeHealerFactory({
      getProvider: () => {
        throw new Error('no route');
      },
      inRegion: async (_region, fn) => fn(),
    });
    await expect(factory('App', 'us-east-1').readProperties!('X', record())).resolves.toBeUndefined();
  });

  it('a region scope that throws synchronously resolves undefined', async () => {
    const factory = createReadOnlyAttributeHealerFactory({
      getProvider: () => ({ readCurrentState: async () => ({}) }) as never,
      inRegion: (() => {
        throw new Error('bad region');
      }) as never,
    });
    await expect(factory('App', 'us-east-1').readProperties!('X', record())).resolves.toBeUndefined();
  });
});

describe('cdkd diff wraps the property read in the record printing bag (#8722)', () => {
  it('healerUnderRecordPrintingBag forwards readProperties', async () => {
    const { healerUnderRecordPrintingBag } = await import('../../../src/cli/commands/diff-recursive/child-parameters.js');
    const readProperties = vi.fn(async () => ({ Tenancy: 'default' }));
    const inner = Object.assign(async () => ({ kind: 'not-attempted' as const }), { readOnly: true as const, readProperties });
    const wrapped = healerUnderRecordPrintingBag(inner, () => ({}));
    const loaded = record();
    await expect(wrapped.readProperties!('X', loaded)).resolves.toEqual({ Tenancy: 'default' });
    expect(readProperties).toHaveBeenCalledWith('X', loaded);
    expect(wrapped.readOnly).toBe(true);
    // Wrapped (under the record's printing bag), not the inner read copied over.
    expect(wrapped.readProperties).not.toBe(readProperties);
  });
});

describe('the deploy engine context hands the property read on (#8722)', () => {
  it('readProperties reaches the engine healer with the stack name', async () => {
    const { buildResolverContext } = await import('../../../src/deployment/deploy-engine/resolver-context.js');
    const readProperties = vi.fn(async () => ({ Tenancy: 'default' }));
    const deps = {
      options: {},
      stateBackend: {},
      resolver: { resolve: vi.fn() },
      secretsRun: () => ({}),
      noEchoRun: () => ({ heldReferences: NO_HELD_NOECHO }),
      healBaseline: () => ({}),
      attributeHealer: () => ({ heal: vi.fn(), readProperties }),
      recordedImports: () => [],
      recordedOutputReads: () => [],
      runProducerRegionEvidence: () => undefined,
      runStackIdTail: () => undefined,
      signalReceiverStackId: () => undefined,
    } as never;
    const context = buildResolverContext(deps, { template: { Resources: {} }, resources: {} } as never, 'App');
    const loaded = record();
    await expect(context.attributeHealer!.readProperties!('X', loaded)).resolves.toEqual({ Tenancy: 'default' });
    expect(readProperties).toHaveBeenCalledWith('X', loaded, 'App');
  });
});

describe('AttributeHealer.readAfterReadiness', () => {
  it('does not record a read attribute that repeats a hidden property', async () => {
    const held = record({
      resourceType: 'AWS::SSM::Parameter',
      properties: { Value: '{{resolve:secretsmanager:s}}', Type: 'String' },
    });
    const provider = {
      import: vi.fn(async () => ({
        physicalId: 'i-1',
        attributes: { Value: 'QZXWVUTSRP', Arn: 'arn:aws:ssm:us-east-1:123456789012:parameter/p' },
      })),
    };
    const healer = healerOver(provider, { X: held });
    await expect(healer.readAfterReadiness('X', held, 'App')).resolves.toMatchObject({ kind: 'read' });
    expect(healer.withHealedAttributes('X', held).attributes).toEqual({
      Arn: 'arn:aws:ssm:us-east-1:123456789012:parameter/p',
    });
  });
});
