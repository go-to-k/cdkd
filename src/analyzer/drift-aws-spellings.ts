/**
 * AWS returns some values in another spelling than the one it was sent. Rewrites only the AWS side,
 * and only where it names the very value the baseline holds.
 */
import { hasPlainPrototype } from '../utils/own-keys.js';
import { sameScalarText } from './drift-scalar-text.js';
import { isPolicyDocument } from './drift-unordered-policy-normalize.js';

/**
 * Enum members AWS returns in its own letter case. Add a row only from a measurement; a trailing
 * `*` covers the elements of a list.
 */
export const ENUM_CASE_PATHS: Readonly<Record<string, readonly (readonly string[])[]>> = {
  'AWS::Batch::ComputeEnvironment': [['Type'], ['State'], ['ComputeResources', 'Type']],
  'AWS::SES::ConfigurationSetEventDestination': [['EventDestination', 'MatchingEventTypes', '*']],
};

/**
 * Members AWS leaves out of a read when they were sent as `{}` or `[]`. Add a row only from a
 * measurement; `*` is each element of a list.
 */
export const EMPTY_OMITTED_PATHS: Readonly<Record<string, readonly (readonly string[])[]>> = {
  'AWS::ECS::TaskDefinition': [
    ['ContainerDefinitions', '*', 'Environment'],
    ['ContainerDefinitions', '*', 'MountPoints'],
    ['ContainerDefinitions', '*', 'DependsOn'],
  ],
  'AWS::Lambda::Function': [['DeadLetterConfig']],
  'AWS::Scheduler::Schedule': [['Target', 'SqsParameters']],
};

/** Properties AWS accepts only a same-account, same-Region ARN for, and reads back as a bare name. */
const LOCAL_ARN_KEYS: Readonly<Record<string, readonly string[]>> = {
  'AWS::KMS::Alias': ['TargetKeyId'],
};

const USER_POOL = 'AWS::Cognito::UserPool';

export function alignAwsSpellings(
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  ownArns: readonly string[] = []
): Record<string, unknown> {
  const scopes = ownArns.flatMap((arn) => {
    const parsed = parseArn(arn);
    return parsed === undefined || parsed.account === '' ? [] : [parsed];
  });
  let out = alignArns(baseline, aws, scopes) as Record<string, unknown>;
  for (const key of LOCAL_ARN_KEYS[resourceType] ?? []) {
    const sent = baseline[key];
    const read = out[key];
    if (typeof sent !== 'string' || typeof read !== 'string') continue;
    const arn = parseArn(sent);
    if (arn !== undefined && arnNames(arn, read)) out = { ...out, [key]: sent };
  }
  for (const path of ENUM_CASE_PATHS[resourceType] ?? []) {
    out = alignEnumCase(baseline, out, path) as Record<string, unknown>;
  }
  for (const path of EMPTY_OMITTED_PATHS[resourceType] ?? []) {
    out = withOmittedEmpty(baseline, out, path) as Record<string, unknown>;
  }
  return resourceType === USER_POOL ? alignUserPoolSchema(baseline, out) : out;
}

interface ArnParts {
  readonly partition: string;
  readonly region: string;
  readonly account: string;
  readonly resource: string;
}

function parseArn(value: string): ArnParts | undefined {
  const parts = value.split(':');
  if (parts.length < 6 || parts[0] !== 'arn') return undefined;
  return {
    partition: parts[1]!,
    region: parts[3]!,
    account: parts[4]!,
    resource: parts.slice(5).join(':'),
  };
}

/** `NAME` and `<type>/NAME`, `<type>:NAME` or `NAME` as the resource part of an ARN. */
function arnNames(arn: ArnParts, name: string): boolean {
  if (name === '') return false;
  if (arn.resource === name) return true;
  const type = /^[a-z][a-z-]*[/:]/.exec(arn.resource)?.[0];
  if (type === undefined) return false;
  const tail = arn.resource.slice(type.length);
  if (tail === name) return true;
  // A task definition family without a revision names the family's latest one.
  return (
    type === 'task-definition/' &&
    !name.includes(':') &&
    /^:\d+$/.test(tail.slice(name.length)) &&
    tail.startsWith(name)
  );
}

/**
 * A bare name means this account and region, so an ARN from anywhere else is another resource even
 * when its name matches.
 */
function sameResource(baseline: string, aws: string, scopes: readonly ArnParts[]): boolean {
  const sent = parseArn(baseline);
  const read = parseArn(aws);
  if ((sent === undefined) === (read === undefined)) return false;
  const arn = (sent ?? read)!;
  return (
    arnNames(arn, sent === undefined ? baseline : aws) &&
    scopes.some(
      (own) =>
        own.partition === arn.partition &&
        own.account === arn.account &&
        (arn.region === '' || own.region === '' || own.region === arn.region)
    )
  );
}

