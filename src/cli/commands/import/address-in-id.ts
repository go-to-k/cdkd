import {
  clusterNameOfRef,
  recordedServiceNames,
} from '../../../provisioning/providers/ecs/shared.js';
import { graphQLSchemaApiId } from '../../../provisioning/providers/appsync/shared.js';
import { parseRecordSetCompositeId } from '../../../provisioning/providers/route53/shared.js';
import { isS3BucketName } from '../../../provisioning/s3-bucket-policy-helpers.js';
import { isRedactedRecordedValue } from '../../../provisioning/redacted-delete-address.js';
import { defineOwnKey } from '../../../utils/own-keys.js';
import { lambdaFunctionNameForMask } from '../../../utils/lambda-function-name.js';

interface AddressPart {
  property: string;
  /** The types whose physical id is this part, so a `Ref` / `Fn::GetAtt` to one can be compared. */
  parentTypes?: readonly string[];
  /** `undefined`: an id in this form does not name the part. */
  inId: (physicalId: string) => string | readonly (string | undefined)[] | undefined;
  nameOf?: (declared: string) => string | undefined;
  same?: (inId: string, declared: string) => boolean;
  /** What AWS uses when the template leaves the property out. */
  whenAbsent?: string;
}

const beforePipe = (id: string): string | undefined =>
  id.includes('|') ? id.slice(0, id.indexOf('|')) : undefined;
