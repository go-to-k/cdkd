import { isDeepStrictEqual } from 'node:util';
import type { UpdateContext } from '../../types/resource.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { parsePointer } from '../cc-patch-model.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import { onlySecretReferencesDiffer } from '../secret-reference-immutable.js';
import type { UpdateLiveModel } from './update-live-read.js';
import { ENVIRONMENT_TYPE } from './assurance-environment-update.js';
import type { ServiceStepResult } from './omics-workflow-update.js';
import { applyServiceUpdate, refuseMaskedSecrets } from './service-api-update.js';
import { SERVICE_UPDATES } from './service-api-update-types.js';
import {
  applyServiceTags,
  desiredServiceTags,
  serviceTagClient,
  type ServiceTagClient,
  type ServiceTagsResult,
} from './service-tags.js';
import { tagMapAsList } from '../tag-list.js';
import { CREATE_ONLY_TAG_ROWS } from './create-only-tag-services.js';

type Model = Record<string, unknown>;

export interface ServiceTagType {
  readonly noun: string;
  readonly service: string;
  /** What Cloud Control answers when it cannot change the tags, as measured on AWS. */
  readonly evidence: string;
  /**
   * The part of that answer that tells it from a refusal of the template's own values. Absent when
   * Cloud Control fails only the tag changes: it then applies the rest of the update.
   */
  readonly refusal?: string;
  /** What the handler answers, with nothing changed, to an update the service itself can make. */
  readonly handlerRefusal?: string;
  readonly open: (region: string, arn: string) => Promise<ServiceTagClient>;
  /** Reads the ARN from the model, for a type whose physical id is not one. */
  readonly arn?: (model: Model) => unknown;
  /** For a type whose Cloud Control read answers `Tags: []` whatever AWS holds, or fails. */
  readonly list?: (arn: string) => Promise<unknown[]>;
  /**
   * Where the read itself fails with `refusal` on a healthy resource: what stands in for the model
   * (never a recorded value, which would pass for AWS's), and what the other properties need.
   */
  readonly unread?: { readonly model: (arn: string) => Model; readonly others: string };
}

/** The control plane of this global service answers in us-west-2 only. */
const GLOBAL_ACCELERATOR_REGION = 'us-west-2';

/** RTB Fabric changes nothing else on an external link. */
function rtbFabricLinkRow(kind: string): [string, ServiceTagType] {
  const updatable = kind === 'Link' ? 'tags and LogSettings' : 'tags';
  return [
    `AWS::RTBFabric::${kind}`,
    {
      noun: kind === 'Link' ? 'link' : 'external link',
      service: 'RTB Fabric',
      evidence: `\`#/LinkAttributes/ResponderErrorMasking: expected minimum item count: 1\`, and \`Only ${updatable} can be updated\` once the patch removes it, for a link that masks no errors`,
      refusal: '#/LinkAttributes/ResponderErrorMasking: expected minimum item count',
      handlerRefusal: `Only ${updatable} can be updated for ${kind} resource type`,
      open: async (region, resourceArn) => {
        const { RTBFabricClient, TagResourceCommand, UntagResourceCommand } =
          await import('@aws-sdk/client-rtbfabric');
        const client = new RTBFabricClient({ ...ambientClientDefaults(), region });
        return serviceTagClient(client, {
          tag: (tags) => client.send(new TagResourceCommand({ resourceArn, tags })),
          untag: (tagKeys) => client.send(new UntagResourceCommand({ resourceArn, tagKeys })),
        });
      },
    },
  ];
}

