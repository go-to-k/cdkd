/**
 * go-to-k/cdkd#8874: a plan-time refusal stands only while the pair is unmeasured or CloudFormation
 * fails it too. Three populations, each derived from the code:
 *
 * - the read-only-member rule: every pair it can still refuse is named below with what blocks its
 *   measurement, so a schema refresh that adds one fails here until it is measured;
 * - ledger refusals whose AWS answer was "nothing to modify": each says whether a second change in
 *   the same deploy was measured to complete, and is driven both ways;
 * - removals CloudFormation completes without AWS ever reporting the value: deployed with a warning.
 */
import { describe, expect, it } from 'vite-plus/test';
import {
  CC_TOP_LEVEL_REMOVALS,
  ccKeptRemovalKeysToOmit,
  findCcTopLevelRemovalRefusals,
  refusesRemoval,
  topLevelRequiredDecides,
  type CcRemovalMeasurement,
} from '../../../src/provisioning/cc-top-level-removals.js';
import { findCcWriteOnlyRemovalRefusals } from '../../../src/provisioning/cc-write-only-removals.js';
import {
  CC_READBACK_OMITTED_REMOVALS,
  ccReadbackOmittedRemovalText,
  ccReadbackOmittedRemovalWarning,
} from '../../../src/provisioning/cc-readback-omitted-removals.js';
import { readOnlyRemovalMayNeedProof } from '../../../src/provisioning/cc-read-only-removal-proof.js';
import { REMOVED_OBJECT_CARRY } from '../../../src/provisioning/cc-nested-create-only-patch.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import { CFN_REFUSED_CLOSED_OBJECT_MEMBERS } from '../../../src/provisioning/closed-object-members.generated.js';
import { createOnlyPathsChangeReplaces } from '../../../src/analyzer/replacement-rules/removal-arm.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';
import { classifyCcRemovals } from '../../../src/deployment/rollback-executor/replay-cc-removal-keep.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../../../src/types/state.js';

const READ_ONLY_WHOLE = 'declares read-only members alone, so no removal is ever sent';
const REPLACES = 'holds create-only members, so its removal is a certain replacement';
const AMPLIFY_PLAN = 'needs an environment above the free plan quota (ServiceQuotaExceeded)';
const IDENTITY_CENTER = 'needs an IAM Identity Center instance';

/** Pairs the read-only-member rule still owns, each with why it holds no measurement. */
const UNMEASURED: Readonly<Record<string, string>> = {
  'AWS::AmplifyGen3::Environment.Backend': AMPLIFY_PLAN,
  'AWS::AmplifyGen3::Environment.Web': AMPLIFY_PLAN,
  'AWS::Assurance::Environment.IdentityStore': IDENTITY_CENTER,
  'AWS::Batch::ComputeEnvironment.EksConfiguration': REPLACES,
  'AWS::Config::ConfigRule.Compliance': READ_ONLY_WHOLE,
  'AWS::EC2::VPCEndpointService.PrivateDnsNameConfiguration': READ_ONLY_WHOLE,
  'AWS::EKS::Cluster.CertificateAuthority': READ_ONLY_WHOLE,
  'AWS::ElastiCache::ServerlessCache.Endpoint': READ_ONLY_WHOLE,
  'AWS::ElastiCache::ServerlessCache.ReaderEndpoint': READ_ONLY_WHOLE,
  'AWS::ElasticLoadBalancingV2::TargetGroup.QuicCidEncryption': READ_ONLY_WHOLE,
  'AWS::EventsV2::EventSource.Details': READ_ONLY_WHOLE,
  'AWS::FSx::FileCache.LustreConfiguration': REPLACES,
  'AWS::IoTFleetWise::SignalCatalog.NodeCounts': READ_ONLY_WHOLE,
  'AWS::IoTWireless::ServiceProfile.LoRaWAN': REPLACES,
  'AWS::Lightsail::Disk.Location': READ_ONLY_WHOLE,
  'AWS::Lightsail::Instance.Location': READ_ONLY_WHOLE,
  'AWS::Lightsail::Instance.State': READ_ONLY_WHOLE,
  'AWS::MSK::Configuration.LatestRevision': READ_ONLY_WHOLE,
  'AWS::MemoryDB::Cluster.ClusterEndpoint': READ_ONLY_WHOLE,
  'AWS::OpenSearchServerless::SecurityConfig.IamIdentityCenterOptions': REPLACES,
  'AWS::OpenSearchService::Domain.IdentityCenterOptions': IDENTITY_CENTER,
  'AWS::Panorama::Package.StorageLocation': READ_ONLY_WHOLE,
  'AWS::Redshift::Cluster.Endpoint': READ_ONLY_WHOLE,
  'AWS::RedshiftServerless::Workgroup.Workgroup': READ_ONLY_WHOLE,
  'AWS::S3::Bucket.MetadataTableConfiguration': 'S3 no longer accepts the V1 configuration on either engine',
  'AWS::SageMaker::ModelCard.CreatedBy': READ_ONLY_WHOLE,
  'AWS::SageMaker::ModelCard.LastModifiedBy': READ_ONLY_WHOLE,
  'AWS::SecurityAgent::Application.IdCConfiguration': REPLACES,
  'AWS::VpcLattice::Service.DnsEntry': READ_ONLY_WHOLE,
  'AWS::VpcLattice::ServiceNetworkServiceAssociation.DnsEntry': READ_ONLY_WHOLE,
};

