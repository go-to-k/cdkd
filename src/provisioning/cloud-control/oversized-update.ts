/** Cloud Control refuses an `UpdateResource` with a long patch, though it creates the same resource. */
import type { ProgressEvent } from '@aws-sdk/client-cloudcontrol';
import type { RuleGroup } from '@aws-sdk/client-network-firewall';
import type { Scope } from '@aws-sdk/client-wafv2';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import {
  holdsMaskLeaf,
  valueMentionsDynamicReference,
} from '../../deployment/secret-redaction/recorded-secrecy.js';
import type { UpdateContext } from '../../types/resource.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { safeMsg } from '../../utils/display-safe.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { isPlainObject, parsePointer, valueAtIndexed, type Json } from '../cc-patch-model.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import { registryDriftUnorderedPaths } from '../registry-unordered-paths.js';
import { compactPatch } from './compact-patch-ops.js';
import type { CcModelReadOutcome } from './read.js';
import { sendMarked, type SdkClient } from './service-tags.js';

/** In Unicode characters, as Cloud Control counts them. */
export const MAX_PATCH_CHARACTERS = 262_144;

export function patchCharacters(text: string): number {
  if (text.length <= MAX_PATCH_CHARACTERS) return text.length;
  let count = 0;
  for (const _ of text) count++;
  return count;
}

interface OversizedService {
  readonly property: string;
  /** False for a value that the call cannot hold in full: the SDK drops a member it does not know. */
  readonly takes: (value: unknown) => boolean;
  /** Reads what the call would reset, then answers the call. */
  readonly open: (
    region: string,
    physicalId: string,
    value: unknown
  ) => Promise<{ client: SdkClient; send: () => Promise<unknown> }>;
}

type Shape = 'value' | readonly [Shape] | { readonly [member: string]: Shape };

const RULE_GROUP_SHAPE: Shape = {
  RuleVariables: {
    IPSets: { '*': { Definition: ['value'] } },
    PortSets: { '*': { Definition: ['value'] } },
  },
  ReferenceSets: { IPSetReferences: { '*': { ReferenceArn: 'value' } } },
  RulesSource: {
    RulesString: 'value',
    RulesSourceList: { Targets: ['value'], TargetTypes: ['value'], GeneratedRulesType: 'value' },
    StatefulRules: [
      {
        Action: 'value',
        Header: {
          Protocol: 'value',
          Source: 'value',
          SourcePort: 'value',
          Direction: 'value',
          Destination: 'value',
          DestinationPort: 'value',
        },
        RuleOptions: [{ Keyword: 'value', Settings: ['value'] }],
      },
    ],
  },
  StatefulRuleOptions: { RuleOrder: 'value' },
};

function fits(shape: Shape, value: unknown): boolean {
  if (shape === 'value') return value != null && typeof value !== 'object';
  if (Array.isArray(shape))
    return Array.isArray(value) && value.every((entry) => fits(shape[0] as Shape, entry));
  const members = shape as Readonly<Record<string, Shape>>;
  return (
    isPlainObject(value) &&
    Object.entries(value).every(([name, below]) => {
      const known = members['*'] ?? (Object.hasOwn(members, name) ? members[name] : undefined);
      return known !== undefined && fits(known, below);
    })
  );
}

const SERVICES: ReadonlyMap<string, OversizedService> = new Map<string, OversizedService>([
  [
    'AWS::CloudWatch::Dashboard',
    {
      property: 'DashboardBody',
      takes: (value) => typeof value === 'string',
      open: async (region, DashboardName, body) => {
        const { CloudWatchClient, PutDashboardCommand } =
          await import('@aws-sdk/client-cloudwatch');
        const client = new CloudWatchClient({ ...ambientClientDefaults(), region });
        const input = { DashboardName, DashboardBody: body as string };
        return { client, send: () => client.send(new PutDashboardCommand(input)) };
      },
    },
  ],
  [
    'AWS::NetworkFirewall::RuleGroup',
    {
      property: 'RuleGroup',
      takes: (value) => fits(RULE_GROUP_SHAPE, value),
      open: async (region, RuleGroupArn, value) => {
        const { NetworkFirewallClient, DescribeRuleGroupCommand, UpdateRuleGroupCommand } =
          await import('@aws-sdk/client-network-firewall');
        const client = new NetworkFirewallClient({ ...ambientClientDefaults(), region });
        return {
          client,
          send: async () => {
            const { UpdateToken, RuleGroupResponse: held } = await client.send(
              new DescribeRuleGroupCommand({ RuleGroupArn })
            );
            return client.send(
              new UpdateRuleGroupCommand({
                UpdateToken,
                RuleGroupArn,
                RuleGroup: value as RuleGroup,
                // The call resets each of these that it does not name.
                Description: held?.Description,
                EncryptionConfiguration: held?.EncryptionConfiguration,
                SourceMetadata: held?.SourceMetadata,
                SummaryConfiguration: held?.SummaryConfiguration,
              })
            );
          },
        };
      },
    },
  ],
  [
    'AWS::WAFv2::IPSet',
    {
      property: 'Addresses',
      takes: (value) => fits(['value'], value),
      open: async (region, physicalId, value) => {
        const { WAFV2Client, GetIPSetCommand, UpdateIPSetCommand } =
          await import('@aws-sdk/client-wafv2');
        const client = new WAFV2Client({ ...ambientClientDefaults(), region });
        const [Name, Id, scope] = physicalId.split('|');
        const ids = { Name, Id, Scope: scope as Scope };
        return {
          client,
          send: async () => {
            const { LockToken, IPSet: held } = await client.send(new GetIPSetCommand(ids));
            return client.send(
              new UpdateIPSetCommand({
                ...ids,
                LockToken,
                Addresses: value as string[],
                ...(held?.Description && { Description: held.Description }),
              })
            );
          },
        };
      },
    },
  ],
]);

