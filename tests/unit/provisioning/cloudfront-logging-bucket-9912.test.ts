import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { CloudFrontDistributionProvider } from '../../../src/provisioning/providers/cloudfront-distribution-provider.js';
import { installExpectedBaseline } from '../../../src/deployment/deploy-engine/observed-capture-expected.js';
import { replayFailedOperations, replayRollback, type RollbackExecutorContext } from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;
const TYPE = 'AWS::CloudFront::Distribution';
const ID = 'E1';
const BUCKET = 'logs.s3.amazonaws.com';
const ON = { Bucket: BUCKET, Prefix: 'probe/', IncludeCookies: true };
const OFF = { Enabled: false, Bucket: '', Prefix: '', IncludeCookies: false };
const MODE = { ConnectionMode: 'tenant-only' };
const TENANT = {
  ParameterDefinitions: [
    { Name: 'tenantParam', Definition: { StringSchema: { Required: false, DefaultValue: 'd1' } } },
  ],
};
const props = (extra: Bag) => ({ DistributionConfig: { Enabled: false, ...extra } });
const record = (properties: Bag, observedProperties?: Bag): ResourceState => ({
  physicalId: ID,
  resourceType: TYPE,
  properties,
  attributes: {},
  dependencies: [],
  ...(observedProperties && { observedProperties }),
});

let live: Bag;
let provider: CloudFrontDistributionProvider;
const warn = vi.fn();
const registry = { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) };
const logger = { debug: vi.fn(), info: vi.fn(), error: vi.fn(), warn, child: () => logger };
const send = vi.fn(async ({ constructor, input }: { constructor: { name: string }; input: Bag }) => {
  switch (constructor.name) {
    case 'GetDistributionConfigCommand':
      return { ETag: 'etag', DistributionConfig: structuredClone(live) };
    case 'CreateDistributionWithTagsCommand':
    case 'CreateDistributionCommand':
    case 'UpdateDistributionCommand':
      live = ((input['DistributionConfigWithTags'] as Bag | undefined) ?? input)['DistributionConfig'] as Bag;
      break;
    case 'GetDistributionCommand':
      break;
    default:
      throw new Error(constructor.name);
  }
  return { Distribution: { Id: ID, Status: 'Deployed', DomainName: 'd.cloudfront.net' } };
});

