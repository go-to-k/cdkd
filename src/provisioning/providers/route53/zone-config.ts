import type { Route53Provider } from '../route53-provider.js';
import {
  GetHostedZoneCommand,
  ChangeTagsForResourceCommand,
  AssociateVPCWithHostedZoneCommand,
  type AssociateVPCWithHostedZoneCommandOutput,
  DisassociateVPCFromHostedZoneCommand,
  CreateQueryLoggingConfigCommand,
  DeleteQueryLoggingConfigCommand,
  ListQueryLoggingConfigsCommand,
  type VPCRegion,
} from '@aws-sdk/client-route-53';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { isRefusedByName, type DeleteProgress } from '../../delete-started.js';
import type { UpdateContext } from '../../../types/resource.js';
import { declaredVpcIds, sentence } from './shared.js';
import { createMaskedLogSinks } from '../../masked-retry-logger.js';
import { changeIdOf, waitForRoute53ChangeInsync } from './change-wait.js';
import { acceptingOwnReplay } from '../ambiguous-create.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

export async function applyHostedZoneTags(
  this: Route53Provider,
  zoneId: string,
  properties: Record<string, unknown>,
  logicalId: string,
  previousProperties?: Record<string, unknown>,
  mask?: (text: string) => string
): Promise<void> {
  // A list the reader had to shorten is not a removal: acting on it would untag a live zone.
  const desiredRaw = properties['HostedZoneTags'];
  if (desiredRaw != null && !Array.isArray(desiredRaw)) {
    this.logger.warn(
      `AWS::Route53::HostedZone HostedZoneTags must be an array on ${logicalId}; ` +
        `ignoring it and leaving the live tags untouched (no tag is added or removed)`
    );
    return;
  }

  const tags = this.readHostedZoneTags(properties);
  if (Array.isArray(desiredRaw) && tags.length !== desiredRaw.length) {
    this.logger.warn(
      `AWS::Route53::HostedZone HostedZoneTags on ${logicalId} carries ` +
        `${desiredRaw.length - tags.length} entr(y|ies) with a non-string Key or Value ` +
        `(check for an unresolved intrinsic); leaving the live tags untouched rather than ` +
        `applying a partial set or removing the tags those entries name`
    );
    return;
  }

  const previousTags = previousProperties ? this.readHostedZoneTags(previousProperties) : undefined;

  const desiredKeys = new Set(tags.map((t) => t.Key));
  const removeTagKeys = [
    ...new Set(
      (previousTags ?? [])
        .map((t) => t.Key)
        .filter((key) => key.length > 0 && !desiredKeys.has(key))
    ),
  ];

  if (tags.length === 0 && removeTagKeys.length === 0) return;

  try {
    await this.getClient().send(
      new ChangeTagsForResourceCommand({
        ResourceType: 'hostedzone',
        ResourceId: zoneId,
        ...(tags.length > 0 && {
          AddTags: tags.map((t) => ({ Key: t.Key, Value: t.Value })),
        }),
        ...(removeTagKeys.length > 0 && { RemoveTagKeys: removeTagKeys }),
      })
    );
    this.logger.debug(
      `Applied ${tags.length} tag(s) and removed ${removeTagKeys.length} tag(s) on hosted zone ${logicalId}`
    );
  } catch (error) {
    const detail = describeAwsFailure(error).detail;
    // A failed removal must throw: state drops the tag, so it is never retried. A failed add
    // retries on the next deploy.
    if (removeTagKeys.length > 0) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to remove tag(s) ${removeTagKeys.join(', ')} from hosted zone ${logicalId}: ` +
              `${sentence(text)} The removal will NOT be retried on the next deploy (state no ` +
              `longer records the tag), so it is reported instead of ignored.`,
            'AWS::Route53::HostedZone',
            logicalId,
            zoneId,
            cause
          )
      );
    }
    // Masked: AWS can echo a resolved tag value back.
    const m = mask ?? ((text: string) => text);
    this.logger.warn(m(`Failed to apply tags to hosted zone ${logicalId}: ${m(detail)}`));
  }
}

/** Validate Value too: one bad tag fails the whole call, removals included. */
export function readHostedZoneTags(
  this: Route53Provider,
  properties: Record<string, unknown>
): Array<{ Key: string; Value: string }> {
  const tags = properties['HostedZoneTags'];
  if (!Array.isArray(tags)) return [];
  return tags.filter((t): t is { Key: string; Value: string } => {
    if (typeof t !== 'object' || t === null) return false;
    const entry = t as { Key?: unknown; Value?: unknown };
    return typeof entry.Key === 'string' && typeof entry.Value === 'string';
  });
}

export async function applyQueryLoggingConfig(
  this: Route53Provider,
  zoneId: string,
  properties: Record<string, unknown>,
  logicalId: string,
  previousProperties?: Record<string, unknown>,
  mask?: (text: string) => string,
  markUnsettled?: (propertyName: string) => void
): Promise<void> {
  const cloudWatchLogsLogGroupArn = this.readQueryLogGroupArn(properties);

  // A malformed block is not a removal; `{}` is one, being what readHostedZone emits for "no
  // config".
  const desiredBlock = properties['QueryLoggingConfig'];
  const desiredBlockIsObject =
    typeof desiredBlock === 'object' && desiredBlock !== null && !Array.isArray(desiredBlock);
  const desiredArnPresent =
    desiredBlockIsObject &&
    (desiredBlock as Record<string, unknown>)['CloudWatchLogsLogGroupArn'] !== undefined;
  const desiredUnusable =
    cloudWatchLogsLogGroupArn === undefined &&
    desiredBlock != null &&
    (!desiredBlockIsObject || desiredArnPresent);

  if (desiredUnusable) {
    this.logger.warn(
      `AWS::Route53::HostedZone QueryLoggingConfig on ${logicalId} carries no usable ` +
        `CloudWatchLogsLogGroupArn; leaving the live query logging config untouched ` +
        `(omit the block entirely to delete it)`
    );
    return;
  }

  if (cloudWatchLogsLogGroupArn === undefined) {
    if (previousProperties !== undefined && this.readQueryLogGroupArn(previousProperties)) {
      this.logger.debug(
        `QueryLoggingConfig removed from template for hosted zone ${logicalId}; deleting the live config`
      );
      // The delete swallows failures, so verify it: state drops the config and the removal is
      // never retried.
      markUnsettled?.('QueryLoggingConfig');
      await this.deleteQueryLoggingConfigForZone(zoneId, logicalId);
      const remaining = await this.listQueryLoggingConfigIds(zoneId);
      if (remaining.length > 0) {
        throw new ProvisioningError(
          `QueryLoggingConfig was removed from the template for hosted zone ${logicalId} but ` +
            `the live config (${remaining.join(', ')}) is still present. The removal will NOT ` +
            `be retried on the next deploy (state no longer records the property), so it is ` +
            `reported instead of ignored.`,
          'AWS::Route53::HostedZone',
          logicalId,
          zoneId
        );
      }
    }
    return;
  }

  // The replacement is not atomic, so skip it when unchanged.
  if (
    previousProperties !== undefined &&
    this.readQueryLogGroupArn(previousProperties) === cloudWatchLogsLogGroupArn
  ) {
    return;
  }

  try {
    // Mark before deleting: a failed create leaves no config, which an unchanged template cannot
    // reveal.
    markUnsettled?.('QueryLoggingConfig');
    await this.deleteQueryLoggingConfigForZone(zoneId, logicalId);

    await this.getClient().send(
      new CreateQueryLoggingConfigCommand({
        HostedZoneId: zoneId,
        CloudWatchLogsLogGroupArn: cloudWatchLogsLogGroupArn,
      })
    );
    this.logger.debug(`Applied query logging config to hosted zone ${logicalId}`);
  } catch (error) {
    // On update the old config may be what exists, its delete swallowed: only one that names the
    // declared log group is what an earlier attempt of this call made.
    if (
      error instanceof Error &&
      error.name === 'QueryLoggingConfigAlreadyExists' &&
      (previousProperties === undefined ||
        (await zoneLogsTo(this, zoneId, cloudWatchLogsLogGroupArn)))
    ) {
      this.logger.debug(`Query logging config already exists for hosted zone ${logicalId}`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to apply query logging config to hosted zone ${logicalId}: ${text}`,
          'AWS::Route53::HostedZone',
          logicalId,
          zoneId,
          cause
        )
    );
  }
}

