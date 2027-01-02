import { cdkdRemedy } from '../../utils/pasteable-command.js';
import { isDeepStrictEqual } from 'node:util';
import { refuseHeldCreateKey } from '../../provisioning/cloud-control/create-held-key.js';
import type { CloudControlProvider } from '../../provisioning/cloud-control-provider.js';
import type { ProvisionedBy } from '../../provisioning/provider-registry.js';
import type { ResourceProvider } from '../../types/resource.js';
import { safeMsg } from '../../utils/display-safe.js';
import type { DeployEngine } from '../deploy-engine.js';
import { displacedPhysicalIdShown } from '../nested-child-journal.js';
import type { FailedOperation } from '../rollback-executor.js';
import { redactOperationsForJournal } from './rollback.js';

export async function resumeAbandonedCreate(
  engine: DeployEngine,
  args: {
    logicalId: string;
    resourceType: string;
    stackName: string;
    resolvedProps: Record<string, unknown>;
    createProps: Record<string, unknown>;
    createProvider: ResourceProvider;
    createdVia: ProvisionedBy;
    maskSecrets: (text: string) => string;
  }
): Promise<Awaited<ReturnType<ResourceProvider['create']>> | undefined> {
  const { logicalId, resourceType } = args;
  const resumed = engine.resumedCreates.get(logicalId);
  if (resumed === undefined || resumed.taken || resumed.resourceType !== resourceType) {
    return undefined;
  }
  const reader = args.createProvider as Partial<CloudControlProvider>;
  if (args.createdVia !== 'cc-api' || typeof reader.resumeCreatedResource !== 'function') {
    return undefined;
  }
  // Only a resource proven to be that CREATE's gets here: a NAME may now belong to someone else.
  const probe: FailedOperation = {
    logicalId,
    changeType: 'CREATE',
    resourceType,
    attemptedProperties: args.resolvedProps,
  };
  const [redacted] = redactOperationsForJournal(engine.rollbackDeps(), [
    probe,
  ]) as FailedOperation[];
  const sentNow = redacted?.attemptedProperties;
  const asJson = (value: unknown): unknown =>
    value === undefined ? undefined : (JSON.parse(JSON.stringify(value)) as unknown);
  if (!isDeepStrictEqual(asJson(sentNow), asJson(resumed.attemptedProperties))) {
    engine.logger.warn(
      safeMsg`${logicalId}: the template changed since the CREATE cdkd stopped waiting for, so ` +
        'this deploy creates the resource again; the one that CREATE made is kept in the rollback ' +
        'journal as a resource the failed deploy created.' +
        (resumed.createdWithin === undefined
          ? ''
          : ` If this create fails because the name is taken, import that resource with ${cdkdRemedy('cdkd import')} or delete it in AWS, and run it again.`)
    );
    return undefined;
  }
  refuseHeldCreateKey(logicalId, resourceType, resumed.identifier, 'success');
  const { createdWithin: ran } = resumed;
  if (ran !== undefined) {
    // Checked at the deploy's start; the name can have changed hands while dependencies deployed.
    const proof = await reader.createdByRequest?.(
      resourceType,
      resumed.identifier,
      ran.acceptedAt,
      ran.completedAt
    );
    if (proof !== true) {
      if (proof !== 'unanswered') resumed.gone = true;
      engine.logger.warn(
        safeMsg`${logicalId}: cdkd can no longer prove that the resource under this name is the one ` +
          'the earlier CREATE made, so it does not take it over; creating it as usual.'
      );
      return undefined;
    }
  }
  let result: Awaited<ReturnType<ResourceProvider['create']>>;
  try {
    result = await engine.withRetry(
      () =>
        reader.resumeCreatedResource!(
          logicalId,
          resourceType,
          resumed.identifier,
          args.createProps,
          {
            maskSecrets: args.maskSecrets,
          }
        ),
      logicalId,
      undefined,
      undefined,
      args.createProvider
    );
  } catch (error) {
    if ((error as { resumedResourceGone?: unknown }).resumedResourceGone !== true) throw error;
    resumed.gone = true;
    engine.logger.warn(
      safeMsg`${logicalId}: the resource the earlier CREATE made no longer exists; creating it as usual.`
    );
    return undefined;
  }
  // The token stays journaled until the state holding the resource is saved, so if this run dies
  // first the next run can still find the resource.
  resumed.taken = true;
  const shown =
    displacedPhysicalIdShown(
      {
        logicalId,
        changeType: 'CREATE',
        resourceType,
        physicalId: resumed.identifier,
        attemptedProperties: resumed.attemptedProperties,
      },
      engine.logger,
      resumed.identifier
    ) ?? 'the resource';
  engine.logger.info(
    safeMsg`${logicalId}: took over ${shown}, the resource the earlier CREATE made, instead of ` +
      'creating another.'
  );
  return result;
}
