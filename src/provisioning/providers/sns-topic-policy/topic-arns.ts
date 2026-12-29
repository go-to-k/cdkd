import type { ResourceImportInput } from '../../../types/resource.js';
import { importAloneAdvice } from '../../import-helpers.js';
import { isSnsTopicArn } from '../../sns-default-topic-policy.js';

export function isSnsTopicArnList(value: string): boolean {
  const segments = value.split(',');
  if (segments.length === 0) return false;
  return segments.every((s) => isSnsTopicArn(s));
}

export function splitTopicArns(physicalId: string): string[] {
  return physicalId.split(',').filter((arn) => arn.length > 0);
}

/** CloudFormation's `Ref` / `Id` is the LAST topic ARN listed in `Topics` at create. */
export function lastTopicPolicySegment(physicalId: string): string {
  const segments = splitTopicArns(physicalId);
  return segments[segments.length - 1] ?? physicalId;
}

export function topicPolicyResult(physicalId: string): {
  physicalId: string;
  attributes: { Id: string };
} {
  return { physicalId, attributes: { Id: lastTopicPolicySegment(physicalId) } };
}

/**
 * Use only the DEPLOYED Topics, never the synthesized list, and not the id's topic if the deployed
 * list omits it.
 */
export function cfnTopicPolicyImport(
  cfnPhysicalId: string,
  input: ResourceImportInput
): { physicalId: string; attributes: { Id: string } } {
  const deployed = input.cloudFormationDeployedProperties;
  const written = deployed === undefined ? [] : deployedTopics(deployed, input);
  return {
    physicalId: written.length > 0 ? written.join(',') : cfnPhysicalId,
    attributes: { Id: lastTopicPolicySegment(cfnPhysicalId) },
  };
}

/**
 * CloudFormation's id can name a topic an update took off the list, so it fills no gap in a longer
 * one. A single unknown topic keeps that id: refusing would fail every policy on one cross-stack
 * topic, though the id can name the old topic after an update that moved the policy.
 */
function deployedTopics(deployed: Record<string, unknown>, input: ResourceImportInput): string[] {
  const topics = deployed['Topics'];
  // One intrinsic in place of the list can stand for several topics.
  const wholeListUnknown = topics !== null && typeof topics === 'object' && !Array.isArray(topics);
  const listed: unknown[] = Array.isArray(topics) ? topics : [];
  const allKnown = listed.every((topic) => typeof topic === 'string' && isSnsTopicArn(topic));
  if (wholeListUnknown || (!allKnown && listed.length > 1)) {
    throw new Error(
      'Topics holds a value not known during import, and cdkd destroy would leave the policy on ' +
        'that topic. ' +
        importAloneAdvice(input, {
          literals: ['Topics'],
          idShape: 'comma-joined-topic-ARNs',
          idIsEnough: true,
        })
    );
  }
  return listedTopics(deployed);
}

export function topicPolicyIdAttribute(
  physicalId: string,
  recorded: Readonly<Record<string, unknown>> | undefined
): string {
  const id = recorded !== undefined && Object.hasOwn(recorded, 'Id') ? recorded['Id'] : undefined;
  return typeof id === 'string' && id !== '' ? id : lastTopicPolicySegment(physicalId);
}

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

export function writtenTopicArns(physicalId: string, bag: Record<string, unknown>): string[] {
  const named = splitTopicArns(physicalId);
  return named.every((arn) => isSnsTopicArn(arn))
    ? named
    : [...new Set([...named.filter((arn) => isSnsTopicArn(arn)), ...listedTopics(bag)])];
}

export function canonicalJson(value: unknown): string {
  const sortKeys = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortKeys);
    if (v !== null && typeof v === 'object') {
      // Null prototype: a `__proto__` key stays an own key and is compared.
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

export function arnPartition(arn: string): string | undefined {
  const m = /^arn:([a-z-]+):/.exec(arn);
  return m ? m[1] : undefined;
}

export function canonicalPolicy(text: string): string {
  try {
    return canonicalJson(JSON.parse(text) as unknown);
  } catch {
    return `raw:${text}`;
  }
}
