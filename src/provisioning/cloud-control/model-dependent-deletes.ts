import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import type { DeleteContext } from '../region-check.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import {
  directDeleteForWriteOnlyParameter,
  type DirectDelete,
} from './write-only-delete-parameters.js';
import { fraudDetectorEventTypeDelete } from './fraud-detector-event-type-delete.js';
import { STACK_SET_TYPE, stackSetInstancesThenDelete } from './stack-set-instances.js';
import { isNamed } from './write-only-delete-parameters/direct-delete-wait.js';
import { throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';

/**
 * DeleteResource sends only the identifier; these handlers need the previous model, so make
 * CloudFormation's delete calls directly.
 */

/**
 * CloudFormation deletes by SetTypeConfiguration with the hook DISABLED (legacy TargetStacks:
 * NONE); exactly one of the two is allowed.
 */
export const hookTypeConfigDisable: DirectDelete = {
  applies: () => true,
  run: async ({ region, physicalId }) => {
    const {
      CloudFormationClient,
      BatchDescribeTypeConfigurationsCommand,
      SetTypeConfigurationCommand,
    } = await import('@aws-sdk/client-cloudformation');
    const client = new CloudFormationClient({ ...ambientClientDefaults(), region });
    try {
      const readLive = () =>
        client.send(
          new BatchDescribeTypeConfigurationsCommand({
            TypeConfigurationIdentifiers: [{ TypeConfigurationArn: physicalId }],
          })
        );
      const read = await readLive();
      const live = read.TypeConfigurations?.[0];
      if (live === undefined) {
        // Only a typed 404 means gone; an answer with neither configuration nor error proves
        // nothing.
        const code = read.Errors?.[0]?.ErrorCode;
        if (code === '404') return;
        throw new Error(
          `Reading hook type configuration ${physicalId} returned no configuration ` +
            `(error code: ${code ?? 'none'}; unprocessed: ` +
            `${read.UnprocessedTypeConfigurations?.length ?? 0}), so cdkd cannot show the ` +
            `hook is switched off. Re-run the command.`
        );
      }
      const typeArn = hookTypeArnOf(physicalId);
      const configuration = disabledHookConfiguration(live.Configuration, physicalId);
      try {
        await client.send(
          new SetTypeConfigurationCommand({
            TypeArn: typeArn,
            ConfigurationAlias: live.Alias,
            Configuration: configuration,
          })
        );
      } catch (error) {
        // TypeNotFoundException can also mean a wrong derived ARN: treat as gone only if a re-read
        // answers 404.
        if (!isNamed(error, 'TypeNotFoundException')) throw error;
        const again = await readLive();
        if (again.TypeConfigurations?.[0] === undefined && again.Errors?.[0]?.ErrorCode === '404') {
          return;
        }
        throw error;
      }
    } finally {
      client.destroy();
    }
  },
};

export function hookTypeArnOf(configurationArn: string): string {
  const slash = configurationArn.lastIndexOf('/');
  const typeArn = configurationArn.slice(0, slash).replace(':type-configuration/', ':type/');
  if (slash <= 0 || typeArn === configurationArn.slice(0, slash)) {
    throw markNonRetryable(
      new Error(
        `${configurationArn} is not a hook type configuration ARN, so cdkd cannot name the ` +
          `type to switch its configuration off. Repair the record, or deactivate the hook ` +
          `by hand and drop its state record.`
      )
    );
  }
  return typeArn;
}

export function disabledHookConfiguration(
  configuration: string | undefined,
  configurationArn: string
): string {
  let parsed: unknown;
  try {
    parsed = configuration === undefined ? undefined : JSON.parse(configuration);
  } catch {
    parsed = undefined;
  }
  const hook = (parsed as { CloudFormationConfiguration?: { HookConfiguration?: unknown } })
    ?.CloudFormationConfiguration?.HookConfiguration;
  if (hook === null || typeof hook !== 'object' || Array.isArray(hook)) {
    throw markNonRetryable(
      new Error(
        `The live configuration of ${configurationArn} has no ` +
          `CloudFormationConfiguration.HookConfiguration object, so cdkd cannot switch the ` +
          `hook off the way CloudFormation's delete does. Disable it by hand and drop its ` +
          `state record.`
      )
    );
  }
  const members = hook as Record<string, unknown>;
  if ('HookInvocationStatus' in members) members['HookInvocationStatus'] = 'DISABLED';
  else members['TargetStacks'] = 'NONE';
  return JSON.stringify(parsed);
}

/**
 * Cloud Control sends no `Users`, so an assigned MFA device must be deactivated first;
 * NoSuchEntity on deactivation is skipped.
 */
export const virtualMfaDeviceDeactivateThenDelete: DirectDelete = {
  applies: (properties) => properties === undefined || recordedMfaUsers(properties).length > 0,
  run: async ({ region, physicalId, properties }) => {
    const {
      IAMClient,
      DeactivateMFADeviceCommand,
      DeleteVirtualMFADeviceCommand,
      ListVirtualMFADevicesCommand,
    } = await import('@aws-sdk/client-iam');
    const client = new IAMClient({ ...ambientClientDefaults(), region });
    try {
      let users = recordedMfaUsers(properties);
      if (properties === undefined) {
        users = [];
        let marker: string | undefined;
        do {
          let page;
          try {
            page = await client.send(
              new ListVirtualMFADevicesCommand({
                AssignmentStatus: 'Assigned',
                ...(marker !== undefined && { Marker: marker }),
              })
            );
          } catch (error) {
            // iam:ListVirtualMFADevices is not among the type's delete permissions, so denial
            // falls back to the Cloud Control delete.
            if (isNamed(error, 'AccessDenied', 'AccessDeniedException')) return 'use-cloud-control';
            throw error;
          }
          const holder = page.VirtualMFADevices?.find((d) => d.SerialNumber === physicalId);
          if (holder?.User?.UserName !== undefined) users = [holder.User.UserName];
          marker = page.IsTruncated === true ? page.Marker : undefined;
        } while (marker !== undefined && users.length === 0);
      }
      for (const user of users) {
        throwIfDeadlineExpired();
        try {
          await client.send(
            new DeactivateMFADeviceCommand({ UserName: user, SerialNumber: physicalId })
          );
        } catch (error) {
          if (!isNamed(error, 'NoSuchEntityException', 'NoSuchEntity')) throw error;
        }
      }
      try {
        await client.send(new DeleteVirtualMFADeviceCommand({ SerialNumber: physicalId }));
      } catch (error) {
        if (!isNamed(error, 'NoSuchEntityException', 'NoSuchEntity')) throw error;
      }
    } finally {
      client.destroy();
    }
    return undefined;
  },
};

function recordedMfaUsers(properties: Record<string, unknown> | undefined): string[] {
  const users = properties?.['Users'];
  if (!Array.isArray(users)) return [];
  return users.filter((u): u is string => typeof u === 'string' && u.trim() !== '');
}

export const MODEL_DEPENDENT_DELETES: ReadonlyMap<string, DirectDelete> = new Map([
  ['AWS::CloudFormation::HookTypeConfig', hookTypeConfigDisable],
  [STACK_SET_TYPE, stackSetInstancesThenDelete],
  ['AWS::FraudDetector::EventType', fraudDetectorEventTypeDelete],
  ['AWS::IAM::VirtualMFADevice', virtualMfaDeviceDeactivateThenDelete],
]);

export function directDeleteFor(
  resourceType: string,
  properties: Record<string, unknown> | undefined,
  context?: DeleteContext
): DirectDelete | undefined {
  const forwarded = directDeleteForWriteOnlyParameter(resourceType, properties, context);
  if (forwarded !== undefined) return forwarded;
  const row = MODEL_DEPENDENT_DELETES.get(resourceType);
  return row?.applies(properties) === true ? row : undefined;
}
