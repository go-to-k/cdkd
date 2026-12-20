import { isDeepStrictEqual } from 'node:util';
import { ReplacementRulesRegistry } from '../../../analyzer/replacement-rules.js';
import { createOnlyLookupFellBack } from '../../../provisioning/create-only-properties.js';
import { refusedPatchTouchedKeys } from '../../../provisioning/cloud-control/failed-update-marks.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../provisioning/write-only-snapshot.generated.js';
import { isInterruptedWaitError } from '../../../provisioning/interrupt-watch.js';
import { usesOnlineResharding } from '../../../analyzer/diff-calculator/elasticache-online-resharding.js';
import { isStatefulRecreateTargetForReplace } from '../../../provisioning/stateful-types.js';
import { isWaitAbandonedError } from '../../../provisioning/wait-abandoned.js';
import type { ResourceState } from '../../../types/state.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { asIsMessage, displaySafe, safeMsg } from '../../../utils/display-safe.js';
import { pasteableCommand } from '../../../utils/pasteable-command.js';
import type { DeployEngine } from '../../deploy-engine.js';
import { markRedactedCause } from '../../retryable-errors.js';
import { MAX_CAUSE_CHAIN_DEPTH } from '../../retryable-errors/marks.js';
import {
  maskSecretsInText,
  unionOfSecretBags,
  type RecordedSecretValues,
} from '../../secret-redaction.js';
import { printingSecretsFor } from '../masking.js';

/** The Cloud Control handler code for "this patch cannot be applied in place". */
export const CC_NOT_UPDATABLE_CODE = 'NotUpdatable';
const CC_NOT_UPDATABLE_EXCEPTION = 'NotUpdatableException';

/** Where a missing replacement rule is reported. */
const NEW_ISSUE_URL = 'https://github.com/go-to-k/cdkd/issues/new';

/**
 * go-to-k/cdkd#7079: was this failed update of `logicalId` Cloud Control's
 * `NotUpdatable` answer — the synchronous `NotUpdatableException`, or the
 * asynchronous handler code on an UPDATE? Read structurally, never from AWS's
 * prose, and anchored on `logicalId` as `isUpdateUnsupportedError` is: a
 * nested stack's child rejection is the child's, not this resource's.
 */
export function isNotUpdatableError(error: unknown, logicalId: string): boolean {
  let current: unknown = error;
  for (
    let depth = 0;
    current !== null && current !== undefined && depth < MAX_CAUSE_CHAIN_DEPTH;
    depth++
  ) {
    const link = current as {
      name?: unknown;
      ccErrorCode?: unknown;
      ccOperation?: unknown;
      logicalId?: unknown;
      cause?: unknown;
    };
    if (typeof link.logicalId === 'string' && link.logicalId !== logicalId) return false;
    if (link.name === CC_NOT_UPDATABLE_EXCEPTION) return true;
    if (link.ccErrorCode === CC_NOT_UPDATABLE_CODE && link.ccOperation === 'UPDATE') return true;
    current = link.cause;
  }
  return false;
}

/**
 * The prefilled new-issue link for a missing replacement rule. It carries ONLY
 * the resource type, the property paths and the error code: never a value, a
 * physical id, an account, a region or a stack name. `undefined` for a type
 * outside AWS's own namespaces (`AWS::`, `Alexa::`): a private or third-party
 * registry type names someone's own resource, which never reaches a public
 * issue, and no cdkd rule could be added for it.
 */
export function replacementRuleIssueUrl(
  resourceType: string,
  properties: readonly string[]
): string | undefined {
  if (!/^(AWS|Alexa)::/.test(resourceType)) return undefined;
  const shown = properties.length > 0 ? properties.join(', ') : '(unknown)';
  const params = new URLSearchParams({
    title: `Replacement rule: ${resourceType} ${shown}`,
    body:
      `Cloud Control refused an in-place update that CloudFormation applies by replacement.\n\n` +
      `Resource type: ${resourceType}\nProperty: ${shown}\nError code: ${CC_NOT_UPDATABLE_CODE}\n`,
  });
  return `${NEW_ISSUE_URL}?${params.toString()}`;
}

