import { withOffTemplateEchoesMasked } from '../../../deployment/secret-redaction/off-template-echo.js';
import { holdsMaskLeaf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { conditionFingerprint } from '../../../deployment/condition-verdicts.js';
import { CrossPrefixGuard } from '../../../state/stack-registry.js';
import {
  nameGenerationCarriedFrom,
  nameGenerationHighWaterOf,
} from '../../../state/name-generation.js';
import { isNameGeneration } from '../../../provisioning/resource-name.js';
import { constructPathOf } from '../../../analyzer/destructive-changes.js';
import { getLogger } from '../../../utils/logger.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { S3StateBackend } from '../../../state/s3-state-backend.js';
import { TemplateParser } from '../../../analyzer/template-parser.js';
import { maskWholeValue, splitGetAttStringForm } from '../../../deployment/secret-redaction.js';
import {
  resourcesNamingDeclaredParameter,
  type ParameterNamingVerdict,
} from '../../../analyzer/parameter-dependence.js';
import {
  displayIdent,
  displaySafe,
  displayStackName,
  safeMsg,
} from '../../../utils/display-safe.js';
import { logicalIdShown } from '../../../provisioning/composite-id.js';
import { defineOwnKey, hasOwnKey } from '../../../utils/own-keys.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import {
  STATE_SCHEMA_VERSION_CURRENT,
  exportNamesCarriedFrom,
  hasReasonlessBaselineRefusal,
  hasUnverifiableParameterRefusal,
  orphansCarriedFrom,
  stackInstanceIdCarriedFrom,
  type ResourceState,
  type StackState,
} from '../../../types/state.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { dropHeldSuperseded } from '../../../deployment/superseded-resources.js';
import { deleteKeptKeyCommand } from '../../../deployment/stack-access-keys.js';
import { stackShown } from './overrides.js';
import type { ImportRow } from './types.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import type { SupersededResourceRecord } from '../../../types/state.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { supersedeSentCreates } from '../../../provisioning/providers/create-token-ledger.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { isCustomResourceType } from '../../../provisioning/custom-resource-secure-references.js';
import {
  customResourceStackIdField,
  recordedCustomResourceStackIdOf,
} from '../../../provisioning/custom-resource-stack-id.js';
import { carriedVersions } from '../../../deployment/same-content-versions.js';
import { migratedStackIdFor } from './migrated-stack-ids.js';

/**
 * Never throws. Claims the prefix marker only after the one-time cross-prefix scan answers clear;
 * otherwise warns.
 */
export async function claimRegistryMarkerAfterImport(
  backend: S3StateBackend,
  stackName: string,
  region: string,
  logger: { warn(message: string): void; debug(message: string): void }
): Promise<void> {
  const answer = await new CrossPrefixGuard(backend).full(stackName, region);
  const regionShown = displaySafe(region, { asciiOnly: true });
  switch (answer.kind) {
    case 'clear':
      return;
    case 'found':
      logger.warn(
        safeMsg`The state bucket also records ${displayStackName(stackName)} (${regionShown}) under another state prefix ` +
          safeMsg`(${answer.prefixes.map((p) => displayIdent(p)).join(', ')}). One stack name per ` +
          safeMsg`account and region is supported: drop one of the records with ${proseQuoted(cdkdRemedy('cdkd state orphan'))} ` +
          `before deploying or destroying either.`
      );
      return;
    case 'in-progress':
      logger.warn(
        safeMsg`A deploy of ${displayStackName(stackName)} (${regionShown}) holds a lock under another state prefix ` +
          safeMsg`(${displayIdent(answer.prefix)}). One stack name per account and region is ` +
          `supported: keep one of the two before deploying or destroying either.`
      );
      return;
    default:
      logger.warn(
        safeMsg`Could not record ${displayStackName(stackName)} (${regionShown}) in the state bucket's stack registry` +
          (answer.kind === 'denied' || answer.kind === 'failed'
            ? safeMsg` (${describeAwsFailure(answer.error).summary})`
            : '') +
          `. Its next guarded command records it.`
      );
  }
}

