import { isDeepStrictEqual } from 'node:util';
import { appliedModel } from './cc-patch-model.js';
import { COGNITO_DEFAULT_ACR_CONFIGURATION } from './cognito-acr-levels.js';
import type { UpdateContext } from '../types/resource.js';
import type { JsonPatchOp } from './json-patch-generator.js';

export interface CcReadBackDefault {
  /** `*` matches every element of the array at that point. */
  readonly path: readonly string[];
  readonly undeclaredOnly?: true;
  /** Applies only to a patch that writes or removes this top-level key or a member of it. */
  readonly onlyWhenPatched?: string;
  readonly onlyWhen?: {
    readonly path: readonly string[];
    readonly value: unknown;
    readonly absentSiblings?: readonly string[];
  };
  readonly value?: unknown;
  readonly anyValueWhenUndeclared?: true;
  /** Left in the patched model, AWS reports success and puts the old values back. */
  readonly silentWhenKept?: true;
  /**
   * `pruneWhateverLive` is only for always-refused placeholders; else a prune can drop a real
   * value the template is changing to.
   */
  readonly pruneWhateverLive?: true;
  readonly revertOnly?: true;
  readonly revertRefusedUnless?: {
    readonly path: readonly string[];
    readonly supporting: readonly unknown[];
    readonly absent: unknown;
    /** Leaves alone a patch that does not send the block: removing its members would update it. */
    readonly onlyInSentBlock?: true;
  };
}

/** AWS refuses any value beside `ConfigurationType: DEFAULT`, and reads every value back. */
const flinkDefaultMembers = (block: string, members: readonly string[]): CcReadBackDefault[] => {
  const at = ['ApplicationConfiguration', 'FlinkApplicationConfiguration', block];
  return members.map((member) => ({
    path: [...at, member],
    revertRefusedUnless: {
      path: [...at, 'ConfigurationType'],
      supporting: ['CUSTOM'],
      absent: 'CUSTOM',
      onlyInSentBlock: true,
    },
  }));
};