/**
 * Types whose tags Cloud Control cannot change. The read model can fail its own schema, which no patch
 * corrects: always for a credential provider, whose refused member is never read back, else depending
 * on the resource's values. Or the handler fails the tag calls, or the schema makes `Tags` create-only.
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
      evidence:
        '`required key [CertificateAuthority] not found`, also when the patch adds it, for an endpoint that limits no key algorithms',
      refusal: 'required key [CertificateAuthority] not found',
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
      evidence:
        '`FilesToExport: expected minimum item count: 1`, under a create-only property; only `Tags` can be updated',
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
    'AWS::Detective::Graph',
    {
      noun: 'graph',
      service: 'Detective',
      evidence:
        '`AWSOrganizationsNotInUseException` from the read handler, in an account outside an AWS Organization',
      // Not the bare name: an ARN or a logical id in another error can hold that.
      refusal: '[AWSOrganizationsNotInUseException (Service: AmazonDetective',
      unread: {
        model: (Arn) => ({ Arn }),
        others: 'To change another property, the account must be in an AWS Organization.',
      },
      open: async (region, ResourceArn) => {
        const { DetectiveClient, TagResourceCommand, UntagResourceCommand } =
          await import('@aws-sdk/client-detective');
        const client = new DetectiveClient({ ...ambientClientDefaults(), region });
        return serviceTagClient(client, {
          tag: (Tags) => client.send(new TagResourceCommand({ ResourceArn, Tags })),
          untag: (TagKeys) => client.send(new UntagResourceCommand({ ResourceArn, TagKeys })),
        });
      },
      list: async (ResourceArn) => {
        const { DetectiveClient, ListTagsForResourceCommand } =
          await import('@aws-sdk/client-detective');
        const region = ResourceArn.split(':')[3]!;
        const client = new DetectiveClient({ ...ambientClientDefaults(), region });
        try {
          const { Tags } = await client.send(new ListTagsForResourceCommand({ ResourceArn }));
          return Object.entries(Tags ?? {}).map(([Key, Value]) => ({ Key, Value }));
        } finally {
          client.destroy();
        }
      },
    },
  ],
  [
    'AWS::GlobalAccelerator::CrossAccountAttachment',
    {
      noun: 'attachment',
      service: 'Global Accelerator',
      evidence:
        'a removed tag reports success and stays; the read answers `Tags: []` (go-to-k/cdkd#8876)',
      open: async (_region, ResourceArn) => {
        const { GlobalAcceleratorClient, TagResourceCommand, UntagResourceCommand } =
          await import('@aws-sdk/client-global-accelerator');
        const client = new GlobalAcceleratorClient({
          ...ambientClientDefaults(),
          region: GLOBAL_ACCELERATOR_REGION,
        });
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
      list: async (ResourceArn) => {
        const { GlobalAcceleratorClient, ListTagsForResourceCommand } =
          await import('@aws-sdk/client-global-accelerator');
        const client = new GlobalAcceleratorClient({
          ...ambientClientDefaults(),
          region: GLOBAL_ACCELERATOR_REGION,
        });
        try {
          return (await client.send(new ListTagsForResourceCommand({ ResourceArn }))).Tags ?? [];
        } finally {
          client.destroy();
        }
      },
    },
  ],
  ...(['InboundExternalLink', 'Link', 'OutboundExternalLink'] as const).map(rtbFabricLinkRow),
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
  ...CREATE_ONLY_TAG_ROWS,
]);

/** `live`, answering its tags as a list; `raw` is the model last read, in the type's own shape. */
function listingTags(live: UpdateLiveModel, before: Model) {
  let raw = before;
  const listed: UpdateLiveModel = {
    ...live,
    read: async () => withTagList(await live.read()),
    readRequired: async (purpose, requireModel) => {
      const model = await live.readRequired(purpose, requireModel);
      raw = model ?? raw;
      return withTagList(model);
    },
  };
  return { listed, raw: () => raw };
}

function withTagList<T extends Model | undefined>(model: T): T {
  return model === undefined || !Object.hasOwn(model, 'Tags')
    ? model
    : { ...model, Tags: tagMapAsList(model['Tags']) };
}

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
  readonly sleep: (ms: number) => Promise<void>;
}

/**
 * The patch re-sends unchanged write-only values too, and sending a secret only to reach a tag could
 * rotate it. A reference resolved to its value is no change, unless the engine names the key changed.
 */