/** A bare function name means `$LATEST`. */
const invokeConfigParts = (id: string): [string, string] => {
  const pipe = id.indexOf('|');
  return pipe < 0 ? [id, '$LATEST'] : [id.slice(0, pipe), id.slice(pipe + 1)];
};
/** Keeps the qualifier: a permission on an alias is not on the function's own policy. */
const qualifiedFunction = (ref: string): string => {
  const name = lambdaFunctionNameForMask(ref);
  const qualifier = /^(?:(?:arn:[^:]+:lambda:[^:]+:)?\d{12}:function:)?[^:]+:([^:]+)$/.exec(
    ref
  )?.[1];
  return qualifier === undefined || qualifier === '$LATEST' ? name : `${name}:${qualifier}`;
};
const zoneId = (zone: string): string => zone.replace(/^\/?hostedzone\//, '');
const busName = (bus: string): string =>
  bus.startsWith('arn:') ? bus.slice(bus.indexOf('/') + 1) : bus;
// A partner bus name holds slashes; a rule name cannot.
const rulePath = (id: string): string[] | undefined => {
  const pipe = id.lastIndexOf('|');
  if (pipe > 0) return [...busName(id.slice(0, pipe)).split('/'), id.slice(pipe + 1)];
  return id.startsWith('arn:') ? id.split('/').slice(1) : undefined;
};
// One queue has several host names, so compare Region, account and name.
const queueOfUrl = (url: string): string | undefined => {
  const parts = /^https?:\/\/([^/]+)\/(\d+\/[^/]+)$/.exec(url);
  const host = parts?.[1];
  const region =
    host === 'queue.amazonaws.com'
      ? 'us-east-1'
      : host?.match(/(?:^|\.)([a-z]{2,}(?:-[a-z]+)+-\d)\./)?.[1];
  return region === undefined ? undefined : `${region}/${parts![2]!}`;
};

/**
 * Types whose id names the parent (or another address part) while a later update or delete takes
 * that part from the template.
 */
export const ADDRESS_IN_ID: Readonly<Record<string, readonly AddressPart[]>> = {
  'AWS::Events::Rule': [
    {
      property: 'EventBusName',
      parentTypes: ['AWS::Events::EventBus'],
      inId: (id) => {
        const path = rulePath(id);
        return path && (path.slice(0, -1).join('/') || 'default');
      },
      nameOf: busName,
      whenAbsent: 'default',
    },
    { property: 'Name', inId: (id) => rulePath(id)?.at(-1) },
  ],
  'AWS::ECS::Service': [
    {
      property: 'Cluster',
      parentTypes: ['AWS::ECS::Cluster'],
      inId: (id) => recordedServiceNames(id).cluster,
      nameOf: clusterNameOfRef,
      whenAbsent: 'default',
    },
  ],
  'AWS::Lambda::EventInvokeConfig': [
    {
      property: 'FunctionName',
      parentTypes: ['AWS::Lambda::Function'],
      inId: (id) => lambdaFunctionNameForMask(invokeConfigParts(id)[0]),
      nameOf: lambdaFunctionNameForMask,
    },
    {
      property: 'Qualifier',
      parentTypes: ['AWS::Lambda::Version'],
      inId: (id) => invokeConfigParts(id)[1],
      nameOf: (qualifier) => qualifier.split(':').at(-1),
    },
  ],
  'AWS::Lambda::Permission': [
    {
      property: 'FunctionName',
      parentTypes: ['AWS::Lambda::Function', 'AWS::Lambda::Alias', 'AWS::Lambda::Version'],
      inId: (id) => {
        const name = beforePipe(id);
        return name === undefined ? undefined : qualifiedFunction(name);
      },
      nameOf: qualifiedFunction,
      // The delete takes the qualifier from the template, so an id may leave it out.
      same: (inId, declared) =>
        inId === declared || (!inId.includes(':') && declared.startsWith(`${inId}:`)),
    },
  ],
  'AWS::AppSync::GraphQLSchema': [
    {
      property: 'ApiId',
      parentTypes: ['AWS::AppSync::GraphQLApi'],
      inId: graphQLSchemaApiId,
      nameOf: (api) => api.split('/').at(-1),
    },
  ],
  'AWS::Route53::RecordSet': [
    {
      property: 'HostedZoneId',
      parentTypes: ['AWS::Route53::HostedZone'],
      inId: (id) => {
        const zone = parseRecordSetCompositeId(id)?.hostedZoneId;
        // A record name holding `|` also parses as this composite.
        return zone !== undefined && /^Z[A-Z0-9]+$/.test(zoneId(zone)) ? zoneId(zone) : undefined;
      },
      nameOf: zoneId,
    },
  ],
  'AWS::S3::BucketPolicy': [
    {
      property: 'Bucket',
      parentTypes: ['AWS::S3::Bucket'],
      inId: (id) => (isS3BucketName(id) ? id : undefined),
      nameOf: (bucket) => bucket.split(':').at(-1),
    },
  ],
  'AWS::SQS::QueuePolicy': [
    {
      property: 'Queues',
      parentTypes: ['AWS::SQS::Queue'],
      inId: (id) => id.split(',').map(queueOfUrl),
      nameOf: queueOfUrl,
    },
  ],
  'AWS::SNS::TopicPolicy': [
    {
      property: 'Topics',
      parentTypes: ['AWS::SNS::Topic'],
      inId: (id) => (id.startsWith('arn:') ? id.split(',') : undefined),
      nameOf: (topic) => (topic.startsWith('arn:') ? topic : undefined),
    },
  ],
  'AWS::EC2::SecurityGroupIngress': [
    {
      property: 'GroupId',
      parentTypes: ['AWS::EC2::SecurityGroup'],
      inId: beforePipe,
      nameOf: (group) => (group.startsWith('sg-') ? group : undefined),
    },
  ],
};

export type SiblingLookup = (
  logicalId: string
) => { resourceType: string; physicalId: string } | undefined;

const ABSENT = Symbol('AWS::NoValue');

/** An undecided `Fn::If` stays as written, which reads as a value that is not known. */
function takeBranches(
  value: unknown,
  conditions: Readonly<Record<string, boolean>> | undefined
): unknown {
  if (Array.isArray(value)) {
    return value.flatMap((item): unknown[] => {
      const taken = takeBranches(item, conditions);
      return taken === ABSENT ? [] : [taken].flat();
    });
  }
  if (typeof value !== 'object' || value === null) return value;
  const { Ref: ref, 'Fn::If': branches } = value as Record<string, unknown>;
  if (ref === 'AWS::NoValue') return ABSENT;
  if (!Array.isArray(branches) || typeof branches[0] !== 'string') return value;
  if (conditions === undefined || !Object.hasOwn(conditions, branches[0])) return value;
  return takeBranches(conditions[branches[0]] ? branches[1] : branches[2], conditions);
}

/** The bag with every decided `Fn::If` replaced by its branch; `AWS::NoValue` drops the key. */
export function withTakenBranches(
  bag: Readonly<Record<string, unknown>>,
  conditions: Readonly<Record<string, boolean>> | undefined
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(bag)) {
    const taken = takeBranches(value, conditions);
    if (taken !== ABSENT) defineOwnKey(out, key, taken);
  }
  return out;
}