/** Add a path only after measuring AWS refusing its read-back value, never from the schema. */
export const CC_READ_BACK_DEFAULT_PATHS: Readonly<Record<string, readonly CcReadBackDefault[]>> = {
  'AWS::AutoScaling::AutoScalingGroup': [
    { path: ['SuspendedProcesses'], value: [], undeclaredOnly: true },
  ],
  'AWS::AutoScaling::ScheduledAction': [
    { path: ['EndTime'], value: 'null' },
    { path: ['StartTime'], anyValueWhenUndeclared: true },
  ],
  'AWS::CloudFront::Distribution': [
    {
      path: ['DistributionConfig', 'ViewerCertificate', 'SslSupportMethod'],
      value: 'vip',
      onlyWhen: {
        path: ['DistributionConfig', 'ViewerCertificate', 'CloudFrontDefaultCertificate'],
        value: true,
        absentSiblings: ['AcmCertificateArn', 'IamCertificateId'],
      },
      undeclaredOnly: true,
      pruneWhateverLive: true,
    },
  ],
  'AWS::CloudFront::ResponseHeadersPolicy': [
    ...[
      'ContentSecurityPolicy',
      'ContentTypeOptions',
      'ReferrerPolicy',
      'StrictTransportSecurity',
      'XSSProtection',
    ].map((member) => ({
      path: ['ResponseHeadersPolicyConfig', 'SecurityHeadersConfig', member],
      value: {},
      pruneWhateverLive: true as const,
    })),
    {
      path: ['ResponseHeadersPolicyConfig', 'SecurityHeadersConfig', 'FrameOptions'],
      value: {},
      pruneWhateverLive: true,
      revertOnly: true,
    },
  ],
  'AWS::Batch::JobDefinition': [
    { path: ['ContainerProperties', 'FargatePlatformConfiguration'], anyValueWhenUndeclared: true },
    {
      path: ['EcsProperties', 'TaskProperties', '*', 'PlatformVersion'],
      anyValueWhenUndeclared: true,
    },
  ],
  'AWS::Cassandra::Table': [{ path: ['WarmThroughput'], anyValueWhenUndeclared: true }],
  'AWS::Cognito::UserPool': [
    { path: ['AcrConfiguration'], value: COGNITO_DEFAULT_ACR_CONFIGURATION, undeclaredOnly: true },
  ],
  // An omitted removal leaves the old name in the model, and AWS refuses a second version of the
  // same name.
  'AWS::SSM::Document': [
    { path: ['VersionName'], anyValueWhenUndeclared: true, onlyWhenPatched: 'Content' },
  ],
  'AWS::Connect::User': [
    { path: ['VoiceEnhancementConfigs'], value: [{ Channel: 'VOICE' }] },
    // Per-channel copies of PhoneConfig: the handler sends them after PhoneConfig, which puts the
    // old values back over a removal.
    ...[
      'AfterContactWorkConfigs',
      'AutoAcceptConfigs',
      'PersistentConnectionConfigs',
      'PhoneNumberConfigs',
    ].map((key) => ({
      path: [key],
      anyValueWhenUndeclared: true as const,
      onlyWhenPatched: 'PhoneConfig',
      silentWhenKept: true as const,
    })),
  ],
  'AWS::DynamoDB::GlobalTable': [
    {
      path: ['Replicas', '*', 'GlobalTableSettingsReplicationMode'],
      value: 'ENABLED_WITH_OVERRIDES',
      pruneWhateverLive: true,
    },
  ],
  'AWS::EC2::Volume': [
    {
      path: ['Iops'],
      anyValueWhenUndeclared: true,
      revertRefusedUnless: {
        path: ['VolumeType'],
        supporting: ['gp3', 'io1', 'io2'],
        absent: 'gp2',
      },
    },
    {
      path: ['Throughput'],
      anyValueWhenUndeclared: true,
      revertRefusedUnless: { path: ['VolumeType'], supporting: ['gp3'], absent: 'gp2' },
    },
  ],
  'AWS::Glue::DataCatalogEncryptionSettings': [
    {
      path: ['DataCatalogEncryptionSettings', 'EncryptionAtRest', 'SseAwsKmsKeyId'],
      revertRefusedUnless: {
        path: ['DataCatalogEncryptionSettings', 'EncryptionAtRest', 'CatalogEncryptionMode'],
        supporting: ['SSE-KMS', 'SSE-KMS-WITH-SERVICE-ROLE'],
        absent: 'DISABLED',
      },
    },
    {
      path: ['DataCatalogEncryptionSettings', 'ConnectionPasswordEncryption', 'KmsKeyId'],
      revertRefusedUnless: {
        path: [
          'DataCatalogEncryptionSettings',
          'ConnectionPasswordEncryption',
          'ReturnConnectionPasswordEncrypted',
        ],
        supporting: [true],
        absent: false,
      },
    },
  ],
  'AWS::KinesisAnalyticsV2::Application': [
    ...flinkDefaultMembers('CheckpointConfiguration', [
      'CheckpointingEnabled',
      'CheckpointInterval',
      'MinPauseBetweenCheckpoints',
    ]),
    ...flinkDefaultMembers('MonitoringConfiguration', ['MetricsLevel', 'LogLevel']),
    ...flinkDefaultMembers('ParallelismConfiguration', [
      'ParallelismPerKPU',
      'Parallelism',
      'AutoScalingEnabled',
    ]),
  ],
  'AWS::RDS::DBCluster': [{ path: ['EnableGlobalWriteForwarding'], anyValueWhenUndeclared: true }],
  'AWS::ImageBuilder::DistributionConfiguration': [
    {
      path: ['Distributions', '*', 'AmiDistributionConfiguration', 'AmiTags'],
      value: {},
      pruneWhateverLive: true,
    },
    {
      path: ['Distributions', '*', 'AmiDistributionConfiguration', 'TargetAccountIds'],
      value: [],
      pruneWhateverLive: true,
    },
    {
      path: ['Distributions', '*', 'FastLaunchConfigurations'],
      value: [],
      pruneWhateverLive: true,
    },
    {
      path: ['Distributions', '*', 'LaunchTemplateConfigurations'],
      value: [],
      pruneWhateverLive: true,
    },
  ],
  'AWS::Logs::Delivery': [
    {
      path: ['S3SuffixPath'],
      value: '{region}/{yyyy}/{MM}/{dd}/{HH}/',
      onlyWhen: { path: ['DeliveryDestinationType'], value: 'CWL' },
      undeclaredOnly: true,
    },
    {
      path: ['S3EnableHiveCompatiblePath'],
      value: false,
      onlyWhen: { path: ['DeliveryDestinationType'], value: 'CWL' },
      undeclaredOnly: true,
    },
  ],
  'AWS::OpenSearchService::Domain': [
    { path: ['AdvancedOptions', 'override_main_response_version'], value: 'false' },
    {
      path: ['AIMLOptions'],
      value: {
        S3VectorsEngine: { Enabled: false },
        ServerlessVectorAcceleration: { Enabled: false },
      },
    },
    { path: ['AIMLOptions', 'S3VectorsEngine'], value: { Enabled: false } },
  ],
  'AWS::VpcLattice::ServiceNetworkVpcAssociation': [
    { path: ['DnsOptions'], anyValueWhenUndeclared: true },
    {
      path: ['DnsOptions', 'PrivateDnsSpecifiedDomains'],
      anyValueWhenUndeclared: true,
      revertRefusedUnless: {
        path: ['DnsOptions', 'PrivateDnsPreference'],
        supporting: ['SPECIFIED_DOMAINS_ONLY', 'VERIFIED_DOMAINS_AND_SPECIFIED_DOMAINS'],
        absent: 'VERIFIED_DOMAINS_ONLY',
      },
    },
  ],
};

