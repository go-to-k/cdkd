/**
 * go-to-k/cdkd#8224: generated over every registry type cdkd's committed
 * snapshot carries (the Cloud Control route can serve any of them). A Cloud
 * Control read model leaves an unset property out of the drift baseline, so
 * the capture records the snapshot-known keys it lacked
 * (`provisioning/cc-unset-at-capture.ts`), and drift compares one of them once
 * AWS holds a value for it.
 *
 * For each type and each settable top-level key (not read-only, not
 * write-only in the snapshot), through the real capture helper and the real
 * comparison (`computeDriftChanges` with the Cloud Control provider):
 *
 * - a key captured absent and set out of band is reported, unless one of
 *   drift's named rules owns it ({@link exemptions});
 * - the same key read back empty or at its schema default is not (no phantom
 *   drift when a read model starts spelling "unset");
 * - a read-only key read back where the baseline had none is not;
 * - a record captured before the list existed compares as before.
 */
import { describe, it, expect } from 'vite-plus/test';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { undeclaredUncomparedDriftKeys } from '../../../src/cli/commands/drift/baseline-keys.js';
import { undeclaredGrantDriftKeys } from '../../../src/analyzer/drift-undeclared-grants.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  ccUnsetKeysAtCapture,
  siblingWrittenKeys,
  stampCcUnsetKeysAtCapture,
} from '../../../src/provisioning/cc-unset-at-capture.js';
import {
  TOP_LEVEL_DEFAULTS,
  TOP_LEVEL_PROPERTIES,
} from '../../../src/provisioning/top-level-required.generated.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import { readOnlyPathsFromSegments } from '../../../src/provisioning/read-only-paths.js';
import type { ResourceState } from '../../../src/types/state.js';

const provider = new CloudControlProvider();
const SENTINEL = 'cdkd-8224-set-out-of-band';

function readOnlyTopLevel(type: string): Set<string> {
  return new Set(
    (READ_ONLY_PATHS_SNAPSHOT.get(type) ?? []).filter((p) => p.length === 1).map((p) => p[0]!)
  );
}
function writeOnlyTopLevel(type: string): Set<string> {
  return new Set(
    (WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? []).filter((p) => p.length === 1).map((p) => p[0]!)
  );
}

/** A `cc-api` record captured with nothing declared and `observed` as the read. */
function captured(type: string, observed: Record<string, unknown>): ResourceState {
  const record: ResourceState = {
    physicalId: 'id-8224',
    resourceType: type,
    properties: {},
    observedProperties: observed,
    provisionedBy: 'cc-api',
  };
  stampCcUnsetKeysAtCapture(record);
  return record;
}

async function reportedPaths(
  record: ResourceState,
  aws: Record<string, unknown>
): Promise<string[]> {
  return (await reported(record, aws)).map((c) => c.path);
}

async function reported(
  record: ResourceState,
  aws: Record<string, unknown>
): Promise<Array<{ path: string; stateValue?: unknown }>> {
  const type = record.resourceType;
  const changes = await computeDriftChanges({
    resource: record,
    logicalId: 'R',
    provider,
    comparisonBaseline: record.observedProperties!,
    aws,
    resolvePrincipalUniqueId: async () => undefined,
    readOnlyPathsLookup: Promise.resolve(
      readOnlyPathsFromSegments(READ_ONLY_PATHS_SNAPSHOT.get(type) ?? []).paths
    ),
  });
  return changes;
}

/** Keys drift's named rules own whatever the baseline holds: not compared when undeclared. */
function exemptions(type: string): Set<string> {
  return new Set([
    ...undeclaredUncomparedDriftKeys(type, {}),
    // Another resource writes these, in this stack or not (#1498's case).
    ...(siblingWrittenKeys().get(type) ?? []),
    // go-to-k/cdkd#6627's IAM grant keys keep their own member-wise rule.
    ...undeclaredGrantDriftKeys(type, {}),
  ]);
}

const TYPES = [...TOP_LEVEL_PROPERTIES.keys()].sort();

describe('the population (#8224)', () => {
  it('covers every registry type of the snapshot', () => {
    // A literal floor, so an emptied snapshot cannot pass every case below vacuously.
    expect(TYPES.length).toBeGreaterThanOrEqual(1400);
  });
});

describe('a key unset at capture and set out of band is drift, on every type (#8224)', () => {
  it.each(TYPES)('%s', async (type) => {
    const readOnly = readOnlyTopLevel(type);
    const writeOnly = writeOnlyTopLevel(type);
    const exempt = exemptions(type);
    const settable = TOP_LEVEL_PROPERTIES.get(type)!.filter(
      (key) => !readOnly.has(key) && !writeOnly.has(key)
    );
    const record = captured(type, {});
    // The capture lists every snapshot key it lacked.
    expect(record.ccUnsetKeysAtCapture).toEqual([...TOP_LEVEL_PROPERTIES.get(type)!].sort());
    const missed: string[] = [];
    for (const key of settable) {
      const paths = await reportedPaths(record, { [key]: SENTINEL });
      if (!paths.includes(key) && !exempt.has(key)) missed.push(key);
    }
    expect(missed).toEqual([]);
  });
});

