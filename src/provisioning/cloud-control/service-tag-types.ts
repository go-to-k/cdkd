import { isDeepStrictEqual } from 'node:util';
import type { UpdateContext } from '../../types/resource.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { parsePointer } from '../cc-patch-model.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import { onlySecretReferencesDiffer } from '../secret-reference-immutable.js';
import type { UpdateLiveModel } from './update-live-read.js';
import {
  applyEnvironmentUpdate,
  ENVIRONMENT_FIELDS,
  ENVIRONMENT_TYPE,
} from './assurance-environment-update.js';
import type { ServiceStepResult } from './omics-workflow-update.js';
import {
  applyServiceTags,
  serviceTagClient,
  type ServiceTagClient,
  type ServiceTagsResult,
} from './service-tags.js';

type Model = Record<string, unknown>;

interface ServiceTagType {
  readonly noun: string;
  readonly service: string;
  /** What Cloud Control answers when it refuses the model it reads back, measured on us-east-1. */
  readonly evidence: string;
  /** The part of that answer that tells it from a refusal of the template's own values. */
  readonly refusal: string;
  /** The refused member is required and never read back, so no update of any resource can pass. */
  readonly neverUpdates?: true;
  /** Applies a whole update Cloud Control refused; undefined when it cannot carry the patch. */
  readonly update?: typeof applyEnvironmentUpdate;
  readonly open: (region: string, arn: string) => Promise<ServiceTagClient>;
}

/**
 * Types whose read model can fail their own schema, and then no patch corrects it: always with
 * `neverUpdates`, else depending on the resource's create-only values. Each physical id is an ARN.
 */
export const SERVICE_TAG_TYPES: ReadonlyMap<string, ServiceTagType> = new Map<
  string,
  ServiceTagType
>([
  [
    ENVIRONMENT_TYPE,
    {
      noun: 'environment',
      service: 'Assurance',
      evidence:
        '`#/DomainPrefix` pattern, for a generated prefix that starts with a digit; the member is create-only',
      refusal: '#/DomainPrefix',
      update: applyEnvironmentUpdate,
      open: async (region, resourceArn) => {
        const { AssuranceClient, TagResourceCommand, UntagResourceCommand } =
          await import('@aws-sdk/client-assurance');
        const client = new AssuranceClient({ ...ambientClientDefaults(), region });
        return serviceTagClient(client, {
          tag: (tags) =>
            client.send(
              new TagResourceCommand({
                resourceArn,
                tags: Object.entries(tags).map(([key, value]) => ({ key, value })),
              })
            ),
          untag: (tagKeys) => client.send(new UntagResourceCommand({ resourceArn, tagKeys })),
        });
      },
    },
  ],
  [
    'AWS::CertificateManager::AcmeEndpoint',
    {
      noun: 'ACME endpoint',
      service: 'Certificate Manager',
      evidence: '`required key [CertificateAuthority] not found`, also when the patch adds it',
      refusal: 'required key [CertificateAuthority] not found',
      neverUpdates: true,
      open: async (region, ResourceArn) => {
        const { ACMClient, TagResourceCommand, UntagResourceCommand } =
          await import('@aws-sdk/client-acm');
        const client = new ACMClient({ ...ambientClientDefaults(), region });
        return serviceTagClient(client, {
          tag: (tags) =>
            client.send(
              new TagResourceCommand({
                ResourceArn,
                Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })),
              })
            ),
          untag: (TagKeys) => client.send(new UntagResourceCommand({ ResourceArn, TagKeys })),
        });
      },
    },
  ],
  [
    'AWS::CleanRoomsML::ConfiguredModelAlgorithmAssociation',
    {
      noun: 'association',
      service: 'Clean Rooms ML',
      evidence: '`FilesToExport: expected minimum item count: 1`, under a create-only property',
      refusal: 'FilesToExport: expected minimum item count',
      open: async (region, resourceArn) => {
        const { CleanRoomsMLClient, TagResourceCommand, UntagResourceCommand } =
          await import('@aws-sdk/client-cleanroomsml');
        const client = new CleanRoomsMLClient({ ...ambientClientDefaults(), region });
        return serviceTagClient(client, {
          tag: (tags) => client.send(new TagResourceCommand({ resourceArn, tags })),
          untag: (tagKeys) => client.send(new UntagResourceCommand({ resourceArn, tagKeys })),
        });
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
      refusal: 'required key [ProviderConfigurationInput] not found',
      neverUpdates: true,
      open: async (region, resourceArn) => {
        const { CredentialBrokerControlClient, TagResourceCommand, UntagResourceCommand } =
          await import('@aws-sdk/client-credentialbroker-control');
        const client = new CredentialBrokerControlClient({ ...ambientClientDefaults(), region });
        return serviceTagClient(client, {
          tag: (tags) => client.send(new TagResourceCommand({ resourceArn, tags })),
          untag: (tagKeys) => client.send(new UntagResourceCommand({ resourceArn, tagKeys })),
        });
      },
    },
  ],
  [
    'AWS::SCN::Dataset',
    {
      noun: 'dataset',
      service: 'Supply Chain',
      evidence: '`#/Schema/PrimaryKeys: expected minimum item count: 1`, a create-only property',
      refusal: '#/Schema/PrimaryKeys: expected minimum item count',
      open: async (region, resourceArn) => {
        const { SupplyChainClient, TagResourceCommand, UntagResourceCommand } =
          await import('@aws-sdk/client-supplychain');
        const client = new SupplyChainClient({ ...ambientClientDefaults(), region });
        return serviceTagClient(client, {
          tag: (tags) => client.send(new TagResourceCommand({ resourceArn, tags })),
          untag: (tagKeys) => client.send(new UntagResourceCommand({ resourceArn, tagKeys })),
        });
      },
    },
  ],
]);

