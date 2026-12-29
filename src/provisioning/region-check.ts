import { ProvisioningError } from '../utils/error-handler.js';
import type { SecretPrincipalRetryMemo } from './secret-principal-resolution.js';
import type { InlinePolicyClaimed, SecretMaskingContext } from '../types/resource.js';
import type {
  NoEchoDeleteValues,
  TemplateNoEchoReresolver,
} from '../deployment/noecho-delete-reresolution.js';

export interface DeleteContext extends SecretMaskingContext {
  expectedRegion?: string | undefined;

  /**
   * Told when the delete returns having removed nothing: the resource was already gone, or another
   * record holds it. Only `deleteOldFirst` passes it.
   */
  onNothingRemoved?: (() => void) | undefined;

  /** Told when an answer proves nothing about what an earlier send removed (a resend's miss). */
  onMayHaveRemoved?: (() => void) | undefined;

  /**
   * If true, flip deletion protection off before deleting (idempotent, so always issue it);
   * otherwise never touch it.
   */
  removeProtection?: boolean;

  /**
   * Explicit consent to destroy contained data: set only under `--force-stateful-recreation`,
   * never by destroy.
   */
  forceDataDelete?: boolean;

  remnantOfFailedCreate?: boolean;

  inlinePolicyClaimed?: InlinePolicyClaimed | undefined;

  /**
   * When set, the provider MUST take this final snapshot atomically with the delete; DBCluster
   * member instances take none, as in CFn.
   */
  finalSnapshotIdentifier?: string;

  /**
   * Policy governing THIS delete (`UpdateReplacePolicy` on a replacement). Absent means the CFn
   * default, `Snapshot` for some RDS types.
   */
  deletionPolicy?: string | undefined;

  /**
   * Never set on a deploy, even via the destroy runner: deploy DELETEs run after CREATEs and could
   * strip the new attachment. One `retryMemo` per resource.
   */
  resolveSecretDerivedPrincipals?:
    | {
        importedProducerRegions: readonly string[];
        producerRegionsIncomplete?: boolean;
        retryMemo?: SecretPrincipalRetryMemo;
        recordedRegions?: ReadonlyMap<string, string>;
        recordedTrims?: import('../deployment/trimmed-references.js').ReferenceTrims;
      }
    | undefined;

  /**
   * Set only by ManagedPolicy's in-`update()` replacement; other deletes refuse undeclared
   * principals, as CloudFormation does.
   */
  detachUndeclaredPrincipals?: boolean;

  skipFinalSnapshot?: boolean | undefined;

  /** Absent or missing key: delete by name. Compare only non-secret, AWS-generated ids. */
  recordedAttributes?: Readonly<Record<string, unknown>> | undefined;

  recordedCreateOnlyDrops?: readonly string[] | undefined;

  recordedNoEchoLeaves?: readonly (readonly (string | number)[])[] | undefined;

  recordedTypedPayloadLeaves?: readonly (readonly (string | number)[])[] | undefined;

  recordedCustomResourceStackId?: string | undefined;

  /** What an earlier update left in AWS outside the resource, by name; absent when nothing. */
  owedItems?: ReadonlyMap<string, ReadonlySet<string>> | undefined;

  /** In memory only: never persist, log, or put in an error. */
  noEchoDeleteValues?: NoEchoDeleteValues | undefined;

  noEchoReresolver?: TemplateNoEchoReresolver | undefined;

  /**
   * Whole-stack destroy only: an unconfirmable delete then keeps its record, while a deploy warns
   * and drops it. Never set it on a deploy.
   */
  stackDestroy?: boolean | undefined;

  /**
   * A skipped (unconfirmed) delete of a superseded copy drops its record, so a skip warning must
   * not promise a kept record or retry; a failed delete keeps it.
   */
  supersededCopy?: boolean | undefined;

  /** The record under this logical id names another, live resource: never advise dropping it. */
  recordNamesAnother?: boolean | undefined;

  /**
   * Set only where the stack's own holders move to a replacement or belong to the rolled-back run.
   * Absent (refuse holders) is safe.
   */
  stackHoldersStillAttached?: boolean | undefined;

  /**
   * For printing only: never use it to judge whether a value is secret-derived. Absent, mask with
   * `maskSecrets` alone.
   */
  maskStackSecretNames?: ((text: string) => string) | undefined;

  /**
   * Deleting a failed CREATE's leftover: on a shared target, remove only what still matches the
   * attempted `properties`.
   */
  failedCreateOrphan?: boolean | undefined;

  failedCreateTableId?: string | undefined;