/** With a patch, false also where no entry applies to it, so the update needs no live read. */
export function hasCcReadBackDefaultPaths(
  resourceType: string,
  patch?: readonly JsonPatchOp[],
  desired: Readonly<Record<string, unknown>> = {}
): boolean {
  if (!Object.prototype.hasOwnProperty.call(CC_READ_BACK_DEFAULT_PATHS, resourceType)) return false;
  return (
    patch === undefined ||
    CC_READ_BACK_DEFAULT_PATHS[resourceType]!.some((entry) => appliesToPatch(entry, patch, desired))
  );
}

function appliesToPatch(
  entry: CcReadBackDefault,
  patch: readonly JsonPatchOp[],
  desired: Readonly<Record<string, unknown>>
): boolean {
  const key = entry.onlyWhenPatched;
  if (key === undefined) return true;
  return (
    desired[entry.path[0]!] === undefined &&
    patch.some((op) => op.path === `/${key}` || op.path.startsWith(`/${key}/`))
  );
}

/** Why the update needs the read model, for an entry whose stale members AWS would keep silently. */
export function staleCopiesPurpose(
  resourceType: string,
  patch: readonly JsonPatchOp[],
  desired: Readonly<Record<string, unknown>>
): string | undefined {
  const entries = (CC_READ_BACK_DEFAULT_PATHS[resourceType] ?? []).filter(
    (entry) => entry.silentWhenKept === true && appliesToPatch(entry, patch, desired)
  );
  if (entries.length === 0) return undefined;
  const members = entries.map((entry) => entry.path.join('.')).join(', ');
  return `leave out ${members}, which it reads back beside ${entries[0]!.onlyWhenPatched}`;
}

const ABSENT = Symbol('absent');

function valueAt(bag: unknown, path: readonly string[]): unknown {
  let cur: unknown = bag;
  for (const segment of path) {
    if (Array.isArray(cur)) {
      if (!/^\d+$/.test(segment) || Number(segment) >= cur.length) return ABSENT;
      cur = cur[Number(segment)];
      continue;
    }
    if (cur === null || typeof cur !== 'object') return ABSENT;
    if (!Object.prototype.hasOwnProperty.call(cur, segment)) return ABSENT;
    cur = (cur as Record<string, unknown>)[segment];
  }
  return cur;
}

function concretePaths(path: readonly string[], model: unknown): string[][] {
  const star = path.indexOf('*');
  if (star === -1) return [[...path]];
  const head = path.slice(0, star);
  const array = valueAt(model, head);
  if (!Array.isArray(array)) return [];
  return array.flatMap((_, index) =>
    concretePaths([...head, String(index), ...path.slice(star + 1)], model)
  );
}