function alignArns(baseline: unknown, aws: unknown, scopes: readonly ArnParts[]): unknown {
  if (scopes.length === 0) return aws;
  if (typeof baseline === 'string' && typeof aws === 'string') {
    return baseline !== aws && sameResource(baseline, aws, scopes) ? baseline : aws;
  }
  if (Array.isArray(baseline) && Array.isArray(aws)) {
    return mapChanged(aws, (item, i) =>
      typeof item === 'string'
        ? (matchingSpelling(baseline, aws, item, (sent) => sameResource(sent, item, scopes)) ??
          item)
        : alignArns(baseline[i], item, scopes)
    );
  }
  if (!isPlainObject(baseline) || !isPlainObject(aws) || isPolicyDocument(baseline)) return aws;
  let out = aws;
  for (const key of Object.keys(baseline)) {
    if (!Object.hasOwn(aws, key)) continue;
    const next = alignArns(baseline[key], aws[key], scopes);
    if (next === aws[key]) continue;
    if (out === aws) out = { ...aws };
    out[key] = next;
  }
  return out;
}

/** The one baseline spelling of `item`, unless either list already holds the match on its own. */
function matchingSpelling(
  baseline: readonly unknown[],
  aws: readonly unknown[],
  item: string,
  same: (sent: string) => boolean
): string | undefined {
  if (baseline.includes(item)) return undefined;
  const matches = baseline.filter(
    (sent): sent is string => typeof sent === 'string' && !aws.includes(sent) && same(sent)
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function foldEnum(value: string): string {
  return value.replace(/[_-]/g, '').toUpperCase();
}

function alignEnumCase(baseline: unknown, aws: unknown, path: readonly string[]): unknown {
  const [segment, ...rest] = path;
  if (segment === undefined) {
    return typeof baseline === 'string' &&
      typeof aws === 'string' &&
      foldEnum(baseline) === foldEnum(aws)
      ? baseline
      : aws;
  }
  if (segment === '*') {
    if (!Array.isArray(baseline) || !Array.isArray(aws)) return aws;
    return mapChanged(aws, (item) =>
      typeof item === 'string'
        ? (matchingSpelling(baseline, aws, item, (sent) => foldEnum(sent) === foldEnum(item)) ??
          item)
        : item
    );
  }
  if (!isPlainObject(baseline) || !isPlainObject(aws)) return aws;
  if (!holds(baseline, segment) || !holds(aws, segment)) return aws;
  const next = alignEnumCase(baseline[segment], aws[segment], rest);
  return next === aws[segment] ? aws : { ...aws, [segment]: next };
}

function withOmittedEmpty(baseline: unknown, aws: unknown, path: readonly string[]): unknown {
  const [segment, ...rest] = path;
  if (segment === undefined) return aws;
  if (segment === '*') {
    if (!Array.isArray(baseline) || !Array.isArray(aws)) return aws;
    return mapChanged(aws, (item, i) => withOmittedEmpty(baseline[i], item, rest));
  }
  if (!isPlainObject(baseline) || !isPlainObject(aws) || !holds(baseline, segment)) return aws;
  if (rest.length > 0) {
    if (!holds(aws, segment)) return aws;
    const next = withOmittedEmpty(baseline[segment], aws[segment], rest);
    return next === aws[segment] ? aws : { ...aws, [segment]: next };
  }
  return isEmptyContainer(baseline[segment]) && !holds(aws, segment)
    ? { ...aws, [segment]: baseline[segment] }
    : aws;
}

function isEmptyContainer(value: unknown): boolean {
  return Array.isArray(value)
    ? value.length === 0
    : isPlainObject(value) && Object.keys(value).length === 0;
}

/**
 * A pool returns every standard attribute, not only the declared ones, and prefixes a custom one.
 * AWS lets nobody change or remove an attribute, so only one added outside cdkd can differ.
 */
function alignUserPoolSchema(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): Record<string, unknown> {
  const sent = baseline['Schema'];
  const read = aws['Schema'];
  if (!Array.isArray(sent) || !Array.isArray(read)) return aws;
  if (!read.every(isPlainObject) || !sent.every(isPlainObject)) return aws;
  // Only a read holds `sub`: such a baseline already uses AWS's spelling.
  if (sent.some((a) => a['Name'] === 'sub')) return aws;
  const unmatched = new Set(read);
  const aligned: unknown[] = [];
  for (const attribute of sent) {
    const name = attribute['Name'];
    const prefix = attribute['DeveloperOnlyAttribute'] === true ? 'dev:custom:' : 'custom:';
    const live =
      read.find((a) => a['Name'] === name) ??
      read.find((a) => typeof name === 'string' && a['Name'] === `${prefix}${name}`);
    if (live === undefined || !unmatched.delete(live)) return aws;
    aligned.push(coversDeclared({ ...attribute, Name: live['Name'] }, live) ? attribute : live);
  }
  for (const attribute of unmatched) {
    const name = attribute['Name'];
    if (typeof name !== 'string' || name.includes(':')) aligned.push(attribute);
  }
  return { ...aws, Schema: aligned };
}

function coversDeclared(sent: unknown, read: unknown): boolean {
  if (isPlainObject(sent)) {
    return Object.entries(sent).every(
      ([key, value]) =>
        value === undefined || (isPlainObject(read) && coversDeclared(value, read[key]))
    );
  }
  return sent === read || sameScalarText(sent, read);
}

function mapChanged(
  list: readonly unknown[],
  map: (item: unknown, index: number) => unknown
): readonly unknown[] {
  const next = list.map(map);
  return next.some((item, i) => item !== list[i]) ? next : list;
}

function holds(value: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(value, key) && value[key] !== undefined && value[key] !== null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && hasPlainPrototype(value)
  );
}