  /**
   * Set when the same logical id is created with these properties right after this delete. They can
   * hold plaintext secrets: compare only, never log.
   */
  recreatedAs?: Readonly<Record<string, unknown>> | undefined;

  resolveAttemptedProperties?: (() => Promise<Record<string, unknown> | undefined>) | undefined;

  /**
   * Records this deploy wrote: reads of their targets may be stale (SQS up to 60s), so leave those
   * targets.
   */
  writtenThisRun?:
    | ReadonlyArray<{
        resourceType?: unknown;
        physicalId?: unknown;
        attributes?: unknown;
        properties?: unknown;
      }>
    | undefined;
}

export function holderRefusalRun(context: DeleteContext | undefined): {
  noun: string;
  again: string;
  rerun: string;
} {
  return context?.stackDestroy === true
    ? { noun: 'destroy', again: 'destroy again', rerun: 'run the destroy again' }
    : { noun: 'run', again: 'run the command again', rerun: 'run the command again' };
}

/** For printed messages only; never use it to judge a value. */
export function holderRefusalMask(
  context: DeleteContext | undefined,
  mask: (text: string) => string
): (text: string) => string {
  const stack = context?.maskStackSecretNames;
  return stack === undefined ? mask : (text) => mask(stack(text));
}

export type RegionCheckPhase = 'not-found' | 'pre-delete' | 'pre-update';

export function assertRegionMatch(
  clientRegion: string | undefined,
  expectedRegion: string | undefined,
  resourceType: string,
  logicalId: string,
  physicalId?: string,
  phase: RegionCheckPhase = 'not-found',
  endpoint: 'regional' | 'global' = 'regional'
): void {
  if (!expectedRegion) {
    return;
  }

  if (!clientRegion) {
    throw new ProvisioningError(
      phase === 'not-found'
        ? `Refusing to treat NotFound as idempotent delete success for ${logicalId} ` +
            `(${resourceType}): AWS client region is unknown but stack state expects ` +
            `${expectedRegion}. The resource may exist in ${expectedRegion} and would ` +
            `be silently removed from state if this NotFound were trusted.`
        : `Refusing to ${phaseVerb(phase)} ${logicalId} (${resourceType}): AWS client ` +
            `region is unknown but stack state records the resource in ${expectedRegion}. ` +
            (endpoint === 'global'
              ? `cdkd cannot confirm that this client was built for the stack this record ` +
                `belongs to, so the ${phaseVerb(phase)} is not issued. Point the `
              : `cdkd cannot confirm that the physical id recorded in state names the resource ` +
                `this client would act on, so the ${phaseVerb(phase)} is not issued. Point the `) +
            `AWS client at ${expectedRegion} (AWS_REGION or your AWS profile) and re-run.`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  if (clientRegion !== expectedRegion) {
    throw new ProvisioningError(
      phase === 'not-found'
        ? `Refusing to treat NotFound as idempotent delete success for ${logicalId} ` +
            `(${resourceType}): AWS client region ${clientRegion} does not match stack ` +
            `state region ${expectedRegion}. The resource likely still exists in ` +
            `${expectedRegion}; rerun the destroy with the correct region (e.g. ` +
            `--region ${expectedRegion}).`
        : `Refusing to ${phaseVerb(phase)} ${logicalId} (${resourceType}): AWS client ` +
            `region ${clientRegion} does not match stack state region ${expectedRegion}. ` +
            (endpoint === 'global'
              ? `This service has one global endpoint, so the call would reach the same ` +
                `resource, but a client in ${clientRegion} was not built for the stack ` +
                `this ${expectedRegion} record belongs to, so the ${phaseVerb(phase)} is ` +
                `not issued. `
              : `The physical id recorded in cdkd state names a resource in ${expectedRegion}, ` +
                `so this ${phaseVerb(phase)} would act on whatever carries that id in ` +
                `${clientRegion} instead — which for a name-shaped physical id is a different ` +
                `resource that usually exists. `) +
            `Point the AWS client at ${expectedRegion} ` +
            `(AWS_REGION or your AWS profile) and re-run; when the run spans several ` +
            `regions at once (cdkd drift --all), select the stacks in one region per run, ` +
            `because no single client region is correct for all of them. If the recorded ` +
            `region is the wrong one, correct the state record (cdkd state show).`,
      resourceType,
      logicalId,
      physicalId
    );
  }
}

function phaseVerb(phase: Exclude<RegionCheckPhase, 'not-found'>): string {
  return phase === 'pre-update' ? 'update' : 'delete';
}