/**
 * Must run BEFORE `saveState`: unmarked, a later rollback can DELETE adopted resources; a failure
 * here must refuse the import with nothing written.
 */
export async function recordImportOnRollbackJournal(
  stateBackend: S3StateBackend,
  stackName: string,
  region: string,
  logicalIds: readonly string[],
  resources: StackState['resources'],
  existingState: StackState | null | undefined,
  logger: ReturnType<typeof getLogger>
): Promise<void> {
  const marks = logicalIds.flatMap((logicalId) => {
    const record = hasOwnKey(resources, logicalId) ? resources[logicalId] : undefined;
    const physicalId = record?.physicalId;
    const resourceType = record?.resourceType;
    return typeof physicalId === 'string' &&
      physicalId !== '' &&
      typeof resourceType === 'string' &&
      resourceType !== ''
      ? [{ logicalId, physicalId, resourceType }]
      : [];
  });
  await supersedeSentCreates(stateBackend, stackName, region, logicalIds, resources);
  let marked: string[];
  try {
    marked = await stateBackend.markRollbackJournalImported(
      stackName,
      region,
      marks,
      ...(existingState ? [existingState] : [])
    );
  } catch (error) {
    throw new Error(
      `Could not record this import on the rollback journal of ${stackShown(stackName)}, so ` +
        `state was NOT written: a later cdkd rollback could otherwise delete what was imported. ` +
        `Cause: ${displaySafe(describeAwsFailure(error).detail)}`
    );
  }
  if (marked.length > 0) {
    logger.info(
      safeMsg`  The rollback journal of ${stackShown(stackName)} records ` +
        safeMsg`${marked.map((id) => logicalIdShown(id)).join(', ')} as imported: ` +
        'cdkd rollback leaves those resources as they are.'
    );
  }
}

export function rebuiltLogicalIdsFrom(
  rows: readonly ImportRow[],
  template: CloudFormationTemplate
): ReadonlySet<string> {
  return new Set(
    rows
      .filter(
        (r) =>
          r.outcome === 'imported' &&
          // Must match the conjuncts `buildStackState` uses to overwrite a record, or a preserved
          // record's refusal is cleared against stale properties.
          r.physicalId !== undefined &&
          template.Resources[r.logicalId] !== undefined
      )
      .map((r) => r.logicalId)
  );
}

/**
 * Narrow only this run's records; a selective import keeps edges to resources the stack still
 * owns, even if the template now excludes them.
 */
export function dropExcludedDependencies(
  stack: StackState,
  template: CloudFormationTemplate,
  rebuiltIds: ReadonlySet<string>,
  conditions: Readonly<Record<string, boolean>> | undefined
): void {
  if (!conditions) return;
  const excluded = new Map<string, boolean>();
  for (const logicalId of rebuiltIds) {
    const record = stack.resources[logicalId];
    if (!record?.dependencies?.length) continue;
    record.dependencies = record.dependencies.filter((id) => {
      if (Object.hasOwn(stack.resources, id)) return true;
      const condition = Object.hasOwn(template.Resources, id)
        ? template.Resources[id]?.Condition
        : undefined;
      if (!condition || !Object.hasOwn(conditions, condition) || conditions[condition] !== false) {
        return true;
      }
      // Trust a false condition only if it needs no parameters, stack identity or dynamic lookups.
      if (!excluded.has(condition)) {
        excluded.set(
          condition,
          conditionFingerprint(template, condition, () => undefined) !== undefined
        );
      }
      return !excluded.get(condition);
    });
  }
}

/**
 * Empty `row` keeps `prior` (providers report none as `{}`); a mask never displaces a value;
 * masked keys are never dropped, or GetAtt ships the physical id.
 */
