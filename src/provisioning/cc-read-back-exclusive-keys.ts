import type { UpdateContext } from '../types/resource/contexts.js';
import type { JsonPatchOp } from './json-patch-generator.js';

/** One measured pair: the read-back key, and the write-only keys AWS refuses beside it. */
export interface CcReadBackExclusiveKey {
  /** The top-level key the Cloud Control read model always spells the value as. */
  readonly readBack: string;
  /** Write-only top-level keys the handler refuses together with `readBack`. */
  readonly writtenAs: readonly string[];
}

/**
 * Per type: a top-level key the Cloud Control read model holds IN PLACE of a
 * write-only key the template declares, which the handler refuses beside it
 * (go-to-k/cdkd#6818, go-to-k/cdkd#6819).
 *
 * Cloud Control applies an update patch on top of the model its read handler
 * returns. That model never holds the write-only key, only the read-back
 * spelling of the same setting, so a patch that writes the write-only key
 * sends both, and the update fails, where CloudFormation hands the handler the
 * template's model:
 *
 * - `AWS::StepFunctions::StateMachineAlias`: the model holds
 *   `RoutingConfiguration`; a patch writing `DeploymentPreference` (the normal
 *   way to shift the alias to a new version) fails with "Specify exactly one of
 *   'RoutingConfiguration' or 'DeploymentPreference', not both.".
 * - `AWS::Bedrock::Flow`: the model holds `Definition`; a patch writing
 *   `DefinitionString` (or `DefinitionS3Location`) fails with "you can only
 *   specify one of Definition, DefinitionString or DefinitionS3Location".
 * - `AWS::Events::EventBusPolicy` (go-to-k/cdkd#8046): the model holds
 *   `Statement`; the write-only `Action` / `Principal` / `Condition` re-added
 *   on every update of that form fail with "A Statement parameter can't be
 *   combined with Action, Principal, and Condition parameters".
 * - `AWS::AppSync::FunctionConfiguration` (go-to-k/cdkd#8046): the model
 *   holds the inline `Code` / mapping templates; the write-only `*S3Location`
 *   spelling (CDK's `Code.fromAsset`) fails with "Cannot set both the Code
 *   and the CodeS3Location." (and the same for each mapping template).
 *   `AWS::AppSync::Resolver` refuses each of the same three pairs the same
 *   way (go-to-k/cdkd#8644 class sweep).
 * - `AWS::KinesisFirehose::DeliveryStream` (go-to-k/cdkd#8644): the model
 *   holds an S3 destination as `ExtendedS3DestinationConfiguration`; the
 *   legacy write-only `S3DestinationConfiguration`, re-added on every update,
 *   fails with "Exactly one of s3DestinationUpdate or
 *   extendedS3DestinationUpdate must be specified.". An Elasticsearch or
 *   OpenSearch Service destination reads back under no key at all, and a tag
 *   update re-adding it succeeds (both measured), so neither has a row.
 *
 * - `AWS::DocDB::DBCluster` (go-to-k/cdkd#8759): the model holds the managed
 *   secret's `MasterUserSecretKmsKeyId`; the write-only
 *   `RotateMasterUserPassword`, re-sent on every update, fails with "A
 *   ManageMasterUserPassword value is required when MasterUserSecretKmsKeyId
 *   is specified." (with `ManageMasterUserPassword: true` re-sent too). With
 *   the removal the update rotated the secret, as CloudFormation's own
 *   tags-only update did, and the key stayed.
 *
 * The same patch plus `remove /<readBack>` was measured to succeed for each,
 * with AWS then reporting the new value. A type joins by measurement, never by
 * reading its schema.
 */
export const CC_READ_BACK_EXCLUSIVE_KEYS: Readonly<
  Record<string, readonly CcReadBackExclusiveKey[]>
> = {
  'AWS::AppSync::FunctionConfiguration': [
    { readBack: 'Code', writtenAs: ['CodeS3Location'] },
    { readBack: 'RequestMappingTemplate', writtenAs: ['RequestMappingTemplateS3Location'] },
    { readBack: 'ResponseMappingTemplate', writtenAs: ['ResponseMappingTemplateS3Location'] },
  ],
  'AWS::AppSync::Resolver': [
    { readBack: 'Code', writtenAs: ['CodeS3Location'] },
    { readBack: 'RequestMappingTemplate', writtenAs: ['RequestMappingTemplateS3Location'] },
    { readBack: 'ResponseMappingTemplate', writtenAs: ['ResponseMappingTemplateS3Location'] },
  ],
  'AWS::Bedrock::Flow': [
    { readBack: 'Definition', writtenAs: ['DefinitionString', 'DefinitionS3Location'] },
  ],
  'AWS::DocDB::DBCluster': [
    { readBack: 'MasterUserSecretKmsKeyId', writtenAs: ['RotateMasterUserPassword'] },
  ],
  'AWS::Events::EventBusPolicy': [
    { readBack: 'Statement', writtenAs: ['Action', 'Principal', 'Condition'] },
  ],
  'AWS::KinesisFirehose::DeliveryStream': [
    { readBack: 'ExtendedS3DestinationConfiguration', writtenAs: ['S3DestinationConfiguration'] },
  ],
  'AWS::StepFunctions::StateMachineAlias': [
    { readBack: 'RoutingConfiguration', writtenAs: ['DeploymentPreference'] },
  ],
};

