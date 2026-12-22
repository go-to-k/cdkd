import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import type { DeleteContext } from '../region-check.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import {
  directDeleteForWriteOnlyParameter,
  type DirectDelete,
} from './write-only-delete-parameters.js';
import { isNamed } from './write-only-delete-parameters/direct-delete-wait.js';
import { throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';

/**
 * go-to-k/cdkd#8172: a registry type whose DELETE handler reads members of the
 * previous resource model beyond its primary identifier. CloudFormation hands
 * the delete handler that model; Cloud Control `DeleteResource` sends the
 * identifier alone, so the handler fails (or deletes less) where
 * CloudFormation's delete succeeds. Each row sends the calls CloudFormation's
 * delete makes, measured against CloudTrail, from the recorded properties or a
 * live read.
 *
 * Same {@link DirectDelete} contract as the write-only delete parameters: the
 * client is pinned to the region the recorded-region pre-flight vetted, an
 * already-gone resource answers success, and every other error propagates.
 */

/**
 * `AWS::CloudFormation::HookTypeConfig` (identifier: the configuration ARN).
 * The handler builds its request from the model's `Configuration`, so a bare
 * `DeleteResource` fails `Cannot invoke "String.length()" ... is null`.
 * Measured (us-east-1, 2026-12-12): CloudFormation's delete is ONE
 * `SetTypeConfiguration` to the type ARN with the configuration kept and the
 * hook switched off — `HookInvocationStatus` set to `DISABLED`, or, in a
 * legacy configuration carrying `TargetStacks` instead, that set to `NONE`
 * (the type's schema requires exactly one of the two). The configuration is
 * not removed; deactivating the type removes it. The configuration is read
 * live (the record can hold a dynamic reference), so a member changed out of
 * band stays as AWS holds it where CloudFormation would send the template's;
 * either way the hook ends switched off. A type already deactivated answers
 * not-found to the read, which is gone; a `TypeNotFoundException` on the set
 * is gone only when a re-read answers that not-found too.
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
        // Only the typed not-found is gone: an answer holding neither the
        // configuration nor an error (it can come back under
        // `UnprocessedTypeConfigurations`) shows nothing about the hook.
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
        // The type went away between the read and the set (deactivated), or
        // the derived type ARN names nothing: only a re-read answering the
        // typed not-found tells the two apart, so only that is gone.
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

/**
 * The type ARN a configuration ARN belongs to, derived as the registry handler
 * derives it: `.../type-configuration/hook/<Name>/<alias>` ->
 * `.../type/hook/<Name>`.
 */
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

/**
 * The live configuration with the hook switched off, as CloudFormation's
 * delete sends it: every other member kept. A configuration without
 * `CloudFormationConfiguration.HookConfiguration` is refused, as the
 * handler would fail on it.
 */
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
 * `AWS::IAM::VirtualMFADevice` (identifier: the serial number). Its handler
 * deactivates the device for each user in the model's `Users` before
 * deleting it; through Cloud Control `Users` is empty, so a device assigned
 * to a user fails `MFA VirtualDevice in use. Must deactivate first (409)`.
 * Measured (CloudTrail, 2026-12-12): CloudFormation's delete is
 * `DeactivateMFADevice(user, serial)` per recorded user, then
 * `DeleteVirtualMFADevice`. IAM answers `NoSuchEntity` when the user or the
 * device is gone or the device is not that user's (measured), so a
 * deactivation answering it is skipped; a device another user holds still
 * fails the delete, as it does under CloudFormation. A record with no user
 * keeps the Cloud Control delete. A delete with NO record at all (a create
 * interrupted before its record was written, which the create-token ledger
 * names) reads the device's live holder instead, the user the create
 * assigned it to; a caller denied that read gets the Cloud Control delete.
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
            // `iam:ListVirtualMFADevices` is not among the type's delete
            // permissions: a caller without it gets the Cloud Control delete,
            // as before this lookup existed (nothing was sent yet).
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

/** The recorded `Users` that are non-empty strings (the model's user names). */
function recordedMfaUsers(properties: Record<string, unknown> | undefined): string[] {
  const users = properties?.['Users'];
  if (!Array.isArray(users)) return [];
  return users.filter((u): u is string => typeof u === 'string' && u.trim() !== '');
}

/**
 * One row per type whose delete handler needs the previous model, each with
 * the calls CloudFormation's delete makes.
 */
export const MODEL_DEPENDENT_DELETES: ReadonlyMap<string, DirectDelete> = new Map([
  ['AWS::CloudFormation::HookTypeConfig', hookTypeConfigDisable],
  ['AWS::IAM::VirtualMFADevice', virtualMfaDeviceDeactivateThenDelete],
]);

/**
 * The direct delete a Cloud Control-routed record takes instead of
 * `DeleteResource`: a declared write-only delete parameter's
 * (`write-only-delete-parameters.ts`), else a model-dependent handler's.
 * Pure: no AWS call either way.
 */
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
