/**
 * go-to-k/cdkd#8568 (a recurrence of #8283 / #8234): drift skipped every
 * undeclared top-level key the observed baseline recorded EMPTY (`[]`, `{}`,
 * `null`, #1498's rule), so a tag added to an untagged queue, a website or
 * access logging enabled on a bucket, or a DLQ attached to a queue was
 * reported as no drift. A key the read returned empty was known to the read,
 * so it is compared through the same predicate as a key the read left out
 * (`unsetAtCaptureDriftKeys`): only a key another resource type writes, an
 * empty live value, the schema default or AWS-service tags stay quiet.
 *
 * Generated over the input space, not the instances:
 *
 * - every SDK provider the registry holds × every key it declares its read
 *   reports whenever set × every empty spelling;
 * - every registry type of the Cloud Control snapshot × every settable key.
 *
 * Plus each entry point's own selection: detection (`computeDriftChanges`)
 * and the revert gate (`unsetKeyRevertSplit`), which sends an empty-recorded
 * key back at its recorded value instead of gating it as a removal.
 */
import { describe, it, expect, beforeAll } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { unsetKeyRevertSplit } from '../../../src/cli/commands/drift/revert-unset-keys.js';
import { customWriterRevertRefusal } from '../../../src/cli/commands/drift/revert-sibling.js';
import { customResourceWrittenDriftKeys } from '../../../src/cli/commands/drift/custom-resource-written-keys.js';
import {
  undeclaredEmptyComparedDriftKeys,
  undeclaredUncomparedDriftKeys,
} from '../../../src/cli/commands/drift/baseline-keys.js';
import { driftAbsentMeansDefaultKeys } from '../../../src/cli/commands/drift/revert-payload.js';
import { undeclaredGrantDriftKeys } from '../../../src/analyzer/drift-undeclared-grants.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { siblingWrittenKeys } from '../../../src/provisioning/cc-unset-at-capture.js';
import {
  TOP_LEVEL_DEFAULTS,
  TOP_LEVEL_PROPERTIES,
  TOP_LEVEL_REQUIRED,
} from '../../../src/provisioning/top-level-required.generated.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import { readOnlyPathsFromSegments } from '../../../src/provisioning/read-only-paths.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const SENTINEL = 'cdkd-8568-set-out-of-band';
const EMPTY_SPELLINGS: readonly unknown[] = [[], {}, null];

/** Types whose `canonicalizeDriftPair` reads AWS, compared without it offline (as #8234's test). */
const AWS_READING_CANONICALIZERS: readonly string[] = ['AWS::DynamoDB::GlobalTable'];

const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());

const READERS: Array<[string, ResourceProvider]> = registry
  .getRegisteredTypes()
  .filter((type) => registry.getProviderType(type) === 'sdk')
  .map((type): [string, ResourceProvider] => [type, registry.getProvider(type)])
  .filter(
    ([, provider]) =>
      typeof provider.readCurrentState === 'function' &&
      typeof provider.getDriftReadbackKeys === 'function'
  )
  .sort(([a], [b]) => a.localeCompare(b));

function offline(type: string, provider: ResourceProvider): ResourceProvider {
  return AWS_READING_CANONICALIZERS.includes(type)
    ? (Object.create(provider, { canonicalizeDriftPair: { value: undefined } }) as ResourceProvider)
    : provider;
}

/** Keys drift's named rules own whatever the baseline holds. */
function exemptions(type: string, provider?: ResourceProvider): Set<string> {
  return new Set([
    ...undeclaredUncomparedDriftKeys(type, {}),
    ...(siblingWrittenKeys().get(type) ?? []),
    ...undeclaredGrantDriftKeys(type, {}),
    // Compared whatever the read held, by their own table (#6651).
    ...undeclaredEmptyComparedDriftKeys(type),
    ...(provider ? driftAbsentMeansDefaultKeys(provider, type, {}) : []),
  ]);
}

function topLevel(snapshot: ReadonlyMap<string, ReadonlyArray<readonly string[]>>, type: string) {
  return new Set((snapshot.get(type) ?? []).filter((p) => p.length === 1).map((p) => p[0]!));
}

async function sdkPaths(
  type: string,
  provider: ResourceProvider,
  record: ResourceState,
  aws: Record<string, unknown>
): Promise<string[]> {
  const changes = await computeDriftChanges({
    resource: record,
    logicalId: 'R',
    provider: offline(type, provider),
    comparisonBaseline: record.observedProperties!,
    aws,
    resolvePrincipalUniqueId: async () => undefined,
  });
  return changes.map((c) => c.path.split('.', 1)[0]!);
}