/** The prefilled new-issue link for an in-place change Cloud Control refused; as {@link replacementRuleIssueUrl}. */
export function inPlaceRefusalIssueUrl(
  resourceType: string,
  properties: readonly string[]
): string | undefined {
  if (!/^(AWS|Alexa)::/.test(resourceType)) return undefined;
  const shown = properties.join(', ');
  const params = new URLSearchParams({
    title: `Cloud Control refuses an in-place update: ${resourceType} ${shown}`,
    body:
      `Cloud Control refused an update that cdkd's replacement rule keeps in place.\n\n` +
      `Resource type: ${resourceType}\nProperty: ${shown}\nError code: ${CC_NOT_UPDATABLE_CODE}\n`,
  });
  return `${NEW_ISSUE_URL}?${params.toString()}`;
}

/** The prefilled new-issue link for a refusal beside re-sent unchanged keys; as {@link replacementRuleIssueUrl}. */
function resentRefusalIssueUrl(
  resourceType: string,
  changed: readonly string[],
  resent: readonly string[]
): string | undefined {
  if (!/^(AWS|Alexa)::/.test(resourceType)) return undefined;
  const params = new URLSearchParams({
    title: `Cloud Control refuses an update re-sending unchanged keys: ${resourceType}`,
    body:
      `Cloud Control refused an update whose patch re-sent unchanged keys.\n\n` +
      `Resource type: ${resourceType}\nChanged: ${changed.join(', ') || '(none)'}\n` +
      `Re-sent unchanged: ${resent.join(', ')}\nError code: ${CC_NOT_UPDATABLE_CODE}\n`,
  });
  return `${NEW_ISSUE_URL}?${params.toString()}`;
}

/**
 * The keys a refused update's patch touched: those a `NotUpdatable` refusal
 * carries (go-to-k/cdkd#8750: it marks nothing unsettled), else `marked`, the
 * run's unsettled marks for the resource.
 */
export function refusedKeysOr(
  error: unknown,
  marked: ReadonlySet<string> | undefined
): ReadonlySet<string> | undefined {
  return refusedPatchTouchedKeys(error) ?? marked;
}

let rules: ReplacementRulesRegistry | undefined;

/** Every changed property differs and has a conditional rule that judged the change in place. */
function inPlaceByRule(
  input: {
    resourceType: string;
    record: ResourceState;
    desiredProperties?: Record<string, unknown> | undefined;
  },
  properties: readonly string[]
): boolean {
  if (properties.length === 0 || input.desiredProperties === undefined) return false;
  rules ??= new ReplacementRulesRegistry();
  const siblings = {
    oldProperties: input.record.properties,
    newProperties: input.desiredProperties,
  };
  // Both sides read and differing: a verdict over absent values judges nothing.
  return properties.every(
    (p) =>
      !isDeepStrictEqual(input.record.properties[p], input.desiredProperties![p]) &&
      rules!.conditionalReplacementVerdict(
        input.resourceType,
        p,
        input.record.properties[p],
        input.desiredProperties![p],
        siblings
      ) === false
  );
}

/**
 * What to do after a `NotUpdatable` refusal: the property, that CloudFormation
 * replaces the resource, the exact `--replace-resource` command, and the link
 * to report the missing rule. A nested child's resource is out of the flag's
 * reach (it names a top-level stack's resources), so no command is offered.
 */
/** An explicit `false` / `"false"`. */
function isExplicitFalse(value: unknown): boolean {
  return value === false || value === 'false';
}

