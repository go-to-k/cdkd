/**
 * go-to-k/cdkd#8171: a template that REMOVES a top-level property Cloud
 * Control's read model never returns, though the registry schema does not
 * mark it write-only.
 *
 * Cloud Control applies a `remove` patch to the type's READ model. When that
 * model lacks the key, the patched model equals the read one, the handler
 * sees no change, and AWS keeps the value: the deploy exits 0 and the record
 * drops the property. #8081's ledger (`cc-write-only-removals.ts`) catches
 * this for the schema's `writeOnlyProperties` only. Measured on an
 * `AWS::ServiceCatalog::CloudFormationProvisionedProduct` (`Tags`, whose
 * handler sent `tags: null`) and an `AWS::IAM::VirtualMFADevice` (`Tags`),
 * whose read models never hold `Tags`.
 *
 * So the removal is decided by PROVENANCE, not by a list of types: the record
 * holds the property, and the record's last Cloud Control read-back
 * (`observedProperties`: the `GetResource` model's keys as read, values
 * redacted, captured after each create and update) lacks it. Not refused:
 *
 * - a record without that read-back, or one not provisioned through Cloud
 *   Control (`provisionedBy` other than `cc-api`): an SDK provider's read-back
 *   is not Cloud Control's model, and no read-back proves nothing;
 * - a recorded value equal to the property's schema `default`
 *   (`TOP_LEVEL_DEFAULTS`): a read model may leave a default out, and the
 *   removal then changes nothing under CloudFormation either;
 * - a schema write-only property (#8081's ledger decides it), a removal the
 *   top-level required pre-flight decides (go-to-k/cdkd#8100), and any
 *   (type, property) go-to-k/cdkd#8040's `CC_TOP_LEVEL_REMOVALS` measured
 *   live: its verdict decides.
 *
 * A measured row of {@link CC_READBACK_OMITTED_REMOVALS} gives the refusal
 * its own cause and next step; every other one takes the class's text.
 *
 * Plan-time only, like #8081's ledger: a rollback replay never passes the plan
 * checks (`.claude/rules/provider-replay-and-refusals.md`). The deploy and
 * `cdkd diff` reach it through `findCcWriteOnlyRemovalRefusals`.
 */
import { isDeepStrictEqual } from 'node:util';
import type { ResourceState } from '../types/state.js';
import { displayIdent } from '../utils/display-safe.js';
import { pasteableCommand } from '../utils/pasteable-command.js';
import { CC_TOP_LEVEL_REMOVALS, topLevelRequiredDecides } from './cc-top-level-removals.js';
import { TOP_LEVEL_DEFAULTS } from './top-level-required.generated.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from './write-only-snapshot.generated.js';

/** A measured removal of a property the read model omits. */
export interface CcReadbackOmittedMeasurement {
  /** What CloudFormation does with the same removal. */
  readonly cfn: 'removes' | 'fails';
  readonly measuredOn: string;
  readonly evidence: string;
  readonly cause: string;
  readonly nextStep: string;
}

/**
 * The measured rows, by resource type then top-level property: each a Cloud
 * Control A/B (us-east-1) against a CloudFormation deploy of the same two
 * templates (go-to-k/cdkd#8040 batch 3, re-measured in #8171).
 */
export const CC_READBACK_OMITTED_REMOVALS: ReadonlyMap<
  string,
  Readonly<Record<string, CcReadbackOmittedMeasurement>>
> = new Map<string, Readonly<Record<string, CcReadbackOmittedMeasurement>>>([
  [
    'AWS::ServiceCatalog::CloudFormationProvisionedProduct',
    {
      // CloudTrail: CloudFormation's UpdateProvisionedProduct carried `tags: []`
      // and the product's stack lost the tag; Cloud Control's carried
      // `tags: null` on `remove /Tags`, `add /Tags []` and `add /Tags [k2]`
      // alike, and the stack kept `k1`.
      Tags: {
        cfn: 'removes',
        measuredOn: '2026-12-12',
        evidence: '#8171',
        cause:
          'CloudFormation removes the tags (it updates the provisioned product with an empty ' +
          'tag list), while Cloud Control never reads Tags back and its handler sends no tags on ' +
          'an update, so AWS would keep them while the record drops them',
        nextStep:
          'keep Tags declared, or replace the provisioned product to create it without them',
      },
    },
  ],
  [
    'AWS::IAM::VirtualMFADevice',
    {
      // Cloud Control's model holds only Path, SerialNumber and
      // VirtualMfaDeviceName: `remove /Tags` succeeded and IAM kept the tag.
      // The CloudFormation arm ended UPDATE_FAILED on this removal (IAM 403
      // from its handler, as on every Tags change of the type); dating that
      // verdict in scripts/cfn-verdicts.ts is left to the ledger's owner.
      Tags: {
        cfn: 'fails',
        measuredOn: '2026-12-12',
        evidence: '#8171',
        cause:
          'CloudFormation fails every Tags change of a virtual MFA device (its handler gets an ' +
          'IAM 403), and Cloud Control never reads Tags back, so the removal would report ' +
          'success while IAM keeps the tags',
        nextStep: 'keep Tags declared, or replace the device to create it without them',
      },
    },
  ],
]);