async function zoneLogsTo(
  provider: Route53Provider,
  zoneId: string,
  logGroupArn: string
): Promise<boolean> {
  try {
    const { QueryLoggingConfigs: configs } = await provider
      .getClient()
      .send(new ListQueryLoggingConfigsCommand({ HostedZoneId: zoneId }));
    return (configs ?? []).some((config) => config.CloudWatchLogsLogGroupArn === logGroupArn);
  } catch {
    return false;
  }
}

export function readQueryLogGroupArn(
  this: Route53Provider,
  properties: Record<string, unknown>
): string | undefined {
  const config = properties['QueryLoggingConfig'];
  if (typeof config !== 'object' || config === null || Array.isArray(config)) return undefined;
  const arn = (config as Record<string, unknown>)['CloudWatchLogsLogGroupArn'];
  return typeof arn === 'string' && arn.length > 0 ? arn : undefined;
}

export async function listQueryLoggingConfigIds(
  this: Route53Provider,
  zoneId: string
): Promise<string[]> {
  try {
    const response = await this.getClient().send(
      new ListQueryLoggingConfigsCommand({ HostedZoneId: zoneId })
    );
    return (response.QueryLoggingConfigs ?? [])
      .map((config) => config.Id)
      .filter((id): id is string => typeof id === 'string');
  } catch (error) {
    if (
      error instanceof Error &&
      (error.name === 'NoSuchHostedZone' || error.name === 'NoSuchQueryLoggingConfig')
    ) {
      return [];
    }
    throw error;
  }
}