function changesOnlyTags(input: Omit<TypeTagsInput, 'live'>): boolean {
  const { patch, previous, desired, context } = input;
  const changed = context?.changedProperties;
  const keys = new Set(patch.map((op) => parsePointer(op.path)?.[0]));
  if (!keys.delete('Tags')) return false;
  return [...keys].every(
    (key) =>
      key !== undefined &&
      // A failed update may have applied it, so it has to be sent again.
      context?.unsettledProperties?.has(key) !== true &&
      Object.hasOwn(previous, key) &&
      Object.hasOwn(desired, key) &&
      (isDeepStrictEqual(desired[key], previous[key]) ||
        (changed?.has(key) === false &&
          onlySecretReferencesDiffer(desired[key], previous[key], context?.maskSecrets)))
  );
}

/**
 * Whether a failed update already applied this property before its tag call failed. A live value
 * equal to the recorded one can be a read that lags, so it counts only when the two differ, and a
 * rollback sends everything.
 */
function alreadyLanded(
  op: JsonPatchOp,
  live: Model,
  { desired, context }: Pick<TypeTagsInput, 'desired' | 'context'>
): boolean {
  const key = parsePointer(op.path)?.[0];
  const recorded = context?.unsettledRecordedValues;
  return (
    key !== undefined &&
    context?.replayingState !== true &&
    context?.unsettledProperties?.has(key) === true &&
    recorded !== undefined &&
    Object.hasOwn(recorded, key) &&
    !isDeepStrictEqual(recorded[key], desired[key]) &&
    isDeepStrictEqual(live[key], desired[key])
  );
}

/**
 * Undefined leaves the update to Cloud Control: with another change beside the tags it applies or
 * refuses the whole update, so no tag is changed for an update that fails. Where it fails only the
 * tags, they follow it: its handler sends every tag it knows again, so it would undo one set before.
 */
export async function applyTypeTags(
  resourceType: string,
  input: TypeTagsInput
): Promise<ServiceStepResult | undefined> {
  const type = SERVICE_TAG_TYPES.get(resourceType);
  if (type === undefined) return undefined;
  const onlyTags = changesOnlyTags(input);
  const rest = input.patch.filter((op) => parsePointer(op.path)?.[0] !== 'Tags');
  if (!onlyTags && (type.refusal !== undefined || rest.length === input.patch.length)) {
    const update = SERVICE_UPDATES.get(resourceType);
    if (update) refuseMaskedSecrets(update, input);
    return undefined;
  }
  const { logicalId, physicalId, live } = input;
  const fail = (message: string): never => {
    throw new ProvisioningError(message, resourceType, logicalId, physicalId);
  };
  const before =
    type.unread && type.refusal && (await live.failedWith?.(type.refusal))
      ? type.unread.model(physicalId)
      : await live.readRequired(`find the current ${type.noun} tags`, true);
  const region = canonicalizeRegion((await input.region())?.trim());
  const arn = before && type.arn ? type.arn(before) : physicalId;
  if (!before || !region || typeof arn !== 'string' || !arn.startsWith('arn:')) {
    return fail(
      `Cannot identify the ${type.noun} for tagging. Check its ARN and stack region before retrying.`
    );
  }
  const { listed, raw } = listingTags(live, before);
  const tagInput = {
    ...input,
    previous: withTagList(input.previous),
    desired: withTagList(input.desired),
    live: listed,
    resourceType,
    noun: type.noun,
  };
  const apply = async (): Promise<ServiceTagsResult> => {
    const { list } = type;
    const held = list && { ...before, Tags: await list(arn) };
    const result = await applyServiceTags({
      ...tagInput,
      service: type.service,
      before: held ?? withTagList(before),
      open: () => type.open(region, arn),
      ...(list && {
        confirm: async () => ({ ...((await live.read()) ?? before), Tags: await list(arn) }),
      }),
    });
    return type.arn ? { ...result, model: raw() } : result;
  };
  if (onlyTags) {
    const names = rest.map((op) => parsePointer(op.path)?.[0]);
    const leftOut = names.filter((name) => name !== undefined);
    return { ...(await apply()), leftOut: [...new Set(leftOut)] };
  }
  desiredServiceTags(tagInput);
  const patch = rest.filter((op) => !alreadyLanded(op, before, input));
  // AWS took these properties from the update before this one: not a resource left as it was.
  if (patch.length === 0) return { ...(await apply()), sent: true };
  const finish = async (): Promise<ServiceStepResult | undefined> => {
    const result = await apply();
    return result.sent ? result : undefined;
  };
  return { model: before, sent: false, rest: { patch, finish } };
}