export function withCcReadBackDefaultRemovals(
  resourceType: string,
  patch: JsonPatchOp[],
  desired: Record<string, unknown>,
  liveModel: Record<string, unknown> | undefined,
  desiredFromAwsReadback = false,
  declared?: Pick<UpdateContext, 'declaredEmptyProperties' | 'declaredSetProperties'>,
  changesBeforeReplay: readonly JsonPatchOp[] = patch
): JsonPatchOp[] {
  const defaults = hasCcReadBackDefaultPaths(resourceType)
    ? CC_READ_BACK_DEFAULT_PATHS[resourceType]!
    : [];
  if (defaults.length === 0 || patch.length === 0 || liveModel === undefined) return patch;
  // A tag-only update must keep Volume performance values, or ModifyVolume has nothing to modify;
  // count only changes surviving write-only replay.
  if (resourceType === 'AWS::EC2::Volume' && patch.some((op) => op.path === '/Tags')) {
    const sent = new Set(patch.map((op) => op.path));
    const tagsOnly = changesBeforeReplay.every(
      (op) =>
        op.path === '/Tags' ||
        !sent.has(op.path) ||
        (op.op === 'add' &&
          op.path === '/MultiAvailabilityZoneConfiguration' &&
          sameStandby(op.value, liveModel['MultiAvailabilityZoneConfiguration']))
    );
    if (tagsOnly) return patch;
  }
  let out = patch;
  let requestModel: Record<string, unknown> | undefined;
  const extra: JsonPatchOp[] = [];
  for (const listed of defaults) {
    if (!appliesToPatch(listed, patch, desired)) continue;
    if (listed.revertOnly && !desiredFromAwsReadback) continue;
    const condition = listed.onlyWhen;
    if (condition) {
      requestModel ??= appliedModel(liveModel, patch);
      if (!isDeepStrictEqual(valueAt(requestModel, condition.path), condition.value)) continue;
      const parent = valueAt(requestModel, condition.path.slice(0, -1));
      if (condition.absentSiblings?.some((key) => valueAt(parent, [key]) !== ABSENT)) continue;
    }
    if (listed.undeclaredOnly) {
      const key = listed.path[0]!;
      // Reverts know only top-level declarations: a declared parent says nothing about a nested
      // member.
      const supplied = desiredFromAwsReadback
        ? listed.path.length === 1 &&
          (declared?.declaredEmptyProperties?.has(key) || declared?.declaredSetProperties?.has(key))
        : valueAt(desired, listed.path) !== ABSENT;
      if (supplied) continue;
    }
    // A whole-list write can reorder, add or drop elements: expand placeholders against the
    // request, not the previous list's indices.
    const arrayPlaceholder = listed.pruneWhateverLive && listed.path.includes('*');
    const model =
      arrayPlaceholder && desiredFromAwsReadback
        ? (requestModel ??= appliedModel(liveModel, patch) ?? liveModel)
        : liveModel;
    for (const path of concretePaths(listed.path, model)) {
      const entry: CcReadBackDefault = { ...listed, path };
      const pointer = `/${path.map(escapeJsonPointer).join('/')}`;
      // An earlier entry may remove this path or an ancestor; a second `remove` under it fails the
      // whole patch (RFC 6902).
      if (extra.some((op) => op.path === pointer || pointer.startsWith(`${op.path}/`))) continue;
      const ancestor = out.findIndex((op) => pointer.startsWith(`${op.path}/`));
      if (ancestor === -1 && entry.revertRefusedUnless?.onlyInSentBlock === true) continue;
      if (ancestor === -1 && desiredFromAwsReadback && refusedBeside(entry, desired)) {
        const kept = out.filter((op) => op.path !== pointer && !op.path.startsWith(`${pointer}/`));
        if (kept.length !== out.length) out = kept;
        if (valueAt(liveModel, path) !== ABSENT) extra.push({ op: 'remove', path: pointer });
        continue;
      }
      if (ancestor !== -1) {
        if (arrayPlaceholder && !desiredFromAwsReadback) continue;
        const op = out[ancestor]!;
        if (op.op !== 'add' && op.op !== 'replace') continue;
        const rest = path.slice(pointerSegments(op.path).length);
        if (desiredFromAwsReadback && refusedBeside(entry, desired)) {
          if (valueAt(op.value, rest) === ABSENT) continue;
          const pruned: JsonPatchOp = { ...op, value: withoutPath(op.value, rest) };
          out = out.map((o, i) => (i === ancestor ? pruned : o));
          continue;
        }
        if (entry.anyValueWhenUndeclared) continue;
        if (!isDeepStrictEqual(valueAt(op.value, rest), entry.value)) continue;
        if (!entry.pruneWhateverLive && !isDeepStrictEqual(valueAt(liveModel, path), entry.value)) {
          continue;
        }
        const pruned: JsonPatchOp = { ...op, value: withoutPath(op.value, rest) };
        out = out.map((o, i) => (i === ancestor ? pruned : o));
        continue;
      }
      if (out.some((op) => op.path === pointer || op.path.startsWith(`${pointer}/`))) {
        // A patch emptying the member member-by-member lands on the refused placeholder.
        if (!desiredFromAwsReadback || !entry.pruneWhateverLive || arrayPlaceholder) continue;
        if (!isDeepStrictEqual(valueAt(appliedModel(liveModel, out), path), entry.value)) continue;
        out = out.filter((op) => op.path !== pointer && !op.path.startsWith(`${pointer}/`));
        if (valueAt(liveModel, path) !== ABSENT) extra.push({ op: 'remove', path: pointer });
        continue;
      }
      const live = valueAt(liveModel, path);
      if (live === ABSENT) continue;
      if (!entry.anyValueWhenUndeclared && !isDeepStrictEqual(live, entry.value)) continue;
      if (arrayPlaceholder) {
        extra.push({ op: 'remove', path: pointer });
        continue;
      }
      const declared = valueAt(desired, path);
      if (entry.anyValueWhenUndeclared) {
        if (declared !== ABSENT) continue;
      } else if (declared !== ABSENT && !isDeepStrictEqual(declared, entry.value)) {
        continue;
      }
      extra.push({ op: 'remove', path: pointer });
    }
  }
  return extra.length === 0 && out === patch ? patch : [...out, ...extra];
}

