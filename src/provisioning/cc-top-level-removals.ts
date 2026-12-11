/**
 * What AWS does when a template REMOVES a top-level property of a Cloud
 * Control-routed resource, per (type, property), as measured against live AWS
 * and CloudFormation (go-to-k/cdkd#8037).
 *
 * cdkd sends such a removal as a plain Cloud Control `remove` patch. Cloud
 * Control applies it to the type's READ model, and the handler decides what
 * that means: it may reset the property, keep the old value, or (where the
 * read model still holds a sibling) send an update the API reads as "leave
 * unchanged". cdkd records the removal as applied whichever happens, so a
 * kept value is invisible: `cdkd drift` and `cdkd diff` compare against the
 * record, which no longer names the property. #8037 was one such row: an
 * `AWS::VpcLattice::ServiceNetworkVpcAssociation`'s `SecurityGroupIds`
 * removed from the template stayed attached in AWS after a deploy that
 * exited 0.
 *
 * Each measured row carries one verdict:
 *
 * - `reset`: AWS cleared or defaulted the property; the plain `remove` is right.
 * - `kept-cfn-parity`: AWS keeps the old value, and CloudFormation keeps it too.
 * - `refuse-cfn-fails`: AWS cannot apply the removal and CloudFormation fails
 *   the update. cdkd refuses it before any AWS call of the deploy
 *   ({@link findCcTopLevelRemovalRefusals}), naming the cause and the next
 *   step, rather than reporting a removal AWS did not apply.
 *
 * Every other (type, property) of the Cloud Control population is
 * UNMEASURED. `tests/unit/provisioning/cc-top-level-removals-population.test.ts`
 * derives that population from the committed registry snapshots and requires
 * each UNMEASURED row to be named in
 * `scripts/cc-top-level-removal-unmeasured-baseline.txt`, so a measurement
 * drops its name and a type cannot join the population unnamed.
 *
 * cfn-verdict: cc-top-level-removal-refusals (dated in scripts/cfn-verdicts.ts, #8006)
 *
 * The refusal is plan-time only, so it never fires on a rollback replay, whose
 * diff runs backward (`.claude/rules/provider-replay-and-refusals.md`): a
 * revert toward a record lacking a `refuse-cfn-fails` property keeps the
 * value AWS holds and records it instead (go-to-k/cdkd#8039,
 * `deployment/rollback-executor/replay-cc-removal-keep.ts`).
 * `cdkd drift --revert` never removes a top-level key: its desired side is
 * the AWS readback overlaid with the record.
 */
import type { ResourceChange, ResourceState } from '../types/state.js';
import { isCertainReplacement } from '../analyzer/replacement-certainty.js';
import { displayIdent, displayStackName, safeMsg } from '../utils/display-safe.js';

/** What AWS and CloudFormation do with a removed top-level property. */
export type CcRemovalVerdict = 'reset' | 'kept-cfn-parity' | 'refuse-cfn-fails';

/** One measured (type, property) row. */
export interface CcRemovalMeasurement {
  readonly verdict: CcRemovalVerdict;
  /** UTC day (`YYYY-MM-DD`) of the live A/B this row rests on. */
  readonly measuredOn: string;
  /** The issue or PR carrying the measurement. */
  readonly evidence: string;
  /** For `refuse-cfn-fails`: why the removal cannot be applied, for the refusal. */
  readonly cause?: string;
  /** For `refuse-cfn-fails`: what the user can do instead, for the refusal. */
  readonly nextStep?: string;
}

/**
 * The measured rows, by resource type then top-level property. Add a row with
 * its evidence when a removal is measured; a `refuse-cfn-fails` row needs a
 * `cause` and a `nextStep`.
 */
export const CC_TOP_LEVEL_REMOVALS: ReadonlyMap<
  string,
  Readonly<Record<string, CcRemovalMeasurement>>
> = new Map([
  [
    'AWS::VpcLattice::ServiceNetworkVpcAssociation',
    {
      // cfn-verdict: cc-top-level-removal-refusals (CloudFormation A/B in #8037)
      // Measured on a template declaring neither SecurityGroupIds nor
      // PrivateDnsEnabled. With PrivateDnsEnabled still declared, what
      // CloudFormation does is unmeasured; cdkd refuses that shape too, since
      // AWS keeps the groups either way and the record would say they are
      // gone. A desired `SecurityGroupIds: []` is unmeasured and not refused.
      SecurityGroupIds: {
        verdict: 'refuse-cfn-fails',
        measuredOn: '2026-12-11',
        evidence: '#8037',
        cause:
          'the VPC Lattice API cannot remove every security group from a VPC association, so Cloud ' +
          'Control would keep them and report success; CloudFormation fails this update when ' +
          'PrivateDnsEnabled is not declared either ("At least one of the following fields are ' +
          'required: SecurityGroupIds, PrivateDnsEnabled")',
        nextStep:
          'keep at least one security group in SecurityGroupIds, or remove the association from ' +
          'the template and deploy, then add it back without SecurityGroupIds',
      },
    },
  ],
]);