function sdkRecord(type: string, observed: Record<string, unknown>): ResourceState {
  return {
    physicalId: 'id-8568',
    resourceType: type,
    properties: {},
    observedProperties: observed,
    provisionedBy: 'sdk',
  };
}

/** The required members a full read always returns, so a provider withholding nothing is satisfied. */
function requiredRead(type: string): Record<string, unknown> {
  return Object.fromEntries(
    (TOP_LEVEL_REQUIRED.get(type) ?? []).map((key) => [key, `${SENTINEL}-required`])
  );
}

describe('the population (#8568)', () => {
  it('covers every SDK provider with a read-back and every snapshot type', () => {
    // Literal floors, so an emptied registry or snapshot cannot pass vacuously.
    expect(READERS.length).toBeGreaterThanOrEqual(150);
    expect(TOP_LEVEL_PROPERTIES.size).toBeGreaterThanOrEqual(1400);
  });
});

describe('an undeclared key recorded empty and set out of band is drift on the SDK route (#8568)', () => {
  const declaring = READERS.filter(([type, p]) => p.getDriftReadbackKeys!(type).length > 0);

  beforeAll(() => {
    expect(declaring.length).toBeGreaterThanOrEqual(100);
  });

  it.each(declaring)('%s', async (type, provider) => {
    const exempt = exemptions(type, provider);
    const required = requiredRead(type);
    const missed: string[] = [];
    const phantom: string[] = [];
    for (const key of provider.getDriftReadbackKeys!(type)) {
      if (exempt.has(key) || Object.hasOwn(required, key)) continue;
      for (const empty of EMPTY_SPELLINGS) {
        const observed = { ...required, [key]: empty };
        const record = sdkRecord(type, observed);
        if (!(await sdkPaths(type, provider, record, { ...observed, [key]: SENTINEL })).includes(key)) {
          missed.push(`${key}=${JSON.stringify(empty)}`);
        }
        // Still empty in AWS: not drift, whichever empty spelling it reads.
        for (const live of EMPTY_SPELLINGS) {
          if ((await sdkPaths(type, provider, record, { ...observed, [key]: live })).includes(key)) {
            phantom.push(`${key}=${JSON.stringify(empty)}->${JSON.stringify(live)}`);
          }
        }
      }
    }
    expect(missed, `${type}: empty-recorded keys set out of band not reported`).toEqual([]);
    expect(phantom, `${type}: empty-recorded keys still empty reported`).toEqual([]);
  });
});

describe('an undeclared key recorded empty and set out of band is drift on the Cloud Control route (#8568)', () => {
  const provider = new CloudControlProvider();
  const TYPES = [...TOP_LEVEL_PROPERTIES.keys()].sort();

  it.each(TYPES)('%s', async (type) => {
    const readOnly = topLevel(READ_ONLY_PATHS_SNAPSHOT, type);
    const writeOnly = topLevel(WRITE_ONLY_PATHS_SNAPSHOT, type);
    const exempt = exemptions(type);
    const defaults = TOP_LEVEL_DEFAULTS.get(type) ?? {};
    const keys = TOP_LEVEL_PROPERTIES.get(type)!.filter(
      (key) => !readOnly.has(key) && !writeOnly.has(key) && !exempt.has(key)
    );
    const reported = async (observed: Record<string, unknown>, aws: Record<string, unknown>) =>
      (
        await computeDriftChanges({
          resource: {
            physicalId: 'id-8568',
            resourceType: type,
            properties: {},
            observedProperties: observed,
            provisionedBy: 'cc-api',
          },
          logicalId: 'R',
          provider,
          comparisonBaseline: observed,
          aws,
          resolvePrincipalUniqueId: async () => undefined,
          readOnlyPathsLookup: Promise.resolve(
            readOnlyPathsFromSegments(READ_ONLY_PATHS_SNAPSHOT.get(type) ?? []).paths
          ),
        })
      ).map((c) => c.path.split('.', 1)[0]!);
    // One key recorded empty at a time, so no other rule (an echo beside its
    // source, #7212) decides it.
    const missed: string[] = [];
    for (const key of keys) {
      if (Object.hasOwn(defaults, key)) continue;
      if (!(await reported({ [key]: [] }, { [key]: SENTINEL })).includes(key)) missed.push(key);
    }
    expect(missed).toEqual([]);
    // Every key still empty, or at the schema default: nothing reported.
    const observed = Object.fromEntries(keys.map((key) => [key, []]));
    const live = Object.fromEntries(
      keys.map((key, i) => [key, Object.hasOwn(defaults, key) ? defaults[key] : [null, [], {}][i % 3]])
    );
    expect(await reported(observed, live)).toEqual([]);
  });
});