interface Address {
  name: string;
  region: string | undefined;
  account: string | undefined;
}

function addressOf(text: string, name: string | undefined): Address | undefined {
  if (name === undefined || isRedactedRecordedValue(name)) return undefined;
  const [, region, account] = /^arn:[^:]+:[^:]+:([^:]*):([^:]*):/.exec(text) ?? [];
  // A Lambda function's partial ARN starts at the account.
  const partial = /^(\d{12}):function:/.exec(text)?.[1];
  return { name, region: region || undefined, account: account || partial };
}

const agree = (a: string | undefined, b: string | undefined): boolean =>
  a === undefined || b === undefined || a === b;

function declaredPart(
  value: unknown,
  part: AddressPart,
  sibling: SiblingLookup
): Address | undefined {
  let text: unknown = value;
  if (typeof value === 'object' && value !== null) {
    const { Ref: ref, 'Fn::GetAtt': getAtt } = value as Record<string, unknown>;
    const target: unknown =
      ref ??
      (Array.isArray(getAtt) ? getAtt[0] : typeof getAtt === 'string' && getAtt.split('.')[0]);
    const found = typeof target === 'string' ? sibling(target) : undefined;
    text =
      found !== undefined && part.parentTypes?.includes(found.resourceType)
        ? found.physicalId
        : undefined;
  }
  if (typeof text !== 'string' || isRedactedRecordedValue(text)) return undefined;
  return addressOf(text, part.nameOf ? part.nameOf(text) : text);
}

/**
 * Names the property only: its value, or the ID, can be taken from a secret. A value that is not
 * resolved yet is not compared.
 */
export function refuseIdOfAnotherAddress(input: {
  resourceType: string;
  /** As the user wrote it: a provider can answer it with another resource's id. */
  givenId: string;
  physicalId: string;
  properties: Record<string, unknown>;
  conditions?: Readonly<Record<string, boolean>> | undefined;
  sibling: SiblingLookup;
}): void {
  const { resourceType, givenId, physicalId, properties, conditions, sibling } = input;
  if (!Object.hasOwn(ADDRESS_IN_ID, resourceType)) return;
  for (const part of ADDRESS_IN_ID[resourceType]!) {
    const taken = takeBranches(properties[part.property], conditions);
    const raw = (taken === ABSENT ? undefined : taken) || part.whenAbsent;
    if (raw === undefined || raw === null || raw === '') continue;
    const declared = [raw].flat().map((value) => declaredPart(value, part, sibling));
    for (const id of new Set([givenId, physicalId])) {
      const inId = [part.inId(id)]
        .flat()
        .map((name) => addressOf(name?.startsWith('arn:') ? name : id, name));
      if (inId.includes(undefined)) continue;
      const matches = (a: Address | undefined, b: Address | undefined): boolean =>
        a !== undefined &&
        b !== undefined &&
        (part.same ? part.same(a.name, b.name) : a.name === b.name) &&
        agree(a.region, b.region) &&
        agree(a.account, b.account);
      if (inId.some((a) => declared.some((b) => matches(a, b)))) continue;
      if (!declared.includes(undefined)) {
        throw new Error(
          `the ID names a resource with another ${part.property} than the template declares. A ` +
            `later deploy or destroy would act on the template's and leave the named resource ` +
            `behind. Correct ${part.property} in the CDK code, or pass the ID of the resource the ` +
            `template describes.`
        );
      }
      // A bare rule name is looked up on the default bus, whatever the template's bus turns out to
      // be.
      if (
        part.property === 'EventBusName' &&
        !givenId.startsWith('arn:') &&
        givenId.lastIndexOf('|') <= 0
      ) {
        throw new Error(
          `the ID does not say which ${part.property} the resource has, and the one the template ` +
            `declares is not known yet. Pass the resource's ARN.`
        );
      }
    }
  }
}