export interface TypeTagsInput {
  readonly logicalId: string;
  readonly physicalId: string;
  readonly previous: Model;
  readonly desired: Model;
  readonly patch: readonly JsonPatchOp[];
  readonly context: UpdateContext | undefined;
  readonly unapplied: string[][];
  readonly live: UpdateLiveModel;
  readonly region: () => Promise<string | undefined>;
  readonly warn: (message: string) => void;
}

/**
 * The patch re-sends unchanged write-only values too, and sending a secret only to reach a tag could
 * rotate it. A reference resolved to its value is no change, unless the engine names the key changed.
 */
function changesOnlyTags(input: Omit<TypeTagsInput, 'live'>, neverUpdates: boolean): boolean {
  const { patch, previous, desired, context } = input;
  const changed = context?.changedProperties;
  const keys = new Set(patch.map((op) => parsePointer(op.path)?.[0]));
  if (!keys.delete('Tags')) return false;
  return [...keys].every(
    (key) =>
      key !== undefined &&
      (context?.unsettledProperties?.has(key) === true
        ? // No update of such a type was ever applied, so the mark asks for nothing a tag step could miss.
          neverUpdates && context.unmovedUnsettledProperties?.has(key) === true
        : Object.hasOwn(previous, key) &&
          Object.hasOwn(desired, key) &&
          (isDeepStrictEqual(desired[key], previous[key]) ||
            (changed?.has(key) === false &&
              onlySecretReferencesDiffer(desired[key], previous[key], context?.maskSecrets))))
  );
}

/**
 * Undefined leaves the update to Cloud Control: with another change beside the tags it applies or
 * refuses the whole update, so no tag is changed for an update that fails.
 */
export async function applyTypeTags(
  resourceType: string,
  input: TypeTagsInput
): Promise<ServiceTagsResult | undefined> {
  const type = SERVICE_TAG_TYPES.get(resourceType);
  if (type === undefined || !changesOnlyTags(input, type.neverUpdates === true)) return undefined;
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
    open: () => type.open(region, physicalId),
  });
}

/** `AWS::SageMaker::App` has no row above: its 10 MB client would ship for one tag call. */
const APP_TYPE = 'AWS::SageMaker::App';
const APP_REFUSAL = '#/ResourceSpec/SageMakerImageArn';

/** Whether Cloud Control refused the model it read back itself, before it applied anything. */
export function isReadModelRefusal(resourceType: string, error: unknown): error is Error {
  const refusal =
    resourceType === APP_TYPE ? APP_REFUSAL : SERVICE_TAG_TYPES.get(resourceType)?.refusal;
  return (
    refusal !== undefined &&
    error instanceof Error &&
    /Model validation failed|Schema violations found/.test(error.message) &&
    error.message.includes(refusal)
  );
}

/** Applies through the service an update Cloud Control refused over its own read model. */
export async function applyRefusedUpdate(
  resourceType: string,
  error: unknown,
  input: TypeTagsInput
): Promise<ServiceStepResult | undefined> {
  const type = SERVICE_TAG_TYPES.get(resourceType);
  if (type?.update === undefined || !isReadModelRefusal(resourceType, error)) return undefined;
  const region = canonicalizeRegion((await input.region())?.trim());
  return type.update(input, region, (at) => type.open(at, input.physicalId));
}

/** Say what can be done about a resource whose read model Cloud Control refuses. */
export function explainRefusedUpdate(resourceType: string, error: unknown): unknown {
  if (!isReadModelRefusal(resourceType, error)) return error;
  const type = SERVICE_TAG_TYPES.get(resourceType);
  const lead =
    `\ncdkd: Cloud Control refuses every update of this ${resourceType}, because the model it ` +
    `reads back fails its own schema (go-to-k/cdkd#8873), so this update did not change the resource. `;
  const remedy =
    type === undefined
      ? 'To change its tags, remove the app from the template and deploy, then add it back with the new tags and deploy again.'
      : type.update !== undefined
        ? `cdkd can change its ${['Tags', ...ENVIRONMENT_FIELDS.keys()].join(', ')}, in an update that changes nothing else on this ${type.noun}. To change another property, replace the resource.`
        : `cdkd can change its Tags, in an update that changes nothing else on this ${type.noun}. To change another property, replace the resource.`;
  try {
    error.message += lead + remedy;
  } catch {
    // A frozen error: propagate it as AWS sent it.
  }
  return error;
}
