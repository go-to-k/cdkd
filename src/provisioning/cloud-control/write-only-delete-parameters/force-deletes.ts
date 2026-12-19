import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import {
  isThrottlingError,
  isTransientServerError,
  markNonRetryable,
} from '../../../deployment/retryable-errors.js';
import type { DeleteOpenZFSVolumeOption } from '@aws-sdk/client-fsx';
import type { DirectDelete } from '../write-only-delete-parameters.js';
import { deleteThenWaitGone, isNamed, statusOrGone } from './direct-delete-wait.js';
import { declaredKmsPendingWindow } from '../../kms-pending-window.js';
import { ECR_AUTO_DELETE_IMAGES_TAG, hasCdkAutoDeleteTag } from '../../data-delete-intent.js';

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
        `resource by hand and drop its state record.`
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

/**
 * `PendingWindowInDays`, `ScheduleKeyDeletion`'s waiting period, of a KMS key
 * type. The Cloud Control identifier is the key id. A key already pending
 * deletion (or gone) is this delete's end state, so the gone read treats
 * `PendingDeletion` and `PendingReplicaDeletion` (a primary key waiting on
 * its replicas) as gone, as `KMSProvider.delete` does. An undeclared window
 * keeps `DeleteResource`, whose handler sends none: KMS then applies 30 days,
 * `KMS_DEFAULT_PENDING_WINDOW_DAYS` (go-to-k/cdkd#8651).
 */
