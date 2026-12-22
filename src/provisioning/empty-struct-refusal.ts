/**
 * cfn-verdict: empty-struct-refusal (dated in scripts/cfn-verdicts.ts, #8006)
 * cfn-verdict: empty-struct-refusal (dated in scripts/cfn-verdicts.ts, #8006)
 */

import { NESTED_REQUIRED } from './nested-required.generated.js';

export type EmptyStructVerdict =
  | {
      readonly kind: 'refuse';
      readonly members: readonly string[];
      readonly objectMembers: readonly string[];
      readonly evidence: string;
      readonly cfnRefusal: string;
      readonly remedy?: string;
    }
  | { readonly kind: 'forward'; readonly evidence: string }
  | { readonly kind: 'filled'; readonly evidence: string }
  | { readonly kind: 'refusedByPreflight'; readonly evidence: string }
  | { readonly kind: 'omitted'; readonly evidence: string };

export interface EmptyStructPolicy {
  readonly resourceType: string;
  readonly verdicts: ReadonlyMap<string, EmptyStructVerdict>;
  readonly consequence: string;
  readonly replayOutcome: string;
}

function refusedVerdict(
  policy: EmptyStructPolicy,
  struct: string
): Extract<EmptyStructVerdict, { kind: 'refuse' }> {
  const verdict = policy.verdicts.get(struct);
  if (verdict?.kind !== 'refuse') throw new Error(`${struct} has no refuse verdict`);
  return verdict;
}

/** Unknown keys or null members also count as empty: the builder reads only schema members. */
export function declaresNoMember(value: unknown, members: readonly string[]): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const struct = value as Record<string, unknown>;
  return members.every((member) => struct[member] == null);
}

function missingRequiredMember(
  policy: EmptyStructPolicy,
  struct: string,
  value: Record<string, unknown> | null | undefined
): { member: string; required: string } | undefined {
  const required = NESTED_REQUIRED.get(policy.resourceType);
  for (const member of refusedVerdict(policy, struct).objectMembers) {
    const declared = value?.[member];
    if (declared == null || isNonObjectStruct(declared)) continue;
    const needs = required?.get(`${struct.replaceAll('[]', '')}.${member}`) ?? [];
    const unset = needs.find((name) => (declared as Record<string, unknown>)[name] == null);
    if (unset !== undefined) return { member, required: unset };
  }
  return undefined;
}

/** cfn-verdict: empty-struct-refusal (dated in scripts/cfn-verdicts.ts, #8006) */
export function isNonObjectStruct(value: unknown): boolean {
  return value != null && (typeof value !== 'object' || Array.isArray(value));
}

const shapeOf = (value: unknown): string =>
  Array.isArray(value) ? 'an array' : `a ${typeof value}`;

export function emptyStructRefusal(
  policy: EmptyStructPolicy,
  struct: string,
  value: unknown,
  location: string
): string | undefined {
  const verdict = refusedVerdict(policy, struct);
  const verdictMembers = verdict.objectMembers;
  const badMember = isNonObjectStruct(value)
    ? undefined
    : verdictMembers.find((member) =>
        isNonObjectStruct((value as Record<string, unknown> | null | undefined)?.[member])
      );
  // nested-required.ts counts a null member as present and never runs on a replay, so check here.
  const unusable = isNonObjectStruct(value)
    ? undefined
    : missingRequiredMember(policy, struct, value as Record<string, unknown> | null | undefined);
  const [where, problem] = isNonObjectStruct(value)
    ? [location, `is not an object (got ${shapeOf(value)})`]
    : unusable !== undefined
      ? [`${location}.${unusable.member}`, `has no ${unusable.required}`]
      : badMember !== undefined
        ? [
            `${location}.${badMember}`,
            `is not an object (got ${shapeOf((value as Record<string, unknown>)[badMember])})`,
          ]
        : declaresNoMember(value, verdict.members)
          ? [location, `is empty: it declares none of ${verdict.members.join(', ')}`]
          : [location, undefined];
  if (problem === undefined) return undefined;
  // cfn-verdict: empty-struct-refusal (dated in scripts/cfn-verdicts.ts, #8006)
  return (
    `${where} ${problem}. ` +
    `CloudFormation refuses this template (${verdict.cfnRefusal}), and sending it would ` +
    `${policy.consequence}; ${verdict.remedy ?? 'declare a member of the struct, or remove the struct'}`
  );
}

export function refuseEmptyStruct(
  policy: EmptyStructPolicy,
  struct: string,
  value: unknown,
  location: string,
  onUnusable?: (message: string) => void
): boolean {
  const refusal = emptyStructRefusal(policy, struct, value, location);
  if (refusal === undefined) return false;
  if (!onUnusable) throw new Error(refusal);
  // cfn-verdict: empty-struct-refusal (dated in scripts/cfn-verdicts.ts, #8006)
  onUnusable(
    `${location} is empty or not an object, which CloudFormation refuses in a template. ` +
      `Sending what the state record was deployed with, which ${policy.replayOutcome}`
  );
  return true;
}
