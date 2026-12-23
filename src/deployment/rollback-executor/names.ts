import { isMaskLeaf, mentionsDynamicReference } from '../secret-redaction/recorded-secrecy.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import type { ResourceState } from '../../types/state.js';
import type { Logger } from '../../types/config.js';
import {
  replayPrefixChoice,
  reverseReplacementRewrittenNameTypes,
  rewrittenNameSpellings,
} from '../replacement-name-holder.js';
import {
  explicitNamePropertyFor,
  fallbackNamePathFor,
  withNameGeneration,
  withSkipPrefix,
} from '../../provisioning/resource-name.js';
import { valueAtPath } from '../../provisioning/create-only-properties.js';
import {
  createMaskedLogSinks,
  withDerivedNameMasks,
  type MaskerFn,
} from '../../provisioning/masked-retry-logger.js';
import {
  buildFinalSnapshotIdentifier,
  finalSnapshotNamePrefix,
  ccRoutedFinalSnapshotIdentifier,
  ccRoutedFinalSnapshotError,
  createPreDeleteFinalSnapshot,
  finalSnapshotMechanism,
  unsupportedFinalSnapshotError,
} from '../../provisioning/final-snapshot.js';
import type { DeleteContext } from '../../provisioning/region-check.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { CdkdError } from '../../utils/error-handler.js';
import { displayIdent, displaySafe } from '../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import {
  createUnionSecretMasker,
  maskSecretsInText,
  type RecordedSecretValues,
} from '../secret-redaction.js';
import { safe, shownLogicalId, SKIP_FINAL_SNAPSHOT_FLAG } from './messages.js';
import { type RollbackExecutorContext, type CompletedOperation } from './types.js';

/**
 * `{}` means "no properties". Absent bag: skip. Present but unusable: throw, which keeps the
 * journal segment for a retry.
 */
interface RestorableBaselineRefusal {
  logicalId: string;
  consequence: string;
  remedy: string;
  /**
   * Arm-specific: for --revert-failed, a plain `cdkd rollback` re-run would discard the record the
   * refusal preserved.
   */
  retry: string;
}

/** Warnings here are advisory: do not count them in result.warnings, which means exit 2. */
export function replayPrefixScope(
  input: Parameters<typeof replayPrefixChoice>[0] & {
    logicalId: string;
    nameGeneration: number | undefined;
  },
  logger: Logger,
  mask: MaskerFn,
  restoring: boolean
): <T>(fn: () => T) => T {
  const generation = input.nameGeneration;
  const inGeneration = <T>(fn: () => T): T =>
    generation === undefined
      ? fn()
      : withNameGeneration({ logicalId: input.logicalId, generation }, fn);
  const choice = replayPrefixChoice(input);
  if (choice.kind === 'not-applicable') return (fn) => inGeneration(fn);
  const setting = (skip: boolean): string => (skip ? 'SKIPPED' : 'KEPT');
  const subject = `${safe(input.logicalId)} (${safe(input.resourceType)})`;
  // A secret-derived name is rewritten before sending, evading the masker: show neither
  // derivations nor the physical id.
  const declared = choice.declared;
  const secretDerived = declared !== undefined && mask(declared) !== declared;
  const withheld = secretDerived || (choice.kind === 'unreproduced' && declared === undefined);
  // Mask before displayIdent escapes or cuts the value.
  const shown = (value: unknown): string => displayIdent(mask(String(value)));
  const quoted = (value: string): string => {
    const masked = mask(value);
    const rendered = displayIdent(masked);
    return rendered === masked ? `"${masked}"` : rendered;
  };
  if (choice.kind === 'reproduced' && choice.skipPrefix !== choice.recorded) {
    logger.info(
      mask(
        `  Rollback: ${restoring ? 're-creating' : 'reverting'} ${subject} under the ` +
          `user-supplied-name prefix setting that created ` +
          (withheld
            ? `it (its physical id is withheld, as its name is secret-derived): `
            : `${shown(displayPhysicalId(input.resourceType, input.physicalId))} (`) +
          `stack-name prefix ${setting(choice.skipPrefix)}; the failed deploy ran with it ` +
          `${setting(choice.recorded)}${withheld ? '' : ')'}`
      )
    );
  } else if (choice.kind === 'unreproduced' && restoring) {
    const idUnreadable = typeof input.physicalId !== 'string' || input.physicalId === '';
    const prop = safe(choice.property);
    const unreadable =
      declared === undefined
        ? idUnreadable
          ? `its ${prop} or its physical id`
          : `its ${prop}`
        : idUnreadable
          ? `its physical id`
          : undefined;
    logger.warn(
      mask(
        `  ⚠ ${subject}: cdkd cannot tell which user-supplied-name prefix setting created the ` +
          `old resource (` +
          (withheld
            ? `its physical id is withheld, as its name is secret-derived or unreadable`
            : shown(displayPhysicalId(input.resourceType, input.physicalId))) +
          `) — ` +
          (choice.names === undefined
            ? unreadable !== undefined
              ? `cdkd cannot read ${unreadable} to compare`
              : `cdkd cannot derive the names its ${prop} takes to compare`
            : secretDerived
              ? `its ${prop} is secret-derived, and neither name it derives matches`
              : `its ${prop} derives to ${quoted(choice.names.skipped)} (prefix ` +
                `skipped) or ${quoted(choice.names.kept)} (prefix kept), and it is neither`) +
          `; re-creating it with the stack-name prefix ${setting(choice.skipPrefix)}, as the ` +
          `failed deploy ran, so it may come back under a different physical name.`
      )
    );
  }
  const skip = choice.skipPrefix;
  return (fn) => withSkipPrefix(skip, () => inGeneration(fn));
}