export function reimportedAttributes(
  row: Record<string, unknown> | undefined,
  prior: Record<string, unknown> | undefined
): { attributes: Record<string, unknown>; stillMaskedKeys: string[]; keptRecordedKeys: string[] } {
  let attributes: Record<string, unknown>;
  const keptRecordedKeys: string[] = [];
  if (row === undefined || Object.keys(row).length === 0) {
    attributes = prior ?? {};
  } else if (prior === undefined) {
    attributes = row;
  } else {
    // Define keys, don't assign: a Cloud Control bag can hold an own `__proto__` key; keep `row`'s
    // (possibly null) prototype.
    attributes = Object.create(Object.getPrototypeOf(row) as object | null) as Record<
      string,
      unknown
    >;
    for (const [key, value] of Object.entries(row)) {
      const keepRecorded =
        holdsMaskLeaf(value) && hasOwnKey(prior, key) && !holdsMaskLeaf(prior[key]);
      if (keepRecorded) keptRecordedKeys.push(key);
      defineOwnKey(attributes, key, keepRecorded ? prior[key] : value);
    }
    for (const [key, value] of Object.entries(prior)) {
      if (!hasOwnKey(attributes, key) && holdsMaskLeaf(value)) {
        defineOwnKey(attributes, key, value);
      }
    }
  }
  const stillMaskedKeys =
    prior === undefined
      ? []
      : Object.keys(prior)
          .filter(
            (key) =>
              holdsMaskLeaf(prior[key]) &&
              hasOwnKey(attributes, key) &&
              holdsMaskLeaf(attributes[key])
          )
          .sort();
  return { attributes, stillMaskedKeys, keptRecordedKeys: keptRecordedKeys.sort() };
}

export function withDeclaredNoEchoMasked(
  attributes: Record<string, unknown>,
  declared: unknown
): Record<string, unknown> {
  if (!Array.isArray(declared)) return attributes;
  const names = declared.filter(
    (name): name is string =>
      typeof name === 'string' &&
      hasOwnKey(attributes, name) &&
      !holdsMaskLeaf(attributes[name]) &&
      attributes[name] !== undefined &&
      attributes[name] !== null
  );
  if (names.length === 0) return attributes;
  const masked = Object.create(Object.getPrototypeOf(attributes) as object | null) as Record<
    string,
    unknown
  >;
  for (const [key, value] of Object.entries(attributes)) {
    defineOwnKey(masked, key, names.includes(key) ? maskWholeValue(value) : value);
  }
  return masked;
}

export function noEchoAttributeNamesCarried(
  prior: unknown,
  attributes: Record<string, unknown> | undefined
): { noEchoAttributeNames?: string[] } {
  if (!Array.isArray(prior) || attributes === undefined) return {};
  const kept = prior.filter(
    (name): name is string =>
      typeof name === 'string' && hasOwnKey(attributes, name) && holdsMaskLeaf(attributes[name])
  );
  return kept.length > 0 ? { noEchoAttributeNames: kept } : {};
}

export const READS_EVERY_KEY: unique symbol = Symbol('reads every key');

export function templateGetAttReads(template: unknown): Map<string, Set<string | symbol>> {
  const reads = new Map<string, Set<string | symbol>>();
  const addRead = (logicalId: string, attribute: unknown): void => {
    let attributes = reads.get(logicalId);
    if (!attributes) {
      attributes = new Set();
      reads.set(logicalId, attributes);
    }
    if (typeof attribute === 'string') {
      const segments = attribute.split('.');
      for (let i = 1; i <= segments.length; i++) {
        attributes.add(segments.slice(0, i).join('.'));
      }
    } else {
      attributes.add(READS_EVERY_KEY);
    }
  };
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (value === null || typeof value !== 'object') return;
    for (const [key, inner] of Object.entries(value)) {
      if (key === 'Fn::GetAtt') {
        if (Array.isArray(inner) && typeof inner[0] === 'string') {
          addRead(inner[0], inner[1]);
        } else if (typeof inner === 'string') {
          const split = splitGetAttStringForm(inner);
          if (split) addRead(split.logicalId, split.attributeName);
        }
      } else if (key === 'Fn::Sub') {
        const text = Array.isArray(inner) ? inner[0] : inner;
        if (typeof text === 'string') {
          for (const match of text.matchAll(/\$\{([^}]*)\}/g)) {
            const ref = match[1] ?? '';
            if (ref.startsWith('!')) continue;
            const split = splitGetAttStringForm(ref);
            if (split) addRead(split.logicalId, split.attributeName);
          }
        }
      }
      walk(inner);
    }
  };
  walk(template);
  return reads;
}

