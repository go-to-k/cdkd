import { isDeepStrictEqual } from 'node:util';
import { ReplacementRulesRegistry } from '../../../analyzer/replacement-rules.js';
import {
  createOnlyChangeRequiresReplacement,
  createOnlyLookupFellBack,
} from '../../../provisioning/create-only-properties.js';
import { generatedNameInScope } from '../../../provisioning/resource-name.js';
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

export const CC_NOT_UPDATABLE_CODE = 'NotUpdatable';
const CC_NOT_UPDATABLE_EXCEPTION = 'NotUpdatableException';

const NEW_ISSUE_URL = 'https://github.com/go-to-k/cdkd/issues/new';

/**
 * Read structurally, never from AWS's prose; anchored on logicalId so a nested child's rejection
 * is not this resource's.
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
 * Public issue URL: carry only type, property paths and error code, never values or ids; non-AWS::
 * / Alexa:: types get none (private names).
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

function createOnlyHolderIssueUrl(
  resourceType: string,
  properties: readonly string[]
): string | undefined {
  if (!/^(AWS|Alexa)::/.test(resourceType)) return undefined;
  const shown = properties.join(', ');
  const params = new URLSearchParams({
    title: `Cloud Control refuses an in-place update: ${resourceType} ${shown}`,
    body:
      `Cloud Control refused an update that changes no create-only member in the template.\n\n` +
      `Resource type: ${resourceType}\nProperty: ${shown}\nError code: ${CC_NOT_UPDATABLE_CODE}\n`,
  });
  return `${NEW_ISSUE_URL}?${params.toString()}`;
}

export function refusedKeysOr(
  error: unknown,
  marked: ReadonlySet<string> | undefined
): ReadonlySet<string> | undefined {
  return refusedPatchTouchedKeys(error) ?? marked;
}

let rules: ReplacementRulesRegistry | undefined;

function inPlaceByRule(
  input: {
    logicalId: string;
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
    physicalId: input.record.physicalId,
    generatedName: () => generatedNameInScope(input.resourceType, input.logicalId),
  };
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
 * Cloud Control refuses to drop a create-only value AWS filled in; CloudFormation compares templates,
 * so that refusal does not mean a replacement. Empty once a create-only value changes.
 */
export function unchangedCreateOnlyHolders(
  properties: readonly string[],
  recorded: Readonly<Record<string, unknown>>,
  desired: Readonly<Record<string, unknown>> | undefined,
  createOnlyPaths: ReadonlyArray<readonly string[]> | undefined
): string[] {
  if (desired === undefined || createOnlyPaths === undefined) return [];
  const changed = (path: readonly string[]): boolean =>
    createOnlyChangeRequiresReplacement(
      [path],
      path[0]!,
      recorded[path[0]!],
      desired[path[0]!],
      isDeepStrictEqual
    );
  const under = createOnlyPaths.filter((path) => properties.includes(path[0]!));
  if (under.some(changed)) return [];
  return [...new Set(under.map((path) => path[0]!))].sort();
}

function isExplicitFalse(value: unknown): boolean {
  return value === false || value === 'false';
}

export function notUpdatableRemedy(input: {
  logicalId: string;
  resourceType: string;
  stackName: string;
  changedProperties: ReadonlySet<string>;
  record: ResourceState;
  desiredProperties?: Record<string, unknown> | undefined;
  updatePolicy?: unknown;
  touchedKeys?: ReadonlySet<string> | undefined;
  providerChanged?: ReadonlySet<string> | undefined;
  createOnlyPaths?: ReadonlyArray<readonly string[]> | undefined;
  updateReplacePolicy: string | undefined;
  nestedChild: boolean;
}): string {
  const properties = [...input.changedProperties].sort();
  const changes = properties.length > 0 ? `, which changes ${properties.join(', ')}` : '';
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
  const holders = unchangedCreateOnlyHolders(
    properties,
    input.record.properties,
    input.desiredProperties,
    input.createOnlyPaths
  );
  if (holders.length > 0) {
    const url = createOnlyHolderIssueUrl(input.resourceType, properties);
    return (
      safeMsg`\n${input.logicalId} (${input.resourceType}): Cloud Control refused this update in place (${CC_NOT_UPDATABLE_CODE})${changes}. The template changes no create-only member of ${holders.join(', ')}, so CloudFormation may apply this change in place: Cloud Control also counts the create-only values AWS filled in.` +
      how.replace(
        ' To replace it in this deploy, as CloudFormation does: ',
        ' To replace the resource in this deploy instead: '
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
 * A remedy appended to AWS's text is lost when the event recorder reduces the error to its class,
 * so such errors are wrapped, AWS text on `cause`.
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
    // CredentialsProviderError reads as AWS-authored by name alone, so the recorder would reduce
    // the wrap and drop the remedy.
    if (updateError.name !== 'CredentialsProviderError') wrapped.name = updateError.name;
    return markRedactedCause(wrapped);
  }
  updateError.message += remedy;
  return updateError;
}