/**
 * Call addNamed again after resolveReplayProps fills `secrets`: derived-name needles are computed
 * at call time.
 */
export interface OpMasker {
  readonly mask: MaskerFn;
  readonly addNamed: (record: {
    resourceType: unknown;
    properties: unknown;
    logicalId: unknown;
    physicalIds: readonly unknown[];
  }) => void;
}

export function createOpMasker(
  logger: Logger,
  secrets: RecordedSecretValues,
  deployBag?: RecordedSecretValues
): OpMasker {
  // Mask both bags in one pass: bag by bag, a short needle can cut a longer one and print its
  // tail.
  const base = createMaskedLogSinks(
    logger,
    deployBag === undefined
      ? (text) => maskSecretsInText(text, secrets)
      : createUnionSecretMasker([secrets, deployBag])
  );
  const pairs: Array<readonly [unknown, string | undefined]> = [];
  let sinks = base;
  return {
    mask: (text) => (typeof text === 'string' ? sinks.mask(text) : text),
    addNamed: (record) => {
      // Rebuild over all pairs, never layer: layered maskers over-mask whole lines as `***`.
      pairs.push(...secretDerivedNamePairs(record));
      sinks = withDerivedNameMasks(logger, base, pairs);
    },
  };
}

/** Allow-list only, never `Id$`: ids like VpcId are AWS-generated scope ids, not names. */
const OTHER_SPELLED_NAME_KEYS: Readonly<Record<string, readonly string[]>> = {
  'AWS::S3::Bucket': ['BucketNamePrefix'],
  'AWS::Cognito::UserPoolDomain': ['Domain'],
  'AWS::Cognito::UserPoolUser': ['Username'],
  'AWS::ECS::TaskDefinition': ['Family'],
  'AWS::ElastiCache::ReplicationGroup': ['ReplicationGroupId'],
  'AWS::ElastiCache::User': ['UserId'],
  'AWS::ElastiCache::UserGroup': ['UserGroupId'],
  'AWS::SES::EmailIdentity': ['EmailIdentity'],
};

const COMPOSITE_SCOPE_LAST = /^(?:REGIONAL|CLOUDFRONT|GLOBAL)$/;
const COMPOSITE_POOL_FIRST = /^[a-z]{2}(?:-gov)?-[a-z]+-\d+_[A-Za-z0-9]+$/;

