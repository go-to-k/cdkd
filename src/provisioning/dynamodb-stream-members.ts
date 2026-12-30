import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { configStringRefusal, requireConfigObject } from './config-shape.js';
import { policyDocumentMatchesDeclared } from './settle-after-own-write.js';
import { noteTagSend, planningTagsOf, tagHolderAt } from './tag-sends.js';

export const STREAM_SPECIFICATION_KEY = 'StreamSpecification';
export const STREAM_POLICY_KEY = 'ResourcePolicy';
export const STREAM_TAGS_KEY = 'Tags';

const POLICY_PATH = `${STREAM_SPECIFICATION_KEY}.${STREAM_POLICY_KEY}`;
const TAGS_PATH = `${STREAM_SPECIFICATION_KEY}.${STREAM_TAGS_KEY}`;

export type StreamPolicyRead =
  | { kind: 'absent' }
  | { kind: 'usable'; document: string }
  | { kind: 'unusable'; reason: string };

export type StreamTagsRead =
  | { kind: 'absent' }
  | { kind: 'usable'; tags: Map<string, string> }
  | { kind: 'unusable'; reason: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function refusalOf(guard: () => unknown): string | undefined {
  try {
    guard();
    return undefined;
  } catch (error) {
    return describeAwsFailure(error).detail;
  }
}

function blockMembers(block: unknown): Record<string, unknown> {
  return isPlainObject(block) ? block : {};
}

export function readStreamPolicy(block: unknown): StreamPolicyRead {
  const value = blockMembers(block)[STREAM_POLICY_KEY];
  if (value === undefined || value === null) return { kind: 'absent' };
  const containerRefusal = refusalOf(() => requireConfigObject(value, POLICY_PATH));
  if (containerRefusal !== undefined) return { kind: 'unusable', reason: containerRefusal };
  const documentPath = `${POLICY_PATH}.PolicyDocument`;
  const document = (value as Record<string, unknown>)['PolicyDocument'];
  if (typeof document === 'string') {
    return document.trim() === ''
      ? { kind: 'unusable', reason: `${documentPath} must not be a blank string` }
      : { kind: 'usable', document };
  }
  if (document === undefined || document === null) {
    return {
      kind: 'unusable',
      reason: `${documentPath} is required when ${POLICY_PATH} is declared`,
    };
  }
  const documentRefusal = refusalOf(() => requireConfigObject(document, documentPath));
  if (documentRefusal !== undefined) return { kind: 'unusable', reason: documentRefusal };
  return { kind: 'usable', document: JSON.stringify(document) };
}

export function readStreamTags(block: unknown): StreamTagsRead {
  const value = blockMembers(block)[STREAM_TAGS_KEY];
  if (value === undefined || value === null) return { kind: 'absent' };
  if (!Array.isArray(value)) {
    return { kind: 'unusable', reason: `${TAGS_PATH} must be an array of {Key, Value} entries` };
  }
  const tags = new Map<string, string>();
  for (const [position, entry] of (value as unknown[]).entries()) {
    const entryPath = `${TAGS_PATH}[${position}]`;
    const refusal =
      refusalOf(() => requireConfigObject(entry, entryPath)) ??
      // The non-blank 'required' fallback makes a blank Key refused; the '' fallback for Value is
      // deliberate, since a blank tag value is legal.
      configStringRefusal(entry, 'Key', 'required', entryPath) ??
      configStringRefusal(entry, 'Value', '', entryPath);
    if (refusal !== undefined) return { kind: 'unusable', reason: refusal };
    const { Key: key, Value: tagValue } = entry as Record<string, unknown>;
    if (typeof key !== 'string') {
      return { kind: 'unusable', reason: `${entryPath}.Key is required` };
    }
    // An absent Value is the empty tag value: the empty string is what the tagging API records for
    // it.
    tags.set(key, typeof tagValue === 'string' ? tagValue : '');
  }
  return { kind: 'usable', tags };
}

export function streamMemberRefusals(block: unknown): string[] {
  const refusals: string[] = [];
  const policy = readStreamPolicy(block);
  if (policy.kind === 'unusable') refusals.push(policy.reason);
  const tags = readStreamTags(block);
  if (tags.kind === 'unusable') refusals.push(tags.reason);
  return refusals;
}

export type StreamMemberOp =
  | { kind: 'deletePolicy' }
  | { kind: 'untag'; keys: string[] }
  | { kind: 'tag'; tags: Array<{ Key: string; Value: string }> }
  | { kind: 'putPolicy'; document: string };

/**
 * Order matters: delete the policy before tag calls and put it after, since policies can condition
 * on aws:ResourceTag.
 */
export function planStreamMemberOps(
  desiredBlock: unknown,
  previousBlock: unknown,
  options: { freshStream: boolean; contentsUnknown?: boolean },
  onUnusable: (reason: string) => void
): StreamMemberOp[] {
  let desiredPolicy = readStreamPolicy(desiredBlock);
  let desiredTags = readStreamTags(desiredBlock);
  if (desiredPolicy.kind === 'unusable') onUnusable(desiredPolicy.reason);
  if (desiredTags.kind === 'unusable') onUnusable(desiredTags.reason);

  let previousPolicy = readStreamPolicy(previousBlock);
  let previousTags = readStreamTags(previousBlock);
  if (options.freshStream) {
    if (desiredPolicy.kind === 'unusable' && previousPolicy.kind === 'usable') {
      desiredPolicy = previousPolicy;
    }
    if (desiredTags.kind === 'unusable' && previousTags.kind === 'usable') {
      desiredTags = previousTags;
    }
    previousPolicy = { kind: 'absent' };
    previousTags = { kind: 'absent' };
  } else if (options.contentsUnknown === true) {
    previousPolicy = { kind: 'unusable', reason: '' };
    previousTags = { kind: 'absent' };
  }

  const tagOps: StreamMemberOp[] = [];
  if (desiredTags.kind !== 'unusable') {
    const desired = desiredTags.kind === 'usable' ? desiredTags.tags : new Map<string, string>();
    const previous = previousTags.kind === 'usable' ? previousTags.tags : new Map<string, string>();
    const keysToRemove = [...previous.keys()].filter((key) => !desired.has(key));
    if (keysToRemove.length > 0) tagOps.push({ kind: 'untag', keys: keysToRemove });
    const tagsToSet = [...desired]
      .filter(([key, value]) => previous.get(key) !== value)
      .map(([Key, Value]) => ({ Key, Value }));
    if (tagsToSet.length > 0) tagOps.push({ kind: 'tag', tags: tagsToSet });
    const set = new Map(tagsToSet.map(({ Key, Value }) => [Key, Value]));
    planningTagsOf([tagHolderAt(STREAM_SPECIFICATION_KEY)], () =>
      noteTagSend({
        declared: desired,
        set,
        removed: new Set(keysToRemove),
        isFresh: options.freshStream,
      })
    );
  }

  const policyPut =
    desiredPolicy.kind === 'usable' &&
    !(
      previousPolicy.kind === 'usable' &&
      samePolicyDocument(previousPolicy.document, desiredPolicy.document)
    );
  const policyDelete =
    previousPolicy.kind !== 'absent' &&
    (desiredPolicy.kind === 'absent' || (policyPut && tagOps.length > 0));

  const ops: StreamMemberOp[] = [];
  if (policyDelete) ops.push({ kind: 'deletePolicy' });
  ops.push(...tagOps);
  if (policyPut && desiredPolicy.kind === 'usable') {
    ops.push({ kind: 'putPolicy', document: desiredPolicy.document });
  }
  return ops;
}

function samePolicyDocument(left: string, right: string): boolean {
  if (left === right) return true;
  try {
    return canonicalJson(JSON.parse(left)) === canonicalJson(JSON.parse(right));
  } catch {
    return false;
  }
}

export function streamDeclaresPolicy(desiredBlock: unknown): boolean {
  return readStreamPolicy(desiredBlock).kind === 'usable';
}

export function streamDeclaresTags(desiredBlock: unknown): boolean {
  return readStreamTags(desiredBlock).kind === 'usable';
}

export function reverseMapStreamPolicy(
  livePolicy: string | undefined,
  desiredBlock: unknown
): Record<string, unknown> | undefined {
  if (livePolicy === undefined || livePolicy === '') return undefined;
  const declared = blockMembers(blockMembers(desiredBlock)[STREAM_POLICY_KEY])['PolicyDocument'];
  let parsed: unknown;
  try {
    parsed = JSON.parse(livePolicy);
  } catch {
    return { PolicyDocument: livePolicy };
  }
  if (typeof declared !== 'string') return { PolicyDocument: parsed };
  return {
    PolicyDocument: policyDocumentMatchesDeclared(livePolicy, declared) ? declared : livePolicy,
  };
}

/** GetResourcePolicy is eventually consistent and can return the previous policy right after a put. */
export function streamPolicyMatchesDeclared(
  livePolicy: string | undefined,
  desiredBlock: unknown
): boolean {
  const declared = readStreamPolicy(desiredBlock);
  if (declared.kind !== 'usable' || livePolicy === undefined) return false;
  return policyDocumentMatchesDeclared(livePolicy, declared.document);
}

export function declaredStreamPolicyMember(
  desiredBlock: unknown
): Record<string, unknown> | undefined {
  const declared = readStreamPolicy(desiredBlock);
  return declared.kind === 'usable'
    ? reverseMapStreamPolicy(declared.document, desiredBlock)
    : undefined;
}

export function declaredStreamTagsMember(
  desiredBlock: unknown
): Array<{ Key: string; Value: string }> | undefined {
  const declared = readStreamTags(desiredBlock);
  return declared.kind === 'usable'
    ? [...declared.tags].map(([Key, Value]) => ({ Key, Value }))
    : undefined;
}

export function streamTagsMatchDeclared(
  liveTags: ReadonlyArray<{ Key: string; Value: string }>,
  desiredBlock: unknown
): boolean {
  const declared = readStreamTags(desiredBlock);
  if (declared.kind !== 'usable' || liveTags.length !== declared.tags.size) return false;
  return liveTags.every((tag) => declared.tags.get(tag.Key) === tag.Value);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
