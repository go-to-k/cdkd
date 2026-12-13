/**
 * The shared refusal of an EMPTY (`{}`) nested struct that CloudFormation
 * refuses but a provider would deploy (go-to-k/cdkd#7868, go-to-k/cdkd#7880).
 * cfn-verdict: empty-struct-refusal (dated in scripts/cfn-verdicts.ts, #8006)
 *
 * A provider builds each request member by member, so a struct declared `{}`
 * carries none of the members it reads. Where it gates the struct on a member
 * being present, the declared `{}` vanishes from the request, and the API reads
 * the missing struct its own way: S3 removes the setting, ECS `UpdateService`
 * keeps the live one. CloudFormation forwards the struct, and the API refuses
 * it. Measured against CloudFormation (go-to-k/cdkd#7683 batch 7), both cases
 * exited 0 under cdkd.
 *
 * Each type keeps a verdict table over its schema's required-free object
 * structs (`s3-bucket/empty-structs.ts`, `ecs/empty-structs.ts`); this module
 * holds what the tables share.
 *
 * - `refuse`: CloudFormation refuses the template. cdkd refuses it before any
 *   AWS call, on create and on a template-path update. On a state replay
 *   (`replayingState`) or `drift --revert` (`desiredFromAwsReadback`) it warns
 *   and sends what a pre-fix binary sent, because a record that binary wrote
 *   must stay restorable (`.claude/rules/provider-replay-and-refusals.md`).
 *   That request is the one that produced the record's live state, so the
 *   record stays an accurate description of it.
 * - `forward`: the struct is sent as an empty struct, so the API gives it the
 *   same meaning it gives CloudFormation's request.
 * - `filled`: CloudFormation fills in a default for the omitted members, and
 *   the request carries it.
 * - `refusedByPreflight`: another pre-flight check already refuses it before
 *   any AWS call.
 * - `omitted`: the provider leaves the empty struct out of the request, and
 *   the live result was measured (or follows from the API) to be the one
 *   CloudFormation's request leaves.
 *
 * cfn-verdict: empty-struct-refusal (dated in scripts/cfn-verdicts.ts, #8006)
 */

import { NESTED_REQUIRED } from './nested-required.generated.js';

/** One struct's verdict. `evidence` cites the CloudFormation measurement. */
export type EmptyStructVerdict =
  | {
      readonly kind: 'refuse';
      /** Every member the schema gives the struct. */
      readonly members: readonly string[];
      /** The members the schema types as objects. */
      readonly objectMembers: readonly string[];
      readonly evidence: string;
      readonly cfnRefusal: string;
      /** What to write instead; defaults to declaring a member or removing the struct. */
      readonly remedy?: string;
    }
  | { readonly kind: 'forward'; readonly evidence: string }
  | { readonly kind: 'filled'; readonly evidence: string }
  /** Another pre-flight check refuses it before any AWS call; `evidence` names it. */
  | { readonly kind: 'refusedByPreflight'; readonly evidence: string }
  /** Left out of the request with CloudFormation's live result; `evidence` cites it. */
  | { readonly kind: 'omitted'; readonly evidence: string };

/** One type's verdict table and how its refusals read. */
export interface EmptyStructPolicy {
  readonly resourceType: string;
  /** Each struct's verdict, by its schema path (`[]` marks a list element). */
  readonly verdicts: ReadonlyMap<string, EmptyStructVerdict>;
  /**
   * What sending the template would do instead of CloudFormation's refusal,
   * completing "sending it would ...".
   */
  readonly consequence: string;
  /**
   * What the replay's request leaves live, completing "Sending what the state
   * record was deployed with, which ...".
   */
  readonly replayOutcome: string;
}

/** A refused struct's CloudFormation refusal, for the message. */
function refusedVerdict(
  policy: EmptyStructPolicy,
  struct: string
): Extract<EmptyStructVerdict, { kind: 'refuse' }> {
  const verdict = policy.verdicts.get(struct);
  if (verdict?.kind !== 'refuse') throw new Error(`${struct} has no refuse verdict`);
  return verdict;
}

/**
 * A plain object declaring none of `members` with a value: `{}`, but also a
 * struct holding only an unknown key (a typo in an `addPropertyOverride`) or
 * a `null` member. A builder reads only the schema's members, so each of
 * those reaches the API as the empty struct; CloudFormation refuses all of
 * them (the schema allows no other property). A member the schema types as an
 * object but given a non-object is refused on its own
 * ({@link emptyStructRefusal}).
 */
export function declaresNoMember(value: unknown, members: readonly string[]): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const struct = value as Record<string, unknown>;
  return members.every((member) => struct[member] == null);
}

/**
 * The first object member of `struct` that is a plain object but leaves one
 * of its schema-required members unset (absent or `null`), with that member.
 */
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

/**
 * A present value that is not a plain object (`[]`, `'x'`, `true`, `0`).
 * A builder indexes it to `undefined` on every member, so it reaches the API
 * as the empty struct, or is left out; CloudFormation refuses it by schema.
 *
 * cfn-verdict: empty-struct-refusal (dated in scripts/cfn-verdicts.ts, #8006)
 */
export function isNonObjectStruct(value: unknown): boolean {
  return value != null && (typeof value !== 'object' || Array.isArray(value));
}

const shapeOf = (value: unknown): string =>
  Array.isArray(value) ? 'an array' : `a ${typeof value}`;

/**
 * The template-path refusal of a struct whose verdict is `refuse`, when it
 * is not an object ({@link isNonObjectStruct}) or declares none of its
 * members ({@link declaresNoMember}); `undefined` otherwise.
 *
 * @param location the struct's path in the template, list indices filled in
 *   (`ReplicationConfiguration.Rules[0].SourceSelectionCriteria`).
 */
export function emptyStructRefusal(
  policy: EmptyStructPolicy,
  struct: string,
  value: unknown,
  location: string
): string | undefined {
  const verdict = refusedVerdict(policy, struct);
  const verdictMembers = verdict.objectMembers;
  // An object member given a non-object is indexed to `undefined` by the
  // builder even beside a valid sibling, so the API resets that member.
  const badMember = isNonObjectStruct(value)
    ? undefined
    : verdictMembers.find((member) =>
        isNonObjectStruct((value as Record<string, unknown> | null | undefined)?.[member])
      );
  // An object member missing one of ITS required members (`{}`,
  // `{Status: null}`) is skipped by the builder the same way. On the template
  // path `nested-required.ts` refuses an ABSENT key first, but it counts a
  // `null` value as present, and a replay never runs it.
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

/**
 * Refuse a struct whose verdict is `refuse` when it is not an object or
 * declares none of its members ({@link emptyStructRefusal}).
 *
 * - A member declared: returns `false` and the builder goes on as before.
 * - None, with no `onUnusable` (a template-path create, or `update()`'s
 *   no-write probe): throws a plain `Error`, which the provider wraps with
 *   the logical id before any AWS call.
 * - None, with `onUnusable` (a state replay or `drift --revert`): warns and
 *   returns `true`; the builder then sends what a pre-fix binary sent. A type
 *   whose readback writes `{}` for "unset" skips the call on `drift --revert`
 *   instead (`agentcore-runtime/empty-structs.ts`).
 */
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