function idNameSegments(id: string): string[] {
  const segments = new Set<string>();
  const arn = /^arn:[^:]*:([^:]*):[^:]*:[^:]*:(.+)$/.exec(id);
  if (arn !== null) {
    const service = arn[1]!;
    const resource = arn[2]!;
    const lambda =
      service === 'lambda' ? /^(?:function|layer):([^:]+)(?::([^:]+))?/.exec(resource) : null;
    if (lambda !== null) {
      segments.add(lambda[1]!);
      const qualifier = lambda[2];
      if (qualifier !== undefined && !/^\d+$/.test(qualifier)) segments.add(qualifier);
    } else {
      const parts = resource.split(/[/:]/).filter((part) => part !== '');
      let body = parts.length > 1 ? parts.slice(1) : parts;
      if (body.length > 1 && /^\d+$/.test(body[body.length - 1]!)) body = body.slice(0, -1);
      for (const part of body) {
        segments.add(part);
        if (service === 'secretsmanager') segments.add(part.replace(/-[A-Za-z0-9]{6}$/, ''));
      }
    }
  }
  if (id.includes('/')) {
    const afterSlash = id.slice(id.lastIndexOf('/') + 1);
    segments.add(afterSlash);
    segments.add(afterSlash.replace(/:\d+$/, ''));
  }
  if (id.includes('|')) {
    const parts = id.split('|');
    parts.forEach((part, index) => {
      if (part === '') return;
      if (index === parts.length - 1 && parts.length > 1 && COMPOSITE_SCOPE_LAST.test(part)) return;
      if (index === 0 && parts.length > 1 && COMPOSITE_POOL_FIRST.test(part)) return;
      segments.add(part);
    });
  }
  return [...segments].filter((segment) => segment.length >= 4 && segment !== id);
}

function ownEntry<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

export function secretDerivedNamePairs(record: {
  resourceType: unknown;
  properties: unknown;
  logicalId: unknown;
  physicalIds: readonly unknown[];
}): Array<readonly [unknown, string | undefined]> {
  const { resourceType, properties, logicalId } = record;
  if (typeof resourceType !== 'string' || !isRestorableBag(properties)) return [];
  const rewritten = reverseReplacementRewrittenNameTypes();
  const named = new Set<string>();
  const primary = Object.hasOwn(rewritten, resourceType)
    ? rewritten[resourceType]!.property
    : explicitNamePropertyFor(resourceType);
  if (typeof primary === 'string') named.add(primary);
  for (const key of Object.keys(properties)) {
    if (/(?:Name|Identifier)$/.test(key)) named.add(key);
  }
  for (const key of ownEntry(OTHER_SPELLED_NAME_KEYS, resourceType) ?? []) named.add(key);
  const ids = record.physicalIds.filter((id): id is string => typeof id === 'string' && id !== '');
  const idSpellings = ids.flatMap((id) => [
    id,
    ...(id.toLowerCase() === id || id.length < 4 ? [] : [id.toLowerCase()]),
    finalSnapshotNamePrefix(id, resourceType),
    ...idNameSegments(id),
    // A line may escape the id before it is masked.
    ...[displaySafe(id), displayIdent(id)].filter((shown) => shown !== id),
  ]);
  const pairs: Array<readonly [unknown, string | undefined]> = [];
  for (const key of named) {
    if (!Object.hasOwn(properties, key)) continue;
    const value = properties[key];
    if (typeof value !== 'string' || value === '') continue;
    const derived =
      // A mask value (`***`) would derive `MyStack`, a needle that masks every stack name.
      key === primary && !mentionsDynamicReference(value) && !isMaskLeaf(value)
        ? rewrittenNameSpellings(resourceType, value, logicalId)
        : [];
    for (const spelling of [...idSpellings, ...derived]) pairs.push([value, spelling]);
  }
  const nestedPath = fallbackNamePathFor(resourceType) ?? [];
  if (nestedPath.length > 1) {
    const { value } = valueAtPath(properties, nestedPath);
    if (typeof value === 'string' && value !== '')
      for (const spelling of idSpellings) pairs.push([value, spelling]);
  }
  return pairs;
}

export function addRecordNames(
  opMasker: OpMasker,
  op: {
    logicalId: unknown;
    resourceType: unknown;
    physicalId?: unknown;
    properties?: unknown;
    attemptedProperties?: unknown;
    previousState?: ResourceState | undefined;
  },
  current: ResourceState | undefined
): void {
  const { logicalId } = op;
  for (const properties of [op.properties, op.attemptedProperties]) {
    opMasker.addNamed({
      resourceType: op.resourceType,
      properties,
      logicalId,
      physicalIds: [op.physicalId],
    });
  }
  for (const record of [op.previousState, current]) {
    if (record === null || typeof record !== 'object') continue;
    opMasker.addNamed({
      resourceType: record.resourceType ?? op.resourceType,
      properties: record.properties,
      logicalId,
      physicalIds: [record.physicalId],
    });
  }
}

