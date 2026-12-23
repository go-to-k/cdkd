/**
 * go-to-k/cdkd#8672: the removal guards defer to a measured COMPLETING row,
 * in its measured shape only, over the whole ledgers:
 *
 * - the read-back-omitted guard (#8171) never refuses a removal a completing
 *   `CC_TOP_LEVEL_REMOVALS` row covers, even with a proven omission; a
 *   shape-conditioned row (`onlyWhileValue`) outside its shape keeps the
 *   refusal (the rollback keep, with no desired side, reads the record's
 *   own sibling);
 * - the write-only guard (#8081) refuses a conditioned `refuse` row only
 *   while a listed sibling stays declared;
 * - `cdkd drift --revert`'s unset keys read a shaped `reset` row only in its
 *   shape.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  CC_WRITE_ONLY_REMOVALS,
  decideCcWriteOnlyRemoval,
  findCcWriteOnlyRemovalRefusals,
  snapshotWriteOnlyTopLevelKeys,
} from '../../../src/provisioning/cc-write-only-removals.js';
import {
  CC_TOP_LEVEL_REMOVALS,
  topLevelRequiredDecides,
} from '../../../src/provisioning/cc-top-level-removals.js';
import { decideCcReadbackOmittedRemoval } from '../../../src/provisioning/cc-readback-omitted-removals.js';
import { measuredShapeHolds } from '../../../src/provisioning/cc-measured-removal-shape.js';
import {
  withCognitoMfaOff,
  withCognitoRemovals,
} from '../../../src/provisioning/cc-cognito-removals.js';
import { unsetRevertVerdictOf } from '../../../src/cli/commands/drift/revert-unset-keys.js';
import { keepRecordedCcRemovals } from '../../../src/deployment/rollback-executor/replay-cc-removal-keep.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

const VALUE = 'cdkd-8672-not-a-default';

/** A record whose last Cloud Control read proved the read model omits `property`. */
function provenRecord(type: string, property: string): ResourceState {
  return {
    physicalId: 'p',
    resourceType: type,
    attributes: {},
    dependencies: [],
    provisionedBy: 'cc-api',
    properties: { [property]: VALUE },
    observedProperties: {},
    ccReadModelOmittedKeys: [property],
  } as ResourceState;
}

/** The plan finder's refusals for removing `property` with `desired` as the template. */
function refused(type: string, property: string, desired: Record<string, unknown>): boolean {
  const change: ResourceChange = {
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: type,
    desiredProperties: desired,
    propertyChanges: [
      { path: property, oldValue: VALUE, newValue: undefined, requiresReplacement: false },
    ],
  };
  return (
    findCcWriteOnlyRemovalRefusals({
      changes: new Map([['R', change]]),
      stateResources: { R: provenRecord(type, property) },
      routesToCloudControl: () => true,
    }).length > 0
  );
}

/** Every completing row the read-back-omitted guard can meet (not write-only, not required-decided, in schema). */
const completing = [...CC_TOP_LEVEL_REMOVALS].flatMap(([type, rows]) =>
  Object.entries(rows)
    .filter(
      ([property, row]) =>
        (row.verdict === 'reset' || row.verdict === 'kept-cfn-parity') &&
        !snapshotWriteOnlyTopLevelKeys(type).has(property) &&
        !topLevelRequiredDecides(type, property) &&
        (TOP_LEVEL_PROPERTIES.get(type)?.includes(property) ?? true)
    )
    .map(([property, row]) => ({ type, property, row }))
);
const shaped = completing.filter(({ row }) => row.onlyWhileValue !== undefined);

/** A desired bag inside the row's measured shape. */
function inShape(shape: NonNullable<(typeof shaped)[number]['row']['onlyWhileValue']>) {
  return shape.values.length > 0 ? { [shape.property]: shape.values[0] } : {};
}

