import { isSnsTopicArn } from '../../sns-default-topic-policy.js';

/**
 * Recognize a comma-joined list of SNS topic ARNs. cdkd's `create()`
 * records `topics.join(',')` as the `physicalId`, so a single ARN
 * (`arn:aws:sns:us-east-1:123456789012:my-topic`) is also accepted.
 * Every comma-separated segment must be a valid SNS topic ARN — a CFn
 * generated name like `MyStack-MyTopicPolicy-XXX` is correctly rejected
 * because it does not match the ARN prefix, and a partially-valid
 * mixture (one literal ARN + one CFn name) is also rejected so we fall
 * back to the properties-based resolution rather than baking a half-bad
 * list into state.
 */
export function isSnsTopicArnList(value: string): boolean {
  const segments = value.split(',');
  if (segments.length === 0) return false;
  return segments.every((s) => isSnsTopicArn(s));
}

/** The topic ARNs a physical id names. */
export function splitTopicArns(physicalId: string): string[] {
  return physicalId.split(',').filter((arn) => arn.length > 0);
}

/**
 * The last segment of a physical id (the id itself when it has none):
 * CloudFormation's `Ref` / `Fn::GetAtt Id` is the LAST topic ARN `Topics`
 * listed at create (measured, go-to-k/cdkd#8625), so for an id `create()`
 * joined it is that value.
 */
export function lastTopicPolicySegment(physicalId: string): string {
  const segments = splitTopicArns(physicalId);
  return segments[segments.length - 1] ?? physicalId;
}

/** A create / import result: the physical id and the `Id` CloudFormation returns for it. */
export function topicPolicyResult(physicalId: string): {
  physicalId: string;
  attributes: { Id: string };
} {
  return { physicalId, attributes: { Id: lastTopicPolicySegment(physicalId) } };
}

/**
 * The import of a TopicPolicy by CloudFormation's physical id
 * (`--migrate-from-cloudformation`, go-to-k/cdkd#8625): that id is ONE topic
 * ARN, the last `Topics` listed at create, so it is the `Id`. The physical id
 * joins every literal topic ARN `properties.Topics` lists (a `Ref` to an
 * imported topic is resolved to its ARN before `import()`), plus that topic
 * when the list does not name it, so a later update or delete reaches every
 * topic the policy wrote. With no literal list, the one topic is all there is.
 */
export function cfnTopicPolicyImport(
  cfnPhysicalId: string,
  properties: Record<string, unknown>
): { physicalId: string; attributes: { Id: string } } {
  const topics = properties['Topics'];
  const literal =
    Array.isArray(topics) &&
    topics.length > 0 &&
    topics.every((t) => typeof t === 'string' && isSnsTopicArn(t));
  const listed = literal ? listedTopics(properties) : [];
  const named = splitTopicArns(cfnPhysicalId);
  const all = [...listed, ...named.filter((arn) => !listed.includes(arn))];
  return { physicalId: all.join(','), attributes: { Id: lastTopicPolicySegment(cfnPhysicalId) } };
}

/**
 * The `Id` attribute an update or import records: the recorded one when it is
 * a non-empty string (CloudFormation keeps the create-time value), else the
 * last segment of the physical id (a record written before go-to-k/cdkd#8625).
 */
export function topicPolicyIdAttribute(
  physicalId: string,
  recorded: Readonly<Record<string, unknown>> | undefined
): string {
  const id = recorded !== undefined && Object.hasOwn(recorded, 'Id') ? recorded['Id'] : undefined;
  return typeof id === 'string' && id !== '' ? id : lastTopicPolicySegment(physicalId);
}

/** A bag's `Topics` entries that are single literal topic ARNs, deduplicated. */
export function listedTopics(bag: Record<string, unknown>): string[] {
  const listed = bag['Topics'];
  if (!Array.isArray(listed)) return [];
  const out: string[] = [];
  for (const entry of listed) {
    if (typeof entry === 'string' && isSnsTopicArn(entry) && !out.includes(entry)) {
      out.push(entry);
    }
  }
  return out;
}

/**
 * The topics a record wrote: an id naming only topic ARNs is exactly those;
 * any other id (a policy NAME) adds the literal topic ARNs its Topics lists.
 */
export function writtenTopicArns(physicalId: string, bag: Record<string, unknown>): string[] {
  const named = splitTopicArns(physicalId);
  return named.every((arn) => isSnsTopicArn(arn))
    ? named
    : [...new Set([...named.filter((arn) => isSnsTopicArn(arn)), ...listedTopics(bag)])];
}

/** A JSON value with object keys sorted at every depth, serialized; array order kept. */
export function canonicalJson(value: unknown): string {
  const sortKeys = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortKeys);
    if (v !== null && typeof v === 'object') {
      // Null prototype: a `__proto__` member stays an own key and is compared.
      const out = Object.create(null) as Record<string, unknown>;
      for (const key of Object.keys(v).sort()) {
        out[key] = sortKeys((v as Record<string, unknown>)[key]);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(sortKeys(value));
}

/**
 * The partition an ARN names (`arn:<partition>:...`), or `undefined` for text
 * that is no ARN: the policy key then compares no partition.
 */
export function arnPartition(arn: string): string | undefined {
  const m = /^arn:([a-z-]+):/.exec(arn);
  return m ? m[1] : undefined;
}

/**
 * A policy string's content key: its canonical JSON, or — when it does not
 * parse — the raw text under a prefix no canonical form can produce, so
 * unparseable text matches only itself.
 */
export function canonicalPolicy(text: string): string {
  try {
    return canonicalJson(JSON.parse(text) as unknown);
  } catch {
    return `raw:${text}`;
  }
}