export function priorRecordOf(
  existingState: StackState | null | undefined,
  logicalId: string,
  row: { readonly physicalId?: string | undefined; readonly resourceType: string }
): ResourceState | undefined {
  const resources = existingState?.resources ?? {};
  const same = (record: ResourceState | undefined): boolean =>
    record?.physicalId === row.physicalId && record?.resourceType === row.resourceType;
  const own = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
  return same(own) ? own : Object.values(resources).find(same);
}

export function withPriorSecretPositions(
  existingState: StackState | null | undefined,
  logicalId: string,
  resource: ResourceState
): ResourceState {
  const known = priorRecordOf(existingState, logicalId, resource);
  return known ? withOffTemplateEchoesMasked(resource, {}, undefined, [known], true) : resource;
}

const ACCESS_KEY_TYPE = 'AWS::IAM::AccessKey';

/** A key kept for readers stays a held old copy: importing it would make it deletable. */
function refuseImportOfHeldKeys(
  rows: readonly ImportRow[],
  existingState: StackState | null
): void {
  if (existingState === null) return;
  // Every held row of an access key, as leniently as a delete matches one: by type and id alone.
  const held = new Map<string, SupersededResourceRecord>();
  const rowsOf = existingState.supersededResources;
  for (const entry of (Array.isArray(rowsOf) ? rowsOf : []) as unknown[]) {
    const row = entry as SupersededResourceRecord | null;
    if (
      row?.heldForCredentialReaders !== undefined &&
      row.state?.resourceType === ACCESS_KEY_TYPE &&
      typeof row.state.physicalId === 'string'
    ) {
      held.set(row.state.physicalId, row);
    }
  }
  if (held.size === 0) return;
  for (const row of rows) {
    const entry =
      row.physicalId === undefined || row.resourceType !== ACCESS_KEY_TYPE
        ? undefined
        : held.get(row.physicalId);
    if (row.outcome !== 'imported' || entry === undefined) continue;
    throw markNonRetryable(
      new CdkdError(
        safeMsg`Not importing ${row.logicalId}: its access key ${displayPhysicalId(row.resourceType, row.physicalId)} is the old key cdkd ` +
          safeMsg`keeps for resources that may still read it (the replaced copy of ${entry.logicalId}). ` +
          `Nothing was imported. Leave it kept, or change those resources and delete it with ` +
          `${deleteKeptKeyCommand(entry.state)}; the next ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')} then drops its record.`,
        'IMPORT_HELD_ACCESS_KEY'
      )
    );
  }
}

/** An orphan row the import took back under its own logical id is now the resource record. */
function withoutReimportedOrphans(
  existingState: StackState,
  rows: readonly ImportRow[]
): Pick<StackState, 'orphans'> {
  const orphans = existingState.orphans;
  if (!Array.isArray(orphans)) return existingState;
  const taken = (entry: unknown): boolean => {
    const row = entry as { logicalId?: unknown; state?: ResourceState } | null;
    // Access keys only: a duplicate record of any other type stays as on main.
    return rows.some(
      (r) =>
        r.outcome === 'imported' &&
        r.resourceType === 'AWS::IAM::AccessKey' &&
        r.logicalId === row?.logicalId &&
        r.resourceType === row?.state?.resourceType &&
        typeof r.physicalId === 'string' &&
        r.physicalId === row?.state?.physicalId
    );
  };
  return orphans.some(taken) ? { orphans: orphans.filter((o) => !taken(o)) } : { orphans };
}

