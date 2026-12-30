import type { ASGProvider } from '../asg-provider.js';
import {
  AutoScalingClient,
  DescribeAutoScalingGroupsCommand,
  type Tag as ASGTag,
  type LaunchTemplateSpecification,
  type AutoScalingGroup,
} from '@aws-sdk/client-auto-scaling';
import { EC2Client } from '@aws-sdk/client-ec2';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { ResourceNotFound, SecretMasker } from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { readCopyIdentityInRegion } from '../../recreated-copy-identity.js';
import { identityTimestamp } from '../../../deployment/recorded-identity-attributes.js';
import { isAuxiliaryFailure } from '../../auxiliary-failure.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { withoutServerErrorRetries } from '../ambiguous-create.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../../deployment/retryable-errors.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import { deadlineSleep } from '../../../deployment/resource-deadline.js';

export function getClient(this: ASGProvider): AutoScalingClient {
  if (!this.asgClient) {
    // Build both clients in this one call so they capture the same active identity.
    this.asgClient = new AutoScalingClient({
      ...ambientClientDefaults(),
      ...(this.providerRegion ? { region: this.providerRegion } : {}),
    });
    this.createClient = withoutServerErrorRetries(
      new AutoScalingClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      })
    );
  }
  return this.asgClient;
}

/**
 * No idempotency token: an SDK replay of a succeeded 5xx hits AlreadyExists. Let the engine retry
 * 5xx; never adopt by name.
 */
export function getCreateClient(this: ASGProvider): AutoScalingClient {
  this.getClient();
  return this.createClient as AutoScalingClient;
}

export function getEc2Client(this: ASGProvider): EC2Client {
  if (!this.ec2Client) {
    this.ec2Client = new EC2Client({
      ...ambientClientDefaults(),
      ...(this.providerRegion ? { region: this.providerRegion } : {}),
    });
  }
  return this.ec2Client;
}

/**
 * build must pass error as cause and runs twice, so it must be a side-effect-free constructor
 * call.
 */
export function wrapCaughtError(
  this: ASGProvider,
  mask: MaskerFn,
  error: unknown,
  build: (maskedText: string) => ProvisioningError
): ProvisioningError {
  const failure = describeAwsFailure(error);
  if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
  this.logger.debug(mask(build(mask(failure.detail)).message));
  const relay = isAuxiliaryFailure(error) ? '' : relayedNameCollision(failure.detail);
  const wrapped = build(`${mask(failure.summary)}${relay}`);
  return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
}

export function wrapUpdateError(
  this: ASGProvider,
  error: unknown,
  resourceType: string,
  logicalId: string,
  physicalId: string,
  maskSecrets: MaskerFn | undefined
): ProvisioningError {
  const cause = error instanceof Error ? error : undefined;
  return this.wrapCaughtError(
    maskerOrIdentity(maskSecrets),
    error,
    (text) =>
      new ProvisioningError(
        `Failed to update AutoScalingGroup ${logicalId}: ${text}`,
        resourceType,
        logicalId,
        physicalId,
        cause
      )
  );
}

export function launchTemplateRefusal(properties: Record<string, unknown>): string | undefined {
  const lt = properties['LaunchTemplate'];
  if (lt === undefined || lt === null) return undefined;
  if (typeof lt !== 'object' || Array.isArray(lt)) {
    return 'LaunchTemplate is not an object';
  }
  const spec = lt as Record<string, unknown>;
  // cfn-verdict: asg-launch-template-members (dated in scripts/cfn-verdicts.ts, #8006)
  if (spec['LaunchTemplateId'] == null && spec['LaunchTemplateName'] == null) {
    return (
      'LaunchTemplate declares neither LaunchTemplateId nor LaunchTemplateName; ' +
      'CloudFormation refuses it too ("Exactly one of LaunchTemplateId and ' +
      'LaunchTemplateName must be specified")'
    );
  }
  return undefined;
}

export function buildLaunchTemplate(
  this: ASGProvider,
  properties: Record<string, unknown>
): LaunchTemplateSpecification | undefined {
  if (launchTemplateRefusal(properties) !== undefined) return undefined;
  const lt = properties['LaunchTemplate'] as
    | { LaunchTemplateId?: string; LaunchTemplateName?: string; Version?: string | number }
    | undefined;
  if (!lt) return undefined;
  const out: LaunchTemplateSpecification = {};
  // UpdateAutoScalingGroup rejects LaunchTemplateId with LaunchTemplateName, and Describe returns
  // both: prefer the Id.
  if (lt.LaunchTemplateId != null) {
    out.LaunchTemplateId = lt.LaunchTemplateId;
    if (lt.LaunchTemplateName != null) {
      this.logger.debug(
        `buildLaunchTemplate: both LaunchTemplateId (${lt.LaunchTemplateId}) and LaunchTemplateName (${lt.LaunchTemplateName}) templated; dropping Name`
      );
    }
  } else if (lt.LaunchTemplateName != null) {
    out.LaunchTemplateName = lt.LaunchTemplateName;
  }
  if (lt.Version !== undefined) {
    out.Version = String(lt.Version);
  }
  if (out.LaunchTemplateId === undefined && out.LaunchTemplateName === undefined) {
    return undefined;
  }
  return out;
}

/**
 * DescribeAutoScalingGroups returns a launch template's id and name together, which
 * UpdateAutoScalingGroup refuses: keep the id. A desired bag merged from a template names a changed
 * launch template beside the live id: keep that name.
 */