const WORKGROUP = 'AWS::RedshiftServerless::Workgroup';

type MemberTree = { readonly $?: readonly string[] } & { readonly [member: string]: MemberTree };

/** The members of an object property the schema does not call read-only, as dotted paths. */
function writableMembers(type: string, property: string): string[] {
  const readOnly = new Set((READ_ONLY_PATHS_SNAPSHOT.get(type) ?? []).map((path) => path.filter((part) => part !== '*').join('.')));
  const walk = (tree: MemberTree | undefined, path: string): string[] =>
    (tree?.$ ?? []).flatMap((member) => {
      const at = `${path}.${member}`;
      if (readOnly.has(at)) return [];
      const below = tree?.[member];
      return below?.$ === undefined ? [at] : walk(below, at);
    });
  const trees = CFN_REFUSED_CLOSED_OBJECT_MEMBERS.get(type);
  expect(trees, `${type} has a member tree`).toContain(`"${property}"`);
  return walk((JSON.parse(CFN_REFUSED_CLOSED_OBJECT_MEMBERS.get(type) ?? '{}') as MemberTree)[property], property);
}

function readOnlyRulePairs(): string[] {
  const pairs: string[] = [];
  for (const [type, paths] of READ_ONLY_PATHS_SNAPSHOT) {
    for (const property of new Set(paths.filter((p) => p.length > 1).map((p) => p[0]!))) {
      if (CC_TOP_LEVEL_REMOVALS.get(type)?.[property] !== undefined) continue;
      if (topLevelRequiredDecides(type, property)) continue;
      if (readOnlyRemovalMayNeedProof(type, property)) pairs.push(`${type}.${property}`);
    }
  }
  return pairs.sort();
}

const change = (path: string, oldValue: unknown, newValue: unknown): PropertyChange => ({
  path,
  oldValue,
  newValue,
  requiresReplacement: false,
});

function planned(
  type: string,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  record: Partial<ResourceState> = {}
) {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  const update: ResourceChange = {
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: type,
    propertyChanges: keys
      .filter((key) => before[key] !== after[key])
      .map((key) => change(key, before[key], after[key])),
  };
  return {
    changes: new Map([['R', update]]),
    stateResources: {
      R: {
        physicalId: 'p',
        resourceType: type,
        properties: before,
        attributes: {},
        dependencies: [],
        provisionedBy: 'cc-api' as const,
        ...record,
      } as ResourceState,
    },
    routesToCloudControl: () => true,
  };
}

const NOTHING_TO_MODIFY =
  /nothing to modify|no modifications|no attributes|without any mutable settings|no update contents|no input specified|no changes? (?:detected|to)|empty .*modification/i;

/** Measured with a second change in the same update: the sibling that completes it. */
const LIFTED_BY: Readonly<Record<string, string>> = {
  'AWS::EC2::EC2Fleet.ExcessCapacityTerminationPolicy': 'TargetCapacitySpecification',
};

/** Measured with a second change too: CloudFormation still fails the update beside each sibling tried (#8874). */
const FAILS_BESIDE_ANY_CHANGE: ReadonlySet<string> = new Set([
  'AWS::EC2::Instance.DisableApiTermination',
  'AWS::EC2::Instance.EbsOptimized',
  'AWS::EC2::Instance.InstanceInitiatedShutdownBehavior',
  'AWS::EC2::Instance.InstanceType',
  'AWS::EC2::NetworkInterface.GroupSet',
  'AWS::EC2::NetworkInterface.SourceDestCheck',
  'AWS::KinesisVideo::SignalingChannel.MessageTtlSeconds',
  'AWS::Redshift::Snapshot.ManualSnapshotRetentionPeriod',
  'AWS::SCN::Namespace.Description',
]);

/** EC2 answers 403 for a Context the account does not own, so the second change stays unmeasured. */
const UNMEASURED_BESIDE_A_CHANGE: ReadonlySet<string> = new Set(['AWS::EC2::EC2Fleet.Context']);