/**
 * Refuses an imported access key another record of the merged state holds: deleting either record
 * would delete the key the other still names.
 */
function refuseKeyRecordedTwice(
  rows: readonly ImportRow[],
  resources: Record<string, ResourceState>,
  existingState: StackState | null
): void {
  const holders: Array<{ logicalId: string; physicalId: unknown; anyId: boolean }> = [];
  for (const [logicalId, record] of Object.entries(resources)) {
    if (record?.resourceType === ACCESS_KEY_TYPE) {
      holders.push({ logicalId, physicalId: record.physicalId, anyId: false });
    }
  }
  for (const [rowsOf, anyId] of [
    [existingState?.supersededResources, true],
    [existingState?.orphans, false],
  ] as const) {
    for (const entry of (Array.isArray(rowsOf) ? rowsOf : []) as unknown[]) {
      const row = entry as { logicalId?: unknown; state?: ResourceState } | null;
      if (row?.state?.resourceType !== ACCESS_KEY_TYPE) continue;
      holders.push({ logicalId: String(row.logicalId), physicalId: row.state.physicalId, anyId });
    }
  }
  for (const row of rows) {
    if (row.outcome !== 'imported' || row.resourceType !== ACCESS_KEY_TYPE || !row.physicalId) {
      continue;
    }
    const other = holders.find(
      (h) => h.physicalId === row.physicalId && (h.anyId || h.logicalId !== row.logicalId)
    );
    if (other === undefined) continue;
    throw markNonRetryable(
      new CdkdError(
        safeMsg`Not importing ${row.logicalId}: its access key ${displayPhysicalId(row.resourceType, row.physicalId)} is ` +
          safeMsg`already recorded by ${other.logicalId} of this stack, and deleting either record would ` +
          `delete the key the other still names. Nothing was imported.`,
        'IMPORT_HELD_ACCESS_KEY'
      )
    );
  }
}

