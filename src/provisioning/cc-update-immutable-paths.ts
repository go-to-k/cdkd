import { ReplacementRulesRegistry } from '../analyzer/replacement-rules.js';
import { SPEC_REPLACEMENT_PATHS } from '../analyzer/replacement-rules/spec-replacement-properties.generated.js';

/**
 * go-to-k/cdkd#8145: properties a service refuses to update although the
 * registry schema leaves them mutable, and whose CloudFormation change set is
 * an in-place `Modify` that then fails (so no replacement rule can hold them).
 * A row joins by measurement: the refusal text below was seen on a Cloud
 * Control update whose patch removed the member.
 *
 * - `AWS::Cognito::UserPool`: "Updates are not allowed for property -
 *   AliasAttributes" / "- UsernameAttributes" for a `remove` of the read
 *   model's `[]`, and CloudFormation's own handler refuses a changed or removed
 *   `UsernameAttributes` / `AliasAttributes` / `UsernameConfiguration` the same
 *   way (go-to-k/cdkd#5358; `createTimeOnlyChanges` in
 *   `providers/cognito/shared.ts` is the SDK provider's copy of this row).
 */
export const CC_UPDATE_REFUSED_PATHS: ReadonlyMap<
  string,
  ReadonlyArray<readonly string[]>
> = new Map<string, ReadonlyArray<readonly string[]>>([
  [
    'AWS::Cognito::UserPool',
    [['AliasAttributes'], ['UsernameAttributes'], ['UsernameConfiguration']],
  ],
]);

let registry: ReplacementRulesRegistry | undefined;

/**
 * Every property path of `resourceType` cdkd knows AWS fixes at creation
 * beyond the registry schema's `createOnlyProperties`: the measured
 * spec-replacement paths (go-to-k/cdkd#7070), the hand replacement rules'
 * unconditional `replacementProperties`, and {@link CC_UPDATE_REFUSED_PATHS}.
 * The Cloud Control update's undeclared-empty-member pass never removes a
 * member at, above or below one of them (go-to-k/cdkd#8145): removing it is
 * an update of an immutable property, which the service refuses, and
 * CloudFormation never sends it (the template never declared the member).
 */
export function immutablePathsBeyondSchema(resourceType: string): ReadonlyArray<readonly string[]> {
  registry ??= new ReplacementRulesRegistry();
  const handRule = registry.rules.get(resourceType)?.replacementProperties ?? new Set<string>();
  return [
    ...(SPEC_REPLACEMENT_PATHS.get(resourceType) ?? []),
    ...[...handRule].map((key) => [key]),
    ...(CC_UPDATE_REFUSED_PATHS.get(resourceType) ?? []),
  ];
}
