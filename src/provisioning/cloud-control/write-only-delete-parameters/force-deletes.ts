import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import type { DirectDelete } from '../write-only-delete-parameters.js';
import { deleteThenWaitGone, statusOrGone } from './direct-delete-wait.js';

/**
 * go-to-k/cdkd#7515: the force / skip-in-use delete options Cloud Control
 * `DeleteResource` drops. CloudFormation hands the delete handler the
 * template's write-only value; through Cloud Control the handler deletes with
 * the service default, which refuses a resource in use (a destroy failure) or
 * leaves behind what the template asked to remove. When the record declares
 * the option, these send the service's own delete with it and wait until the
 * resource is gone.
 */

/** A CloudFormation boolean the template declared `true` (`"true"` from a parameter). */
function declaredTrue(value: unknown): boolean {
  return value === true || (typeof value === 'string' && value.trim().toLowerCase() === 'true');
}

/**
 * A `|`-joined Cloud Control identifier's two parts. Another arity is refused
 * before any call: falling back to `DeleteResource` would silently drop the
 * declared option (an `APPLY` protection check among them).
 */
function twoPartId(physicalId: string, what: string): [string, string] {
  const parts = physicalId.split('|');
  if (parts.length === 2 && parts[0] !== '' && parts[1] !== '') return [parts[0]!, parts[1]!];
  throw markNonRetryable(
    new Error(
      `${what}: its recorded identifier is not the two-part '<a>|<b>' Cloud Control id, so ` +
        `cdkd cannot send its declared delete option. Repair the record, or remove the ` +
        `resource by hand and drop the record with 'cdkd state orphan'.`
    )
  );
}

/**
 * `AWS::CodeBuild::ReportGroup` `DeleteReports`: without it, CodeBuild
 * refuses to delete a report group holding reports. The Cloud Control
 * identifier is the report group ARN.
 */
export const codeBuildReportGroupDeleteReports: DirectDelete = {
  applies: (properties) => declaredTrue(properties?.['DeleteReports']),
  run: async ({ region, physicalId, logger }) => {
    const { CodeBuildClient, DeleteReportGroupCommand, BatchGetReportGroupsCommand } =
      await import('@aws-sdk/client-codebuild');
    const client = new CodeBuildClient({ ...ambientClientDefaults(), region });
    try {
      await deleteThenWaitGone({
        what: `CodeBuild report group ${physicalId}`,
        resourceType: 'AWS::CodeBuild::ReportGroup',
        logger,
        remove: () =>
          client.send(new DeleteReportGroupCommand({ arn: physicalId, deleteReports: true })),
        status: () =>
          statusOrGone(async () => {
            const response = await client.send(
              new BatchGetReportGroupsCommand({ reportGroupArns: [physicalId] })
            );
            const group = response.reportGroups?.[0];
            return group === undefined ? undefined : { status: group.status };
          }, []),
      });
    } finally {
      client.destroy();
    }
  },
};

/** The `DeletionProtectionCheck` values that depart from the account default. */
const PROTECTION_CHECKS: ReadonlySet<string> = new Set(['BYPASS', 'APPLY']);

/**
 * `AWS::AppConfig::ConfigurationProfile` `DeletionProtectionCheck`: AppConfig
 * refuses to delete a profile read within the account's protection period
 * unless the delete says `BYPASS` (#5875's Environment twin). The Cloud
 * Control identifier is `<ApplicationId>|<ConfigurationProfileId>`.
 * `ACCOUNT_DEFAULT` is the service default, so it keeps the Cloud Control
 * delete.
 */
export const appConfigConfigurationProfileProtectionCheck: DirectDelete = {
  applies: (properties) => {
    const value = properties?.['DeletionProtectionCheck'];
    return typeof value === 'string' && PROTECTION_CHECKS.has(value);
  },
  run: async ({ region, physicalId, properties, logger }) => {
    const [ApplicationId, ConfigurationProfileId] = twoPartId(
      physicalId,
      `AppConfig configuration profile ${physicalId}`
    );
    const check = properties?.['DeletionProtectionCheck'] as 'BYPASS' | 'APPLY';
    const { AppConfigClient, DeleteConfigurationProfileCommand, GetConfigurationProfileCommand } =
      await import('@aws-sdk/client-appconfig');
    const client = new AppConfigClient({ ...ambientClientDefaults(), region });
    try {
      await deleteThenWaitGone({
        what: `AppConfig configuration profile ${physicalId}`,
        resourceType: 'AWS::AppConfig::ConfigurationProfile',
        logger,
        remove: () =>
          client.send(
            new DeleteConfigurationProfileCommand({
              ApplicationId,
              ConfigurationProfileId,
              DeletionProtectionCheck: check,
            })
          ),
        status: () =>
          statusOrGone(async () => {
            await client.send(
              new GetConfigurationProfileCommand({ ApplicationId, ConfigurationProfileId })
            );
            return { status: 'present' };
          }, ['ResourceNotFoundException']),
      });
    } finally {
      client.destroy();
    }
  },
};

/** A recorded `PendingWindowInDays` KMS accepts (7-30), or its CFn string. */
function declaredPendingWindow(value: unknown): number | undefined {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) && n >= 7 && n <= 30 ? n : undefined;
}