/** One removal refused before any AWS call. */
export interface CcTopLevelRemovalRefusal {
  readonly logicalId: string;
  readonly resourceType: string;
  readonly property: string;
  readonly measurement: CcRemovalMeasurement;
}

/** A recorded value whose removal changes nothing: absent, null, or an empty array. */
function nothingRecorded(value: unknown): boolean {
  return value === undefined || value === null || (Array.isArray(value) && value.length === 0);
}

/**
 * The plan's in-place updates that remove a `refuse-cfn-fails` property.
 *
 * A row is judged from the diff's own property change (its resolved desired
 * side is `undefined`, so a condition-collapsed `AWS::NoValue` counts) and
 * the RECORD's value, which must hold something to remove. Not refused: a
 * resource this deploy CERTAINLY replaces (a property change requiring
 * replacement on the template's own word, which is how `--replace-resource`
 * marks its targets), a `--recreate-via-*` target, and a record of another
 * type. Every row's type has no SDK provider (the population test pins it to
 * tier 2), so its update always goes through Cloud Control, whatever
 * `provisionedBy` a record carries (`cdkd import` writes `sdk`). A
 * replacement CEILING (a promoted reader whose referent may keep its value)
 * is still refused: when the value does not move, the engine updates in
 * place and sends the removal. The cost, stated: when a ceiling's referent
 * does move, the resource would have been replaced, which CloudFormation
 * allows; cdkd still stops that deploy, and the refusal's next step applies.
 */
export function findCcTopLevelRemovalRefusals(input: {
  changes: ReadonlyMap<string, ResourceChange>;
  stateResources: Record<string, ResourceState>;
  /** This stack's `--recreate-via-*` targets, which are re-created rather than updated. */
  recreateTargetIds?: ReadonlySet<string> | undefined;
  /** The measured rows; tests pass their own. */
  table?: ReadonlyMap<string, Readonly<Record<string, CcRemovalMeasurement>>>;
}): CcTopLevelRemovalRefusal[] {
  const table = input.table ?? CC_TOP_LEVEL_REMOVALS;
  const refused: CcTopLevelRemovalRefusal[] = [];
  for (const [logicalId, change] of input.changes) {
    if (change.changeType !== 'UPDATE') continue;
    const measured = table.get(change.resourceType);
    if (measured === undefined) continue;
    if (!Object.hasOwn(input.stateResources, logicalId)) continue;
    const record = input.stateResources[logicalId];
    if (record === undefined || record.resourceType !== change.resourceType) continue;
    if (input.recreateTargetIds?.has(logicalId) === true) continue;
    const propertyChanges = change.propertyChanges ?? [];
    if (propertyChanges.some(isCertainReplacement)) continue;
    for (const pc of propertyChanges) {
      if (!Object.hasOwn(measured, pc.path)) continue;
      const measurement = measured[pc.path]!;
      if (measurement.verdict !== 'refuse-cfn-fails') continue;
      if (pc.newValue !== undefined) continue;
      if (nothingRecorded(record.properties?.[pc.path])) continue;
      refused.push({
        logicalId,
        resourceType: change.resourceType,
        property: pc.path,
        measurement,
      });
    }
  }
  return refused;
}

/** The error code of the deploy's refusal. */
export const CC_TOP_LEVEL_REMOVAL_REFUSED = 'CC_TOP_LEVEL_REMOVAL_REFUSED';

function rowText(refusal: CcTopLevelRemovalRefusal): string {
  return (
    `${displayIdent(refusal.logicalId)} (${displayIdent(refusal.resourceType)}): ` +
    `${displayIdent(refusal.property)} is removed from the template, but ` +
    `${refusal.measurement.cause ?? 'AWS cannot apply the removal'}. ` +
    `Instead: ${refusal.measurement.nextStep ?? 'keep the property in the template'}.`
  );
}

/** The deploy's refusal message. Names properties only, never their values. */
export function renderCcTopLevelRemovalRefusal(
  refusals: readonly CcTopLevelRemovalRefusal[],
  stackName: string
): string {
  return (
    safeMsg`Refusing to deploy ${displayStackName(stackName)}: ` +
    (refusals.length === 1
      ? 'a property removal cannot be applied'
      : `${refusals.length} property removals cannot be applied`) +
    `. No resource was changed.\n` +
    refusals.map((refusal) => `  - ${rowText(refusal)}`).join('\n')
  );
}

/** One `cdkd diff` `blocking` line per refused removal. */
export function ccTopLevelRemovalBlockingReason(refusal: CcTopLevelRemovalRefusal): string {
  return `${rowText(refusal)} cdkd deploy refuses this removal before any AWS call.`;
}