/**
 * A recorded value a read model may leave out as empty, whose removal changes
 * nothing: absent, null, an empty string, array or object.
 */
function nothingRecorded(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  return typeof value === 'object' && Object.keys(value).length === 0;
}

/**
 * Whether `recorded` is the property's schema default. A scalar compares by
 * its text too, as a template may spell `false` as `"false"`.
 */
export function equalsSchemaDefault(
  resourceType: string,
  property: string,
  recorded: unknown
): boolean {
  const defaults = TOP_LEVEL_DEFAULTS.get(resourceType);
  if (defaults === undefined || !Object.hasOwn(defaults, property)) return false;
  const fallback = defaults[property];
  if (isDeepStrictEqual(recorded, fallback)) return true;
  const scalar = (value: unknown): boolean =>
    typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
  return scalar(recorded) && scalar(fallback) && String(recorded) === String(fallback);
}

/**
 * Whether the record proves the type's read model omits `property`: the record
 * was provisioned through Cloud Control, holds a non-default value there, and
 * its last Cloud Control read-back lacks the key.
 */
export function readModelOmits(
  resourceType: string,
  property: string,
  record: Pick<ResourceState, 'provisionedBy' | 'properties' | 'observedProperties'>
): boolean {
  if (record.provisionedBy !== 'cc-api') return false;
  const observed = record.observedProperties;
  if (observed === null || typeof observed !== 'object' || Array.isArray(observed)) return false;
  if (Object.hasOwn(observed, property)) return false;
  const recorded = record.properties?.[property];
  if (nothingRecorded(recorded)) return false;
  return !equalsSchemaDefault(resourceType, property, recorded);
}

/** Whether a removal of `property` of `resourceType` is refused, and the measured row if any. */
export function decideCcReadbackOmittedRemoval(
  resourceType: string,
  property: string,
  record: Pick<ResourceState, 'provisionedBy' | 'properties' | 'observedProperties'>,
  table: ReadonlyMap<
    string,
    Readonly<Record<string, CcReadbackOmittedMeasurement>>
  > = CC_READBACK_OMITTED_REMOVALS
): { refused: false } | { refused: true; measurement?: CcReadbackOmittedMeasurement } {
  const writeOnly = (WRITE_ONLY_PATHS_SNAPSHOT.get(resourceType) ?? []).some(
    (path) => path[0] === property
  );
  if (writeOnly) return { refused: false };
  if (CC_TOP_LEVEL_REMOVALS.get(resourceType)?.[property] !== undefined) return { refused: false };
  if (topLevelRequiredDecides(resourceType, property)) return { refused: false };
  if (!readModelOmits(resourceType, property, record)) return { refused: false };
  const measurement = table.get(resourceType)?.[property];
  return measurement === undefined ? { refused: true } : { refused: true, measurement };
}

/**
 * Why such a removal cannot be applied, and what to do instead: the measured
 * row's words, else the class's. Names properties only, never values.
 */
export function ccReadbackOmittedRemovalText(
  logicalId: string,
  resourceType: string,
  property: string
): { cause: string; nextStep: string } {
  const row = CC_READBACK_OMITTED_REMOVALS.get(resourceType)?.[property];
  const name = displayIdent(property);
  const replace =
    `--replace-resource ${displayIdent(logicalId)}, with --force-stateful-recreation ` +
    `where cdkd refuses that as stateful`;
  if (row !== undefined) {
    return { cause: row.cause, nextStep: `${row.nextStep} (${replace})` };
  }
  return {
    cause:
      `Cloud Control's last read-back of this resource lacks ${name}, so its read model never ` +
      `returns it and a removal reaches nothing the handler can act on: AWS would keep the ` +
      `value while the record drops it, where CloudFormation hands the handler the previous value`,
    nextStep:
      `keep ${name} declared with the value AWS should hold, or replace the resource ` +
      `(${replace}) to create it without ${name}; if the resource took ${name} after that ` +
      `read-back, run ${pasteableCommand('cdkd state refresh-observed', [{ hole: 'stack' }]).command} ` +
      `and deploy again`,
  };
}