const refusedRows = [...CC_TOP_LEVEL_REMOVALS].flatMap(([type, rows]) =>
  Object.entries(rows)
    .filter(([, row]) => refusesRemoval(row))
    .map(([property, row]) => ({ pair: `${type}.${property}`, type, property, row }))
);

const conditioned = (row: CcRemovalMeasurement): boolean =>
  row.onlyWhileDeclared !== undefined ||
  row.onlyWhileSetUnchanged !== undefined ||
  row.onlyWhileSiblingValue !== undefined ||
  row.unlessSiblingChanges !== undefined ||
  row.onlyWhileUndeclared !== undefined;

describe('plan-time refusals of removals CloudFormation completes (#8874)', () => {
  it('names every pair the read-only-member rule can still refuse, with what blocks it', () => {
    expect(
      readOnlyRulePairs(),
      'cdkd refuses the removal of each added pair unmeasured: A/B it against CloudFormation and ' +
        'add a ledger row, or name here what blocks the measurement'
    ).toEqual(Object.keys(UNMEASURED).sort());
    for (const [pair, why] of Object.entries(UNMEASURED)) {
      const [type, property] = [pair.slice(0, pair.lastIndexOf('.')), pair.slice(pair.lastIndexOf('.') + 1)];
      // The schema leaves one member of the workgroup's own output copy unmarked.
      const writable = writableMembers(type, property).filter(
        (path) => !(pair === `${WORKGROUP}.Workgroup` && path.startsWith('Workgroup.PricePerformanceTarget.'))
      );
      const wholly = writable.length === 0;
      expect(wholly, `${pair}: read-only as a whole`).toBe(
        why === READ_ONLY_WHOLE
      );
      if (why !== REPLACES) continue;
      const paths = CREATE_ONLY_PATHS_SNAPSHOT.get(type) ?? [];
      const old: Record<string, unknown> = {};
      for (const path of paths) if (path[0] === property && path[1]) old[path[1]] = 'old';
      expect(
        createOnlyPathsChangeReplaces(type, paths, property, old, undefined, Object.is, {}),
        pair
      ).toBe(true);
    }
  });

  it('accounts for every unconditional "nothing to modify" refusal', () => {
    const found = refusedRows
      .filter(({ row }) => NOTHING_TO_MODIFY.test(row.cause ?? '') && !conditioned(row))
      .map(({ pair }) => pair)
      .filter((pair) => !FAILS_BESIDE_ANY_CHANGE.has(pair) && !UNMEASURED_BESIDE_A_CHANGE.has(pair));
    const rows = new Set(refusedRows.map(({ pair }) => pair));
    for (const pair of [...FAILS_BESIDE_ANY_CHANGE, ...UNMEASURED_BESIDE_A_CHANGE]) {
      expect(rows.has(pair), `${pair} is no longer a refused row`).toBe(true);
    }
    expect(found, 'measure each beside a second change, then condition or list it').toEqual([]);
  });

  it.each(Object.entries(LIFTED_BY))('%s is refused alone and deployed beside a changed %s', (pair, sibling) => {
    const dot = pair.lastIndexOf('.');
    const [type, property] = [pair.slice(0, dot), pair.slice(dot + 1)];
    const before = { [property]: 'old', [sibling]: { v: 1 } };
    const alone = findCcTopLevelRemovalRefusals(planned(type, before, { [sibling]: before[sibling] }));
    expect(alone.map((r) => r.property)).toEqual([property]);
    expect(alone[0]!.measurement.nextStep).toContain(`or change ${sibling} in the same deploy`);
    expect(findCcTopLevelRemovalRefusals(planned(type, before, { [sibling]: { v: 2 } }))).toEqual([]);
    // A rollback parses the two records apart: equal siblings still leave nothing to modify.
    const revert = (value: unknown) =>
      classifyCcRemovals(type, { [sibling]: value }, before, undefined, [], true).keep;
    expect(revert({ v: 1 })).toEqual([property]);
    expect(revert({ v: 2 })).toEqual([]);
  });

  it.each(['Description', 'EventPattern', 'RetentionDays'])(
    'an archive %s is refused as the last setting and deployed beside a declared key, changed or not',
    (property) => {
      const type = 'AWS::Events::Archive';
      const properties = (after: Record<string, unknown>, key: Record<string, unknown> = {}) =>
        findCcTopLevelRemovalRefusals(planned(type, { [property]: 'old', ...key }, after)).map(
          (r) => r.property
        );
      expect(properties({})).toEqual([property]);
      const key = { KmsKeyIdentifier: 'k1' };
      expect(properties(key, key)).toEqual([]);
      expect(properties({ KmsKeyIdentifier: 'k2' }, key)).toEqual([]);
      expect(properties(key)).toEqual([]);
      const revert = (restored: Record<string, unknown>) =>
        classifyCcRemovals(type, restored, { [property]: 'old', ...key }, undefined, [], true).keep;
      expect(revert(key)).toEqual([]);
      expect(revert({})).toContain(property);
    }
  );

  it('carries the measured S3 Files defaults into the reset', () => {
    expect(REMOVED_OBJECT_CARRY['AWS::S3Files::FileSystem']).toEqual({
      SynchronizationConfiguration: {
        ExpirationDataRules: [{ DaysAfterLastAccess: 30 }],
        ImportDataRules: [
          { Prefix: '', SizeLessThan: 131072, Trigger: 'ON_DIRECTORY_FIRST_ACCESS' },
        ],
      },
    });
  });

  it('keeps every measured omission out of the patch', () => {
    const omitted = [...CC_TOP_LEVEL_REMOVALS].flatMap(([type, rows]) =>
      Object.entries(rows)
        .filter(([, row]) => row.evidence === '#8874' && row.omitRemoval !== undefined)
        .map(([property]) => ({ type, property }))
    );
    expect(omitted.length).toBeGreaterThanOrEqual(7);
    for (const { type, property } of omitted) {
      expect([...ccKeptRemovalKeysToOmit(type, {}, { [property]: { a: 1 } })], type).toEqual([property]);
    }
  });

  const completes = [...CC_READBACK_OMITTED_REMOVALS].flatMap(([type, rows]) =>
    Object.entries(rows)
      .filter(([, row]) => row.cfn === 'completes')
      .map(([property, row]) => ({ type, property, row }))
  );

  it('holds exactly the removals measured to complete unread', () => {
    // By hand: dropping a row would refuse the removal again.
    expect(completes.map(({ type, property }) => `${type}.${property}`).sort()).toEqual([
      'AWS::Cognito::UserPool.EmailAuthenticationMessage',
      'AWS::Cognito::UserPool.EmailAuthenticationSubject',
      'AWS::CustomerProfiles::Integration.EventTriggerNames',
      'AWS::MediaConnect::FlowSource.SenderControlPort',
      'AWS::MediaConnect::FlowSource.SenderIpAddress',
    ]);
  });

  it.each(['AWS::SDB::Domain Description', 'AWS::IAM::VirtualMFADevice Tags'])(
    'refuses a removal CloudFormation is measured to fail, whatever the record proves: %s',
    (pair) => {
      const [type, property] = pair.split(' ') as [string, string];
      for (const record of [
        { observedProperties: { Other: 1 }, ccReadModelOmittedKeys: [property] },
        { observedProperties: { Other: 1 } },
        {},
      ]) {
        const refused = findCcWriteOnlyRemovalRefusals(planned(type, { [property]: 'sent' }, {}, record));
        expect(refused.map((r) => r.property)).toEqual([property]);
      }
      const held = planned(type, { [property]: 'sent' }, {}, { observedProperties: { [property]: 'sent' } });
      expect(findCcWriteOnlyRemovalRefusals(held)).toEqual([]);
    }
  );

  it.each(completes)('$type $property deploys with a warning, proven omitted or not', ({ type, property, row }) => {
    expect(TOP_LEVEL_PROPERTIES.get(type)).toContain(property);
    for (const record of [
      { observedProperties: { Other: 1 }, ccReadModelOmittedKeys: [property] },
      { observedProperties: { Other: 1 } },
      // `--no-capture-observed-state` records no read-back.
      {},
    ]) {
      const warned: string[] = [];
      const refused = findCcWriteOnlyRemovalRefusals({
        ...planned(type, { [property]: 'sent' }, {}, record),
        onUnprovenReadbackOmission: (hit) => warned.push(hit.property),
      });
      expect(refused).toEqual([]);
      expect(warned).toEqual([property]);
    }
    // `cdkd diff` and `cdkd deploy` both print this text: what is unknown, how to check, no value.
    const text = ccReadbackOmittedRemovalWarning('R', type, property);
    expect(text).toContain(row.cause);
    expect(text).toContain(`cdkd does not know whether AWS still holds ${property}`);
    expect(text).toContain(`To check, ${row.nextStep}`);
  });

  it('keeps refusing an unmeasured proven omission, saying it is unmeasured', () => {
    const type = 'AWS::Unmeasured::Type';
    const refused = findCcWriteOnlyRemovalRefusals(
      planned(type, { Permission: 'sent' }, {}, {
        observedProperties: { Other: 1 },
        ccReadModelOmittedKeys: ['Permission'],
      })
    );
    expect(refused.map((r) => r.property)).toEqual(['Permission']);
    const text = ccReadbackOmittedRemovalText('R', type, 'Permission');
    expect(text.cause).toContain('cdkd has not measured what CloudFormation does with this removal');
    expect(text.nextStep).toContain('https://github.com/go-to-k/cdkd/issues');
  });
});