/**
 * `AWS::KMS::ReplicaKey` `PendingWindowInDays`: `ScheduleKeyDeletion`'s
 * waiting period. The Cloud Control identifier is the key id. A key already
 * pending deletion (or gone) is this delete's end state, so the gone read
 * treats `PendingDeletion` as gone, as `KMSProvider.delete` does.
 */
export const kmsReplicaKeyPendingWindow: DirectDelete = {
  applies: (properties) => declaredPendingWindow(properties?.['PendingWindowInDays']) !== undefined,
  run: async ({ region, physicalId, properties, logger }) => {
    const days = declaredPendingWindow(properties?.['PendingWindowInDays'])!;
    const { KMSClient, ScheduleKeyDeletionCommand, DescribeKeyCommand } =
      await import('@aws-sdk/client-kms');
    const client = new KMSClient({ ...ambientClientDefaults(), region });
    try {
      await deleteThenWaitGone({
        what: `KMS replica key ${physicalId}`,
        resourceType: 'AWS::KMS::ReplicaKey',
        logger,
        remove: () =>
          client.send(
            new ScheduleKeyDeletionCommand({ KeyId: physicalId, PendingWindowInDays: days })
          ),
        status: () =>
          statusOrGone(async () => {
            const response = await client.send(new DescribeKeyCommand({ KeyId: physicalId }));
            const state = response.KeyMetadata?.KeyState;
            return state === 'PendingDeletion' || state === 'PendingReplicaDeletion'
              ? undefined
              : { status: state };
          }, ['NotFoundException']),
      });
    } finally {
      client.destroy();
    }
  },
};

/**
 * `AWS::Location::APIKey` `ForceDelete`: without it, Location refuses to
 * delete a key that is not expired and was used recently. The Cloud Control
 * identifier is the key name.
 */
export const locationApiKeyForceDelete: DirectDelete = {
  applies: (properties) => declaredTrue(properties?.['ForceDelete']),
  run: async ({ region, physicalId, logger }) => {
    const { LocationClient, DeleteKeyCommand, DescribeKeyCommand } =
      await import('@aws-sdk/client-location');
    const client = new LocationClient({ ...ambientClientDefaults(), region });
    try {
      await deleteThenWaitGone({
        what: `Location API key ${physicalId}`,
        resourceType: 'AWS::Location::APIKey',
        logger,
        remove: () => client.send(new DeleteKeyCommand({ KeyName: physicalId, ForceDelete: true })),
        status: () =>
          statusOrGone(async () => {
            await client.send(new DescribeKeyCommand({ KeyName: physicalId }));
            return { status: 'present' };
          }, ['ResourceNotFoundException']),
      });
    } finally {
      client.destroy();
    }
  },
};

/**
 * `AWS::EKS::Addon` `PreserveOnDelete`: `DeleteAddon`'s `preserve` keeps the
 * add-on's software on the cluster. The Cloud Control identifier is
 * `<ClusterName>|<AddonName>`.
 */
export const eksAddonPreserveOnDelete: DirectDelete = {
  applies: (properties) => declaredTrue(properties?.['PreserveOnDelete']),
  run: async ({ region, physicalId, logger }) => {
    const [clusterName, addonName] = twoPartId(physicalId, `EKS add-on ${physicalId}`);
    const { EKSClient, DeleteAddonCommand, DescribeAddonCommand } =
      await import('@aws-sdk/client-eks');
    const client = new EKSClient({ ...ambientClientDefaults(), region });
    try {
      await deleteThenWaitGone({
        what: `EKS add-on ${physicalId}`,
        resourceType: 'AWS::EKS::Addon',
        logger,
        remove: () =>
          client.send(new DeleteAddonCommand({ clusterName, addonName, preserve: true })),
        status: () =>
          statusOrGone(async () => {
            const response = await client.send(
              new DescribeAddonCommand({ clusterName, addonName })
            );
            return { status: response.addon?.status };
          }, ['ResourceNotFoundException']),
      });
    } finally {
      client.destroy();
    }
  },
};

/**
 * `AWS::Bedrock::Agent` `SkipResourceInUseCheckOnDelete`: without it,
 * Bedrock refuses to delete an agent in use. The Cloud Control identifier is
 * the agent id.
 */
export const bedrockAgentSkipInUseCheck: DirectDelete = {
  applies: (properties) => declaredTrue(properties?.['SkipResourceInUseCheckOnDelete']),
  run: async ({ region, physicalId, logger }) => {
    const { BedrockAgentClient, DeleteAgentCommand, GetAgentCommand } =
      await import('@aws-sdk/client-bedrock-agent');
    const client = new BedrockAgentClient({ ...ambientClientDefaults(), region });
    try {
      await deleteThenWaitGone({
        what: `Bedrock agent ${physicalId}`,
        resourceType: 'AWS::Bedrock::Agent',
        logger,
        remove: () =>
          client.send(
            new DeleteAgentCommand({ agentId: physicalId, skipResourceInUseCheck: true })
          ),
        status: () =>
          statusOrGone(async () => {
            const response = await client.send(new GetAgentCommand({ agentId: physicalId }));
            return { status: response.agent?.agentStatus };
          }, ['ResourceNotFoundException']),
      });
    } finally {
      client.destroy();
    }
  },
};
