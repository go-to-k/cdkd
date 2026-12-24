/**
 * go-to-k/cdkd#8846: `drift --revert` of a NESTED member that was unset when cdkd recorded the
 * resource. Most APIs keep a member the update omits, so the revert left it live and reported
 * "not applied by AWS". Each measured member now goes out with the value that clears it, or is
 * withheld with the reason, while the rest of the resource is reverted.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  withNestedUnsetCleared,
  withoutClearedNestedMembers,
} from '../../../src/cli/commands/drift/revert-nested-unset.js';
import { compareDriftReadback } from '../../../src/cli/commands/drift/compare.js';
import type { DriftOutcome } from '../../../src/cli/commands/drift/outcome.js';
import type {
  RevertDriftedOutcomeArgs,
  RevertTally,
} from '../../../src/cli/commands/drift/revert.js';
import { revertDriftedOutcome } from '../../../src/cli/commands/drift/revert-outcome.js';
import { DriftSecretResolvers } from '../../../src/cli/commands/drift/secret-resolution.js';
import { NESTED_UNSET_REVERT_VERDICTS, PROVIDER_CLEARED_PROPERTIES } from '../../../src/provisioning/nested-unset-revert-verdicts.js';
import type { PropertyDrift } from '../../../src/analyzer/drift-calculator.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';
import { ConsoleLogger } from '../../../src/utils/logger.js';

type Bag = Record<string, unknown>;

const ASG = 'AWS::AutoScaling::AutoScalingGroup';
const FIREHOSE = 'AWS::KinesisFirehose::DeliveryStream';
const API = 'AWS::ApiGatewayV2::Api';
const CACHE_POLICY = 'AWS::CloudFront::CachePolicy';
const S3 = 'ExtendedS3DestinationConfiguration';

const drift = (path: string): PropertyDrift => ({ path, stateValue: undefined, awsValue: 'x' });

const clear = (type: string, desired: Bag, live: Bag, declared: Bag, paths: string[]) =>
  withNestedUnsetCleared('sdk', type, { desired, live, declared }, paths.map(drift));

/** Detects over the real comparison, then reverts what it found. */
async function detectAndRevert(opts: {
  type: string;
  route: 'cc-api' | 'sdk';
  template: Bag;
  observed: Bag | undefined;
  aws: Bag;
}) {
  const region = 'us-east-1';
  const producerRegions = { regions: [region], complete: true };
  const quiet = new ConsoleLogger('error', false);
  const update = vi.fn<ResourceProvider['update']>(() =>
    Promise.resolve({ physicalId: 'p', wasReplaced: false, attributes: {} })
  );
  const provider = { update } as unknown as ResourceProvider;
  const resource = {
    physicalId: 'p',
    resourceType: opts.type,
    properties: opts.template,
    ...(opts.observed && { observedProperties: opts.observed }),
    attributes: {},
    dependencies: [],
  } as unknown as ResourceState;
  const outcomes: DriftOutcome[] = [];
  await compareDriftReadback({
    region,
    resource,
    aws: opts.aws,
    provider,
    logicalId: 'R',
    outcomes,
    logger: quiet,
    producerRegions,
    secretResolvers: new DriftSecretResolvers(region),
    stackSecretNames: new Map(),
    printing: new Map(),
    secrets: new Map(),
    resolvePrincipalUniqueId: async () => undefined,
    ...(opts.route === 'cc-api' && { readOnlyPathsLookup: Promise.resolve([]) }),
  } as unknown as Parameters<typeof compareDriftReadback>[0]);
  const outcome = outcomes[0]!;
  if (outcome.kind !== 'drifted') return { outcome, desired: undefined, withheld: undefined };
  const tally: RevertTally = {
    totalFailed: 0,
    totalSucceeded: 0,
    totalUnsupported: 0,
    totalUnresolvable: 0,
    totalSiblingRefused: 0,
    reverted: [],
  };
  await revertDriftedOutcome({
    logger: quiet,
    tally,
    outcome,
    stackTypes: new Set([opts.type]),
    report: {
      stackName: 'S',
      region,
      outcomes: [outcome],
      producerRegions,
      etag: 'etag',
      migrationPending: false,
      warnings: [],
      state: { version: 7, stackName: 'S', region, resources: { R: resource }, outputs: {}, lastModified: 0 },
    },
    scope: {
      registry: { getProviderFor: () => ({ provider, provisionedBy: opts.route }) },
    } as unknown as RevertDriftedOutcomeArgs['scope'],
    revertSecretResolvers: new DriftSecretResolvers(region),
    revertProducerRegions: producerRegions,
    narrowedByLogicalId: new Map(),
    reRecordedByLogicalId: new Map(),
    settledByRevert: new Map(),
    writeOnlyResend: [],
    writeOnlyLookupFailed: false,
    createOnlyDrift: [],
    unsetKeys: undefined,
  } as unknown as RevertDriftedOutcomeArgs);
  expect(update).toHaveBeenCalledTimes(1);
  return {
    outcome,
    desired: update.mock.calls[0]![3] as Bag,
    withheld: tally.reverted[0]?.withheld,
  };
}