describe('no phantom drift on an unset key read back unset (#8224)', () => {
  it.each(TYPES)('%s', async (type) => {
    const readOnly = readOnlyTopLevel(type);
    const defaults = TOP_LEVEL_DEFAULTS.get(type) ?? {};
    // go-to-k/cdkd#6627's grant keys are compared by their own rule, list or not.
    const grants = new Set(undeclaredGrantDriftKeys(type, {}));
    const record = captured(type, {});
    const live: Record<string, unknown> = {};
    TOP_LEVEL_PROPERTIES.get(type)!.forEach((key, i) => {
      if (grants.has(key)) return;
      if (readOnly.has(key)) live[key] = SENTINEL;
      else if (Object.hasOwn(defaults, key)) live[key] = defaults[key];
      else live[key] = [null, '', [], {}][i % 4];
    });
    expect(await reportedPaths(record, live)).toEqual([]);
  });
});

describe('what the list does not prove is not compared (#8224)', () => {
  const TYPE = 'AWS::SNS::Topic';

  it('a record captured before the list existed compares as before', async () => {
    const record = captured(TYPE, { TopicName: 't' });
    delete record.ccUnsetKeysAtCapture;
    expect(await reportedPaths(record, { TopicName: 't', DisplayName: SENTINEL })).toEqual([]);
  });

  it('a key the snapshot did not know at capture is not compared', async () => {
    const record = captured(TYPE, { TopicName: 't' });
    record.ccUnsetKeysAtCapture = record.ccUnsetKeysAtCapture!.filter((k) => k !== 'DisplayName');
    expect(await reportedPaths(record, { TopicName: 't', DisplayName: SENTINEL })).toEqual([]);
  });

  it('a key the template declares is compared as declared, not as unset', async () => {
    const record = captured(TYPE, { TopicName: 't' });
    record.properties = { DisplayName: 'declared' };
    expect(ccUnsetKeysAtCapture(TYPE, { TopicName: 't' }, record.properties)).not.toContain(
      'DisplayName'
    );
    // A list stamped before the template declared the key: the declared key is
    // the template's to compare (#8171's read-model omissions), never "unset".
    expect(await reportedPaths(record, { TopicName: 't', DisplayName: SENTINEL })).toEqual([]);
  });

  it('is never read off a non-Cloud Control read', async () => {
    const record = captured(TYPE, { TopicName: 't' });
    const changes = await computeDriftChanges({
      resource: record,
      logicalId: 'R',
      provider,
      comparisonBaseline: record.observedProperties!,
      aws: { TopicName: 't', DisplayName: SENTINEL },
      resolvePrincipalUniqueId: async () => undefined,
    });
    expect(changes).toEqual([]);
  });

  it('reports the measured repro shapes (S3 bucket versioning, SNS display name)', async () => {
    const bucket = captured('AWS::S3::Bucket', { BucketName: 'b' });
    expect(
      await reportedPaths(bucket, {
        BucketName: 'b',
        VersioningConfiguration: { Status: 'Enabled' },
      })
    ).toEqual(['VersioningConfiguration']);
    const topic = captured(TYPE, { TopicName: 't' });
    expect(await reportedPaths(topic, { TopicName: 't', DisplayName: 'oob' })).toEqual([
      'DisplayName',
    ]);
  });
});

describe('keys another writer fills, or no configuration owns, stay quiet (#8224)', () => {
  it('a key a sibling type writes, with no sibling in this stack (a cross-stack subscription)', async () => {
    const topic = captured('AWS::SNS::Topic', { TopicName: 't' });
    expect(
      await reportedPaths(topic, {
        TopicName: 't',
        Subscription: [{ Endpoint: 'arn:aws:sqs:us-east-1:123456789012:q', Protocol: 'sqs' }],
      })
    ).toEqual([]);
    const cluster = captured('AWS::ECS::Cluster', { ClusterName: 'c' });
    expect(
      await reportedPaths(cluster, { ClusterName: 'c', CapacityProviders: ['FARGATE'] })
    ).toEqual([]);
  });

  it('an object holding only read-only members (ElastiCache serverless Endpoint)', async () => {
    const type = 'AWS::ElastiCache::ServerlessCache';
    const record = captured(type, { ServerlessCacheName: 'c' });
    expect(record.ccUnsetKeysAtCapture).toContain('Endpoint');
    expect(
      await reportedPaths(record, {
        ServerlessCacheName: 'c',
        Endpoint: { Address: 'c.cache.amazonaws.com', Port: '6379' },
      })
    ).toEqual([]);
  });

  it('a tag list holding only AWS service tags; a user tag is drift', async () => {
    const record = captured('AWS::SNS::Topic', { TopicName: 't' });
    expect(
      await reportedPaths(record, { TopicName: 't', Tags: [{ Key: 'aws:x', Value: 'y' }] })
    ).toEqual([]);
    expect(
      await reportedPaths(record, { TopicName: 't', Tags: [{ Key: 'team', Value: 'y' }] })
    ).toEqual(['Tags']);
  });

  it('a key under a masked position the record names', async () => {
    const record = captured('AWS::SNS::Topic', { TopicName: 't' });
    record.observedMaskedLeaves = [['DisplayName']];
    expect(await reportedPaths(record, { TopicName: 't', DisplayName: 'plain' })).toEqual([]);
  });

  it('an IAM grant key keeps its own rule (a cc-api Role with an out-of-band managed policy)', async () => {
    const role = captured('AWS::IAM::Role', { RoleName: 'r', AssumeRolePolicyDocument: {} });
    const changes = await reported(role, {
      RoleName: 'r',
      AssumeRolePolicyDocument: {},
      PermissionsBoundary: 'arn:aws:iam::aws:policy/AdministratorAccess',
    });
    // Reported by #6627's grant rule, against its recorded "none", never as unset.
    expect(changes.map((c) => c.path)).toEqual(['PermissionsBoundary']);
    expect(changes[0]!.stateValue).toBe('');
  });
});