export async function deleteQueryLoggingConfigForZone(
  this: Route53Provider,
  zoneId: string,
  logicalId: string,
  progress?: DeleteProgress
): Promise<void> {
  try {
    const listResponse = await this.getClient().send(
      new ListQueryLoggingConfigsCommand({ HostedZoneId: zoneId })
    );
    const configs = listResponse.QueryLoggingConfigs ?? [];
    for (const config of configs) {
      throwIfDeadlineExpired();
      if (config.Id) {
        // Set before the call: a failure is swallowed and the delete may still have landed.
        const before = progress?.stripped;
        if (progress) progress.stripped = true;
        try {
          await this.getClient().send(new DeleteQueryLoggingConfigCommand({ Id: config.Id }));
        } catch (deleteError) {
          if (progress && before !== undefined && isRefusedByName(deleteError)) {
            progress.stripped = before;
          }
          throw deleteError;
        }
        this.logger.debug(`Deleted query logging config ${config.Id} for hosted zone ${logicalId}`);
      }
    }
  } catch (error) {
    if (
      error instanceof Error &&
      (error.name === 'NoSuchHostedZone' || error.name === 'NoSuchQueryLoggingConfig')
    ) {
      return;
    }
    this.logger.warn(
      `Failed to delete query logging config for hosted zone ${logicalId}: ${describeAwsFailure(error).detail}`
    );
  }
}

export function associateVpc(
  provider: Route53Provider,
  zoneId: string,
  vpc: { VPCId: string; VPCRegion: VPCRegion | undefined }
): Promise<AssociateVPCWithHostedZoneCommandOutput | undefined> {
  const client = provider.getClient();
  return acceptingOwnReplay(
    new AssociateVPCWithHostedZoneCommand({ HostedZoneId: zoneId, VPC: vpc }),
    (command) => client.send(command),
    // The refusal is the same for another zone of the domain that holds the VPC.
    async () => {
      const zone = await client
        .send(new GetHostedZoneCommand({ Id: zoneId }))
        .catch(() => undefined);
      return zone?.VPCs?.some((held) => held.VPCId === vpc.VPCId) === true;
    }
  );
}

export async function syncVPCAssociations(
  this: Route53Provider,
  zoneId: string,
  properties: Record<string, unknown>,
  logicalId: string,
  previousProperties: Record<string, unknown>,
  mask?: (text: string) => string,
  marks?: Pick<UpdateContext, 'markUnsettled' | 'markAttempted'>
): Promise<void> {
  const desiredVpcs = properties['VPCs'] as Array<Record<string, unknown>> | undefined;
  if (!desiredVpcs || desiredVpcs.length === 0) return;

  try {
    const getResponse = await this.getClient().send(new GetHostedZoneCommand({ Id: zoneId }));
    const currentVpcs = getResponse.VPCs ?? [];

    const currentVpcIds = new Set(currentVpcs.map((v) => v.VPCId));
    const desiredVpcIds = new Set(desiredVpcs.map((v) => v['VPCId'] as string));
    const changeIds: Array<string | undefined> = [];

    for (const vpc of desiredVpcs) {
      const vpcId = vpc['VPCId'] as string;
      if (!currentVpcIds.has(vpcId)) {
        this.logger.debug(`Associating VPC ${vpcId} with hosted zone ${zoneId}`);
        marks?.markUnsettled?.('VPCs');
        throwIfDeadlineExpired();
        const associated = await associateVpc(this, zoneId, {
          VPCId: vpcId,
          VPCRegion: vpc['VPCRegion'] as VPCRegion | undefined,
        });
        marks?.markAttempted?.('VPCs', [vpcId]);
        currentVpcIds.add(vpcId);
        changeIds.push(changeIdOf(associated));
      }
    }

    // Remove only previously declared VPCs, and only after associating the desired ones, so the
    // zone is never emptied.
    const previousVpcIds = new Set(declaredVpcIds(previousProperties['VPCs']));
    for (const vpc of currentVpcs) {
      if (vpc.VPCId && previousVpcIds.has(vpc.VPCId) && !desiredVpcIds.has(vpc.VPCId)) {
        this.logger.debug(`Disassociating VPC ${vpc.VPCId} from hosted zone ${zoneId}`);
        marks?.markUnsettled?.('VPCs');
        throwIfDeadlineExpired();
        const disassociated = await this.getClient().send(
          new DisassociateVPCFromHostedZoneCommand({
            HostedZoneId: zoneId,
            VPC: {
              VPCId: vpc.VPCId,
              VPCRegion: vpc.VPCRegion,
            },
          })
        );
        changeIds.push(changeIdOf(disassociated));
      }
    }

    if (process.env['CDKD_FULL_WAIT'] === 'true') {
      const log = createMaskedLogSinks(this.logger, mask);
      for (const changeId of changeIds) {
        await waitForRoute53ChangeInsync(
          this.getClient(),
          changeId,
          `hosted zone ${logicalId} VPC association`,
          log
        );
      }
      // The wait only warns at the deadline, so stop here before the next write.
      throwIfDeadlineExpired();
    }
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to sync VPC associations for hosted zone ${logicalId}: ${text}`,
          'AWS::Route53::HostedZone',
          logicalId,
          zoneId,
          cause
        )
    );
  }
}