function refusedBeside(entry: CcReadBackDefault, desired: Record<string, unknown>): boolean {
  const rule = entry.revertRefusedUnless;
  if (rule === undefined) return false;
  const sibling = valueAt(desired, rule.path);
  const value = sibling === ABSENT ? rule.absent : sibling;
  return !rule.supporting.some((s) => isDeepStrictEqual(s, value));
}

function pointerSegments(pointer: string): string[] {
  return pointer
    .slice(1)
    .split('/')
    .map((seg) => seg.replace(/~1/g, '/').replace(/~0/g, '~'));
}

function withoutPath(value: unknown, path: readonly string[]): unknown {
  if (path.length === 0 || value === null || typeof value !== 'object') {
    return value;
  }
  const [head, ...rest] = path as [string, ...string[]];
  if (Array.isArray(value)) {
    const copy = value.slice();
    copy[Number(head)] = withoutPath(copy[Number(head)], rest);
    return copy;
  }
  const { [head]: child, ...others } = value as Record<string, unknown>;
  return rest.length === 0 ? others : { ...others, [head]: withoutPath(child, rest) };
}

function escapeJsonPointer(key: string): string {
  return key.replace(/~/g, '~0').replace(/\//g, '~1');
}

function sameStandby(requested: unknown, live: unknown): boolean {
  for (const zone of concretePaths(['StandbyAvailabilityZones', '*'], requested)) {
    const name = [...zone, 'AvailabilityZone'];
    const id = [...zone, 'AvailabilityZoneId'];
    const byName = valueAt(requested, name) !== ABSENT;
    const byId = valueAt(requested, id) !== ABSENT;
    if (byName === byId) continue;
    const extra = byName ? id : name;
    if (valueAt(live, extra) !== ABSENT) live = withoutPath(live, extra);
  }
  return isDeepStrictEqual(requested, live);
}