function kmsPendingWindow(
  resourceType: 'AWS::KMS::Key' | 'AWS::KMS::ReplicaKey',
  label: string
): DirectDelete {
  return {
    applies: (properties) =>
      declaredKmsPendingWindow(properties?.['PendingWindowInDays']) !== undefined,
    run: async ({ region, physicalId, properties, logger }) => {
      const days = declaredKmsPendingWindow(properties?.['PendingWindowInDays'])!;
      const { KMSClient, ScheduleKeyDeletionCommand, DescribeKeyCommand } =
        await import('@aws-sdk/client-kms');
      const client = new KMSClient({ ...ambientClientDefaults(), region });
      try {
        await deleteThenWaitGone({
          what: `${label} ${physicalId}`,
          resourceType,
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
}

/** `AWS::KMS::ReplicaKey` `PendingWindowInDays` (#7515). */
export const kmsReplicaKeyPendingWindow = kmsPendingWindow(
  'AWS::KMS::ReplicaKey',
  'KMS replica key'
);

/**
 * `AWS::KMS::Key` `PendingWindowInDays` (go-to-k/cdkd#8640): a record the
 * sticky exemption keeps on Cloud Control at delete (it flips only with a
 * template bag, which no delete has) was scheduled with the 30-day default.
 */
export const kmsKeyPendingWindow = kmsPendingWindow('AWS::KMS::Key', 'KMS key');

/**
 * `AWS::ECR::Repository` `EmptyOnDelete` (go-to-k/cdkd#8640): Cloud Control's
 * `DeleteResource` of a repository holding images fails ("cannot be deleted
 * because it still contains images", measured), where CloudFormation's
 * handler sends `force` from the template. The identifier is the repository
 * name. `DeleteRepository` is synchronous; the read confirms the end state.
 * go-to-k/cdkd#8667: the SDK delete's other two opt-ins force it too, CDK's
 * legacy `autoDeleteImages` tag and a replacement's `forceDataDelete`
 * (`--force-stateful-recreation`).
 */
export const ecrRepositoryEmptyOnDelete: DirectDelete = {
  applies: (properties, context) =>
    declaredTrue(properties?.['EmptyOnDelete']) ||
    context?.forceDataDelete === true ||
    hasCdkAutoDeleteTag(properties, ECR_AUTO_DELETE_IMAGES_TAG),
  run: async ({ region, physicalId, logger }) => {
    const { ECRClient, DeleteRepositoryCommand, DescribeRepositoriesCommand } =
      await import('@aws-sdk/client-ecr');
    const client = new ECRClient({ ...ambientClientDefaults(), region });
    try {
      await deleteThenWaitGone({
        what: `ECR repository ${physicalId}`,
        resourceType: 'AWS::ECR::Repository',
        logger,
        remove: () =>
          client.send(new DeleteRepositoryCommand({ repositoryName: physicalId, force: true })),
        status: () =>
          statusOrGone(async () => {
            const response = await client.send(
              new DescribeRepositoriesCommand({ repositoryNames: [physicalId] })
            );
            return response.repositories?.some((r) => r.repositoryName === physicalId) === true
              ? { status: 'present' }
              : undefined;
          }, ['RepositoryNotFoundException']),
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

/**
 * `AWS::Bedrock::AutomatedReasoningPolicy` `ForceDelete`: without it, Bedrock
 * refuses to delete a policy a guardrail still references (go-to-k/cdkd#7547).
 * The Cloud Control identifier is the policy ARN.
 */
export const bedrockAutomatedReasoningPolicyForceDelete: DirectDelete = {
  applies: (properties) => declaredTrue(properties?.['ForceDelete']),
  run: async ({ region, physicalId, logger }) => {
    const {
      BedrockClient,
      DeleteAutomatedReasoningPolicyCommand,
      GetAutomatedReasoningPolicyCommand,
    } = await import('@aws-sdk/client-bedrock');
    const client = new BedrockClient({ ...ambientClientDefaults(), region });
    try {
      await deleteThenWaitGone({
        what: `Bedrock automated reasoning policy ${physicalId}`,
        resourceType: 'AWS::Bedrock::AutomatedReasoningPolicy',
        logger,
        remove: () =>
          client.send(
            new DeleteAutomatedReasoningPolicyCommand({ policyArn: physicalId, force: true })
          ),
        status: () =>
          statusOrGone(async () => {
            await client.send(new GetAutomatedReasoningPolicyCommand({ policyArn: physicalId }));
            return { status: 'present' };
          }, ['ResourceNotFoundException']),
      });
    } finally {
      client.destroy();
    }
  },
};

/**
 * `AWS::WorkspacesInstances::VolumeAssociation` `DisassociateMode: FORCE`
 * (go-to-k/cdkd#7547): without it, `DisassociateVolume` runs with the service
 * default and a detach the instance resists can be refused. The Cloud Control
 * identifier is `<WorkspaceInstanceId>|<VolumeId>|<Device>`. The association
 * is gone once the volume no longer reads attached to the instance's EC2
 * instance (the handler reads EC2 `DescribeVolumes` too).
 */
export const workspacesVolumeAssociationForceDisassociate: DirectDelete = {
  applies: (properties) => properties?.['DisassociateMode'] === 'FORCE',
  run: async ({ region, physicalId, logger }) => {
    const parts = physicalId.split('|');
    if (parts.length !== 3 || parts.some((part) => part === '')) {
      throw markNonRetryable(
        new Error(
          `WorkSpaces volume association ${physicalId}: its recorded identifier is not the ` +
            `three-part '<instance>|<volume>|<device>' Cloud Control id, so cdkd cannot send its ` +
            `declared DisassociateMode. Repair the record, or detach the volume by hand and ` +
            `drop its state record.`
        )
      );
    }
    const [WorkspaceInstanceId, VolumeId, Device] = parts as [string, string, string];
    const { WorkspacesInstancesClient, DisassociateVolumeCommand, GetWorkspaceInstanceCommand } =
      await import('@aws-sdk/client-workspaces-instances');
    const { EC2Client, DescribeVolumesCommand } = await import('@aws-sdk/client-ec2');
    const client = new WorkspacesInstancesClient({ ...ambientClientDefaults(), region });
    const ec2 = new EC2Client({ ...ambientClientDefaults(), region });
    try {
      // An instance already gone holds no attachment: the volume read below
      // then decides, matching any instance.
      let ec2InstanceId: string | undefined;
      try {
        const instance = await client.send(
          new GetWorkspaceInstanceCommand({ WorkspaceInstanceId })
        );
        ec2InstanceId = instance.EC2ManagedInstance?.InstanceId;
      } catch (error) {
        if (!isNamed(error, 'ResourceNotFoundException')) throw error;
      }
      await deleteThenWaitGone({
        what: `WorkSpaces volume association ${physicalId}`,
        resourceType: 'AWS::WorkspacesInstances::VolumeAssociation',
        logger,
        remove: () =>
          client.send(
            new DisassociateVolumeCommand({
              WorkspaceInstanceId,
              VolumeId,
              Device,
              DisassociateMode: 'FORCE',
            })
          ),
        status: () =>
          statusOrGone(async () => {
            const response = await ec2.send(new DescribeVolumesCommand({ VolumeIds: [VolumeId] }));
            const attachment = response.Volumes?.[0]?.Attachments?.find(
              (a) => ec2InstanceId === undefined || a.InstanceId === ec2InstanceId
            );
            return attachment === undefined ? undefined : { status: attachment.State };
          }, ['InvalidVolume.NotFound']),
      });
    } finally {
      client.destroy();
      ec2.destroy();
    }
  },
};

/** The recorded `DeletionSettings.ExecutionRole`, when the record declares one. */
function deletionExecutionRole(
  properties: Record<string, unknown> | undefined
): string | undefined {
  const settings = properties?.['DeletionSettings'];
  if (settings === null || typeof settings !== 'object' || Array.isArray(settings))
    return undefined;
  const role = (settings as Record<string, unknown>)['ExecutionRole'];
  return typeof role === 'string' && role.trim() !== '' ? role : undefined;
}

/**
 * `AWS::ImageBuilder::Image` `DeletionSettings` (go-to-k/cdkd#7547): not an
 * argument of `DeleteImage`; it names the execution role that deletes the
 * image's underlying resources (AMIs, their snapshots, container images) with
 * the image. `DeleteImage` alone removes only the Image Builder resource and
 * leaves those behind. Image Builder's lifecycle call
 * `StartResourceStateUpdate` to `DELETED` with that role and every resource
 * kind included is what the property declares. The Cloud Control identifier
 * is the image build version ARN.
 *
 * The update runs asynchronously: the image may still read `AVAILABLE` for a
 * while, so that status is a wait, not the failure `deleteThenWaitGone` reads
 * it as for the other types.
 */
export const imageBuilderImageDeletionSettings: DirectDelete = {
  applies: (properties) => deletionExecutionRole(properties) !== undefined,
  run: async ({ region, physicalId, properties, logger }) => {
    const executionRole = deletionExecutionRole(properties)!;
    const {
      ImagebuilderClient,
      StartResourceStateUpdateCommand,
      GetImageCommand,
      GetLifecycleExecutionCommand,
    } = await import('@aws-sdk/client-imagebuilder');
    const client = new ImagebuilderClient({ ...ambientClientDefaults(), region });
    let executionId: string | undefined;
    try {
      await deleteThenWaitGone({
        what: `Image Builder image ${physicalId}`,
        resourceType: 'AWS::ImageBuilder::Image',
        logger,
        remove: async () => {
          const response = await client.send(
            new StartResourceStateUpdateCommand({
              resourceArn: physicalId,
              state: { status: 'DELETED' },
              executionRole,
              includeResources: { amis: true, snapshots: true, containers: true },
            })
          );
          executionId = response.lifecycleExecutionId;
        },
        status: async () => {
          // The lifecycle execution is what says the delete failed: a failed
          // or cancelled one leaves the image AVAILABLE for good, which must
          // fail the delete and keep the record, never time out as success.
          if (executionId !== undefined) {
            let state: string | undefined;
            try {
              const execution = await client.send(
                new GetLifecycleExecutionCommand({ lifecycleExecutionId: executionId })
              );
              state = execution.lifecycleExecution?.state?.status;
            } catch (error) {
              // A throttle or 5xx re-polls; any other failure (a caller
              // without imagebuilder:GetLifecycleExecution) leaves the image
              // read below to decide, never a silent "done".
              if (isThrottlingError(error) || isTransientServerError(error)) throw error;
            }
            if (state === 'FAILED' || state === 'CANCELLED') return 'DELETE_FAILED';
          }
          return statusOrGone(async () => {
            const response = await client.send(
              new GetImageCommand({ imageBuildVersionArn: physicalId })
            );
            const status = response.image?.state?.status;
            if (status === 'DELETED') return undefined;
            return { status: status === 'AVAILABLE' ? 'AVAILABLE_PENDING_DELETE' : status };
          }, ['ResourceNotFoundException']);
        },
      });
    } finally {
      client.destroy();
    }
  },
};

/**
 * The recorded `OpenZFSConfiguration.Options` of an `AWS::FSx::Volume`
 * (`DELETE_CHILD_VOLUMES_AND_SNAPSHOTS`), or `undefined` when none is declared.
 */
function declaredOpenZfsVolumeOptions(
  properties: Record<string, unknown> | undefined
): string[] | undefined {
  const config = properties?.['OpenZFSConfiguration'];
  if (typeof config !== 'object' || config === null || Array.isArray(config)) return undefined;
  const options = (config as Record<string, unknown>)['Options'];
  if (!Array.isArray(options)) return undefined;
  const declared = options.filter((o): o is string => typeof o === 'string' && o.trim() !== '');
  return declared.length > 0 ? declared : undefined;
}

/**
 * `AWS::FSx::Volume` `OpenZFSConfiguration.Options` (go-to-k/cdkd#8241; the
 * file-system sibling is #5431): `DELETE_CHILD_VOLUMES_AND_SNAPSHOTS` makes
 * `DeleteVolume` delete the volume's child volumes, snapshots and clones,
 * without which FSx refuses a volume that has any. The Cloud Control
 * identifier is the volume id; the volume is gone once `DescribeVolumes`
 * answers `VolumeNotFound` (or lists nothing).
 */
export const fsxOpenZfsVolumeDeleteOptions: DirectDelete = {
  applies: (properties) => declaredOpenZfsVolumeOptions(properties) !== undefined,
  run: async ({ region, physicalId, properties, logger }) => {
    const options = declaredOpenZfsVolumeOptions(properties)!;
    const { FSxClient, DeleteVolumeCommand, DescribeVolumesCommand } =
      await import('@aws-sdk/client-fsx');
    const client = new FSxClient({ ...ambientClientDefaults(), region });
    try {
      await deleteThenWaitGone({
        what: `FSx volume ${physicalId}`,
        resourceType: 'AWS::FSx::Volume',
        logger,
        remove: () =>
          client.send(
            new DeleteVolumeCommand({
              VolumeId: physicalId,
              OpenZFSConfiguration: {
                Options: options as DeleteOpenZFSVolumeOption[],
              },
            })
          ),
        status: () =>
          statusOrGone(async () => {
            const response = await client.send(
              new DescribeVolumesCommand({ VolumeIds: [physicalId] })
            );
            const volume = response.Volumes?.[0];
            return volume === undefined ? undefined : { status: volume.Lifecycle };
          }, ['VolumeNotFound']),
      });
    } finally {
      client.destroy();
    }
  },
};
