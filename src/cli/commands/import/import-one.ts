import { storedName } from '../../../provisioning/stored-name.js';
import { boundedReadRetry, type BoundedReadRetry } from '../../../deployment/guard-read-retry.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { getLogger } from '../../../utils/logger.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { PartialFailureError } from '../../../utils/error-handler/deploy-errors.js';
import { confirmOrRefuse } from '../confirm-prompt.js';
import {
  hasMaskableValues,
  maskSecretsInText,
  type RecordedSecretValues,
} from '../../../deployment/secret-redaction.js';
import { recordLogOnlyValue } from '../../../deployment/secret-redaction/log-only.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { commandHole } from '../../../utils/pasteable-command.js';
import { remedyLogicalId } from '../../../provisioning/import-helpers.js';
import { logicalIdShown, resourceTypeShown } from '../../../provisioning/composite-id.js';
import type { ResourceImportInput, ResourceImportResult } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import { secretNamePrintingBag } from '../../../deployment/secret-name-needles.js';
import { withPrintingSecrets } from '../../../deployment/resource-secrets-scope.js';
import { importRouteFor } from '../../../provisioning/provider-registry/import-route.js';
import { getPrimaryIdentifierFields } from '../../../provisioning/cc-import-identifier.js';
import { refuseIdOfAnotherAddress, withTakenBranches } from './address-in-id.js';
import { substituteOverrideRefs } from './overrides.js';
import { substituteParentAttributes } from './parent-attributes.js';
import { resolvePseudoParameterIntrinsics } from './pseudo-parameters.js';
import type { ImportOutcome, ImportRow, ImportTask } from './types.js';

function shownPhysicalId(
  physicalId: string,
  bag: RecordedSecretValues
): { physicalIdShown?: string } {
  if (!hasMaskableValues(bag)) return {};
  const shown = maskSecretsInText(physicalId, bag);
  return shown === physicalId ? {} : { physicalIdShown: shown };
}

type LookupRoute = 'sdk' | 'cc-api';

/** Keyed by the command's registry: lookups run one after another across its stacks. */
const lookupRetries = new WeakMap<object, Record<LookupRoute, BoundedReadRetry>>();
const THROTTLED_LOOKUPS_BEFORE_SINGLE_TRIES = 5;

function lookupRetryOf(providerRegistry: object, route: LookupRoute): BoundedReadRetry {
  let retries = lookupRetries.get(providerRegistry);
  if (retries === undefined) {
    retries = {
      sdk: boundedReadRetry(THROTTLED_LOOKUPS_BEFORE_SINGLE_TRIES),
      'cc-api': boundedReadRetry(THROTTLED_LOOKUPS_BEFORE_SINGLE_TRIES),
    };
    lookupRetries.set(providerRegistry, retries);
  }
  return retries[route];
}

