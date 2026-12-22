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

function declaredTrue(value: unknown): boolean {
  return value === true || (typeof value === 'string' && value.trim().toLowerCase() === 'true');
}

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

const PROTECTION_CHECKS: ReadonlySet<string> = new Set(['BYPASS', 'APPLY']);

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

/** PendingDeletion / PendingReplicaDeletion count as gone. Without a window, KMS applies 30 days. */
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

export const kmsReplicaKeyPendingWindow = kmsPendingWindow(
  'AWS::KMS::ReplicaKey',
  'KMS replica key'
);

export const kmsKeyPendingWindow = kmsPendingWindow('AWS::KMS::Key', 'KMS key');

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
      // If the instance is gone, the volume read matches any instance.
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
 * The lifecycle update is async: the image may still read AVAILABLE for a while, which is not
 * failure.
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
          if (executionId !== undefined) {
            let state: string | undefined;
            try {
              const execution = await client.send(
                new GetLifecycleExecutionCommand({ lifecycleExecutionId: executionId })
              );
              state = execution.lifecycleExecution?.state?.status;
            } catch (error) {
              // Any other read failure falls through to the image read, never to "done".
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