describe('drift --revert of a nested member unset at record time (go-to-k/cdkd#8846)', () => {
  it('sends the clearing value from detection to the update, on the SDK route', async () => {
    const cors = { AllowOrigins: ['https://a.example.com'] };
    const r = await detectAndRevert({
      type: API,
      route: 'sdk',
      template: { Name: 'n', CorsConfiguration: cors },
      observed: { Name: 'n', CorsConfiguration: cors },
      aws: { Name: 'n', CorsConfiguration: { ...cors, MaxAge: 600, AllowCredentials: true } },
    });
    expect(r.desired?.['CorsConfiguration']).toEqual({ ...cors, MaxAge: 0, AllowCredentials: false });
    expect(r.withheld).toBeUndefined();
  });

  it.each([
    [CACHE_POLICY, 'CachePolicyConfig'],
    ['AWS::CloudFront::OriginRequestPolicy', 'OriginRequestPolicyConfig'],
  ])('sends the clearing value on the Cloud Control route, and only by that route: %s', async (type, block) => {
    const config = { Name: 'n', DefaultTTL: 60 };
    const bags = {
      type,
      template: { [block]: config },
      observed: { [block]: config },
      aws: { [block]: { ...config, Comment: 'oob' } },
    };
    const cc = await detectAndRevert({ ...bags, route: 'cc-api' });
    expect(cc.desired?.[block]).toEqual({ ...config, Comment: '' });
    const sdk = await detectAndRevert({ ...bags, route: 'sdk' });
    expect(sdk.desired?.[block]).toEqual(config);
  });

  it('is clean once AWS holds the cleared spelling, and drifted for any other value', async () => {
    const config = { Name: 'n', DefaultTTL: 60 };
    const base = {
      type: CACHE_POLICY,
      route: 'cc-api' as const,
      template: { CachePolicyConfig: config },
      observed: { CachePolicyConfig: config },
    };
    const clean = await detectAndRevert({
      ...base,
      aws: { CachePolicyConfig: { ...config, Comment: '' } },
    });
    expect(clean.outcome.kind).toBe('clean');
    const drifted = await detectAndRevert({
      ...base,
      aws: { CachePolicyConfig: { ...config, Comment: ' ' } },
    });
    expect(drifted.outcome.kind).toBe('drifted');
  });

  it('withholds a member no safe request clears, and still reverts its neighbours', async () => {
    const hook = { LifecycleHookName: 'h', LifecycleTransition: 't', HeartbeatTimeout: 300 };
    const template = { LifecycleHookSpecificationList: [hook] };
    const r = await detectAndRevert({
      type: ASG,
      route: 'sdk',
      template,
      observed: template,
      aws: {
        LifecycleHookSpecificationList: [
          { ...hook, HeartbeatTimeout: 60, NotificationTargetARN: 'arn:x', RoleARN: 'arn:r' },
        ],
      },
    });
    expect(r.desired?.['LifecycleHookSpecificationList']).toEqual([
      { ...hook, NotificationTargetARN: '' },
    ]);
    expect(r.withheld).toEqual([
      {
        path: 'LifecycleHookSpecificationList',
        reason: expect.stringContaining('deleting the lifecycle hook'),
      },
    ]);
  });

  // A list drifts as a whole, so nothing but the guard under test keeps the hook target.
  const hooks = (timeout: number, target?: string): Bag => ({
    LifecycleHookSpecificationList: [
      {
        LifecycleHookName: 'hook',
        LifecycleTransition: 'autoscaling:EC2_INSTANCE_TERMINATING',
        HeartbeatTimeout: timeout,
        ...(target !== undefined && { NotificationTargetARN: target }),
      },
    ],
  });
  const targetSent = (desired: Bag | undefined): unknown =>
    (desired?.['LifecycleHookSpecificationList'] as Bag[])[0]!['NotificationTargetARN'];

  it('clears a hook target neither the record nor the template holds', async () => {
    const r = await detectAndRevert({
      type: ASG,
      route: 'sdk',
      template: hooks(300),
      observed: hooks(300),
      aws: hooks(60, 'arn:oob'),
    });
    expect(targetSent(r.desired)).toBe('');
  });

  it('never clears a hook target the template declares and an older baseline lacks', async () => {
    const r = await detectAndRevert({
      type: ASG,
      route: 'sdk',
      template: hooks(300, 'arn:mine'),
      observed: hooks(300),
      aws: hooks(60, 'arn:mine'),
    });
    expect(targetSent(r.desired)).not.toBe('');
  });

  it('adds nothing on a template-only baseline', async () => {
    const r = await detectAndRevert({
      type: ASG,
      route: 'sdk',
      template: hooks(300),
      observed: undefined,
      aws: hooks(60, 'arn:oob'),
    });
    expect(targetSent(r.desired)).not.toBe('');
  });
});