export function buildStackState(
  stackName: string,
  region: string,
  rows: ImportRow[],
  templateParser: TemplateParser,
  template: CloudFormationTemplate,
  existingState: StackState | null,
  selectiveMode: boolean
): StackState {
  refuseImportOfHeldKeys(rows, existingState);
  const resources: Record<string, ResourceState> =
    selectiveMode && existingState ? { ...existingState.resources } : {};
  let namesParameter: ParameterNamingVerdict | undefined;
  const getAttReads = templateGetAttReads(template);
  for (const row of rows) {
    if (row.outcome !== 'imported' || !row.physicalId) continue;
    const tmplResource = template.Resources[row.logicalId];
    if (!tmplResource) continue;
    const deps = templateParser.resourceDependencies(template, tmplResource);
    // Carry prior attributes ONLY when the physical id is unchanged; they describe one specific
    // AWS resource.
    const prior = existingState?.resources[row.logicalId];
    const priorAttributes =
      prior && prior.physicalId === row.physicalId ? prior.attributes : undefined;
    const reimported = reimportedAttributes(row.attributes, priorAttributes);
    const { stillMaskedKeys, keptRecordedKeys } = reimported;
    // An attribute declared `NoEcho` stays masked whatever AWS reads back (SSM `Value` echoes it).
    const attributes = withDeclaredNoEchoMasked(
      reimported.attributes,
      prior && prior.physicalId === row.physicalId ? prior.noEchoAttributeNames : undefined
    );
    if (keptRecordedKeys.length > 0) {
      getLogger().info(
        safeMsg`${displayIdent(row.logicalId)}: this import recorded ` +
          safeMsg`${keptRecordedKeys.map((key) => displayIdent(key)).join(', ')} only as the ` +
          `redaction mask, so the previously recorded value is kept; a deploy that updates the ` +
          `resource rewrites it.`
      );
    }
    const readAttributes = getAttReads.get(row.logicalId);
    const refusedKeys = stillMaskedKeys.filter(
      (key) => readAttributes?.has(key) === true || readAttributes?.has(READS_EVERY_KEY) === true
    );
    const unreadKeys = stillMaskedKeys.filter((key) => !refusedKeys.includes(key));
    if (unreadKeys.length > 0) {
      getLogger().debug(
        safeMsg`${displayIdent(row.logicalId)}: the redaction mask stays recorded under ` +
          safeMsg`${unreadKeys.map((key) => displayIdent(key)).join(', ')}; this template reads none of them.`
      );
    }
    if (refusedKeys.length > 0) {
      const keys = refusedKeys.map((key) => displayIdent(key)).join(', ');
      const pronoun = refusedKeys.length === 1 ? 'it' : 'them';
      getLogger().warn(
        safeMsg`${displayIdent(row.logicalId)}: this import produced no value to replace the redaction ` +
          safeMsg`mask recorded under ${keys}, so the mask is kept and an Fn::GetAtt reading ${pronoun} ` +
          `in this template is still refused at deploy. It is kept rather than cleared because an attribute missing ` +
          `from state resolves to the physical id instead of failing.`
      );
    }
    resources[row.logicalId] = {
      physicalId: row.physicalId,
      // The name generation is kept only on an unchanged physical id.
      ...importedNameGenerationFields(
        prior,
        row,
        existingState?.retiredNameGenerations?.[row.logicalId]
      ),
      resourceType: row.resourceType,
      properties: tmplResource.Properties ?? {},
      attributes,
      ...carriedVersions(
        { physicalId: row.physicalId, resourceType: row.resourceType, attributes },
        prior
      ),
      // `noEchoLeaves` is not carried: `properties` is rebuilt from the template, so old
      // coordinates don't apply.
      ...noEchoAttributeNamesCarried(
        prior && prior.physicalId === row.physicalId ? prior.noEchoAttributeNames : undefined,
        attributes
      ),
      dependencies: deps,
      // `cdkd destroy` reads `DeletionPolicy` from state only: if omitted here, a destroy run
      // before the next deploy DELETES `Retain` resources.
      deletionPolicy: tmplResource.DeletionPolicy,
      updateReplacePolicy: tmplResource.UpdateReplacePolicy,
      ...constructPathField(constructPathOf(template, row.logicalId)),
      provisionedBy: row.provisionedBy ?? 'sdk',
      // The custom resource handler's later Update/Delete must send back the `StackId` it was
      // created under.
      ...customResourceStackIdField(importedCustomResourceStackId(stackName, region, row, prior)),
      // Carry the refusal on an unchanged physical id: a later import may have no deployed
      // parameters to re-judge it (e.g. CloudFormation stack retired).
      ...(prior &&
        prior.physicalId === row.physicalId &&
        (hasUnverifiableParameterRefusal(prior) ||
          (hasReasonlessBaselineRefusal(prior) &&
            (namesParameter ??= resourcesNamingDeclaredParameter(template))(row.logicalId))) && {
          observedBaselineRefused: true as const,
          observedBaselineRefusalReason: 'unverifiable-parameter' as const,
        }),
    };
    resources[row.logicalId] = withPriorSecretPositions(
      existingState,
      row.logicalId,
      resources[row.logicalId]!
    );
  }
  refuseKeyRecordedTwice(rows, resources, existingState);
  if (namesParameter?.failedClosed !== undefined) {
    // Log the cause class only: never a template value or error text.
    getLogger().debug(
      `The template's parameter dependence could not be judged (${namesParameter.failedClosed}): every prior observed-baseline refusal recorded without a reason is carried as an unverifiable-parameter refusal.`
    );
  }
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName,
    region,
    resources,
    outputs: existingState?.outputs ?? {},
    // A fresh record's export set is unknown until the outputs pass writes it.
    ...(existingState ? exportNamesCarriedFrom(existingState) : {}),
    ...(existingState?.outputReferenceProvenance !== undefined && {
      outputReferenceProvenance: existingState.outputReferenceProvenance,
    }),
    ...(existingState?.outputMaskedSources !== undefined && {
      outputMaskedSources: existingState.outputMaskedSources,
    }),
    // `orphans` must be carried: it may be the only record of a live, billing `Retain` resource.
    ...(existingState ? orphansCarriedFrom(withoutReimportedOrphans(existingState, rows)) : {}),
    ...(existingState ? stackInstanceIdCarriedFrom(withoutHeld(existingState)) : {}),
    // `imports` drives the destroy-time strong-reference refusal, so it must be carried.
    ...(existingState?.imports !== undefined && { imports: existingState.imports }),
    ...(existingState?.outputReads !== undefined && { outputReads: existingState.outputReads }),
    // `skippedOutputs` is deliberately NOT carried: refreshed attributes may resolve those keys,
    // and `diff` would wrongly preview them as absent.
    lastModified: Date.now(),
  };
}

