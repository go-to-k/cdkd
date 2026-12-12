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
 * (provisioned through Cloud Control) holds the property, and
 * `ResourceState.ccReadModelOmittedKeys` names it: a create or update of
 * cdkd's SENT the key and the Cloud Control model read right after lacked it
 * (written only by that capture). Refused. A key no such proof names, but the
 * record's `observedProperties` lacks, is only WARNED about: that bag may come
 * from a read after an update that never sent the key, or one that followed no
 * write of cdkd's (a refresh, a drift accept, an import), where AWS may simply
 * hold no value, a removal CloudFormation accepts as a no-op. Neither refused
 * nor warned:
 *
 * - a record not provisioned through Cloud Control (`provisionedBy` other than
 *   `cc-api`), or one with no observed bag or proof;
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

/** The record fields the provenance reads. */
export type ReadbackRecord = Pick<
  ResourceState,
  'provisionedBy' | 'properties' | 'observedProperties' | 'ccReadModelOmittedKeys'
>;

/**
 * Whether the record says the type's read model omits `property`, and how
 * firmly. The record must be provisioned through Cloud Control and hold a
 * non-empty, non-default value there. Then:
 *
 * - `'proven'`: `ccReadModelOmittedKeys` names it: a create or update of
 *   cdkd's SENT the key, and the Cloud Control model read right after lacked it;
 * - `'unproven'`: no proof names it, but the record's `observedProperties`
 *   lacks it. That bag may come from a read after an update that never sent
 *   the key, or one that followed no write of cdkd's (the state
 *   refresh-observed command, a drift accept, an import), where AWS may simply
 *   hold no value;
 * - `false`: the observed bag holds the key, or the record has none.
 */
export function readModelOmits(
  resourceType: string,
  property: string,
  record: ReadbackRecord
): 'proven' | 'unproven' | false {
  if (record.provisionedBy !== 'cc-api') return false;
  const recorded = record.properties?.[property];
  if (nothingRecorded(recorded)) return false;
  if (equalsSchemaDefault(resourceType, property, recorded)) return false;
  if (
    Array.isArray(record.ccReadModelOmittedKeys) &&
    record.ccReadModelOmittedKeys.includes(property)
  ) {
    return 'proven';
  }
  const observed = record.observedProperties;
  if (observed === null || typeof observed !== 'object' || Array.isArray(observed)) return false;
  return Object.hasOwn(observed, property) ? false : 'unproven';
}

/**
 * Whether a removal of `property` of `resourceType` is refused (a `'proven'`
 * omission) or warned about (an `'unproven'` one). The words come from
 * {@link ccReadbackOmittedRemovalText}, the one reader of the measured rows.
 */
export function decideCcReadbackOmittedRemoval(
  resourceType: string,
  property: string,
  record: ReadbackRecord
): { refused: boolean; warned: boolean } {
  const neither = { refused: false, warned: false };
  const writeOnly = (WRITE_ONLY_PATHS_SNAPSHOT.get(resourceType) ?? []).some(
    (path) => path[0] === property
  );
  if (writeOnly) return neither;
  if (CC_TOP_LEVEL_REMOVALS.get(resourceType)?.[property] !== undefined) return neither;
  if (topLevelRequiredDecides(resourceType, property)) return neither;
  const omits = readModelOmits(resourceType, property, record);
  return { refused: omits === 'proven', warned: omits === 'unproven' };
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
      `cdkd sent ${name} and Cloud Control's model of this resource, read right after, lacked ` +
      `it, so a removal reaches nothing the handler can act on: AWS would keep the value ` +
      `while the record drops it, where CloudFormation hands the handler the previous value`,
    nextStep:
      `keep ${name} declared with the value AWS should hold, or replace the resource ` +
      `(${replace}) to create it without ${name}`,
  };
}

/**
 * The warning for an `'unproven'` omission: the removal deploys, but AWS may
 * keep the value. Names the property, never its value.
 */
export function ccReadbackOmittedRemovalWarning(
  logicalId: string,
  resourceType: string,
  property: string
): string {
  const name = displayIdent(property);
  return (
    `${displayIdent(logicalId)} (${displayIdent(resourceType)}): ${name} is removed from the ` +
    `template, but this resource's recorded AWS read-back lacks ${name}, so Cloud Control's ` +
    `read model may never return it and AWS may keep the value after this deploy ` +
    `(go-to-k/cdkd#8171). Check ${name} in AWS afterwards; if it stayed, replace the resource ` +
    `(--replace-resource ${displayIdent(logicalId)}, with --force-stateful-recreation where ` +
    `cdkd refuses that as stateful) to create it without ${name}.`
  );
}