beforeEach(() => {
  vi.stubEnv('CDKD_FULL_WAIT', undefined);
  provider = new CloudFrontDistributionProvider();
  Object.assign(provider, { cloudFrontClient: { send, config: { region: async () => 'us-east-1' } }, logger });
  live = { CallerReference: 'ref', Enabled: false };
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const loggingCases = [undefined, '', BUCKET].flatMap((bucket) =>
  (bucket === undefined ? [false, true] : [undefined, false, true]).flatMap((cookies) =>
    [undefined, '', 'probe/'].map((prefix) => ({
      logging: {
        ...(bucket !== undefined && { Bucket: bucket }),
        ...(cookies !== undefined && { IncludeCookies: cookies }),
        ...(prefix !== undefined && { Prefix: prefix }),
      },
      expected: {
        Bucket: bucket ?? '',
        Enabled: Boolean(bucket),
        IncludeCookies: cookies ?? false,
        Prefix: bucket ? prefix ?? '' : '',
      },
    }))
  )
);

describe.each(loggingCases)('Logging $logging', ({ logging, expected }) => {
  it.each([false, true])('creates the requested configuration with tags=%s', async (tagged) => {
    await provider.create('D', TYPE, {
      ...props({ Logging: Object.freeze(logging) }),
      ...(tagged && { Tags: [{ Key: 'k', Value: 'v' }] }),
    });
    expect(live['Logging']).toEqual(expected);
  });

  it('sends the whole logging block in one update', async () => {
    live['Logging'] = { ...ON, Enabled: true };
    await provider.update('D', ID, TYPE, props({ Logging: logging }), props({ Logging: ON }));
    expect(live['Logging']).toEqual(expected);
    expect(send.mock.calls.map(([cmd]) => cmd.constructor.name)).toEqual([
      'GetDistributionConfigCommand', 'UpdateDistributionCommand', 'GetDistributionCommand',
    ]);
  });
});

it.each([{}, { Prefix: 'probe/' }])('does not turn invalid Logging %j into a reset', async (logging) => {
  live['Logging'] = { ...ON, Enabled: true };
  await provider.update('D', ID, TYPE, props({ Logging: logging }), props({ Logging: ON }));
  expect(live['Logging']).toMatchObject({ Enabled: true, ...logging });
  expect(live['Logging']).not.toHaveProperty('Bucket');
});

it('resets a removed logging block including cookies', async () => {
  live['Logging'] = { ...ON, Enabled: true };
  await provider.update('D', ID, TYPE, props({}), props({ Logging: ON }));
  expect(live['Logging']).toEqual(OFF);
});

it('clears a declared tenant config and keeps the fixed connection mode', async () => {
  Object.assign(live, MODE, { TenantConfig: TENANT });
  await provider.update('D', ID, TYPE, props(MODE), props({ ...MODE, TenantConfig: TENANT }));
  expect(live).toMatchObject(MODE);
  expect(live).not.toHaveProperty('TenantConfig');
  expect(warn).not.toHaveBeenCalled();
});

it('keeps a tenant config set outside the template on an unrelated update', async () => {
  Object.assign(live, MODE, { TenantConfig: TENANT });
  await provider.update('D', ID, TYPE, props({ ...MODE, Comment: 'new' }), props(MODE));
  expect(live).toMatchObject({ ...MODE, TenantConfig: TENANT, Comment: 'new' });
});

it.each([{ Bucket: '' }, { IncludeCookies: false }, { Prefix: 'probe/', IncludeCookies: true }])('captures the disabled read for %j', async (logging) => {
  const before = record(props({ Logging: ON }), props({ Logging: { ...ON, Enabled: true } }));
  const next = props({ Logging: logging });
  const target = record(next);
  const disabled = { ...OFF, IncludeCookies: logging.IncludeCookies ?? false };
  const read = props({ Logging: disabled });
  await installExpectedBaseline(
    { logger, providerRegistry: registry as never }, 'D', target, read, { D: target }, before
  );
  expect(target.observedProperties).toEqual(read);
  for (const compare of [provider.canonicalizeDriftProperties, provider.canonicalizeUnsettledProperties]) {
    const expected = compare.call(provider, TYPE, next);
    expect(expected).toEqual(compare.call(provider, TYPE, read));
    for (const changed of [{ ...ON, Enabled: true }, { ...disabled, Prefix: 'other/' }]) {
      expect(expected).not.toEqual(compare.call(provider, TYPE, props({ Logging: changed })));
    }
  }
});

it('settles the prefix and geo restriction together but does not accept a different prefix', async () => {
  const full = { GeoRestriction: { RestrictionType: 'whitelist', Locations: ['US'] } };
  const removed = { GeoRestriction: { RestrictionType: 'whitelist' } };
  const none = { GeoRestriction: { RestrictionType: 'none' } };
  const before = record(
    props({ Logging: ON, Restrictions: full }),
    props({ Logging: { ...ON, Enabled: true }, Restrictions: full })
  );
  for (const Prefix of ['', 'other/']) {
    const next = props({ Logging: { Prefix: 'probe/', IncludeCookies: true }, Restrictions: removed });
    const target = record(next);
    const read = props({ Logging: { ...OFF, IncludeCookies: true, Prefix }, Restrictions: none });
    await installExpectedBaseline(
      { logger, providerRegistry: registry as never }, 'D', target, read, { D: target }, before
    );
    if (Prefix === '') expect(target.observedProperties).toEqual(read);
    else expect(target.observedProperties).not.toEqual(read);
  }
});

describe.each([false, true])('rollback of an update (failed=%s)', (failed) => {
  async function undo(previousState: ResourceState, properties: Bag) {
    const state = { D: failed ? structuredClone(previousState) : record(properties) };
    const op = { logicalId: 'D', resourceType: TYPE, physicalId: ID, previousState, changeType: 'UPDATE' as const };
    const ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: registry,
      recordEvent: () => {},
    } as unknown as RollbackExecutorContext;
    const result = failed
      ? await replayFailedOperations([{ ...op, attemptedProperties: properties }], state, 'S', ctx)
      : await replayRollback([{ ...op, properties, oldResourceRetained: false }], state, 'S', ctx);
    expect(result.failures).toBe(0);
  }

  it('restores the logging destination after removing the bucket', async () => {
    live['Logging'] = { ...OFF, IncludeCookies: true };
    const enabled = { ...ON, Enabled: true };
    await undo(
      record(props({ Logging: ON }), props({ Logging: enabled })),
      props({ Logging: { IncludeCookies: true, Prefix: 'probe/' } })
    );
    expect(live['Logging']).toEqual(enabled);
  });

  it('restores the tenant parameters after removing the configuration', async () => {
    Object.assign(live, MODE);
    const previous = props({ ...MODE, TenantConfig: TENANT });
    await undo(record(previous, previous), props(MODE));
    expect(live).toMatchObject({ ...MODE, TenantConfig: TENANT });
  });

  it('restores a template with no logging destination', async () => {
    live['Logging'] = { ...ON, Enabled: true };
    const disabled = { ...OFF, IncludeCookies: true };
    const previous = props({ Logging: { IncludeCookies: true, Prefix: 'probe/' } });
    await undo(record(previous, props({ Logging: disabled })), props({ Logging: ON }));
    expect(live['Logging']).toEqual(disabled);
  });

  it.each([false, true])('restores the earlier tenant parameters if recorded=%s', async (observed) => {
    const added = { ParameterDefinitions: [{ ...TENANT.ParameterDefinitions[0], Name: 'added' }] };
    Object.assign(live, MODE, { TenantConfig: added });
    const previous = record(props(MODE), props(observed ? { ...MODE, TenantConfig: TENANT } : MODE));
    await undo(previous, props({ ...MODE, TenantConfig: added }));
    expect(live).toMatchObject(MODE);
    if (observed) expect(live['TenantConfig']).toEqual(TENANT);
    else expect(live).not.toHaveProperty('TenantConfig');
  });
});
