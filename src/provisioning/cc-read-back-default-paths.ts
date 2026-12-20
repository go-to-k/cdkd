import { isDeepStrictEqual } from 'node:util';
import { appliedModel } from './cc-patch-model.js';
import { COGNITO_DEFAULT_ACR_CONFIGURATION } from './cognito-acr-levels.js';
import type { UpdateContext } from '../types/resource.js';
import type { JsonPatchOp } from './json-patch-generator.js';

/** One measured read-back default: where it sits and the exact value refused. */
export interface CcReadBackDefault {
  /**
   * Property path segments, from the top-level key down. `*` is every element
   * of the array there (go-to-k/cdkd#8165: `EcsProperties.TaskProperties[*]`);
   * each element is decided on its own. A wildcard either leaves ancestor
   * writes alone or prunes a rejected placeholder regardless of live order.
   */
  readonly path: readonly string[];
  /** Only an AWS default, never a template declaration. Reverts also know the declared top-level keys. */
  readonly undeclaredOnly?: true;
  /** Test the configuration being sent, including a revert's replacement of an ancestor. */
  readonly onlyWhen?: {
    readonly path: readonly string[];
    readonly value: unknown;
    readonly absentSiblings?: readonly string[];
  };
  /** The exact value seen refused. */
  readonly value?: unknown;
  /**
   * Instead of `value`: AWS computes the path from a declared member, so ANY
   * live value is removed, and only while `desired` lacks the path. A
   * declared value is the user's and is sent as before.
   */
  readonly anyValueWhenUndeclared?: true;
  /**
   * The listed value is one the update ALWAYS refuses (a placeholder model
   * validation rejects), so an ancestor op carrying it is pruned whatever the
   * live model holds. Without it the prune also needs the live model to hold
   * the value: a real setting such as OpenSearch's `"false"` may be a value the
   * template is changing TO, which a prune would silently drop.
   */
  readonly pruneWhateverLive?: true;
  /**
   * For `cdkd drift --revert`, whose desired bag is the AWS read-back and so
   * always holds the path: the path is removed, and any op on it dropped, when
   * desired's value at `path` (`absent` where desired lacks it) is not one of
   * `supporting`, because the update refuses the path beside such a value
   * whatever it holds. Where an `add` / `replace` op on an ANCESTOR carries
   * the path (a nested path: the patch generator replaces a top-level
   * property whole), the path is pruned from a copy of the op's value
   * instead. A deploy's desired bag is the template, and a value it declares
   * is sent as before.
   */
  readonly revertRefusedUnless?: {
    readonly path: readonly string[];
    readonly supporting: readonly unknown[];
    readonly absent: unknown;
  };
}