export async function importOne(task: ImportTask): Promise<ImportRow> {
  const logger = getLogger();
  const {
    logicalId,
    resource,
    stackName,
    region,
    providerRegistry,
    override,
    overrides,
    overrideFromCloudFormation,
    deployed,
  } = task;

  if (!providerRegistry.hasProvider(resource.Type)) {
    return {
      logicalId,
      resourceType: resource.Type,
      outcome: 'skipped-no-impl',
      reason: 'no provider registered',
    };
  }

  const printingBagWith = (physicalId: string | undefined): RecordedSecretValues =>
    secretNamePrintingBag(logicalId, {
      [logicalId]: {
        resourceType: resource.Type,
        properties: resource.Properties ?? {},
        physicalId: physicalId ?? '',
        attributes: {},
        dependencies: [],
      } as ResourceState,
    });
  let readBag = printingBagWith(override);
  if (task.overrideReadsSecret === true && override !== undefined) {
    // Also record the trailing ARN/path name: AWS error text quotes only that.
    recordLogOnlyValue(readBag, override);
    const tail = override.split(/[:/]/).pop() ?? '';
    if (tail !== override) recordLogOnlyValue(readBag, tail);
  }
  try {
    // Run before Ref substitution, so a `Fn::Join` mixing a pseudo-parameter with a resource `Ref`
    // stays whole; keep it inside the per-resource `try`.
    const pseudoResolved = await resolvePseudoParameterIntrinsics(
      resource.Properties ?? {},
      region
    );
    const imported = task.imported ?? new Map<string, ImportRow>();
    const withParents = async (
      bag: unknown,
      ids: Map<string, string>,
      parents: ReadonlyMap<string, ImportRow>
    ): Promise<Record<string, unknown>> =>
      (await substituteParentAttributes(substituteOverrideRefs(bag, ids), parents)) as Record<
        string,
        unknown
      >;
    const properties = await withParents(pseudoResolved, overrides, imported);
    const inDeployed = <V>(all: ReadonlyMap<string, V>): Map<string, V> =>
      new Map([...all].filter(([id]) => deployed?.siblings.has(id)));
    const deployedResolved =
      deployed === undefined
        ? undefined
        : await withParents(
            await resolvePseudoParameterIntrinsics(
              withTakenBranches(deployed.declared, deployed.conditions),
              region
            ),
            inDeployed(overrides),
            inDeployed(imported)
          );
    // Record the route's layer: a Cloud Control-only type recorded `sdk` slips past
    // --recreate-via-cc-api's refusal.
    const route = importRouteFor(providerRegistry, resource.Type, properties, {
      conditions: task.conditions,
      previous: task.previous,
    });
    const provider = route.provider;
    if (!provider.import) {
      return {
        logicalId,
        resourceType: resource.Type,
        outcome: 'skipped-no-impl',
        reason: `provider does not implement import (yet)`,
      };
    }
    const input: ResourceImportInput = {
      logicalId,
      resourceType: resource.Type,
      stackName,
      region,
      properties,
      ...(override !== undefined && {
        knownPhysicalId: storedName(resource.Type, override),
      }),
      ...(override !== undefined &&
        overrideFromCloudFormation === true && { knownPhysicalIdFromCloudFormation: true }),
      ...(deployedResolved !== undefined && { cloudFormationDeployedProperties: deployedResolved }),
    };
    const sdkProvider =
      override === undefined && route.provisionedBy === 'cc-api'
        ? providerRegistry.getProvider(resource.Type)
        : provider;
    const bridged = sdkProvider !== provider;
    let ccInput = input;
    if (bridged) {
      const found =
        sdkProvider.import === undefined
          ? null
          : await withPrintingSecrets(readBag, () =>
              lookupRetryOf(providerRegistry, 'sdk')(() => sdkProvider.import!(input), logicalId)
            );
      if (!found) return notFoundRow(logicalId, resource.Type);
      readBag = printingBagWith(found.physicalId);
      ccInput = { ...input, knownPhysicalId: found.physicalId };
    }
    let result: ResourceImportResult | null;
    try {
      result = await withPrintingSecrets(readBag, () =>
        lookupRetryOf(providerRegistry, route.provisionedBy)(
          () => provider.import!(ccInput),
          logicalId
        )
      );
    } catch (error) {
      if (!bridged) throw error;
      throw new Error(
        `${routeCause(route)}, and its Cloud Control import failed: ${describeAwsFailure(error).detail}`,
        { cause: error }
      );
    }
    if (!result && bridged) {
      const reason = await ccIdentifierRefusal(logicalId, resource.Type, routeCause(route));
      logger.error(
        safeMsg`Failed to import ${logicalIdShown(logicalId)} (${resourceTypeShown(resource.Type)}): ${reason}`
      );
      return { logicalId, resourceType: resource.Type, outcome: 'failed', reason };
    }
    if (
      !result &&
      override !== undefined &&
      route.provisionedBy === 'cc-api' &&
      providerRegistry.getProvider(resource.Type) !== provider
    ) {
      return {
        logicalId,
        resourceType: resource.Type,
        outcome: 'skipped-not-found',
        reason: await ccIdentifierRefusal(
          logicalId,
          resource.Type,
          routeCause(route),
          overrideFromCloudFormation === true
            ? "CloudFormation's physical id (gone, or not its Cloud Control identifier)"
            : 'that id (gone, or not its Cloud Control identifier)'
        ),
      };
    }
    if (!result) return notFoundRow(logicalId, resource.Type);
    // Cloud Control later addresses by the id itself, whose format differs too.
    if (
      override !== undefined &&
      overrideFromCloudFormation !== true &&
      route.provisionedBy !== 'cc-api'
    ) {
      refuseIdOfAnotherAddress({
        resourceType: resource.Type,
        givenId: override,
        physicalId: result.physicalId,
        properties,
        conditions: task.conditions,
        sibling: (id) => task.siblings?.(id),
      });
    }
    return {
      logicalId,
      resourceType: resource.Type,
      outcome: 'imported',
      physicalId: result.physicalId,
      ...shownPhysicalId(result.physicalId, printingBagWith(result.physicalId)),
      ...(task.overrideReadsSecret === true && { idFromSecret: true }),
      ...(override !== undefined && overrideFromCloudFormation !== true && { idFromUser: true }),
      ...(result.attributesFromAws === true && { attributesFromAws: true }),
      ...(result.attributes !== undefined && { attributes: result.attributes }),
      provisionedBy: route.provisionedBy,
    };
  } catch (error) {
    const msg = maskSecretsInText(describeAwsFailure(error).detail, readBag);
    logger.error(
      `Failed to import ${logicalIdShown(logicalId)} (${resourceTypeShown(resource.Type)}): ${msg}`
    );
    return {
      logicalId,
      resourceType: resource.Type,
      outcome: 'failed',
      reason: msg,
    };
  }
}

function notFoundRow(logicalId: string, resourceType: string): ImportRow {
  return {
    logicalId,
    resourceType,
    outcome: 'skipped-not-found',
    // Keep placeholders quoted (a bare `<physicalId>` redirects when pasted) and name the logical
    // id only if pasteable.
    reason:
      'no matching AWS resource — pass --resource ' +
      `${remedyLogicalId(logicalId)}=${commandHole('physicalId')} ` +
      'to adopt it explicitly',
  };
}