export function notUpdatableRemedy(input: {
  logicalId: string;
  resourceType: string;
  stackName: string;
  /** The top-level keys this update changed, template to template. */
  changedProperties: ReadonlySet<string>;
  record: ResourceState;
  /** The properties this update sent: the template being deployed. */
  desiredProperties?: Record<string, unknown> | undefined;
  /** The template's `UpdatePolicy` for this resource. */
  updatePolicy?: unknown;
  /** The top-level keys the refused patch touched (`markTouchedKeysOnFailure`), when known. */
  touchedKeys?: ReadonlySet<string> | undefined;
  /** The keys the provider was told changed (`changedProperties` plus re-attached / forced ones). */
  providerChanged?: ReadonlySet<string> | undefined;
  /** The template's `UpdateReplacePolicy`: `Retain` keeps the old resource and its data. */
  updateReplacePolicy: string | undefined;
  nestedChild: boolean;
}): string {
  const properties = [...input.changedProperties].sort();
  const changes = properties.length > 0 ? `, which changes ${properties.join(', ')}` : '';
  // The command never carries `--force-stateful-recreation`: the data loss is
  // stated, and the deploy's own refusal asks for that confirmation.
  const stateful =
    input.updateReplacePolicy !== 'Retain' &&
    isStatefulRecreateTargetForReplace(
      input.record.resourceType,
      input.record.properties,
      input.record.observedProperties
    ) !== null;
  const how = input.nestedChild
    ? " --replace-resource names a top-level stack's resources only, so it cannot replace a resource of a nested stack."
    : ` To replace it in this deploy, as CloudFormation does: ${
        pasteableCommand('cdkd deploy', [
          { value: input.stackName, hole: 'stack' },
          { flag: '--replace-resource', value: input.logicalId, hole: 'logicalId' },
        ]).command
      }.` +
      (stateful
        ? safeMsg` ${input.logicalId} is stateful: replacing it deletes its data, which the deploy asks you to confirm with --force-stateful-recreation.`
        : '');
  // go-to-k/cdkd#7098: under `ReplaceComputeEnvironment: false` in the
  // template being deployed, CloudFormation does not replace a Batch compute
  // environment either; it fails the same way.
  if (
    input.resourceType === 'AWS::Batch::ComputeEnvironment' &&
    isExplicitFalse(input.desiredProperties?.['ReplaceComputeEnvironment'])
  ) {
    return (
      safeMsg`\n${input.logicalId} (${input.resourceType}): Batch refused this update in place (${CC_NOT_UPDATABLE_CODE})${changes}. ReplaceComputeEnvironment is false, so neither cdkd nor CloudFormation replaces the environment.` +
      ` Set ReplaceComputeEnvironment to true (or remove it) to have the change replace it, which deletes the old environment once its job queues move.` +
      how.replace(
        ' To replace it in this deploy, as CloudFormation does: ',
        ' Or replace it in this deploy only: '
      )
    );
  }
  // go-to-k/cdkd#7100: under `UseOnlineResharding` the diff keeps a shard
  // change in place, which CloudFormation applies online (NumNodeGroups) or
  // fails (a NodeGroupConfiguration replica-count change), never replacing.
  if (
    input.resourceType === 'AWS::ElastiCache::ReplicationGroup' &&
    usesOnlineResharding(input.updatePolicy) &&
    properties.some((p) => p === 'NumNodeGroups' || p === 'NodeGroupConfiguration')
  ) {
    const reshards = properties.includes('NumNodeGroups');
    return (
      safeMsg`\n${input.logicalId} (${input.resourceType}): Cloud Control refused this update in place (${CC_NOT_UPDATABLE_CODE})${changes}.` +
      (reshards
        ? ' Under UpdatePolicy UseOnlineResharding, CloudFormation reshards the group online and keeps its data;'
        : ' Under UpdatePolicy UseOnlineResharding, CloudFormation fails a NodeGroupConfiguration replica-count change too;') +
      ' cdkd has no online-resharding path, and never replaces the group here.' +
      ' Reshard it with `aws elasticache modify-replication-group-shard-configuration`' +
      ' (or `increase-replica-count` / `decrease-replica-count`), then deploy the matching template.'
    );
  }
  // go-to-k/cdkd#8484: cdkd's own conditional rule keeps every changed
  // property in place (some rules deliberately differ from CloudFormation),
  // so "CloudFormation replaces" and "no replacement rule" would both be false.
  if (inPlaceByRule(input, properties)) {
    const url = inPlaceRefusalIssueUrl(input.resourceType, properties);
    return (
      safeMsg`\n${input.logicalId} (${input.resourceType}): Cloud Control refused this update in place (${CC_NOT_UPDATABLE_CODE})${changes}, which cdkd's replacement rule for it applies in place rather than replacing the resource, so cdkd did not replace it.` +
      how.replace(
        ' To replace it in this deploy, as CloudFormation does: ',
        ' To replace it in this deploy instead: '
      ) +
      (url === undefined
        ? ''
        : `\nReport it so cdkd sends the change in a shape Cloud Control applies: ${url}`)
    );
  }
  // go-to-k/cdkd#8739: the patch also re-sent keys the template left unchanged
  // (write-only ones Cloud Control never reads back), and a handler may refuse
  // one of those rather than the change: an ElastiCache replication group's
  // unchanged `NumNodeGroups` failed every update so, where CloudFormation
  // applied the change in place. Saying CloudFormation replaces would be a guess.
  // Only the type's top-level write-only keys (#809's re-adds), never one the
  // provider was told changed: other ops a patch gains (an alias, a read-back
  // key) are not re-sent values.
  const writeOnly = new Set(
    (WRITE_ONLY_PATHS_SNAPSHOT.get(input.resourceType) ?? []).map((p) => p[0])
  );
  const resent = [...(input.touchedKeys ?? [])]
    .filter(
      (k) =>
        writeOnly.has(k) &&
        !input.changedProperties.has(k) &&
        input.providerChanged?.has(k) !== true
    )
    .sort();
  // go-to-k/cdkd#8007: when this type's create-only lookup failed, the diff
  // classified the change from the bundled snapshot, so the cause is the
  // failed lookup, not a missing rule; a run whose lookup succeeds previews
  // the replacement.
  const lookupFailed = createOnlyLookupFellBack(input.resourceType);
  const lookupHint = safeMsg`\ncdkd could not read the ${input.resourceType} schema earlier in this run (cloudformation:DescribeType failed; see the warning above), so it may have classified this change from its bundled schema snapshot, which can lag AWS. Re-run once DescribeType succeeds to preview the replacement.`;
  if (resent.length > 0) {
    const url = resentRefusalIssueUrl(input.resourceType, properties, resent);
    return (
      safeMsg`\n${input.logicalId} (${input.resourceType}): Cloud Control refused this update in place (${CC_NOT_UPDATABLE_CODE})${changes}. The patch also re-sent ${resent.join(', ')} unchanged, which the handler may have refused instead; CloudFormation may apply this change in place.` +
      how.replace(
        ' To replace it in this deploy, as CloudFormation does: ',
        ' If CloudFormation replaces the resource for this change, replace it in this deploy: '
      ) +
      (url === undefined
        ? ''
        : `\nReport it so cdkd sends the change in a shape Cloud Control applies: ${url}`) +
      (lookupFailed ? lookupHint : '')
    );
  }
  const issueUrl = replacementRuleIssueUrl(input.resourceType, properties);
  return (
    safeMsg`\n${input.logicalId} (${input.resourceType}): Cloud Control refused this update in place (${CC_NOT_UPDATABLE_CODE})${changes}; CloudFormation replaces the resource for such a change.` +
    how +
    (lookupFailed
      ? lookupHint +
        (issueUrl === undefined
          ? ''
          : ` If that run still does not preview it, report it so a replacement rule is added: ${issueUrl}`)
      : issueUrl === undefined
        ? ''
        : `\ncdkd has no replacement rule for this property yet; report it so one is added: ${issueUrl}`)
  );
}