/** Whether `resourceType` has pairs in {@link CC_READ_BACK_EXCLUSIVE_KEYS}. */
export function hasCcReadBackExclusiveKeys(resourceType: string): boolean {
  return Object.prototype.hasOwnProperty.call(CC_READ_BACK_EXCLUSIVE_KEYS, resourceType);
}

/**
 * Extend a Cloud Control update patch with `remove /<readBack>` for each
 * listed pair of the type when ALL hold:
 *
 * - the patch has an op of ANY kind (`add`, `replace`, `remove`) on one of
 *   the pair's `writtenAs` keys or a path under it (go-to-k/cdkd#8046): Cloud
 *   Control applies every op to the read model, so the read-back spelling
 *   rides along whatever the op does to the written one;
 * - the template does not declare `readBack`: a template declaring both is
 *   refused by AWS either way. On a deploy that is `desired`, and the patch
 *   must also have no op on or under `/<readBack>`. On `cdkd drift --revert`
 *   (`context.desiredFromAwsReadback`) `desired` is the read-back baseline,
 *   which always holds `readBack`, with the template's write-only keys grafted
 *   back, so "declared" is the template's top-level declarations
 *   (`declaredSetProperties` / `declaredEmptyProperties`), as
 *   `withCcReadBackDefaultRemovals` decides it (go-to-k/cdkd#8659). When that
 *   revert patch ALSO has an op on `/<readBack>` (the setting itself drifted),
 *   the baseline's whole read-back copy is what restores it, members the
 *   template leaves out included (a Firehose update merges into the live
 *   destination), so the grafted `writtenAs` ops are dropped instead and no
 *   `remove` is added;
 * - the live model (the Cloud Control read model the patch is applied to) HAS
 *   the key: a `remove` on a path the model lacks fails the whole patch
 *   (RFC 6902).
 *
 * `readLiveModel` is called only when a `remove` may be added, so an update
 * that writes no listed key pays no `GetResource`. An unreadable model
 * (`undefined`) leaves the patch as the generator wrote it; the CC update
 * passes a `readLiveModel` that refuses the update instead when the read
 * FAILED (`update-live-read.ts`, go-to-k/cdkd#8073), so `undefined` reaches
 * here only for a resource AWS no longer has.
 *
 * Every other type, or nothing to remove, returns the same array.
 */
export async function withCcReadBackExclusiveKeyRemovals(
  resourceType: string,
  patch: JsonPatchOp[],
  desired: Record<string, unknown>,
  readLiveModel: () => Promise<Record<string, unknown> | undefined>,
  context?: Pick<
    UpdateContext,
    'desiredFromAwsReadback' | 'declaredEmptyProperties' | 'declaredSetProperties'
  >
): Promise<JsonPatchOp[]> {
  const pairs = hasCcReadBackExclusiveKeys(resourceType)
    ? CC_READ_BACK_EXCLUSIVE_KEYS[resourceType]!
    : [];
  const revert = context?.desiredFromAwsReadback === true;
  const declared = (key: string): boolean =>
    revert
      ? context?.declaredSetProperties?.has(key) === true ||
        context?.declaredEmptyProperties?.has(key) === true
      : Object.prototype.hasOwnProperty.call(desired, key);
  const candidates = pairs.filter(
    ({ readBack, writtenAs }) =>
      patch.some((op) => writtenAs.some((key) => touchesTopLevelKey(op.path, key))) &&
      (revert || !patch.some((op) => touchesTopLevelKey(op.path, readBack))) &&
      !declared(readBack)
  );
  if (candidates.length === 0) return patch;
  // Revert only: a read-back op that WRITES restores the setting, so the
  // grafted keys go; any other read-back op gives way to the removal below.
  const restoring = candidates.filter(({ readBack }) =>
    patch.some((op) => op.op !== 'remove' && touchesTopLevelKey(op.path, readBack))
  );
  const removing = candidates.filter((pair) => !restoring.includes(pair));
  const kept = patch.filter(
    (op) =>
      !restoring.some(({ writtenAs }) =>
        writtenAs.some((key) => touchesTopLevelKey(op.path, key))
      ) && !removing.some(({ readBack }) => touchesTopLevelKey(op.path, readBack))
  );
  if (removing.length === 0) return kept.length === patch.length ? patch : kept;
  const liveModel = await readLiveModel();
  if (liveModel === undefined) return kept.length === patch.length ? patch : kept;
  const extra: JsonPatchOp[] = removing
    .filter(({ readBack }) => Object.prototype.hasOwnProperty.call(liveModel, readBack))
    .map(({ readBack }) => ({ op: 'remove', path: `/${escapeJsonPointer(readBack)}` }));
  return extra.length === 0 && kept.length === patch.length ? patch : [...kept, ...extra];
}

/** Whether a patch `path` is the top-level `key` or a path under it. */
function touchesTopLevelKey(path: string, key: string): boolean {
  const pointer = `/${escapeJsonPointer(key)}`;
  return path === pointer || path.startsWith(`${pointer}/`);
}

/** RFC 6901, as `json-patch-generator.ts` spells the paths it emits. */
function escapeJsonPointer(key: string): string {
  return key.replace(/~/g, '~0').replace(/\//g, '~1');
}