/** Do not print the found id: a name can be taken from a secret. */
async function ccIdentifierRefusal(
  logicalId: string,
  resourceType: string,
  cause: string,
  byWhat = "the id the type's SDK provider found it by"
): Promise<string> {
  const fields = await getPrimaryIdentifierFields(resourceType);
  const identifier =
    fields === undefined || fields.length === 0
      ? 'its Cloud Control identifier'
      : safeMsg`its Cloud Control identifier (${fields.join('|')})`;
  return (
    `${cause}; Cloud Control found nothing by ${byWhat} — pass ` +
    `--resource ${remedyLogicalId(logicalId)}=${commandHole('physicalId')} with ${identifier} ` +
    'to adopt it'
  );
}

function routeCause(route: { ccRouteReason?: { properties: string[] } }): string {
  return route.ccRouteReason === undefined
    ? 'its state record is on Cloud Control, where a deploy keeps it'
    : safeMsg`the template declares ${route.ccRouteReason.properties.join(', ')}, which the ` +
        `type's SDK provider leaves to Cloud Control, so a deploy manages this resource through Cloud Control`;
}

export function warnMigrationOrphans(
  logger: ReturnType<typeof getLogger>,
  total: number,
  imported: number,
  where?: string
): void {
  const orphaned = total - imported;
  if (orphaned <= 0) return;
  logger.warn(
    `--migrate-from-cloudformation: ${orphaned} of ${total} ` +
      `template resource(s)${where ? safeMsg` in ${where}` : ''} were NOT imported into cdkd. After the ` +
      `CloudFormation stack is retired, those resources remain in AWS ` +
      `but are unmanaged by both CloudFormation and cdkd.`
  );
}

export function refuseLostReplacedRows(lost: string[], written: string): void {
  if (lost.length === 0) return;
  throw new Error(
    safeMsg`--migrate-from-cloudformation: after CloudFormation replaced resources, ` +
      safeMsg`${lost.map((id) => logicalIdShown(id)).join(', ')} could no longer be imported. ` +
      `${written} Re-run the same command once the new resource is readable: the re-run ` +
      `runs no update, so it cannot tell the resource was replaced, and a resource it ` +
      `still cannot import is left managed by neither tool after the stack is retired.`
  );
}

export function printSummary(rows: ImportRow[]): void {
  const logger = getLogger();
  const counts = {
    imported: 0,
    'skipped-no-impl': 0,
    'skipped-not-found': 0,
    'skipped-out-of-scope': 0,
    failed: 0,
  } as Record<ImportOutcome, number>;

  logger.info('');
  logger.info('Import plan:');
  for (const r of rows) {
    counts[r.outcome]++;
    const tag = formatOutcome(r.outcome);
    const detail =
      r.outcome === 'imported'
        ? ` (${r.physicalIdShown ?? displayPhysicalId(r.resourceType, r.physicalId)})` +
          (r.note !== undefined ? ` — ${r.note}` : '')
        : r.reason
          ? ` — ${r.reason}`
          : '';
    logger.info(
      `  ${tag} ${logicalIdShown(r.logicalId)} (${resourceTypeShown(r.resourceType)})${detail}`
    );
  }
  const removedFromCode = rows.filter((r) => r.outcome === 'imported' && r.deployedOnly === true);
  logger.info('');
  logger.info(
    `Summary: ${counts.imported} imported` +
      (removedFromCode.length > 0
        ? ` (${removedFromCode.length} of them removed from the code, for the next deploy to remove)`
        : '') +
      `, ${counts['skipped-not-found']} not found, ` +
      `${counts['skipped-no-impl']} unsupported, ` +
      `${counts['skipped-out-of-scope']} out of scope, ${counts.failed} failed`
  );
}

function formatOutcome(outcome: ImportOutcome): string {
  switch (outcome) {
    case 'imported':
      return '✓';
    case 'skipped-not-found':
      return '·';
    case 'skipped-no-impl':
      return '?';
    case 'skipped-out-of-scope':
      return '-';
    case 'failed':
      return '✗';
  }
}

/** Call only when --yes is unset: confirmOrRefuse refuses in non-interactive runs. */
export async function confirmPrompt(prompt: string): Promise<boolean> {
  return confirmOrRefuse(prompt, {
    refusal:
      'The cdkd import confirmation prompt cannot run in a non-interactive ' +
      'environment. Pass -y / --yes to confirm the state write, or run the command ' +
      'from a real terminal.',
  });
}

/** A row the automatic mode does not find is a resource the deploy will create, not a failure. */
export function refuseIncompleteImport(
  rows: readonly ImportRow[],
  named: ReadonlySet<string>,
  failedInChildren: readonly string[] = []
): void {
  const missed = rows
    .filter((r) => r.outcome === 'failed' || (named.has(r.logicalId) && r.outcome !== 'imported'))
    .map((r) => logicalIdShown(r.logicalId))
    .concat(failedInChildren);
  if (missed.length === 0) return;
  throw new PartialFailureError(
    `${missed.length} resource(s) were not imported: ${missed.join(', ')}. The output above gives ` +
      `each reason. Fix it and import them before the next deploy, which would create a new ` +
      `resource for each one that has no record in state.`
  );
}