/** Whether cdkd reads the tags from the service, because Cloud Control's read never shows them. */
export function listsOwnTags(resourceType: string): boolean {
  return SERVICE_TAG_TYPES.get(resourceType)?.list !== undefined;
}

/**
 * The model with the tags the service lists. Undefined, a failed read, when they cannot be listed.
 * With `onlyTags`, a type whose read fails by design needs no model: nothing else is compared.
 */
export async function withListedTags(
  resourceType: string,
  arn: string,
  model: Model | undefined,
  onlyTags = false
): Promise<Model | undefined> {
  const type = SERVICE_TAG_TYPES.get(resourceType);
  const shown = model ?? (onlyTags ? type?.unread?.model(arn) : undefined);
  if (type?.list === undefined || shown === undefined) return shown;
  try {
    return { ...shown, Tags: await type.list(arn) };
  } catch {
    return undefined;
  }
}

/** `AWS::SageMaker::App` has no row above: its 10 MB client would ship for one tag call. */
const APP_TYPE = 'AWS::SageMaker::App';
const APP_REFUSAL = '#/ResourceSpec/SageMakerImageArn';

/** Whether Cloud Control refused the update over its own model, before it applied anything. */
export function isReadModelRefusal(resourceType: string, error: unknown): error is Error {
  const type = SERVICE_TAG_TYPES.get(resourceType);
  const refusal = resourceType === APP_TYPE ? APP_REFUSAL : type?.refusal;
  if (type?.handlerRefusal && error instanceof Error) {
    if (error.message.includes(type.handlerRefusal)) return true;
  }
  return (
    refusal !== undefined &&
    error instanceof Error &&
    (type?.unread !== undefined ||
      /Model validation failed|Schema violations found/.test(error.message)) &&
    error.message.includes(refusal)
  );
}

/** Applies through the service an update Cloud Control refused over its own read model. */
export async function applyRefusedUpdate(
  resourceType: string,
  error: unknown,
  input: TypeTagsInput
): Promise<ServiceStepResult | undefined> {
  return isReadModelRefusal(resourceType, error) ? updateByService(resourceType, input) : undefined;
}

/** Undefined when the service has no call for a part of the update. */
export async function updateByService(
  resourceType: string,
  input: TypeTagsInput
): Promise<ServiceStepResult | undefined> {
  const type = SERVICE_TAG_TYPES.get(resourceType);
  const update = SERVICE_UPDATES.get(resourceType);
  if (!type || !update) return undefined;
  const region = canonicalizeRegion((await input.region())?.trim());
  return applyServiceUpdate(update, input, region, (at) => type.open(at, input.physicalId));
}

/** Say what can be done about a resource whose read model Cloud Control refuses. */
export function explainRefusedUpdate(resourceType: string, error: unknown): unknown {
  if (!isReadModelRefusal(resourceType, error)) return error;
  const type = SERVICE_TAG_TYPES.get(resourceType);
  const changeable = [...(SERVICE_UPDATES.get(resourceType)?.fields ?? [])].map(([name, field]) =>
    field.removalFails ? `${name} (but not remove it)` : name
  );
  const lead =
    (type?.handlerRefusal && error.message.includes(type.handlerRefusal)
      ? `\ncdkd: Cloud Control refuses this update of the ${resourceType}`
      : `\ncdkd: Cloud Control refuses every update of this ${resourceType}, because ` +
        (type?.unread
          ? 'it cannot read it (go-to-k/cdkd#8999)'
          : 'the model it reads back fails its own schema (go-to-k/cdkd#8873)')) +
    `, so this update did not change the resource. `;
  const remedy =
    type === undefined
      ? 'To change its tags, remove the app from the template and deploy, then add it back with the new tags and deploy again.'
      : `cdkd can change its ${['Tags', ...changeable].join(', ')}, in an update that changes nothing else on this ${type.noun}. ${type.unread?.others ?? 'To change another property, replace the resource.'}`;
  try {
    error.message += lead + remedy;
  } catch {
    // A frozen error: propagate it as AWS sent it.
  }
  return error;
}