export const ABSENT_BASELINE_SKIP_CAUSE =
  'Its recorded previous state has no `properties` bag, so there is nothing to restore it ' +
  'to; the rollback left the resource exactly as it is.';

export function requireRestorableBaseline(
  bag: unknown,
  logger: RollbackExecutorContext['logger'],
  { logicalId, consequence, remedy, retry }: RestorableBaselineRefusal
): bag is Record<string, unknown> {
  if (isRestorableBag(bag)) return true;
  if (bag === undefined) {
    logger.warn(
      `  Rollback: Cannot restore ${shownLogicalId(logicalId)} \u2014 its recorded previous state has no ` +
        `\`properties\` bag, so there is nothing to restore it to. An empty desired state ` +
        `would ${consequence}. The resource is therefore left exactly as it is. ${remedy}`
    );
    return false;
  }
  const shape = bag === null ? 'null' : Array.isArray(bag) ? 'an array' : `a ${typeof bag}`;
  throw new CdkdError(
    `Cannot roll ${shownLogicalId(logicalId)} back: its recorded previous state has a \`properties\` ` +
      `field that is not a property bag (${shape}), so cdkd cannot tell what to restore it to. ` +
      `Replaying it would do one of two things, and cdkd does neither: send the malformed ` +
      `value to the provider as-is, or send an empty desired state (which would ` +
      `${consequence}). ` +
      `The rollback JOURNAL record is kept: once that record holds a property bag again, ` +
      `${retry}. Otherwise fix forward with ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')}, or remove the stack with ` +
      `${proseQuoted(cdkdRemedy('cdkd destroy'), '`')}.`,
    'ROLLBACK_UNUSABLE_BASELINE'
  );
}

function isRestorableBag(bag: unknown): bag is Record<string, unknown> {
  return typeof bag === 'object' && bag !== null && !Array.isArray(bag);
}

/** Refusals throw so the op fails and the journal is kept; never fall back to orphaning. */
export async function prepareCreateRollbackFinalSnapshot(
  op: Pick<CompletedOperation, 'logicalId' | 'resourceType' | 'physicalId'>,
  provisionedBy: 'sdk' | 'cc-api' | undefined,
  ctx: RollbackExecutorContext,
  mask: MaskerFn,
  properties: Record<string, unknown> | undefined,
  recorded: DeleteContext | undefined
): Promise<string | undefined> {
  const attemptStartedAt = Date.now();
  const { logicalId, resourceType } = op;
  const physicalId = op.physicalId!;
  switch (finalSnapshotMechanism(resourceType, provisionedBy, properties)) {
    case 'atomic-delete-parameter':
      return buildFinalSnapshotIdentifier(physicalId, resourceType);
    case 'pre-delete-snapshot':
      // Use region-pinned clients: a concurrent stack can repoint the global ones, and a
      // wrong-region NotFound would skip the snapshot.
      await createPreDeleteFinalSnapshot(
        resourceType,
        physicalId,
        logicalId,
        ctx.finalSnapshotClients ?? getAwsClients(),
        {
          info: (message) => ctx.logger.info(mask(message)),
          debug: (message) => ctx.logger.debug(mask(message)),
        },
        { attemptStartedAt, recorded }
      );
      return undefined;
    case 'cc-sdk-provider':
      return ccRoutedFinalSnapshotIdentifier({
        resourceType,
        logicalId,
        physicalId,
        region: ctx.region,
        logger: ctx.logger,
        skipFlagHint: SKIP_FINAL_SNAPSHOT_FLAG,
        mask,
        properties,
      });
    case 'refuse-cc-routed':
      throw ccRoutedFinalSnapshotError(logicalId, resourceType, SKIP_FINAL_SNAPSHOT_FLAG);
    case 'refuse-unsupported-type':
      throw unsupportedFinalSnapshotError(logicalId, resourceType, SKIP_FINAL_SNAPSHOT_FLAG);
  }
}
