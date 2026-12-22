import { isDeepStrictEqual } from 'node:util';
import type { UpdateContext } from '../../types/resource.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { parsePointer } from '../cc-patch-model.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import { isContentRefusalCode } from '../cc-named-member-retry.js';
import { refusalText } from '../cc-up-front-removal-fallback.js';
import { onlySecretReferencesDiffer } from '../secret-reference-immutable.js';
import type { UpdateLiveModel } from './update-live-read.js';
import { applyServiceTags, type ServiceTagClient, type ServiceTagsResult } from './service-tags.js';

type Model = Record<string, unknown>;
type ClientConfig = ReturnType<typeof ambientClientDefaults> & { region: string };

interface ServiceTagType {
  readonly noun: string;
  readonly service: string;
  /** What Cloud Control answers to every update, measured on us-east-1. */
  readonly evidence: string;
  readonly open: (config: ClientConfig, arn: string) => Promise<ServiceTagClient>;
}

/**
 * Types whose read model Cloud Control refuses in every update, with no patch that corrects it. The
 * physical id of each is its ARN.
 */
export const SERVICE_TAG_TYPES: ReadonlyMap<string, ServiceTagType> = new Map<
  string,
  ServiceTagType
>([
  [
    'AWS::Assurance::Environment',
    {
      noun: 'environment',
      service: 'Assurance',
      evidence: '`#/DomainPrefix` pattern; the member is create-only',
      open: async (config, resourceArn) => {
        const { AssuranceClient, TagResourceCommand, UntagResourceCommand } =
          await import('@aws-sdk/client-assurance');
        const client = new AssuranceClient(config);
        return {
          tag: (tags) =>
            client.send(
              new TagResourceCommand({
                resourceArn,
                tags: Object.entries(tags).map(([key, value]) => ({ key, value })),
              })
            ),
          untag: (tagKeys) => client.send(new UntagResourceCommand({ resourceArn, tagKeys })),
          destroy: () => client.destroy(),
        };
      },
    },
  ],
  [
    'AWS::CertificateManager::AcmeEndpoint',
    {
      noun: 'ACME endpoint',
      service: 'Certificate Manager',
      evidence: '`required key [CertificateAuthority] not found`, also when the patch adds it',
      open: async (config, ResourceArn) => {
        const { ACMClient, TagResourceCommand, UntagResourceCommand } =
          await import('@aws-sdk/client-acm');
        const client = new ACMClient(config);
        return {
          tag: (tags) =>
            client.send(
              new TagResourceCommand({
                ResourceArn,
                Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })),
              })
            ),
          untag: (TagKeys) => client.send(new UntagResourceCommand({ ResourceArn, TagKeys })),
          destroy: () => client.destroy(),
        };
      },
    },
  ],
  [
    'AWS::CleanRoomsML::ConfiguredModelAlgorithmAssociation',
    {
      noun: 'association',
      service: 'Clean Rooms ML',
      evidence: '`FilesToExport: expected minimum item count: 1`, under a create-only property',
      open: async (config, resourceArn) => {
        const { CleanRoomsMLClient, TagResourceCommand, UntagResourceCommand } =
          await import('@aws-sdk/client-cleanroomsml');
        const client = new CleanRoomsMLClient(config);
        return {
          tag: (tags) => client.send(new TagResourceCommand({ resourceArn, tags })),
          untag: (tagKeys) => client.send(new UntagResourceCommand({ resourceArn, tagKeys })),
          destroy: () => client.destroy(),
        };
      },
    },
  ],
  [
    'AWS::CredentialBroker::CredentialProvider',
    {
      noun: 'credential provider',
      service: 'Credential Broker',
      evidence:
        '`required key [ProviderConfigurationInput] not found`, also when the patch adds it',
      open: async (config, resourceArn) => {
        const { CredentialBrokerControlClient, TagResourceCommand, UntagResourceCommand } =
          await import('@aws-sdk/client-credentialbroker-control');
        const client = new CredentialBrokerControlClient(config);
        return {
          tag: (tags) => client.send(new TagResourceCommand({ resourceArn, tags })),
          untag: (tagKeys) => client.send(new UntagResourceCommand({ resourceArn, tagKeys })),
          destroy: () => client.destroy(),
        };
      },
    },
  ],
  [
    'AWS::SCN::Dataset',
    {
      noun: 'dataset',
      service: 'Supply Chain',
      evidence: '`#/Schema/PrimaryKeys: expected minimum item count: 1`, a create-only property',
      open: async (config, resourceArn) => {
        const { SupplyChainClient, TagResourceCommand, UntagResourceCommand } =
          await import('@aws-sdk/client-supplychain');
        const client = new SupplyChainClient(config);
        return {
          tag: (tags) => client.send(new TagResourceCommand({ resourceArn, tags })),
          untag: (tagKeys) => client.send(new UntagResourceCommand({ resourceArn, tagKeys })),
          destroy: () => client.destroy(),
        };
      },
    },
  ],
]);