describe('what stays quiet (#1498, #8255)', () => {
  it.each([
    // A sibling resource type writes these after the parent's capture.
    ['AWS::ECS::Cluster', 'CapacityProviders', ['FARGATE']],
    ['AWS::EC2::SecurityGroup', 'SecurityGroupIngress', [{ IpProtocol: 'tcp', FromPort: 22, ToPort: 22, CidrIp: '0.0.0.0/0' }]],
    ['AWS::AutoScaling::AutoScalingGroup', 'LifecycleHookSpecificationList', [{ LifecycleHookName: 'h' }]],
    ['AWS::SNS::Topic', 'Subscription', [{ Endpoint: 'e', Protocol: 'sqs' }]],
  ] as const)('%s.%s written by a sibling', async (type, key, value) => {
    expect(siblingWrittenKeys().get(type)?.has(key)).toBe(true);
    const provider = registry.getProvider(type);
    const record = sdkRecord(type, { [key]: [] });
    expect(await sdkPaths(type, provider, record, { [key]: value })).not.toContain(key);
  });

  it('a key a re-capture found set by another writer (undeclaredWrittenKeys)', async () => {
    const type = 'AWS::SQS::Queue';
    const provider = registry.getProvider(type);
    const record = { ...sdkRecord(type, { Tags: [] }), undeclaredWrittenKeys: ['Tags'] };
    expect(
      await sdkPaths(type, provider, record, { Tags: [{ Key: 'k', Value: 'v' }] })
    ).not.toContain('Tags');
  });

  it('AWS-service tags only', async () => {
    const type = 'AWS::SQS::Queue';
    const provider = registry.getProvider(type);
    const record = sdkRecord(type, { Tags: [] });
    expect(
      await sdkPaths(type, provider, record, { Tags: [{ Key: 'aws:cloudformation:x', Value: 'v' }] })
    ).not.toContain('Tags');
  });

  it('a Cloud Control key the registry snapshot does not carry stays as before', async () => {
    const type = 'AWS::SNS::Topic';
    const key = 'NotInTheSnapshot8568';
    expect(TOP_LEVEL_PROPERTIES.get(type)).not.toContain(key);
    const observed = { [key]: [] };
    const changes = await computeDriftChanges({
      resource: {
        physicalId: 'id-8568',
        resourceType: type,
        properties: {},
        observedProperties: observed,
        provisionedBy: 'cc-api',
      },
      logicalId: 'R',
      provider: new CloudControlProvider(),
      comparisonBaseline: observed,
      aws: { [key]: [SENTINEL] },
      resolvePrincipalUniqueId: async () => undefined,
      readOnlyPathsLookup: Promise.resolve([]),
    });
    expect(changes.map((c) => c.path)).toEqual([]);
  });

  it('a key the provider does not declare reading stays as before', async () => {
    const type = 'AWS::SQS::Queue';
    const provider = Object.create(registry.getProvider(type), {
      getDriftReadbackKeys: { value: () => ['DelaySeconds'] },
    }) as ResourceProvider;
    const record = sdkRecord(type, { Tags: [] });
    expect(await sdkPaths(type, provider, record, { Tags: [{ Key: 'k', Value: 'v' }] })).not.toContain(
      'Tags'
    );
  });
});