/**
 * go-to-k/cdkd#7411 / #7478: the `customResourceStackId` an imported custom
 * resource records. Adopted from a CloudFormation stack (a
 * `--migrate-from-cloudformation` walk, or the auto-mode lookup of a live
 * same-named stack) it is the `StackId` of the stack that owns the resource
 * (`migratedStackIdFor`): the value its handler saw at `Create`. Otherwise a prior record of the SAME
 * physical id keeps its value (the field's carry rule: a re-import keeps the
 * resource), and anything else stays absent, the legacy value. Never set on a
 * non-custom type.
 *
 * @internal Exported for its unit test.
 */
export function importedCustomResourceStackId(
  stackName: string,
  region: string,
  row: { logicalId: string; resourceType: string; physicalId?: string | undefined },
  prior: ResourceState | null | undefined
): string | undefined {
  if (!isCustomResourceType(row.resourceType)) return undefined;
  const migrated = migratedStackIdFor(stackName, region, row.logicalId, row.physicalId);
  if (migrated !== undefined) return migrated;
  if (prior === null || typeof prior !== 'object' || prior.physicalId !== row.physicalId) {
    return undefined;
  }
  return recordedCustomResourceStackIdOf(prior.customResourceStackId);
}

function constructPathField(path: string | undefined): { constructPath?: string } {
  return path === undefined ? {} : { constructPath: path };
}

/**
 * go-to-k/cdkd#5064 phase 2: the name-generation fields of a record `cdkd
 * import` rebuilds over `prior`. Kept verbatim on an unchanged physical id; a
 * resource adopted in place of another records the highest generation the
 * replaced record reached as its high-water mark. A row the import is
 * repairing (unreadable, or holding a malformed generation) contributes
 * nothing: the import is its way out, never a second refusal.
 *
 * @internal Exported for its unit test.
 */
export function importedNameGenerationFields(
  prior: ResourceState | null | undefined,
  row: { logicalId: string; physicalId?: string | undefined },
  retired?: unknown
): Pick<ResourceState, 'nameGeneration' | 'nameGenerationHigh'> {
  const retiredReached = isNameGeneration(retired) ? retired : 0;
  const reachedField = (reached: number): Pick<ResourceState, 'nameGenerationHigh'> =>
    reached === 0 ? {} : { nameGenerationHigh: reached };
  if (prior === null || typeof prior !== 'object') return reachedField(retiredReached);
  try {
    if (prior.physicalId !== row.physicalId) {
      return reachedField(
        Math.max(retiredReached, nameGenerationHighWaterOf(prior, row.logicalId))
      );
    }
    nameGenerationHighWaterOf(prior, row.logicalId);
    return nameGenerationCarriedFrom(prior);
  } catch {
    return reachedField(retiredReached);
  }
}

/** Imported records' properties are unresolved, so compare only against `state`'s own records. */
export function withoutHeld(state: StackState): StackState {
  const carried = { ...state };
  dropHeldSuperseded(carried, state.resources ?? {});
  return carried;
}