describe('removal guards defer to a measured completing row (go-to-k/cdkd#8672)', () => {
  it('reads the populations (floors, so a dead filter fails)', () => {
    expect(completing.length).toBeGreaterThanOrEqual(500);
    expect(shaped.map(({ type, property }) => `${type}.${property}`).sort()).toEqual([
      'AWS::AppSync::DataSource.ServiceRoleArn',
      'AWS::Athena::DataCatalog.ConnectionType',
      'AWS::Athena::DataCatalog.Error',
      'AWS::Glue::UserDefinedFunction.ArtifactLocation',
    ]);
  });

  it('the read-back-omitted guard never refuses a proven omission a completing row covers', () => {
    const taken = completing
      .filter(({ type, property, row }) =>
        refused(type, property, row.onlyWhileValue ? inShape(row.onlyWhileValue) : {})
      )
      .map(({ type, property }) => `${type}.${property}`);
    expect(taken).toEqual([]);
  });

  it('keeps the refusal outside a shaped row\'s measured shape, and with no desired side to read', () => {
    for (const { type, property, row } of shaped) {
      const shape = row.onlyWhileValue!;
      const label = `${type}.${property}`;
      expect(refused(type, property, { [shape.property]: 'cdkd-8672-unmeasured' }), label).toBe(
        true
      );
      // An intrinsic may resolve to anything: unmeasured.
      expect(refused(type, property, { [shape.property]: { Ref: 'P' } }), label).toBe(true);
      if (shape.orUndeclared !== true) expect(refused(type, property, {}), label).toBe(true);
      // The rollback keep asks with no desired side: the record's own sibling decides.
      const outside = provenRecord(type, property);
      outside.properties = { ...outside.properties, [shape.property]: 'cdkd-8672-unmeasured' };
      expect(decideCcReadbackOmittedRemoval(type, property, outside).refused, label).toBe(true);
      const inside = provenRecord(type, property);
      inside.properties = { ...inside.properties, ...inShape(shape) };
      expect(decideCcReadbackOmittedRemoval(type, property, inside).refused, label).toBe(false);
      expect(
        decideCcReadbackOmittedRemoval(type, property, provenRecord(type, property), (key) =>
          key === shape.property ? inShape(shape)[key] : undefined
        ).refused,
        label
      ).toBe(false);
    }
  });

  it('the write-only guard lifts a conditioned refusal only when the update removes every listed sibling', () => {
    let conditioned = 0;
    for (const [type, rows] of CC_WRITE_ONLY_REMOVALS) {
      for (const [property, row] of Object.entries(rows)) {
        if (row.verdict !== 'refuse') continue;
        const label = `${type}.${property}`;
        // A caller that cannot tell (the rollback keep passes no predicate) keeps it.
        expect(decideCcWriteOnlyRemoval(type, property).refused, label).toBe(true);
        const siblings = row.completesRemovedWith;
        if (siblings === undefined) {
          expect(
            decideCcWriteOnlyRemoval(type, property, undefined, () => false, () => true).refused,
            label
          ).toBe(true);
          continue;
        }
        conditioned++;
        for (const sibling of siblings) {
          expect(
            decideCcWriteOnlyRemoval(
              type,
              property,
              undefined,
              () => false,
              (key) => key !== sibling
            ).refused,
            `${label} keeping ${sibling}`
          ).toBe(true);
        }
        expect(
          decideCcWriteOnlyRemoval(type, property, undefined, () => false, () => true),
          label
        ).toEqual({ refused: false, why: 'completes-without-sibling' });
      }
    }
    expect(conditioned).toBe(5);
  });

  it('refuses the Cognito EnabledMfas removal unless MfaConfiguration is removed with it (the measured shape)', () => {
    const type = 'AWS::Cognito::UserPool';
    const change = (desired: Record<string, unknown>): ResourceChange => ({
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: type,
      desiredProperties: desired,
      propertyChanges: [
        {
          path: 'EnabledMfas',
          oldValue: ['SOFTWARE_TOKEN_MFA'],
          newValue: undefined,
          requiresReplacement: false,
        },
      ],
    });
    const record = {
      physicalId: 'p',
      resourceType: type,
      attributes: {},
      dependencies: [],
      provisionedBy: 'cc-api',
      properties: { EnabledMfas: ['SOFTWARE_TOKEN_MFA'], MfaConfiguration: 'OPTIONAL' },
    } as ResourceState;
    const find = (desired: Record<string, unknown>) =>
      findCcWriteOnlyRemovalRefusals({
        changes: new Map([['R', change(desired)]]),
        stateResources: { R: record },
        routesToCloudControl: () => true,
      }).map((row) => row.property);
    expect(find({ MfaConfiguration: 'OPTIONAL' })).toEqual(['EnabledMfas']);
    expect(find({ MfaConfiguration: 'OFF' })).toEqual(['EnabledMfas']);
    expect(find({})).toEqual([]);
    // A record that never held MfaConfiguration: nothing removed with it, unmeasured.
    record.properties = { EnabledMfas: ['SOFTWARE_TOKEN_MFA'] };
    expect(find({})).toEqual(['EnabledMfas']);
  });

  it('a rollback that removes the MFA pair keeps neither; one keeping MfaConfiguration out keeps the factor', () => {
    const type = 'AWS::Cognito::UserPool';
    const rec = (properties: Record<string, unknown>) =>
      ({
        physicalId: 'p',
        resourceType: type,
        attributes: {},
        dependencies: [],
        provisionedBy: 'cc-api',
        properties,
      }) as ResourceState;
    const keep = (current: Record<string, unknown>, restored: Record<string, unknown> = {}) =>
      keepRecordedCcRemovals({
        logicalId: 'Pool',
        resourceType: type,
        restored: rec(restored),
        current: rec(current),
        viaCloudControl: true,
        warn: () => undefined,
      }).properties ?? {};
    const factor = { EnabledMfas: ['SOFTWARE_TOKEN_MFA'] };
    // The forward deploy added both: the revert removes both, which turns MFA off.
    expect(keep({ MfaConfiguration: 'OPTIONAL', ...factor })).toEqual({});
    // Only the factor was recorded: unmeasured, the factor is kept as before.
    expect(keep(factor)).toEqual(factor);
    // The restored record keeps MFA on: the factor goes back with it.
    const on = { MfaConfiguration: 'OPTIONAL' };
    expect(keep({ ...on, ...factor }, on)).toEqual({ ...on, ...factor });
  });

  it("drift --revert's unset keys never read a shaped (never-held) row as a reset", () => {
    for (const { type, property, row } of shaped) {
      // Only reset rows carry a shape; other readers ignore it.
      expect(row.verdict, `${type}.${property}`).toBe('reset');
      for (const properties of [inShape(row.onlyWhileValue!), { [row.onlyWhileValue!.property]: 'x' }]) {
        expect(
          unsetRevertVerdictOf('cc-api', type, property, undefined, properties),
          `${type}.${property}`
        ).toBeUndefined();
      }
    }
    // Every shaped row in the whole ledger, not only the guard-reachable ones.
    for (const [type, rows] of CC_TOP_LEVEL_REMOVALS) {
      for (const [property, row] of Object.entries(rows)) {
        if (row.onlyWhileValue !== undefined) expect(row.verdict, `${type}.${property}`).toBe('reset');
      }
    }
  });

  it('measuredShapeHolds: unconditioned rows always, shaped rows by value', () => {
    expect(measuredShapeHolds({}, undefined)).toBe(true);
    const shape = { onlyWhileValue: { property: 'Type', values: ['HTTP'] } };
    expect(measuredShapeHolds(shape, undefined)).toBe(false);
    expect(measuredShapeHolds(shape, () => 'HTTP')).toBe(true);
    expect(measuredShapeHolds(shape, () => 'AWS_LAMBDA')).toBe(false);
    expect(measuredShapeHolds(shape, () => undefined)).toBe(false);
    const undeclared = { onlyWhileValue: { property: 'G', values: [], orUndeclared: true as const } };
    expect(measuredShapeHolds(undeclared, () => undefined)).toBe(true);
    expect(measuredShapeHolds(undeclared, () => null)).toBe(true);
    expect(measuredShapeHolds(undeclared, () => 'IAM_ONLY')).toBe(false);
  });

  it('sends the removed MFA pair as OFF with no factor, the measured shape only', async () => {
    const previous = { MfaConfiguration: 'OPTIONAL', EnabledMfas: ['SOFTWARE_TOKEN_MFA'] };
    const removal = { op: 'remove', path: '/MfaConfiguration' } as const;
    const off = [
      { op: 'add', path: '/MfaConfiguration', value: 'OFF' },
      { op: 'add', path: '/EnabledMfas', value: [] },
    ];
    const tags = { op: 'add', path: '/UserPoolTags', value: { k: 'v' } } as const;
    expect(withCognitoMfaOff([tags, removal], previous, {}, 'p')).toEqual([tags, ...off]);
    // Through the update's Cognito step (no read needed for this shape).
    expect(
      await withCognitoRemovals([removal], previous, {}, 'p', () => Promise.resolve(undefined))
    ).toEqual(off);
    // Outside the measured shape the patch is left as the generator wrote it.
    for (const [prev, desired] of [
      [previous, { EnabledMfas: ['SOFTWARE_TOKEN_MFA'] }],
      [previous, { MfaConfiguration: 'ON' }],
      // MFA on with no factor recorded (SMS by default): both engines keep MFA, go-to-k/cdkd#8681.
      [{ MfaConfiguration: 'OPTIONAL' }, {}],
    ] as const) {
      expect(withCognitoMfaOff([removal], prev, desired, 'p')).toEqual([removal]);
    }
    expect(withCognitoMfaOff([tags], previous, {}, 'p')).toEqual([tags]);
  });
});
