import {
  CreateResourceCommand,
  DeleteResourceCommand,
  GetResourceCommand,
} from '@aws-sdk/client-cloudcontrol';
import type { ProgressEvent } from '@aws-sdk/client-cloudcontrol';
import type { CloudControlProvider } from '../cloud-control-provider.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { displaySafe } from '../../utils/display-safe.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { runSwap } from '../../deployment/resource-deadline.js';
import type { IdLogSink } from './id-log.js';
import { maskCallerIdentity } from './caller-identity.js';
import { createWithoutReadOnly } from './declared-read-only.js';

/**
 * UpdateResource cannot leave the Lake Formation service-linked role; switch by deregister +
 * register, as CloudFormation does.
 */
export const LAKE_FORMATION_RESOURCE_TYPE = 'AWS::LakeFormation::Resource';

const SERVICE_LINKED_ROLE_PATH = ':role/aws-service-role/lakeformation.amazonaws.com/';

const REGISTRATION_FLAGS = ['WithFederation', 'HybridAccessEnabled'] as const;

function isTrue(value: unknown): boolean {
  return value === true || value === 'true';
}

function isServiceLinkedRoleArn(value: unknown): boolean {
  return typeof value === 'string' && value.includes(SERVICE_LINKED_ROLE_PATH);
}

export function movesToOwnRole(
  resourceType: string,
  previous: Record<string, unknown>,
  desired: Record<string, unknown>
): boolean {
  if (resourceType !== LAKE_FORMATION_RESOURCE_TYPE) return false;
  const role = desired['RoleArn'];
  if (typeof role !== 'string' || role === '' || isServiceLinkedRoleArn(role)) return false;
  if (isTrue(desired['UseServiceLinkedRole'])) return false;
  return (
    previous['RoleArn'] !== role ||
    isTrue(previous['UseServiceLinkedRole']) !== isTrue(desired['UseServiceLinkedRole'])
  );
}

export function serviceLinkedRestoreModel(
  physicalId: string,
  live: Record<string, unknown>
): Record<string, unknown> {
  const model: Record<string, unknown> = {
    ResourceArn: typeof live['ResourceArn'] === 'string' ? live['ResourceArn'] : physicalId,
    UseServiceLinkedRole: true,
  };
  for (const key of REGISTRATION_FLAGS) {
    if (typeof live[key] === 'boolean') model[key] = live[key];
  }
  return model;
}

export interface LakeFormationRoleSwitchInput {
  logicalId: string;
  physicalId: string;
  resourceType: string;
  properties: Record<string, unknown>;
  previousProperties: Record<string, unknown>;
  log: IdLogSink;
  /** Not a mark: the next deploy would refuse an unsettled location that is gone. */
  noteAccepted?: (() => void) | undefined;
  /** The location exists again, with the new role, whatever ends this update. */
  markTouched?: (() => void) | undefined;
}