describe('the hunt repro (#8568)', () => {
  it.each([
    ['AWS::S3::Bucket', 'WebsiteConfiguration', {}, { IndexDocument: 'index.html' }],
    ['AWS::S3::Bucket', 'LoggingConfiguration', {}, { DestinationBucketName: 'b', LogFilePrefix: 'logs/' }],
    ['AWS::SQS::Queue', 'Tags', [], [{ Key: 'oob', Value: 'yes' }]],
    ['AWS::SQS::Queue', 'RedrivePolicy', {}, { deadLetterTargetArn: 'arn:aws:sqs:us-east-1:123456789012:dlq', maxReceiveCount: 3 }],
    ['AWS::KMS::Key', 'Tags', [], [{ Key: 'oob', Value: 'yes' }]],
    ['AWS::ECR::Repository', 'Tags', [], [{ Key: 'oob', Value: 'yes' }]],
    ['AWS::Kinesis::Stream', 'Tags', [], [{ Key: 'oob', Value: 'yes' }]],
    ['AWS::Kinesis::Stream', 'DesiredShardLevelMetrics', [], ['IncomingBytes']],
    ['AWS::Lambda::Function', 'Tags', [], [{ Key: 'oob', Value: 'yes' }]],
    ['AWS::ApiGateway::Stage', 'Tags', [], [{ Key: 'oob', Value: 'yes' }]],
    ['AWS::ApiGateway::RestApi', 'BinaryMediaTypes', [], ['image/png']],
    ['AWS::ApiGateway::Method', 'RequestParameters', {}, { 'method.request.querystring.q': false }],
  ] as const)('%s.%s is reported, and its revert is gated', async (type, key, empty, live) => {
    const provider = registry.getProvider(type);
    const record = sdkRecord(type, { [key]: empty });
    const aws = { [key]: live };
    const changes = await computeDriftChanges({
      resource: record,
      logicalId: 'R',
      provider,
      comparisonBaseline: record.observedProperties!,
      aws,
      resolvePrincipalUniqueId: async () => undefined,
    });
    expect(changes.map((c) => c.path.split('.', 1)[0])).toContain(key);
    // The revert sends the recorded empty value, as for any recorded key: the
    // removal gate for a key the read left out (#8280) does not refuse it.
    const split = unsetKeyRevertSplit(type, record, changes, aws, { ccRead: false, provider });
    expect(split).toEqual({ reset: [], refused: [] });
    // The same key left out of the read instead is still gated.
    const absent = { ...sdkRecord(type, {}), ccUnsetKeysAtCapture: [key] };
    const gated = unsetKeyRevertSplit(type, absent, changes, aws, { ccRead: false, provider });
    expect([...gated.reset, ...gated.refused, ...Object.keys(gated.resetByValue ?? {})]).toContain(
      key
    );
  });
});

describe('a custom resource that depends on the resource may own an undeclared key (#8568 review)', () => {
  const report = (
    bucket: Partial<ResourceState>,
    others: Record<string, Partial<ResourceState>> = {}
  ) => ({
    state: {
      resources: {
        Bucket: {
          physicalId: 'b',
          resourceType: 'AWS::S3::Bucket',
          properties: {},
          observedProperties: { Tags: [], WebsiteConfiguration: {}, VersioningConfiguration: { Status: 'Suspended' } },
          ...bucket,
        },
        ...Object.fromEntries(
          Object.entries(others).map(([id, r]) => [
            id,
            { physicalId: id, resourceType: 'Custom::Writer', properties: {}, ...r },
          ])
        ),
      },
    },
  }) as unknown as Parameters<typeof customWriterRevertRefusal>[1];
  const drifted = (...paths: string[]) => ({
    logicalId: 'Bucket',
    changes: paths.map((path) => ({ path, stateValue: undefined, awsValue: 'x' })),
  }) as unknown as Parameters<typeof customWriterRevertRefusal>[0];

  it.each(['Custom::Writer', 'AWS::CloudFormation::CustomResource'])(
    'refuses a key recorded empty or left out while %s depends on the resource',
    (resourceType) => {
      const r = report({}, { Cr: { resourceType, dependencies: ['Bucket'] } });
      expect(customWriterRevertRefusal(drifted('WebsiteConfiguration.IndexDocument'), r)).toMatch(
        new RegExp(`custom resource ${resourceType.replace(/[:]/g, '\\:')} .*WebsiteConfiguration`)
      );
      expect(customWriterRevertRefusal(drifted('Tags'), r)).toContain('Tags');
      expect(customWriterRevertRefusal(drifted('CorsConfiguration'), r)).toContain('CorsConfiguration');
    }
  );

  it.each([
    'Custom::S3AutoDeleteObjects',
    'Custom::ECRAutoDeleteImages',
    'Custom::CDKBucketDeployment',
    'Custom::LogRetention',
    'Custom::S3BucketNotifications',
  ])('a CDK helper that writes no property (%s) does not block the revert', (resourceType) => {
    const r = report({}, { Cr: { resourceType, dependencies: ['Bucket'] } });
    expect(customWriterRevertRefusal(drifted('Tags'), r)).toBeUndefined();
    // ...but another custom resource beside it still does.
    const both = report({}, {
      Cr: { resourceType, dependencies: ['Bucket'] },
      Other: { resourceType: 'Custom::AWS', dependencies: ['Bucket'] },
    });
    expect(customWriterRevertRefusal(drifted('Tags'), both)).toContain('Custom::AWS');
  });

  it('leaves a recorded value, a declared key, and a stack whose custom resources do not depend on it', () => {
    const r = report({}, { Cr: { dependencies: ['Other'] } });
    expect(customWriterRevertRefusal(drifted('Tags'), r)).toBeUndefined();
    const withCr = report({ properties: { Tags: [] } }, { Cr: { dependencies: ['Bucket'] } });
    expect(customWriterRevertRefusal(drifted('Tags'), withCr)).toBeUndefined();
    expect(customWriterRevertRefusal(drifted('VersioningConfiguration.Status'), withCr)).toBeUndefined();
    const noBaseline = report({ observedProperties: undefined }, { Cr: { dependencies: ['Bucket'] } });
    expect(customWriterRevertRefusal(drifted('Tags'), noBaseline)).toBeUndefined();
  });
});

