import type { RDSDBProxyTargetGroupProvider } from '../rds-dbproxy-targetgroup-provider.js';
import {
  RegisterDBProxyTargetsCommand,
  DeregisterDBProxyTargetsCommand,
  DescribeDBProxyTargetGroupsCommand,
  ModifyDBProxyTargetGroupCommand,
  AddTagsToResourceCommand,
  RemoveTagsFromResourceCommand,
  DBProxyTargetAlreadyRegisteredFault,
  DBProxyTargetNotFoundFault,
} from '@aws-sdk/client-rds';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { markNonRetryable, markRedactedCause } from '../../../deployment/retryable-errors.js';
import { acceptingOwnReplay } from '../ambiguous-create.js';
import { assertRegionMatch } from '../../region-check.js';
import { requireConfigString } from '../../config-shape.js';
import type { UpdateContext, ResourceUpdateResult } from '../../../types/resource.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { recordedPrincipalsRepair } from '../../iam-policy-targets.js';
import {
  DBPROXY_TAG_OPTIONS,
  DBPROXY_TAGS_WHAT,
  planTagDiff,
  refuseMalformedDesiredTags,
  tagPlanWarning,
} from '../../tag-list.js';
import { unchangedBehindSecretReference } from '../../secret-reference-immutable.js';
import {
  type TargetListKind,
  readTargetLists,
  SECRET_DERIVED_TARGETS_REPAIR,
  readProxyName,
  missingIdentifiers,
} from './shared.js';
import { createMaskedLogSinks } from '../../masked-retry-logger.js';
import { waitForProxyTargetsAvailable } from './settle-wait.js';
import { connectionPoolConfigForUpdate } from './pool-config.js';
import { runSwap } from '../../../deployment/resource-deadline.js';