async function readLiveRegistration(
  provider: CloudControlProvider,
  resourceType: string,
  physicalId: string,
  log: IdLogSink
): Promise<Record<string, unknown> | 'gone' | undefined> {
  try {
    const response = await provider.cloudControlClient.send(
      new GetResourceCommand({ TypeName: resourceType, Identifier: physicalId })
    );
    const raw = response.ResourceDescription?.Properties;
    if (typeof raw !== 'string' || raw === '') return undefined;
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch (error) {
    if ((error as { name?: unknown } | undefined)?.name === 'ResourceNotFoundException') {
      return 'gone';
    }
    log.debug(
      `Could not read the Lake Formation registration: ${maskCallerIdentity(displaySafe(describeAwsFailure(error).detail))}`
    );
    return undefined;
  }
}

const failureText = (error: unknown): string =>
  maskCallerIdentity(displaySafe(describeAwsFailure(error).detail));

function createRegistration(
  provider: CloudControlProvider,
  logicalId: string,
  resourceType: string,
  model: Record<string, unknown>,
  log: IdLogSink,
  accepted?: () => void
): Promise<ProgressEvent> {
  const start = async () => {
    const { response } = await createWithoutReadOnly({
      logicalId,
      resourceType,
      properties: model,
      warn: (message) => log.warn(message),
      send: (desired) =>
        provider.cloudControlClient.send(
          new CreateResourceCommand({
            TypeName: resourceType,
            DesiredState: JSON.stringify(desired),
          })
        ),
    });
    return response;
  };
  return runCcOperation(provider, 'CREATE', logicalId, resourceType, start, accepted);
}

export async function switchLakeFormationOffServiceLinkedRole(
  provider: CloudControlProvider,
  input: LakeFormationRoleSwitchInput
): Promise<ProgressEvent | undefined> {
  const { logicalId, physicalId, resourceType, properties, previousProperties, log } = input;
  if (resourceType !== LAKE_FORMATION_RESOURCE_TYPE) return undefined;
  const live = await readLiveRegistration(provider, resourceType, physicalId, log);
  if (live === 'gone') {
    log.warn(
      `${logicalId}: the Lake Formation location is not registered with Lake Formation; registering it with the template's model instead of updating it`
    );
    try {
      return await createRegistration(
        provider,
        logicalId,
        resourceType,
        properties,
        log,
        input.noteAccepted
      );
    } finally {
      // Also after a failed wait, which does not say that the register failed.
      const now = await readLiveRegistration(provider, resourceType, physicalId, log);
      if (now !== undefined && now !== 'gone') input.markTouched?.();
    }
  }
  if (!movesToOwnRole(resourceType, previousProperties, properties)) return undefined;
  if (live === undefined || !isServiceLinkedRoleArn(live['RoleArn'])) return undefined;

  log.info(
    `${logicalId}: the Lake Formation location moves off the service-linked role, which Lake Formation's UpdateResource refuses; deregistering and registering it with its own role, as CloudFormation does`
  );
  // The location is unregistered between the deregister and the register, so once the deregister
  // is sent, its wait, the register and any restore must run to the end.
  let event: ProgressEvent | undefined;
  let deregistered = false;
  await runSwap({
    what: `Lake Formation location ${logicalId} role switch`,
    first: async (accepted) => {
      await runCcOperation(
        provider,
        'DELETE',
        logicalId,
        resourceType,
        () =>
          provider.cloudControlClient.send(
            new DeleteResourceCommand({ TypeName: resourceType, Identifier: physicalId })
          ),
        () => {
          accepted();
          input.noteAccepted?.();
        }
      );
      deregistered = true;
    },
    second: async () => {
      event = await createRegistration(provider, logicalId, resourceType, properties, log);
      input.markTouched?.();
    },
    recover: async (registerError) => {
      if (
        !deregistered &&
        (await readLiveRegistration(provider, resourceType, physicalId, log)) !== 'gone'
      ) {
        return;
      }
      try {
        await createRegistration(
          provider,
          logicalId,
          resourceType,
          serviceLinkedRestoreModel(physicalId, live),
          log
        );
      } catch (restoreError) {
        const after = await readLiveRegistration(provider, resourceType, physicalId, log);
        const now =
          after === 'gone'
            ? "The location is not registered with Lake Formation now: register it again (aws lakeformation register-resource --resource-arn <the location's ARN> --use-service-linked-role), then re-run the deploy."
            : after === undefined
              ? "cdkd could not read whether the location is registered now: check it (aws lakeformation describe-resource --resource-arn <the location's ARN>), then re-run the deploy."
              : `The location is registered with ${isServiceLinkedRoleArn(after['RoleArn']) ? 'the service-linked role' : 'its own role'} now; re-run the deploy.`;
        throw markNonRetryable(
          new ProvisioningError(
            `${logicalId}: cdkd deregistered the Lake Formation location to register it with its own role, ${deregistered ? 'the register' : 'the deregister wait'} failed (${failureText(registerError)}), and registering it back with the service-linked role failed too (${failureText(restoreError)}). ${now}`,
            resourceType,
            logicalId,
            physicalId,
            restoreError instanceof Error ? restoreError : undefined
          )
        );
      }
      log.warn(
        `${logicalId}: ${deregistered ? 'registering the Lake Formation location with its own role' : 'the deregister'} failed; cdkd registered it back with the service-linked role`
      );
    },
  });
  return event;
}

async function runCcOperation(
  provider: CloudControlProvider,
  operation: 'CREATE' | 'DELETE',
  logicalId: string,
  resourceType: string,
  start: () => Promise<{ ProgressEvent?: ProgressEvent | undefined }>,
  accepted?: () => void
): Promise<ProgressEvent> {
  const response = await start();
  accepted?.();
  const token = response.ProgressEvent?.RequestToken;
  if (token === undefined || token === '') {
    throw new ProvisioningError(
      `${operation} of ${logicalId}'s Lake Formation registration: no request token received`,
      resourceType,
      logicalId
    );
  }
  return provider.waitForOperation(token, logicalId, operation, resourceType);
}