describe('a measured irreversible row still refuses an empty-recorded key at plan (#8568 review)', () => {
  it('S3 versioning recorded {} and enabled out of band', async () => {
    const type = 'AWS::S3::Bucket';
    const provider = registry.getProvider(type);
    const record = sdkRecord(type, { VersioningConfiguration: {} });
    const aws = { VersioningConfiguration: { Status: 'Enabled' } };
    const changes = await computeDriftChanges({
      resource: record,
      logicalId: 'R',
      provider,
      comparisonBaseline: record.observedProperties!,
      aws,
      resolvePrincipalUniqueId: async () => undefined,
    });
    expect(changes.map((c) => c.path.split('.', 1)[0])).toContain('VersioningConfiguration');
    const split = unsetKeyRevertSplit(type, record, changes, aws, { ccRead: false, provider });
    expect(split.refused).toEqual(['VersioningConfiguration']);
    expect(split.irreversible?.['VersioningConfiguration']).toMatch(/Suspended/);
  });
});

describe('S3 Object Lock recorded {} and enabled out of band is refused at plan (#8568 review)', () => {
  it('the measured irreversible row refuses it', async () => {
    const type = 'AWS::S3::Bucket';
    const provider = registry.getProvider(type);
    const record = sdkRecord(type, { ObjectLockConfiguration: {} });
    const aws = { ObjectLockConfiguration: { ObjectLockEnabled: 'Enabled' } };
    const changes = await computeDriftChanges({
      resource: record,
      logicalId: 'R',
      provider,
      comparisonBaseline: record.observedProperties!,
      aws,
      resolvePrincipalUniqueId: async () => undefined,
    });
    expect(changes.map((c) => c.path.split('.', 1)[0])).toContain('ObjectLockConfiguration');
    const split = unsetKeyRevertSplit(type, record, changes, aws, { ccRead: false, provider });
    expect(split.refused).toEqual(['ObjectLockConfiguration']);
    expect(split.irreversible?.['ObjectLockConfiguration']).toMatch(/Object Lock/);
  });
});

describe('a key a CDK custom resource of the stack writes stays quiet (#8568 review)', () => {
  const provider = new CloudControlProvider();
  it.each([
    ['AWS::OpenSearchService::Domain', 'Custom::OpenSearchAccessPolicy'],
    ['AWS::Elasticsearch::Domain', 'Custom::ElasticsearchAccessPolicy'],
  ])('%s AccessPolicies with and without %s', async (type, child) => {
    const observed = { DomainName: 'my-domain', AccessPolicies: {} };
    const policy = { Statement: [{ Effect: 'Allow', Principal: { AWS: '*' }, Action: 'es:*' }] };
    const run = async (siblings: Record<string, { resourceType: string; properties: Record<string, unknown> }>) =>
      (
        await computeDriftChanges({
          resource: {
            physicalId: 'my-domain',
            resourceType: type,
            properties: {},
            observedProperties: observed,
            provisionedBy: 'cc-api',
          },
          logicalId: 'Domain',
          provider,
          comparisonBaseline: observed,
          aws: { ...observed, AccessPolicies: policy },
          resolvePrincipalUniqueId: async () => undefined,
          readOnlyPathsLookup: Promise.resolve([]),
          readContext: { siblings },
        })
      ).map((c) => c.path.split('.', 1)[0]);
    const writer = {
      Cr: { resourceType: child, properties: { Create: '{"parameters":{"DomainName":"my-domain"}}' } },
    };
    expect(customResourceWrittenDriftKeys(type, 'my-domain', {}, writer)).toEqual(['AccessPolicies']);
    expect(await run(writer)).not.toContain('AccessPolicies');
    // No writer, or one naming another domain: an out-of-band policy is drift.
    expect(await run({})).toContain('AccessPolicies');
    expect(
      await run({ Cr: { resourceType: child, properties: { Create: '{"DomainName":"other"}' } } })
    ).toContain('AccessPolicies');
    // A policy for a domain whose name merely contains this one's is not its writer.
    expect(
      await run({
        Cr: {
          resourceType: child,
          properties: { Create: '{"parameters":{"DomainName":"my-domain-prod","AccessPolicies":"my-domain"}}' },
        },
      })
    ).toContain('AccessPolicies');
  });
});