export async function update(
  this: RDSDBProxyTargetGroupProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  const dbProxyName = readProxyName(properties['DBProxyName']);
  if (!dbProxyName) {
    throw new ProvisioningError(
      `DBProxyName is required for AWS::RDS::DBProxyTargetGroup ${logicalId} update`,
      resourceType,
      logicalId,
      physicalId
    );
  }
  // Warn, don't throw: rollback replays state records through update(), and refusing could block
  // the rollback.
  const targetGroupName = requireConfigString(
    properties['TargetGroupName'],
    'default',
    'AWS::RDS::DBProxyTargetGroup TargetGroupName',
    { onUnusable: (message) => this.logger.warn(message) }
  );

  const exemptedBySecretReference: string[] = [];
  for (const field of ['DBProxyName', 'TargetGroupName']) {
    const oldVal = previousProperties[field];
    // Compare the guarded TargetGroupName: a raw null would trigger a replacement after the
    // warning promised the default.
    const newVal = field === 'TargetGroupName' ? targetGroupName : properties[field];
    const normalize = (v: unknown) =>
      field === 'TargetGroupName' && (v === undefined || v === 'default') ? 'default' : v;
    if (JSON.stringify(normalize(oldVal)) === JSON.stringify(normalize(newVal))) continue;
    if (
      await unchangedBehindSecretReference({
        resourceType,
        key: field,
        desired: newVal,
        previous: oldVal,
        maskSecrets: context?.maskSecrets,
      })
    ) {
      exemptedBySecretReference.push(field);
    } else {
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        `${field} is immutable on AWS::RDS::DBProxyTargetGroup — destroy + redeploy to change it`
      );
    }
  }

  refuseMalformedDesiredTags(
    properties['Tags'],
    resourceType,
    logicalId,
    physicalId,
    'Tags',
    DBPROXY_TAGS_WHAT,
    DBPROXY_TAG_OPTIONS
  );

  // Check region first: proxy names repeat across regions and deregister reads NotFound as
  // success. Resolving an unconfigured region can throw.
  if (context?.expectedRegion) {
    assertRegionMatch(
      await this.getClient().config.region(),
      context.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );
  }

  // Writes go by name, and a rotated secret or rollback replay can resolve to another proxy:
  // confirm the target group ARN first.
  const replayCheck = exemptedBySecretReference.length === 0 && context?.replayingState === true;
  if (exemptedBySecretReference.length > 0 || replayCheck) {
    const fields = replayCheck
      ? 'DBProxyName / TargetGroupName'
      : exemptedBySecretReference.join(' / ');
    const provenance = replayCheck
      ? 'replayed by a rollback, which resolves any secret they come from again'
      : 'secret-derived';
    const base = context?.maskSecrets ?? ((t: string) => t);
    const maskNames = (text: string): string => {
      let out = text;
      for (const name of [dbProxyName, targetGroupName].sort((a, b) => b.length - a.length)) {
        const masked = base(name);
        if (name !== '' && masked !== name) out = out.split(name).join(masked);
      }
      return base(out);
    };
    let liveArn: string | undefined;
    let lookupFailure: unknown;
    try {
      const response = await this.getClient().send(
        new DescribeDBProxyTargetGroupsCommand({
          DBProxyName: dbProxyName,
          TargetGroupName: targetGroupName,
        })
      );
      liveArn = response.TargetGroups?.[0]?.TargetGroupArn;
    } catch (error) {
      const notFound =
        error instanceof Error &&
        (error.name === 'DBProxyNotFoundFault' || error.name === 'DBProxyTargetGroupNotFoundFault');
      if (!notFound) lookupFailure = error ?? new Error('an empty rejection');
      this.logger.debug(
        maskNames(
          `Could not confirm that the resolved names address ${logicalId}'s target group: ` +
            describeAwsFailure(error).detail
        )
      );
    }
    if (lookupFailure !== undefined) {
      // Not ResourceUpdateNotSupportedError: under --replace it causes a replacement. Stamp the
      // cause so a throttle stays retryable.
      const failureClass =
        lookupFailure instanceof Error && lookupFailure.name !== ''
          ? lookupFailure.name
          : 'an unreadable failure';
      const refusal = new ProvisioningError(
        `${fields} of AWS::RDS::DBProxyTargetGroup ${logicalId} is ${provenance}, and whether ` +
          `${replayCheck ? 'the names still address' : 'the value its secret resolves to still addresses'} the recorded target group could ` +
          `not be confirmed (${maskNames(failureClass)}) — re-run once the lookup can succeed`,
        resourceType,
        logicalId,
        physicalId,
        lookupFailure instanceof Error ? lookupFailure : undefined
      );
      markRedactedCause(refusal);
      throw refusal;
    }
    if (liveArn !== physicalId) {
      // Not ResourceUpdateNotSupportedError: a replacement under --replace could register targets
      // on another environment's proxy.
      throw markNonRetryable(
        new ProvisioningError(
          `${fields} of AWS::RDS::DBProxyTargetGroup ${logicalId} is ${provenance}, and ` +
            `${replayCheck ? 'the names now address' : 'the value its secret now resolves to addresses'} ` +
            `${liveArn === undefined ? 'no target group' : 'a different target group'} ` +
            `(${replayCheck ? 'the proxy, or a secret its name comes from, may have changed' : 'the secret may have been rotated'}). ` +
            `cdkd does not move registered targets to another proxy, with or without ` +
            `--replace: ${replayCheck ? 'make the names address the proxy that holds this target group again' : "restore the secret's value to the proxy that holds this target group"}`,
          resourceType,
          logicalId,
          physicalId
        )
      );
    }
  }

  const next = readTargetLists({
    DBClusterIdentifiers: properties['DBClusterIdentifiers'],
    DBInstanceIdentifiers: properties['DBInstanceIdentifiers'],
  });
  let prev = readTargetLists({
    DBClusterIdentifiers: previousProperties['DBClusterIdentifiers'],
    DBInstanceIdentifiers: previousProperties['DBInstanceIdentifiers'],
  });
  const mask = context?.maskSecrets ?? ((t: string) => t);
  // ADD-only when the recorded list is read live: never deregister on its evidence.
  if (
    next.malformed.length === 0 &&
    prev.malformed.length > 0 &&
    prev.malformed.every((k) => prev.secretDerived.includes(k))
  ) {
    let live: Record<TargetListKind, string[]>;
    try {
      live = await this.readLiveTargets(dbProxyName, targetGroupName);
    } catch (error) {
      throw new ProvisioningError(
        `the recorded ${prev.malformed.join(' / ')} of AWS::RDS::DBProxyTargetGroup ${logicalId} ` +
          `is secret-derived and could not be read from the proxy — no target registered or ` +
          `deregistered, and the connection pool left unchanged`,
        resourceType,
        logicalId,
        physicalId,
        error instanceof Error ? error : undefined
      );
    }
    const lists = { ...prev.lists };
    for (const kind of prev.malformed) {
      const extra = missingIdentifiers(live[kind], next.lists[kind]);
      lists[kind] = missingIdentifiers(live[kind], extra);
      if (extra.length > 0) {
        this.logger.warn(
          safeMsg`The recorded ${kind} of DB proxy target group ${logicalId} is secret-derived, so cdkd read it from the proxy; the proxy also holds ${extra.length} target(s) the template does not declare, which cdkd leaves registered.`
        );
      }
    }
    prev = { lists, malformed: [], secretDerived: [] };
  }
  if (next.malformed.length > 0 || prev.malformed.length > 0) {
    const which = [
      ...next.malformed.map((k) => `desired ${k}`),
      ...prev.malformed.map((k) => `recorded ${k}`),
    ];
    throw new ProvisioningError(
      `${which.join(' / ')} of AWS::RDS::DBProxyTargetGroup ${logicalId} is not a list of RDS ` +
        `DB identifiers — no target registered or deregistered, and the connection pool ` +
        `left unchanged` +
        (prev.malformed.length > 0
          ? `: ${recordedPrincipalsRepair(
              prev.malformed,
              prev.secretDerived,
              'RDS DB identifiers',
              SECRET_DERIVED_TARGETS_REPAIR
            )}`
          : ''),
      resourceType,
      logicalId,
      physicalId
    );
  }

  const tagPlan = planTagDiff(previousProperties['Tags'], properties['Tags'], DBPROXY_TAG_OPTIONS);
  const tagWarning = tagPlanWarning(tagPlan, resourceType, logicalId);
  if (tagWarning !== undefined) this.logger.warn(tagWarning);

  const client = this.getClient();

  const newPool = connectionPoolConfigForUpdate(
    properties['ConnectionPoolConfigurationInfo'],
    previousProperties['ConnectionPoolConfigurationInfo'],
    context,
    logicalId,
    (message) => this.logger.warn(mask(message))
  );
  if (newPool !== undefined) {
    this.logger.debug(
      mask(`Updating connection pool config for ${dbProxyName}/${targetGroupName}`)
    );
    try {
      await client.send(
        new ModifyDBProxyTargetGroupCommand({
          DBProxyName: dbProxyName,
          TargetGroupName: targetGroupName,
          ConnectionPoolConfig: newPool as never,
        })
      );
    } catch (error) {
      throw this.wrapError(
        error,
        'UPDATE (pool config)',
        resourceType,
        logicalId,
        physicalId,
        mask
      );
    }
  }

  const clustersToRemove = missingIdentifiers(
    prev.lists.DBClusterIdentifiers,
    next.lists.DBClusterIdentifiers
  );
  const clustersToAdd = missingIdentifiers(
    next.lists.DBClusterIdentifiers,
    prev.lists.DBClusterIdentifiers
  );
  const instancesToRemove = missingIdentifiers(
    prev.lists.DBInstanceIdentifiers,
    next.lists.DBInstanceIdentifiers
  );
  const instancesToAdd = missingIdentifiers(
    next.lists.DBInstanceIdentifiers,
    prev.lists.DBInstanceIdentifiers
  );

  const deregister = async (accepted: () => void): Promise<void> => {
    if (clustersToRemove.length === 0 && instancesToRemove.length === 0) return;
    this.logger.debug(
      mask(
        `Deregistering targets from ${dbProxyName}/${targetGroupName}: ` +
          `clusters=[${clustersToRemove.map(mask).join(',')}], ` +
          `instances=[${instancesToRemove.map(mask).join(',')}]`
      )
    );
    try {
      await client.send(
        new DeregisterDBProxyTargetsCommand({
          DBProxyName: dbProxyName,
          TargetGroupName: targetGroupName,
          DBClusterIdentifiers: clustersToRemove.length > 0 ? clustersToRemove : undefined,
          DBInstanceIdentifiers: instancesToRemove.length > 0 ? instancesToRemove : undefined,
        })
      );
      accepted();
    } catch (error) {
      if (!(error instanceof DBProxyTargetNotFoundFault)) {
        throw this.wrapError(
          error,
          'UPDATE (deregister)',
          resourceType,
          logicalId,
          physicalId,
          mask
        );
      }
    }
  };
  const register = async (): Promise<void> => {
    if (clustersToAdd.length === 0 && instancesToAdd.length === 0) return;
    this.logger.debug(
      mask(
        `Registering targets to ${dbProxyName}/${targetGroupName}: ` +
          `clusters=[${clustersToAdd.map(mask).join(',')}], ` +
          `instances=[${instancesToAdd.map(mask).join(',')}]`
      )
    );
    try {
      // The client that retries a 5xx: after the deregister, one 5xx must not leave the proxy
      // without a target.
      // The wait below confirms each target an earlier attempt registered.
      await acceptingOwnReplay(
        new RegisterDBProxyTargetsCommand({
          DBProxyName: dbProxyName,
          TargetGroupName: targetGroupName,
          DBClusterIdentifiers: clustersToAdd.length > 0 ? clustersToAdd : undefined,
          DBInstanceIdentifiers: instancesToAdd.length > 0 ? instancesToAdd : undefined,
        }),
        (command) => client.send(command),
        (error) => error instanceof DBProxyTargetAlreadyRegisteredFault
      );
    } catch (error) {
      throw this.wrapError(error, 'UPDATE (register)', resourceType, logicalId, physicalId, mask);
    }
  };
  const registered = async (): Promise<void> => {
    if (clustersToAdd.length === 0 && instancesToAdd.length === 0) return;
    await waitForProxyTargetsAvailable(
      client,
      logicalId,
      dbProxyName,
      targetGroupName,
      { clusters: clustersToAdd, instances: instancesToAdd },
      createMaskedLogSinks(this.logger, context?.maskSecrets),
      (error) =>
        this.wrapError(
          error,
          'UPDATE (wait for targets)',
          resourceType,
          logicalId,
          physicalId,
          mask
        )
    );
  };
  // go-to-k/cdkd#8837: the proxy has no target between the two calls, so
  // once a deregister went out the register runs to its end (runSwap); an
  // add alone is ordinary forward work. The wait confirming the register is
  // the swap's caller's.
  await runSwap({
    what: `DBProxyTargetGroup ${logicalId} target change`,
    first: deregister,
    second: register,
  });
  await registered();

  const tagsToRemove = tagPlan.remove;
  const tagsToAdd = [...tagPlan.set].map(([Key, Value]) => ({ Key, Value }));
  if (tagsToRemove.length > 0) {
    try {
      await client.send(
        new RemoveTagsFromResourceCommand({
          ResourceName: physicalId,
          TagKeys: tagsToRemove,
        })
      );
    } catch (error) {
      throw this.wrapError(
        error,
        'UPDATE (remove tags)',
        resourceType,
        logicalId,
        physicalId,
        mask
      );
    }
  }
  if (tagsToAdd.length > 0) {
    try {
      await client.send(
        new AddTagsToResourceCommand({
          ResourceName: physicalId,
          Tags: tagsToAdd,
        })
      );
    } catch (error) {
      throw this.wrapError(error, 'UPDATE (add tags)', resourceType, logicalId, physicalId, mask);
    }
  }

  return { physicalId, wasReplaced: false };
}