describe('withNestedUnsetCleared', () => {
  it('never clears a member the template declares: an older baseline can lack it', () => {
    const desired = { CorsConfiguration: { AllowOrigins: ['*'] } };
    const live = { CorsConfiguration: { AllowOrigins: ['*'], MaxAge: 600 } };
    const out = clear(API, desired, live, { CorsConfiguration: { MaxAge: 600 } }, [
      'CorsConfiguration.MaxAge',
    ]);
    expect(out.desired).toBe(desired);
  });

  it('leaves alone a member that did not drift, that AWS lacks, or whose block is absent', () => {
    const block = { CorsConfiguration: { AllowOrigins: ['*'] } };
    const held = { CorsConfiguration: { AllowOrigins: ['*'], MaxAge: 600 } };
    expect(clear(API, block, held, {}, ['Name']).desired).toBe(block);
    expect(clear(API, block, block, {}, ['CorsConfiguration']).desired).toBe(block);
    const none = { Name: 'n' };
    expect(clear(API, none, held, {}, ['CorsConfiguration']).desired).toBe(none);
  });

  it('matches list elements by name, not by position, and skips an ambiguous name', () => {
    const a = { LifecycleHookName: 'a' };
    const b = { LifecycleHookName: 'b' };
    const key = 'LifecycleHookSpecificationList';
    const live = { [key]: [{ ...b, NotificationTargetARN: 'arn:b' }, a] };
    expect(clear(ASG, { [key]: [a, b] }, live, {}, [key]).desired).toEqual({
      [key]: [a, { ...b, NotificationTargetARN: '' }],
    });
    const twice = { [key]: [{ ...a, NotificationTargetARN: 'x' }, { ...a, NotificationTargetARN: 'y' }] };
    const desired = { [key]: [a] };
    expect(clear(ASG, desired, twice, {}, [key]).desired).toBe(desired);
  });

  it('keeps a Firehose backup mode AWS refuses to turn off, with its configuration', () => {
    const backup = { BucketARN: 'arn:b' };
    const live = { [S3]: { S3BackupMode: 'Enabled', S3BackupConfiguration: backup, Prefix: 'x' } };
    const out = clear(
      FIREHOSE,
      { [S3]: { S3BackupMode: 'Disabled', Prefix: 'p' } },
      live,
      { [S3]: { S3BackupMode: 'Disabled', Prefix: 'p' } },
      [`${S3}.S3BackupMode`, `${S3}.S3BackupConfiguration`, `${S3}.Prefix`]
    );
    expect(out.desired).toEqual({
      [S3]: { S3BackupMode: 'Enabled', S3BackupConfiguration: backup, Prefix: 'p' },
    });
    expect(out.withheld.map((w) => w.path).sort()).toEqual([
      `${S3}.S3BackupConfiguration`,
      `${S3}.S3BackupMode`,
    ]);
    // Turning it on is an ordinary revert.
    const on = { [S3]: { S3BackupMode: 'Enabled' } };
    const off = { [S3]: { S3BackupMode: 'Disabled' } };
    expect(clear(FIREHOSE, on, off, {}, [`${S3}.S3BackupMode`])).toEqual({
      desired: on,
      withheld: [],
    });
  });

  it('treats a block recorded empty as unset', () => {
    const at = (backup: Bag): Bag => ({ [S3]: { S3BackupMode: 'Enabled', S3BackupConfiguration: backup } });
    const live = at({ BucketARN: 'arn:b' });
    const out = clear(FIREHOSE, at({}), live, {}, [`${S3}.S3BackupConfiguration.BucketARN`]);
    expect(out.desired).toEqual(live);
    expect(out.withheld).toHaveLength(1);

    const alarms = (value: unknown): Bag => ({ DeploymentConfiguration: { Alarms: value } });
    const cleared = alarms({ AlarmNames: [], Enable: false, Rollback: false });
    expect(
      withoutClearedNestedMembers('sdk', 'AWS::ECS::Service', alarms({}), cleared)
    ).toEqual(alarms({}));
  });

  it('withholds a list AWS ignores empty, also where it was recorded empty', () => {
    const at = (Overrides: unknown[]): Bag => ({
      MixedInstancesPolicy: { LaunchTemplate: { Overrides } },
    });
    const path = 'MixedInstancesPolicy.LaunchTemplate.Overrides';
    const live = at([{ InstanceType: 't3.micro' }]);
    const out = clear(ASG, at([]), live, {}, [path]);
    expect(out.desired).toEqual(at([]));
    expect(out.withheld.map((w) => w.path)).toEqual([path]);
    expect(clear(ASG, at([{ InstanceType: 't3.nano' }]), live, {}, [path]).withheld).toEqual([]);
  });

  it('sets a Kinesis precision back to the default and reads that default as unset', () => {
    const at = (precision?: string): Bag => ({
      Replicas: [
        {
          Region: 'us-east-1',
          KinesisStreamSpecification: {
            StreamArn: 'arn:s',
            ...(precision && { ApproximateCreationDateTimePrecision: precision }),
          },
        },
      ],
    });
    const TABLE = 'AWS::DynamoDB::GlobalTable';
    const out = clear(TABLE, at(), at('MICROSECOND'), {}, ['Replicas']);
    expect(out.desired).toEqual(at('MILLISECOND'));
    expect(withoutClearedNestedMembers('sdk', TABLE, at(), at('MILLISECOND'))).toEqual(at());
  });

  it('skips an element with no name, a null live member and a backup mode already on', () => {
    const list = (...items: Bag[]): Bag => ({ LifecycleHookSpecificationList: items });
    const nameless = list({ HeartbeatTimeout: 300 });
    const liveHooks = list({ HeartbeatTimeout: 60, NotificationTargetARN: 'arn:t' });
    expect(clear(ASG, nameless, liveHooks, {}, ['LifecycleHookSpecificationList']).desired).toBe(nameless);

    const cors = { CorsConfiguration: { AllowOrigins: ['*'] } };
    const nulled = { CorsConfiguration: { AllowOrigins: ['*'], MaxAge: null } };
    expect(clear(API, cors, nulled, {}, ['CorsConfiguration']).desired).toBe(cors);

    const backup = { [S3]: { S3BackupMode: 'Enabled' } };
    expect(clear(FIREHOSE, backup, backup, {}, [S3]).withheld).toEqual([]);
  });

  it('names the empty SerDe block the template declares, else the live one', () => {
    const at = (format: unknown, enabled = true): Bag => ({
      [S3]: {
        DataFormatConversionConfiguration: {
          Enabled: enabled,
          ...(format !== undefined && { InputFormatConfiguration: format }),
        },
      },
    });
    const live = at({ Deserializer: { OpenXJsonSerDe: { CaseInsensitive: false } } });
    const path = [`${S3}.DataFormatConversionConfiguration.InputFormatConfiguration`];
    const declared = { Deserializer: { HiveJsonSerDe: {} } };
    expect(clear(FIREHOSE, at(undefined), live, at(declared), path).desired).toEqual(at(declared));
    expect(clear(FIREHOSE, at(undefined), live, {}, path).desired).toEqual(
      at({ Deserializer: { OpenXJsonSerDe: {} } })
    );
  });
});