export function mixedInstancesPolicyFromReadback(policy: unknown, live?: unknown): unknown {
  if (!isRecord(policy) || !isRecord(policy['LaunchTemplate'])) return policy;
  const liveTemplate = isRecord(live) ? live['LaunchTemplate'] : undefined;
  const liveOverrides = overridesOf(liveTemplate);
  const template = withOneTemplateKey(policy['LaunchTemplate'], liveTemplate);
  const overrides = template['Overrides'];
  return {
    ...policy,
    LaunchTemplate: {
      ...template,
      ...(Array.isArray(overrides) && {
        Overrides: overrides.map((o: unknown, i) =>
          isRecord(o) ? withOneTemplateKey(o, liveOverrides[i]) : o
        ),
      }),
    },
  };
}

function overridesOf(template: unknown): unknown[] {
  const overrides = isRecord(template) ? template['Overrides'] : undefined;
  return Array.isArray(overrides) ? overrides : [];
}

/** Beside the id AWS holds at the same place, another name is the template's own. */
function withOneTemplateKey(
  holder: Record<string, unknown>,
  liveHolder: unknown
): Record<string, unknown> {
  const spec = holder['LaunchTemplateSpecification'];
  if (!isRecord(spec) || spec['LaunchTemplateId'] == null || spec['LaunchTemplateName'] == null) {
    return holder;
  }
  const { LaunchTemplateId: id, LaunchTemplateName: templateName, ...rest } = spec;
  const live = isRecord(liveHolder) ? liveHolder['LaunchTemplateSpecification'] : undefined;
  const named =
    isRecord(live) &&
    live['LaunchTemplateId'] === id &&
    live['LaunchTemplateName'] != null &&
    live['LaunchTemplateName'] !== templateName;
  return {
    ...holder,
    LaunchTemplateSpecification: {
      ...(named ? { LaunchTemplateName: templateName } : { LaunchTemplateId: id }),
      ...rest,
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function buildTags(
  this: ASGProvider,
  groupName: string,
  properties: Record<string, unknown>
): ASGTag[] {
  const raw = properties['Tags'] as
    | Array<{ Key?: string; Value?: string; PropagateAtLaunch?: boolean }>
    | undefined;
  if (!raw) return [];
  return raw
    .filter((t) => t.Key !== undefined)
    .map((t) => ({
      ResourceId: groupName,
      ResourceType: 'auto-scaling-group',
      Key: t.Key as string,
      Value: t.Value ?? '',
      PropagateAtLaunch: t.PropagateAtLaunch ?? false,
    }));
}

export function joinVpcZoneIdentifier(this: ASGProvider, value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value)) {
    const cleaned = value.map((v) => String(v).trim()).filter((v) => v.length > 0);
    if (cleaned.length === 0) return undefined;
    return cleaned.join(',');
  }
  if (typeof value === 'string') return value;
  return undefined;
}

export async function describeGroup(this: ASGProvider, groupName: string) {
  const response = await this.getClient().send(
    new DescribeAutoScalingGroupsCommand({
      AutoScalingGroupNames: [groupName],
    })
  );
  return response.AutoScalingGroups?.[0];
}

export async function fetchArn(
  this: ASGProvider,
  groupName: string,
  maskSecrets: SecretMasker = (text) => text
): Promise<string | undefined> {
  return (await this.fetchCreatedGroup(groupName, maskSecrets))?.AutoScalingGroupARN;
}

export async function fetchCreatedGroup(
  this: ASGProvider,
  groupName: string,
  maskSecrets: SecretMasker = (text) => text
): Promise<AutoScalingGroup | undefined> {
  try {
    return await this.describeGroup(groupName);
  } catch (err) {
    this.logger.debug(
      maskSecrets(
        `DescribeAutoScalingGroups(${groupName}) failed: ${describeAwsFailure(err).detail}`
      )
    );
    return undefined;
  }
}

export function isNotFoundError(this: ASGProvider, error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const name = (error as { name?: string }).name ?? '';
  const message = error.message.toLowerCase();
  return (
    name === 'ValidationError' &&
    (message.includes('autoscalinggroup name not found') ||
      message.includes('not found') ||
      message.includes('does not exist'))
  );
}

export function sleep(this: ASGProvider, ms: number): Promise<void> {
  return deadlineSleep(ms);
}

export function recreatedCopyIdentity(
  this: ASGProvider,
  physicalId: string,
  resourceType: string,
  context: { expectedRegion: string; signal?: AbortSignal }
): Promise<string | ResourceNotFound | undefined> {
  if (resourceType !== 'AWS::AutoScaling::AutoScalingGroup') return Promise.resolve(undefined);
  if (physicalId === '' || physicalId.startsWith('arn:')) return Promise.resolve(undefined);
  const client = this.getClient();
  return readCopyIdentityInRegion(
    client,
    context,
    async (options) => {
      const r = await client.send(
        new DescribeAutoScalingGroupsCommand({ AutoScalingGroupNames: [physicalId] }),
        options
      );
      const groups = r.AutoScalingGroups;
      if (groups === undefined) return undefined;
      if (groups.length === 0) return r.NextToken ? undefined : RESOURCE_NOT_FOUND;
      return groups.length === 1 && groups[0]!.AutoScalingGroupName === physicalId
        ? identityTimestamp(groups[0]!.CreatedTime)
        : undefined;
    },
    () => false
  );
}