/** `obj` with `value` at `segments` (`*`: a one-element list). */
function setAt(obj: Record<string, unknown>, segments: readonly string[], value: unknown): void {
  let node: unknown = obj;
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    const last = i === segments.length - 1;
    const nextIsList = segments[i + 1] === '*';
    if (segment === '*') {
      const list = node as unknown[];
      if (list.length === 0) list.push(last ? value : {});
      node = list[0];
      continue;
    }
    const record = node as Record<string, unknown>;
    if (last) record[segment] = value;
    else record[segment] ??= nextIsList ? [] : {};
    node = record[segment];
  }
}

describe('an unset key holding only read-only members is quiet; a settable member beside them is drift, on every type (#8224)', () => {
  const nested = TYPES.filter((type) =>
    (READ_ONLY_PATHS_SNAPSHOT.get(type) ?? []).some(
      (p) => p.length > 1 && !readOnlyTopLevel(type).has(p[0]!)
    )
  );

  it('has a population', () => {
    expect(nested.length).toBeGreaterThanOrEqual(50);
  });

  it.each(nested)('%s', async (type) => {
    const exempt = exemptions(type);
    const byKey = new Map<string, Array<readonly string[]>>();
    for (const path of READ_ONLY_PATHS_SNAPSHOT.get(type) ?? []) {
      if (path.length < 2 || readOnlyTopLevel(type).has(path[0]!) || exempt.has(path[0]!)) continue;
      if (path.some((segment) => segment.includes('.'))) continue;
      byKey.set(path[0]!, [...(byKey.get(path[0]!) ?? []), path]);
    }
    const record = captured(type, {});
    for (const [key, all] of byKey) {
      // A read-only path below another read-only path is covered by it.
      const paths = all.filter(
        (path) =>
          !all.some(
            (other) => other.length < path.length && other.every((seg, i) => seg === path[i])
          )
      );
      const onlyReadOnly: Record<string, unknown> = {};
      for (const path of paths) setAt(onlyReadOnly, path, SENTINEL);
      expect(await reportedPaths(record, { ...onlyReadOnly }), `${key} read-only only`).toEqual([]);
      const withSettable = structuredClone(onlyReadOnly);
      const top = withSettable[key];
      if (Array.isArray(top)) (top[0] as Record<string, unknown>)['CdkdOutOfBand8224'] = SENTINEL;
      else if (top !== null && typeof top === 'object') {
        (top as Record<string, unknown>)['CdkdOutOfBand8224'] = SENTINEL;
      }
      expect(await reportedPaths(record, withSettable), `${key} with a settable member`).toEqual([
        key,
      ]);
    }
  });
});

describe('more shapes that stay quiet, and one that does not (#8224)', () => {
  it('a map-shaped tag set holding only aws: keys', async () => {
    const record = captured('AWS::Batch::JobQueue', { JobQueueName: 'q' });
    expect(
      await reportedPaths(record, { JobQueueName: 'q', Tags: { 'aws:batch:x': 'y' } })
    ).toEqual([]);
    expect(await reportedPaths(record, { JobQueueName: 'q', Tags: { team: 'y' } })).toEqual([
      'Tags',
    ]);
  });

  it('a new DynamoDB index is drift although a scaler owns index throughput', async () => {
    const record = captured('AWS::DynamoDB::Table', { TableName: 't' });
    expect(
      await reportedPaths(record, {
        TableName: 't',
        GlobalSecondaryIndexes: [{ IndexName: 'oob', KeySchema: [], Projection: {} }],
      })
    ).toEqual(['GlobalSecondaryIndexes']);
  });

  it('a tag with an empty value, and a non-tag map naming a service tag key, are drift', async () => {
    const queue = captured('AWS::Batch::JobQueue', { JobQueueName: 'q' });
    expect(await reportedPaths(queue, { JobQueueName: 'q', Tags: { team: '' } })).toEqual([
      'Tags',
    ]);
    const job = captured('AWS::Batch::JobDefinition', { Type: 'container' });
    expect(job.ccUnsetKeysAtCapture).toContain('Parameters');
    expect(
      await reportedPaths(job, { Type: 'container', Parameters: { AmazonECSManaged: 'custom' } })
    ).toEqual(['Parameters']);
  });
});