/**
 * Per type: values the Cloud Control read model fills in although the
 * template never declared them, and which the service's update API then
 * refuses (go-to-k/cdkd#6676).
 *
 * Cloud Control applies an update patch on top of the model its read handler
 * returns, so a patch that never mentions such a path still sends its value,
 * and every update fails although the template did not change it:
 *
 * - `AWS::OpenSearchService::Domain`: a domain created without them reads back
 *   `AdvancedOptions.override_main_response_version: "false"` and `AIMLOptions`
 *   with both features disabled. `UpdateDomainConfig` refuses each on an
 *   OpenSearch 2.x `t3` domain ("Unrecognized advanced option
 *   'override_main_response_version'", then "S3 Vectors Engine features are
 *   only supported with Opensearch Optimized instance types", then "Serverless
 *   Vector Acceleration features are supported from OS 3.1"). The same update
 *   with both removed succeeds, and AWS still reports the same values. A
 *   domain with serverless vector acceleration on still reads back the
 *   disabled S3 vectors engine, refused the same way on a `t3` domain even
 *   after the template drops `AIMLOptions` (#8710).
 * - `AWS::Connect::User`: a user created without it reads back (and
 *   `DescribeUser` reports) `VoiceEnhancementConfigs: [{ Channel: "VOICE" }]`,
 *   which lacks the `VoiceEnhancementMode` the schema requires, so Cloud
 *   Control's model validation refuses every update ("#/VoiceEnhancementConfigs/0:
 *   required key [VoiceEnhancementMode] not found", go-to-k/cdkd#6820). The same
 *   update with it removed succeeds, and AWS still reports the same value.
 * - `AWS::EC2::Volume`: a volume created without `Iops` reads back the IOPS
 *   AWS computed (a gp2 volume's baseline, 3 per GiB and at least 100; a gp3
 *   volume's 3000), and a gp3 volume its default `Throughput` (125).
 *   `ModifyVolume` refuses `Iops` beside gp2, standard, st1 or sc1 and
 *   `Throughput` beside gp2, io1 or standard (each measured; AWS documents
 *   `Throughput` as gp3-only) ("The parameter iops is not supported
 *   for gp2 volumes", go-to-k/cdkd#7237), so a gp2 resize and a type change
 *   failed. Those patches remove undeclared performance settings. AWS
 *   keeps or recomputes them, as after CloudFormation's update. A tag-only
 *   update instead leaves both untouched (#8380). `drift --revert`'s desired bag always holds both
 *   (they are in the read-back baseline), so there they are removed by the
 *   type the revert restores (an out-of-band gp2 -> gp3 change reverted).
 * - `AWS::Glue::DataCatalogEncryptionSettings`: the read model keeps
 *   `EncryptionAtRest.SseAwsKmsKeyId` beside `SSE-KMS`, and
 *   `ConnectionPasswordEncryption.KmsKeyId` beside
 *   `ReturnConnectionPasswordEncrypted: true`. `PutDataCatalogEncryptionSettings`
 *   refuses the first beside `DISABLED` ("EncryptionMode is NONE but KmsKeyId
 *   is specified") and the second beside `false` (an `InvalidInputException`
 *   with no message; both measured, go-to-k/cdkd#7241). `drift --revert` of an
 *   out-of-band SSE-KMS (or password encryption) replaces the whole
 *   `DataCatalogEncryptionSettings` with the read-back snapshot, the key
 *   included, beside the `DISABLED` (`false`) it restores, so it failed; with
 *   the key pruned it succeeds. A deploy replaces the property with the
 *   template's, which omits the key. `CatalogEncryptionServiceRole` beside
 *   `DISABLED` is not measured: a service role needs a customer-managed key.
 * - `AWS::AutoScaling::ScheduledAction` (CDK `scaleOnSchedule`): an action
 *   created without an end time reads back `EndTime: "null"` (a STRING), and
 *   the handler refuses every update carrying it ("Text 'null' could not be
 *   parsed at index 0", go-to-k/cdkd#7212). Its `StartTime`, when the
 *   template omits it, is what AWS computed from `Recurrence` (the next run;
 *   AWS advances it after each run), so re-sending it pins a changed
 *   recurrence to the OLD schedule's next run, or is refused once past
 *   ("Given start time is in the past"). CloudFormation's update omits both,
 *   and AWS computes the new `StartTime` (measured).
 * - `AWS::CloudFront::ResponseHeadersPolicy`: a policy declaring only some
 *   security headers reads back an empty object for each of the others, which
 *   Cloud Control's model validation refuses ("required key [Override] not
 *   found", go-to-k/cdkd#7212). A deploy's patch replaces the config with the
 *   template's, which has none; `cdkd drift --revert`'s replace carries the
 *   read-back placeholders, so they are pruned from inside that op too.
 * - `AWS::VpcLattice::ServiceNetworkVpcAssociation`: AWS fills `DnsOptions`
 *   from `PrivateDnsEnabled` (`true` reads back `PrivateDnsPreference:
 *   "VERIFIED_DOMAINS_ONLY"` with `PrivateDnsSpecifiedDomains: ["*"]`,
 *   `false` reads back `{}`). `UpdateServiceNetworkVpcAssociation` refuses
 *   any domains beside `VERIFIED_DOMAINS_ONLY` or `ALL_DOMAINS`
 *   ("privateDnsSpecifiedDomains cannot be specified if privateDnsPreference
 *   is VERIFIED_DOMAINS_ONLY/ALL_DOMAINS") and any `DnsOptions` member beside
 *   `PrivateDnsEnabled: false`, so every update of a private-DNS association
 *   but a tag change failed (a `SecurityGroupIds` change or removal, turning
 *   private DNS off), go-to-k/cdkd#8055. With `DnsOptions` removed, or only
 *   its domains, each succeeds and AWS keeps what it holds (all measured;
 *   domains are accepted beside `SPECIFIED_DOMAINS_ONLY` and
 *   `VERIFIED_DOMAINS_AND_SPECIFIED_DOMAINS`).
 *
 * - `AWS::Cassandra::Table`: AWS fills `WarmThroughput` from `BillingMode`
 *   (a provisioned 5/5 table reads back `{ ReadUnitsPerSecond: 5,
 *   WriteUnitsPerSecond: 5 }`, an on-demand one `{ 12000, 4000 }`). Removing
 *   `BillingMode` (provisioned -> on-demand) re-sent the provisioned values,
 *   which Keyspaces refuses ("WarmThroughput ReadUnitsPerSecond cannot be less
 *   than on-demand default (12000)"), measured twice; CloudFormation's update
 *   completes (on-demand), go-to-k/cdkd#8078. An undeclared one is removed, and
 *   AWS recomputes it.
 * - `AWS::Batch::JobDefinition`: a job definition declaring
 *   `PlatformCapabilities: [FARGATE]` and no `FargatePlatformConfiguration`
 *   reads back `ContainerProperties.FargatePlatformConfiguration:
 *   { PlatformVersion: "LATEST" }`. Removing `PlatformCapabilities` (FARGATE
 *   -> EC2) re-sent it, and Batch refused the new revision
 *   ("fargatePlatformConfiguration not applicable for EC2"); CloudFormation's
 *   update registers an EC2 revision, go-to-k/cdkd#8165. An undeclared one is
 *   removed: the same removal beside a FARGATE revision reads back `LATEST`
 *   again (all measured). An `EcsProperties` job definition reads back
 *   `TaskProperties[0].PlatformVersion: "LATEST"` the same way, refused as
 *   "platformVersion not applicable for EC2" (measured).
 * - `AWS::Cognito::UserPool`: every pool reads back `AcrConfiguration` with
 *   each level at its default (`urn:cognito:loa:<n>`) although no template
 *   declared it, and `UpdateUserPool` reads a re-sent level as step-up
 *   authentication, which a `LITE` pool refuses ("The following features need
 *   to be disabled for the LITE pricing tier configured: Step-Up
 *   Authentication"), so every update of a `LITE` pool, and a move to `LITE`,
 *   failed (go-to-k/cdkd#8645). With it removed each succeeds and AWS still
 *   reports the default levels, on `ESSENTIALS` too (all measured). The SDK
 *   provider drops default levels by the same rule (`cognito-acr-levels.ts`).
 *
 * - `AWS::RDS::DBCluster`: a member of a global cluster reads back
 *   `EnableGlobalWriteForwarding` (`GlobalWriteForwardingRequested`) although
 *   the template never declared it, and the handler's `ModifyDBCluster` sends
 *   the desired model's value on every update, unlike CloudFormation's, whose
 *   desired model is the template. Removing `GlobalClusterIdentifier`
 *   detached the cluster, then the re-sent flag was refused ("Can't specify
 *   EnableGlobalWriteForwarding for a DB cluster that isn't a secondary
 *   cluster in an Aurora global database", measured twice, go-to-k/cdkd#8719),
 *   where CloudFormation's update completes. An undeclared one is removed, so
 *   the handler sends none, as under CloudFormation.
 *
 * A path joins by measurement, never by reading its schema, with the exact
 * value seen refused: a different value is something the user or AWS chose,
 * and it is sent as before. `CC_READ_BACK_EMPTY_KEYS`
 * (`cc-read-back-empty-keys.ts`) is the sibling table for an EMPTY top-level
 * read-back.
 */