export interface TypeTagsInput {
  readonly logicalId: string;
  readonly physicalId: string;
  readonly previous: Model;
  readonly desired: Model;
  /** The template's changes, without the write-only values a Cloud Control patch re-sends. */
  readonly changes: readonly JsonPatchOp[];
  readonly context: UpdateContext | undefined;
  readonly unapplied: string[][];
  readonly live: UpdateLiveModel;
  readonly region: () => Promise<string | undefined>;
  readonly warn: (message: string) => void;
}

/**
 * A secret reference resolved to its value is no change: sending it only to reach a tag could
 * rotate the secret.
 */
function changesOnlyTags(input: Omit<TypeTagsInput, 'live'>): boolean {
  const { changes, previous, desired, context } = input;
  const keys = new Set(changes.map((op) => parsePointer(op.path)?.[0]));
  if (!keys.delete('Tags')) return false;
  return [...keys].every(
    (key) =>
      key !== undefined &&
      context?.unsettledProperties?.has(key) !== true &&
      Object.hasOwn(previous, key) &&
      Object.hasOwn(desired, key) &&
      (isDeepStrictEqual(desired[key], previous[key]) ||
        onlySecretReferencesDiffer(desired[key], previous[key], context?.maskSecrets))
  );
}

/**
 * Undefined leaves the update to Cloud Control: with another change beside the tags it refuses the
 * whole update, so no tag is changed for an update that fails.
 */
export async function applyTypeTags(
  resourceType: string,
  input: TypeTagsInput
): Promise<ServiceTagsResult | undefined> {
  const type = SERVICE_TAG_TYPES.get(resourceType);
  if (type === undefined || !changesOnlyTags(input)) return undefined;
  const { logicalId, physicalId, live } = input;
  const fail = (message: string): never => {
    throw new ProvisioningError(message, resourceType, logicalId, physicalId);
  };
  const before = await live.readRequired(`find the current ${type.noun} tags`, true);
  const region = canonicalizeRegion((await input.region())?.trim());
  if (!before || !region || !physicalId.startsWith('arn:')) {
    return fail(
      `Cannot identify the ${type.noun} for tagging. Check its ARN and stack region before retrying.`
    );
  }
  return applyServiceTags({
    ...input,
    resourceType,
    noun: type.noun,
    service: type.service,
    before,
    open: () => type.open({ ...ambientClientDefaults(), region }, physicalId),
  });
}

/** `AWS::SageMaker::App` has no row above: its 10 MB client would ship for one tag call. */
const APP_TYPE = 'AWS::SageMaker::App';

/** Say what can be done about a type whose every Cloud Control update is refused. */
export function explainRefusedUpdate(resourceType: string, error: unknown): unknown {
  const type = SERVICE_TAG_TYPES.get(resourceType);
  if (type === undefined && resourceType !== APP_TYPE) return error;
  if (refusalText(error) === undefined) return error;
  if (!isContentRefusalCode((error as { ccErrorCode?: unknown }).ccErrorCode)) return error;
  const lead =
    `\ncdkd: Cloud Control refuses every update of ${resourceType}, because the model it reads ` +
    `back fails its own schema (go-to-k/cdkd#8873), so this update did not change the resource. `;
  const remedy =
    type === undefined
      ? 'To change its tags, remove the app from the template and deploy, then add it back with the new tags and deploy again.'
      : `cdkd can change its Tags, in an update that changes nothing else on this ${type.noun}. To change another property, replace the resource.`;
  try {
    (error as Error).message += lead + remedy;
  } catch {
    // A frozen error: propagate it as AWS sent it.
  }
  return error;
}
