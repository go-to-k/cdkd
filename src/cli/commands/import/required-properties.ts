/**
 * `cdkd import`'s top-level `required` pre-flight (go-to-k/cdkd#7580), the
 * deploy pre-flight's rule (`top-level-required.ts`, #7571) applied to the
 * definitions an import records.
 *
 * CloudFormation's IMPORT change set refuses the same template (measured,
 * us-east-1, 2026-12-02: an `AWS::IAM::InstanceProfile` without `Roles` FAILED
 * with `Required property [Roles] not found`; the same template with `Roles`
 * was created). Without this, the record was written without the property and
 * became the DESIRED side of a later rollback revert, where the provider read
 * the absence as a value: an instance profile's roles were detached.
 *
 * Two passes, so the common case refuses before anything happens:
 *
 * - {@link refuseImportMissingRequired} with NO conditions, before the
 *   dispatch reads AWS: a missing key and `{ Ref: AWS::NoValue }` refuse; an
 *   `Fn::If` is PRESENT there, since nothing has decided its condition yet.
 * - again with the conditions the import's property resolution EVALUATED
 *   (`importConditionVerdictsOf`), before the state write: an `Fn::If` whose
 *   selected branch is `AWS::NoValue` refuses too. Conditions that could not
 *   be evaluated leave every `Fn::If` PRESENT, as the deploy pre-flight does.
 *
 * Only the resources this run records are checked: an out-of-scope row of a
 * selective import is not written, so it is not this import's to refuse.
 */
import type { TemplateResource } from '../../../types/resource.js';
import { logicalIdShown } from '../../../provisioning/composite-id.js';
import { validateTopLevelRequiredProperties } from '../../../provisioning/provider-registry/validate.js';

/** Refuse, naming each resource, when one lacks a property its type requires. */
export function refuseImportMissingRequired(
  resources: Iterable<{ logicalId: string; resource: TemplateResource }>,
  conditions: Readonly<Record<string, boolean>> | undefined,
  outcome: string
): void {
  validateTopLevelRequiredProperties(
    [...resources].map(({ logicalId, resource }) => ({
      // Displayed only: a template id that is not a plain identifier is
      // described rather than printed (go-to-k/cdkd#4107).
      logicalId: logicalIdShown(logicalId),
      resourceType: resource.Type,
      properties: resource.Properties,
    })),
    conditions,
    outcome
  );
}