export const CC_READ_BACK_DEFAULT_PATHS: Readonly<Record<string, readonly CcReadBackDefault[]>> = {
  // #8335: even an empty SuspendedProcesses is treated as setting it.
  'AWS::AutoScaling::AutoScalingGroup': [
    { path: ['SuspendedProcesses'], value: [], undeclaredOnly: true },
  ],
  'AWS::AutoScaling::ScheduledAction': [
    { path: ['EndTime'], value: 'null' },
    { path: ['StartTime'], anyValueWhenUndeclared: true },
  ],
  // #8337: CloudFront echoes vip even on its default certificate, then
  // refuses that method without an ACM or IAM certificate on update.
  // A Tags-only patch also fails without this removal (measured).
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
  'AWS::Connect::User': [{ path: ['VoiceEnhancementConfigs'], value: [{ Channel: 'VOICE' }] }],
  // #8334: a read-back-only enum. Even changing just the table's write
  // limit validates every replica. Preserve the rest of each replica.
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
  'AWS::RDS::DBCluster': [{ path: ['EnableGlobalWriteForwarding'], anyValueWhenUndeclared: true }],
  // #8219: an AMI distribution without tags reads as AmiTags: {}.
  // UpdateDistributionConfiguration rejects that map even on a change
  // to an unrelated property. Restoring the list also resends three
  // empty arrays, each independently refused by the same API.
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
  // #8333: UpdateDeliveryConfiguration refuses either S3 default on a
  // log-group delivery. The destination type is read-only and not in the template.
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
    // #8710: beside an enabled ServerlessVectorAcceleration the whole-block
    // value above never matches, so the disabled S3 vectors engine goes alone.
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

/** Whether `resourceType` has paths in {@link CC_READ_BACK_DEFAULT_PATHS}. */
export function hasCcReadBackDefaultPaths(resourceType: string): boolean {
  return Object.prototype.hasOwnProperty.call(CC_READ_BACK_DEFAULT_PATHS, resourceType);
}

const ABSENT = Symbol('absent');

/** The value at a CONCRETE path (array elements by index), or `ABSENT`. */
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

/**
 * `path` with each `*` replaced by every index the array at that point of
 * `model` holds; a path without `*` is returned alone. A `*` where `model`
 * holds no array yields nothing below it.
 */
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

/**
 * Extend a Cloud Control update patch with `remove` for each listed path of
 * the type when ALL hold:
 *
 * - no op of the patch is on the path, an ancestor or a descendant: the
 *   generator's op already decides what is sent there, and a `remove` under a
 *   replaced or removed ancestor would fail the whole patch (RFC 6902);
 * - no earlier entry of the type removes the path or an ancestor, for the
 *   same reason;
 * - the patch would send the configuration matching `onlyWhen`, if any.
 *   An `undeclaredOnly` path must also be absent from the template.
 * - `liveModel` (the Cloud Control read model the patch is applied to) holds
 *   exactly the listed value there (any value, for an `anyValueWhenUndeclared`
 *   path);
 * - `desired` lacks the path or holds that same value (lacks it, for an
 *   `anyValueWhenUndeclared` path). A deploy's desired bag is the template,
 *   which omits it; `cdkd drift --revert`'s is the AWS snapshot, which carries
 *   the read-back value. Either way the request then omits it, as a
 *   CloudFormation update does, and AWS keeps what it holds.
 *
 * Where an `add` / `replace` op on an ANCESTOR carries the listed value at the
 * path (`drift --revert` replacing a whole config with its read-back snapshot,
 * go-to-k/cdkd#7212), the path is pruned from a copy of the op's value instead
 * when the live model holds that value too, or whatever it holds for a
 * `pruneWhateverLive` entry (a header enabled out of band must still be
 * reverted).
 *
 * With `desiredFromAwsReadback` (`cdkd drift --revert`), a
 * `revertRefusedUnless` entry whose desired sibling value is outside its
 * supporting set drops every op on the path and removes the live value, or,
 * under an ancestor `add` / `replace` op, is pruned from that op's value.
 *
 * Every other type, an empty patch, or nothing to change returns the same
 * array.
 */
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
  // #8380: removing a computed performance value turns a tag update into
  // ModifyVolume with no actual modification. Even gp2 accepts the untouched
  // Iops here. Only changes that survive write-only replay count: the
  // generator can both re-add unchanged inputs and drop no-op removals.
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
    const condition = listed.onlyWhen;
    if (condition) {
      requestModel ??= appliedModel(liveModel, patch);
      if (!isDeepStrictEqual(valueAt(requestModel, condition.path), condition.value)) continue;
      const parent = valueAt(requestModel, condition.path.slice(0, -1));
      if (condition.absentSiblings?.some((key) => valueAt(parent, [key]) !== ABSENT)) continue;
    }
    if (listed.undeclaredOnly) {
      const key = listed.path[0]!;
      // Reverts know only top-level declarations. A declared DistributionConfig
      // says nothing about a nested certificate method. For top-level settings,
      // preserve even an old accepted value indistinguishable from a declaration.
      const supplied = desiredFromAwsReadback
        ? listed.path.length === 1 &&
          (declared?.declaredEmptyProperties?.has(key) || declared?.declaredSetProperties?.has(key))
        : valueAt(desired, listed.path) !== ABSENT;
      if (supplied) continue;
    }
    // A whole-list write can reorder, add or drop elements. Expand its
    // placeholders against the request, never the previous list's indices.
    const arrayPlaceholder = listed.pruneWhateverLive && listed.path.includes('*');
    const model =
      arrayPlaceholder && desiredFromAwsReadback
        ? (requestModel ??= appliedModel(liveModel, patch) ?? liveModel)
        : liveModel;
    for (const path of concretePaths(listed.path, model)) {
      const entry: CcReadBackDefault = { ...listed, path };
      const pointer = `/${path.map(escapeJsonPointer).join('/')}`;
      // An earlier entry already removes this path or an ancestor of it (an
      // undeclared `DnsOptions` and its domains, go-to-k/cdkd#8055): a second
      // `remove` under it would fail the whole patch (RFC 6902).
      if (extra.some((op) => op.path === pointer || pointer.startsWith(`${op.path}/`))) continue;
      const ancestor = out.findIndex((op) => pointer.startsWith(`${op.path}/`));
      if (ancestor === -1 && desiredFromAwsReadback && refusedBeside(entry, desired)) {
        const kept = out.filter((op) => op.path !== pointer && !op.path.startsWith(`${pointer}/`));
        if (kept.length !== out.length) out = kept;
        if (valueAt(liveModel, path) !== ABSENT) extra.push({ op: 'remove', path: pointer });
        continue;
      }
      if (ancestor !== -1) {
        // A template replacing a list supplies its own members. Only a
        // read-back replacement can carry AWS's injected placeholders.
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
      if (out.some((op) => op.path === pointer || op.path.startsWith(`${pointer}/`))) continue;
      const live = valueAt(liveModel, path);
      if (live === ABSENT) continue;
      if (!entry.anyValueWhenUndeclared && !isDeepStrictEqual(live, entry.value)) continue;
      // For an unchanged list, an always-invalid placeholder in the live
      // model must go even if the template lists its elements in a different
      // order. The value at the same index may belong to another region.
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

/** Whether `entry.revertRefusedUnless` refuses its path beside `desired`'s sibling value. */
function refusedBeside(entry: CcReadBackDefault, desired: Record<string, unknown>): boolean {
  const rule = entry.revertRefusedUnless;
  if (rule === undefined) return false;
  const sibling = valueAt(desired, rule.path);
  const value = sibling === ABSENT ? rule.absent : sibling;
  return !rule.supporting.some((s) => isDeepStrictEqual(s, value));
}

/** A JSON pointer's unescaped segments (RFC 6901). */
function pointerSegments(pointer: string): string[] {
  return pointer
    .slice(1)
    .split('/')
    .map((seg) => seg.replace(/~1/g, '/').replace(/~0/g, '~'));
}

/** A copy of `value` without the member at `path` (which `valueAt` found). */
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

/** RFC 6901, as `json-patch-generator.ts` spells the paths it emits. */
function escapeJsonPointer(key: string): string {
  return key.replace(/~/g, '~0').replace(/\//g, '~1');
}

// Restoring a dropped declaration (including on rollback) re-adds the
// standby that AWS kept. The read model supplies both zone identifiers.
// Compare every other member exactly, including an explicit detach flag.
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