describe('every reset-by-value row round-trips', () => {
  const CLEARS = (['cc-api', 'sdk'] as const).flatMap((route) =>
    [...NESTED_UNSET_REVERT_VERDICTS[route]].flatMap(([type, rows]) =>
      Object.entries(rows).flatMap(([path, verdict]) =>
        verdict.verdict === 'reset-by-value' ? [{ route, type, path, verdict }] : []
      )
    )
  );
  /** A bag holding `leaf` at `path` beside a sibling; `undefined` leaves the member out. */
  const bagAt = (path: string, leaf: unknown): Bag => {
    const build = ([segment, ...rest]: string[]): unknown => {
      const key = /^\[(.+)\]$/.exec(segment!)?.[1];
      if (key !== undefined) return [{ [key]: 'id', ...(build(rest) as Bag) }];
      if (rest.length > 0) return { [segment!]: build(rest) };
      return { Sibling: 1, AllocatedStorage: 200, ...(leaf !== undefined && { [segment!]: leaf }) };
    };
    return build(path.split('.')) as Bag;
  };

  it('covers both routes', () => {
    expect(new Set(CLEARS.map((row) => row.route))).toEqual(new Set(['cc-api', 'sdk']));
    expect(CLEARS.length).toBeGreaterThan(12);
  });

  it.each(CLEARS)('$type $path', ({ route, type, path, verdict }) => {
    const live = { Deserializer: { S: { M: 1 } }, Serializer: { S: { M: 1 } } };
    const unset = bagAt(path, undefined);
    const out = withNestedUnsetCleared(
      route,
      type,
      { desired: unset, live: bagAt(path, live), declared: {} },
      [drift(path.split('.', 1)[0]!)]
    );
    const cleared = bagAt(path, verdict.clear(live, undefined, { AllocatedStorage: 200 }));
    expect(out.desired).toEqual(cleared);
    if (verdict.readsBackCleared === undefined) return;
    expect(verdict.readsBackCleared(verdict.clear(live, undefined, { AllocatedStorage: 200 }))).toBe(true);
    expect(verdict.readsBackCleared(live)).toBe(false);
    expect(withoutClearedNestedMembers(route, type, unset, cleared)).toEqual(unset);
    // A recorded value is compared as it is.
    const recorded = bagAt(path, 'recorded');
    expect(withoutClearedNestedMembers(route, type, recorded, cleared)).toBe(cleared);
    // Already cleared: nothing to send.
    const again = withNestedUnsetCleared(
      route,
      type,
      { desired: unset, live: cleared, declared: {} },
      [drift(path.split('.', 1)[0]!)]
    );
    expect(again.desired).toBe(unset);
  });

  it('leaves a block recorded as {} to the provider, which turns the whole block off', () => {
    const live = { Deserializer: { S: { M: 1 } }, Serializer: { S: { M: 1 } } };
    let checked = 0;
    for (const { route, type, path, verdict } of CLEARS) {
      const segments = path.split('.');
      for (let depth = 1; depth < segments.length; depth++) {
        const parent = segments.slice(0, depth).join('.');
        // A block with a row of its own is cleared by that row.
        const hasRow = NESTED_UNSET_REVERT_VERDICTS[route].get(type)?.[parent] !== undefined;
        if (segments[depth - 1]!.startsWith('[') || hasRow) continue;
        const recorded = bagAt(parent, {});
        const aws = bagAt(path, live);
        const cleared = bagAt(path, verdict.clear(live, undefined, { AllocatedStorage: 200 }));
        const out = withNestedUnsetCleared(route, type, { desired: recorded, live: aws, declared: {} }, [
          drift(parent),
        ]);
        const leafParent = depth === segments.length - 1;
        if (verdict.intoEmptyBlock === true && leafParent) {
          expect(out.desired, path).not.toEqual(recorded);
        } else {
          expect(out.desired, `${type} ${path} in ${parent}`).toBe(recorded);
        }
        // Such a block with cleared members is still a block the record did not have.
        expect(withoutClearedNestedMembers(route, type, recorded, cleared), path).toBe(cleared);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(CLEARS.length);
  });

  it('keeps the KMS key AWS refuses to change and reverts the rest', () => {
    const DB = 'AWS::RDS::DBInstance';
    const at = (KmsKeyId: string, MonitoringInterval: number): Bag => ({
      MasterUserSecret: { KmsKeyId },
      MonitoringInterval,
    });
    const paths = ['MasterUserSecret.KmsKeyId', 'MonitoringInterval'];
    const out = clear(DB, at('mine', 0), at('oob', 60), at('mine', 0), paths);
    expect(out.desired).toEqual(at('oob', 0));
    expect(out.withheld.map((w) => w.path)).toEqual(['MasterUserSecret.KmsKeyId']);
    expect(clear(DB, at('mine', 0), at('mine', 60), {}, paths).withheld).toEqual([]);
  });

  it('keeps a declared member that a refreshed record lacks, where a provider clears the rest', () => {
    const pairs = (...names: string[]): Bag => ({
      ResponseParameters: {
        '200': { ResponseParameters: names.map((n) => ({ Destination: n, Source: n })) },
      },
      RequestTemplates: Object.fromEntries(names.map((n) => [n, n])),
    });
    const out = clear(
      'AWS::ApiGatewayV2::Integration',
      pairs('a'),
      pairs('a', 'b', 'oob'),
      pairs('a', 'b'),
      ['ResponseParameters.200.ResponseParameters', 'RequestTemplates.b', 'RequestTemplates.oob']
    );
    expect(out.desired).toEqual(pairs('a', 'b'));
    expect(out.withheld.map((w) => w.path)).toEqual(['RequestTemplates', 'ResponseParameters']);
    expect(out.withheld[0]!.reason).toContain('refresh-observed');

    // Written out: a case taken from the table would leave with its row.
    const cleared = {
      'AWS::ApiGateway::Stage': ['AccessLogSetting', 'CanarySetting', 'Variables'],
      'AWS::ApiGatewayV2::Integration': [
        'RequestParameters',
        'RequestTemplates',
        'ResponseParameters',
      ],
      'AWS::ApiGatewayV2::Route': ['RequestModels', 'RequestParameters'],
      'AWS::ApiGatewayV2::Stage': ['RouteSettings', 'StageVariables'],
    };
    expect(PROVIDER_CLEARED_PROPERTIES).toEqual(cleared);
    for (const [type, keys] of Object.entries(cleared)) {
      for (const key of keys) {
        const bag = (...names: string[]): Bag => ({
          [key]: Object.fromEntries(names.map((n) => [n, n])),
        });
        const kept = clear(type, bag('a'), bag('a', 'b', 'oob'), bag('a', 'b'), [key]);
        expect(kept.desired, `${type} ${key}`).toEqual(bag('a', 'b'));
        expect(kept.withheld.map((w) => w.path)).toEqual([key]);
      }
    }

    // A declared name still behind a dynamic reference, or masked, can be any live one.
    for (const name of ['append:header.{{resolve:secretsmanager:s:SecretString:h}}', '***']) {
      const unresolved = clear(
        'AWS::ApiGatewayV2::Integration',
        pairs('a'),
        pairs('a', 'b'),
        { ResponseParameters: pairs('a', name)['ResponseParameters'] },
        ['ResponseParameters.200.ResponseParameters']
      );
      expect(unresolved.desired['ResponseParameters'], name).toEqual(
        pairs('a', 'b')['ResponseParameters']
      );
    }

    const canary = (overrides: Bag): Bag => ({
      CanarySetting: { PercentTraffic: 5, StageVariableOverrides: overrides },
    });
    const kept = clear(
      'AWS::ApiGateway::Stage',
      canary({ a: 'a' }),
      canary({ a: 'a', b: 'b', oob: 'c' }),
      canary({ a: 'a', b: 'b' }),
      ['CanarySetting.StageVariableOverrides.b']
    );
    expect(kept.desired).toEqual(canary({ a: 'a', b: 'b' }));

    const route = (settings: Bag): Bag => ({ RouteSettings: { 'GET /a': settings } });
    const stage = clear(
      'AWS::ApiGatewayV2::Stage',
      route({ ThrottlingBurstLimit: 1 }),
      route({ ThrottlingBurstLimit: 1, DetailedMetricsEnabled: true, LoggingLevel: 'INFO' }),
      route({ ThrottlingBurstLimit: 1, DetailedMetricsEnabled: true }),
      ['RouteSettings.GET /a.DetailedMetricsEnabled', 'RouteSettings.GET /a.LoggingLevel']
    );
    expect(stage.desired).toEqual(route({ ThrottlingBurstLimit: 1, DetailedMetricsEnabled: true }));
  });

  it('caps a storage volume at its own live size', () => {
    const at = (volume: Bag): Bag => ({
      AdditionalStorageVolumes: [{ VolumeName: 'rdsdbdata2', AllocatedStorage: 200, ...volume }],
    });
    const out = clear('AWS::RDS::DBInstance', at({}), at({ MaxAllocatedStorage: 300 }), {}, [
      'AdditionalStorageVolumes',
    ]);
    expect(out.desired).toEqual(at({ MaxAllocatedStorage: 200 }));
  });

  it('never turns FSx automatic backups off', () => {
    const at = (lustre: Bag): Bag => ({
      LustreConfiguration: { DataCompressionType: 'NONE', ...lustre },
    });
    const out = clear(
      'AWS::FSx::FileSystem',
      at({}),
      at({ AutomaticBackupRetentionDays: 7, DailyAutomaticBackupStartTime: '08:00' }),
      {},
      ['LustreConfiguration.AutomaticBackupRetentionDays', 'LustreConfiguration.DailyAutomaticBackupStartTime']
    );
    expect(out.desired).toEqual(at({}));
    expect(out.withheld).toHaveLength(2);
  });

  it('empties each list of a capacity reservation target the record lacks', () => {
    const at = (target?: Bag): Bag => ({
      CapacityReservationSpecification: {
        CapacityReservationPreference: 'capacity-reservations-first',
        ...(target && { CapacityReservationTarget: target }),
      },
    });
    const live = at({ CapacityReservationIds: ['cr-1'] });
    const path = 'CapacityReservationSpecification.CapacityReservationTarget';
    expect(clear(ASG, at(), live, {}, [path]).desired).toEqual(at({ CapacityReservationIds: [] }));
  });
});