/**
 * The error a failed in-place update rethrows, with `remedies` appended.
 *
 * go-to-k/cdkd#2319: appended to AWS's own error, a remedy would be dropped
 * with AWS's text when the event recorder reduces that error to its class.
 * Such an error is wrapped instead: the class plus the remedy in the persisted
 * message, AWS's text in `debug` (masked) and on the `cause`, which every
 * downstream mark reader walks. An interrupted or abandoned wait, a non-Error,
 * or no remedy at all is returned as it is.
 */
export function withUpdateFailureRemedy(
  engine: DeployEngine,
  updateError: unknown,
  logicalId: string,
  remedy: string,
  updateSecrets: RecordedSecretValues
): unknown {
  if (
    remedy === '' ||
    !(updateError instanceof Error) ||
    isInterruptedWaitError(updateError) ||
    isWaitAbandonedError(updateError)
  ) {
    return updateError;
  }
  const updateFailure = describeAwsFailure(updateError);
  if (updateFailure.redacted) {
    const shownSecrets = unionOfSecretBags([
      updateSecrets,
      printingSecretsFor(engine.secretsRun, logicalId),
    ]);
    engine.logger.debug(
      safeMsg`${maskSecretsInText(logicalId, shownSecrets)}: the update failed: ${asIsMessage(
        maskSecretsInText(updateFailure.detail, shownSecrets)
      )}`
    );
    const wrapped = new Error(`${displaySafe(updateFailure.summary)}${remedy}`, {
      cause: updateError,
    });
    // The AWS class stays the recorded `error.name`, as when the error
    // itself was thrown -- except `CredentialsProviderError`, a name
    // `isAwsAuthoredFailure` reads as AWS-authored on its own, so the
    // recorder would reduce the wrap too and drop the remedy.
    if (updateError.name !== 'CredentialsProviderError') wrapped.name = updateError.name;
    return markRedactedCause(wrapped);
  }
  updateError.message += remedy;
  return updateError;
}