export interface OversizedUpdateInput {
  readonly resourceType: string;
  readonly logicalId: string;
  readonly physicalId: string;
  readonly context: UpdateContext | undefined;
  readonly region: () => Promise<string | undefined>;
  readonly read: () => Promise<CcModelReadOutcome>;
  readonly info: (message: string) => void;
}

const topLevelOf = (op: JsonPatchOp): string => parsePointer(op.path)?.[0] ?? op.path;

/** The patch to send, or `applied` once the service's own API took all of it. */
export async function fitUpdate(
  patch: readonly JsonPatchOp[],
  input: OversizedUpdateInput
): Promise<{ readonly document: string } | { readonly applied: ProgressEvent }> {
  const { resourceType, logicalId, physicalId, context } = input;
  const whole = JSON.stringify(patch);
  if (patchCharacters(whole) <= MAX_PATCH_CHARACTERS) return { document: whole };

  const overLimit = (why: string, remedy: string): ProvisioningError =>
    markNonRetryable(
      new ProvisioningError(
        safeMsg`Failed to update resource ${logicalId}: Cloud Control takes at most ${MAX_PATCH_CHARACTERS} characters in one update, and this one has ${patchCharacters(whole)}. ` +
          `${why}, so nothing was changed. ${remedy}`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  const modelNow = async (): Promise<Json> => {
    const outcome = await input.read();
    if ('model' in outcome) return outcome.model;
    throw overLimit(
      safeMsg`cdkd could not read the resource to shorten it (${outcome.failure})`,
      'Check that the resource exists and that you may read it, then retry.'
    );
  };
  const live = await modelNow();
  const unordered = registryDriftUnorderedPaths(resourceType);
  const shortened = (ops: readonly JsonPatchOp[]): string | undefined => {
    const text = JSON.stringify(compactPatch(live, ops, unordered));
    return patchCharacters(text) <= MAX_PATCH_CHARACTERS ? text : undefined;
  };
  const document = shortened(patch);
  if (document !== undefined) return { document };

  const service = SERVICES.get(resourceType);
  const change = patch.find((op) => op.path === `/${service?.property}`);
  const rest = patch.filter((op) => topLevelOf(op) !== service?.property);
  const restDocument = shortened(rest);
  const region = canonicalizeRegion((await input.region())?.trim());
  if (
    !service ||
    !region ||
    !change ||
    !service.takes(change.value) ||
    rest.length !== patch.length - 1 ||
    restDocument === undefined
  ) {
    const sizes = patch.map((op) => [JSON.stringify(op).length, topLevelOf(op)] as const);
    const largest = sizes.reduce((a, b) => (b[0] > a[0] ? b : a))[1];
    throw overLimit(
      safeMsg`Most of it is ${largest}`,
      'If that is a list, change it in several deploys. Otherwise make it shorter, or move it to Amazon S3 where the resource type can read it from there.'
    );
  }
  // `***` inside a longer text can be the user's own.
  const recorded = context?.desiredFromAwsReadback === true || context?.replayingState === true;
  if (recorded && (holdsMaskLeaf(change.value) || valueMentionsDynamicReference(change.value))) {
    throw overLimit(
      `cdkd holds only a masked or unresolved value for ${service.property}`,
      'Deploy again with the real value in the template.'
    );
  }

  const { client, send } = await service.open(region, physicalId, change.value);
  try {
    const sending = sendMarked(client, `the ${service.property} update`, send, () =>
      context?.markUnsettled?.(service.property)
    );
    context?.noteRequest?.(sending.then(() => true));
    await sending;
  } finally {
    client.destroy();
  }
  input.info(
    safeMsg`${logicalId}: sent ${service.property} through the service's own API, because Cloud Control does not take an update that long`
  );
  // Only Cloud Control needs the removal of an empty member, which its own read adds.
  const moot = ({ op, path }: JsonPatchOp): boolean => {
    if (op !== 'remove') return false;
    const held = valueAtIndexed(live, parsePointer(path) ?? []);
    return held === undefined || ['[]', '{}', '""'].includes(JSON.stringify(held));
  };
  if (!rest.every(moot)) return { document: restDocument };
  const after = await input.read();
  return {
    applied: {
      OperationStatus: 'SUCCESS',
      Identifier: physicalId,
      ...('model' in after && { ResourceModel: JSON.stringify(after.model) }),
    },
  };
}
