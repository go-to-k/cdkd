import {
  clusterNameOfRef,
  recordedServiceNames,
} from '../../../provisioning/providers/ecs/shared.js';
import { graphQLSchemaApiId } from '../../../provisioning/providers/appsync/shared.js';
import { parseRecordSetCompositeId } from '../../../provisioning/providers/route53/shared.js';
import { isRedactedRecordedValue } from '../../../provisioning/redacted-delete-address.js';
import { lambdaFunctionNameForMask } from '../../../utils/lambda-function-name.js';

interface AddressPart {
  property: string;
  /** The type whose physical id is this part, so a `Ref` / `Fn::GetAtt` to one can be compared. */
  parentType?: string;
  /** `undefined`: an id in this form does not name the part. */
  inId: (physicalId: string) => string | readonly string[] | undefined;
  nameOf?: (declared: string) => string | undefined;
  /** What AWS uses when the template leaves the property out. */
  whenAbsent?: string;
}

const beforePipe = (id: string): string | undefined =>
  id.includes('|') ? id.slice(0, id.indexOf('|')) : undefined;
const afterPipe = (id: string): string | undefined =>
  id.includes('|') ? id.slice(id.indexOf('|') + 1) : undefined;
const functionInId = (id: string): string | undefined => {
  const name = beforePipe(id);
  return name === undefined ? undefined : lambdaFunctionNameForMask(name);
};
// A partner bus name holds slashes; a rule name cannot.
const rulePath = (id: string): string[] | undefined =>
  id.startsWith('arn:') ? id.split('/').slice(1) : undefined;

// The host and scheme of a queue URL have several spellings.
const queueOfUrl = (url: string): string | undefined =>
  /^https?:\/\/[^/]+\/(\d+\/[^/]+)$/.exec(url)?.[1];

/**
 * Types whose id names the parent (or another address part) while a later update or delete takes
 * that part from the template.
 */
export const ADDRESS_IN_ID: Readonly<Record<string, readonly AddressPart[]>> = {
  'AWS::Events::Rule': [
    {
      property: 'EventBusName',
      parentType: 'AWS::Events::EventBus',
      inId: (id) => {
        const path = rulePath(id);
        return path && (path.slice(0, -1).join('/') || 'default');
      },
      nameOf: (bus) => (bus.startsWith('arn:') ? bus.slice(bus.indexOf('/') + 1) : bus),
      whenAbsent: 'default',
    },
    { property: 'Name', inId: (id) => rulePath(id)?.at(-1) },
  ],
  'AWS::ECS::Service': [
    {
      property: 'Cluster',
      parentType: 'AWS::ECS::Cluster',
      inId: (id) => recordedServiceNames(id).cluster,
      nameOf: clusterNameOfRef,
      whenAbsent: 'default',
    },
  ],
  'AWS::Lambda::EventInvokeConfig': [
    {
      property: 'FunctionName',
      parentType: 'AWS::Lambda::Function',
      inId: functionInId,
      nameOf: lambdaFunctionNameForMask,
    },
    { property: 'Qualifier', inId: afterPipe },
  ],
  'AWS::Lambda::Permission': [
    {
      property: 'FunctionName',
      parentType: 'AWS::Lambda::Function',
      inId: functionInId,
      nameOf: lambdaFunctionNameForMask,
    },
  ],
  'AWS::AppSync::GraphQLSchema': [
    {
      property: 'ApiId',
      parentType: 'AWS::AppSync::GraphQLApi',
      inId: graphQLSchemaApiId,
      nameOf: (api) => api.split('/').at(-1),
    },
  ],
  'AWS::Route53::RecordSet': [
    {
      property: 'HostedZoneId',
      parentType: 'AWS::Route53::HostedZone',
      inId: (id) => parseRecordSetCompositeId(id)?.hostedZoneId,
      nameOf: (zone) => zone.replace(/^\/?hostedzone\//, ''),
    },
  ],
  'AWS::S3::BucketPolicy': [
    {
      property: 'Bucket',
      parentType: 'AWS::S3::Bucket',
      inId: (id) => id,
      nameOf: (bucket) => bucket.split(':').at(-1),
    },
  ],
  'AWS::SQS::QueuePolicy': [
    {
      property: 'Queues',
      parentType: 'AWS::SQS::Queue',
      inId: queueOfUrl,
      nameOf: queueOfUrl,
    },
  ],
  'AWS::SNS::TopicPolicy': [
    {
      property: 'Topics',
      parentType: 'AWS::SNS::Topic',
      inId: (id) => (id.startsWith('arn:') ? id.split(',') : undefined),
      nameOf: (topic) => (topic.startsWith('arn:') ? topic : undefined),
    },
  ],
  'AWS::EC2::SecurityGroupIngress': [
    {
      property: 'GroupId',
      parentType: 'AWS::EC2::SecurityGroup',
      inId: beforePipe,
      nameOf: (group) => (group.startsWith('sg-') ? group : undefined),
    },
  ],
};

export type SiblingLookup = (
  logicalId: string
) => { resourceType: string; physicalId: string } | undefined;

function declaredPart(
  value: unknown,
  part: AddressPart,
  sibling: SiblingLookup
): string | undefined {
  let text: unknown = value;
  if (typeof value === 'object' && value !== null) {
    const { Ref: ref, 'Fn::GetAtt': getAtt } = value as Record<string, unknown>;
    const target: unknown =
      ref ??
      (Array.isArray(getAtt) ? getAtt[0] : typeof getAtt === 'string' && getAtt.split('.')[0]);
    const found = typeof target === 'string' ? sibling(target) : undefined;
    text = found?.resourceType === part.parentType ? found?.physicalId : undefined;
  }
  if (typeof text !== 'string' || isRedactedRecordedValue(text)) return undefined;
  return part.nameOf ? part.nameOf(text) : text;
}

/**
 * Names the property only: its value, or the ID, can be taken from a secret. A value that is not
 * resolved yet is not compared.
 */
export function refuseIdOfAnotherAddress(input: {
  resourceType: string;
  /** As the user wrote it. */
  givenId: string;
  physicalId: string;
  properties: Record<string, unknown>;
  sibling: SiblingLookup;
}): void {
  const { resourceType, physicalId, properties, sibling } = input;
  if (!Object.hasOwn(ADDRESS_IN_ID, resourceType)) return;
  for (const part of ADDRESS_IN_ID[resourceType]!) {
    const inId = part.inId(physicalId);
    if (inId === undefined || isRedactedRecordedValue(inId)) continue;
    const raw = properties[part.property] || part.whenAbsent;
    if (raw === undefined || raw === null || raw === '') continue;
    const declared = (Array.isArray(raw) ? raw : [raw]).map((v) => declaredPart(v, part, sibling));
    const missing = [inId].flat().filter((name) => !declared.includes(name));
    if (missing.length === 0) continue;
    if (declared.includes(undefined)) {
      // A bare rule name is looked up on the default bus, whatever the template's bus turns out to
      // be.
      if (part.whenAbsent === undefined || input.givenId === physicalId) continue;
      throw new Error(
        `the ID does not say which ${part.property} the resource has, and the one the template ` +
          `declares is not known yet. Pass the resource's ARN.`
      );
    }
    throw new Error(
      `the ID names a resource with another ${part.property} than the template declares. A later ` +
        `deploy or destroy would act on the template's and leave the named resource behind. ` +
        `Correct ${part.property} in the CDK code, or pass the ID of the resource the template ` +
        `describes.`
    );
  }
}
