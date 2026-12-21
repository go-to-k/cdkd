import { describe, it, expect } from 'vite-plus/test';
import {
  isCertainReplacement,
  updateReplacesForCertain,
} from '../../../src/analyzer/replacement-certainty.js';
import { isReplacementCeiling } from '../../../src/deployment/deploy-value-equality.js';
import type { PropertyChange, ResourceChange } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#8790: "does the deploy replace this UPDATE for certain?" was
 * written out twice, by the deploy's live label and by `cdkd diff`'s routing
 * annotation. Both now ask `updateReplacesForCertain`. Over every combination
 * of the flags a row can carry, the shared test must equal the label's former
 * expression, so the move changed no verdict, and must agree with the diff's
 * destructive report (`isCertainReplacement`) on the property half.
 */

const FLAGS = ['requiresReplacement', 'inPlacePropagated', 'replacementPropagated'] as const;

/** Every row the diff can emit: `noEchoPromoted` only ever rides an `inPlacePropagated` row. */
function allRows(): PropertyChange[] {
  const rows: PropertyChange[] = [];
  for (let mask = 0; mask < 1 << FLAGS.length; mask++) {
    const row: PropertyChange = {
      path: 'P',
      oldValue: 'a',
      newValue: 'b',
      requiresReplacement: (mask & 1) !== 0,
    };
    if ((mask & 2) !== 0) row.inPlacePropagated = true;
    if ((mask & 4) !== 0) row.replacementPropagated = true;
    rows.push(row);
    if (row.inPlacePropagated === true) rows.push({ ...row, noEchoPromoted: true });
  }
  return rows;
}

/** The deploy label's expression before go-to-k/cdkd#8790, verbatim. */
function formerLabel(change: ResourceChange, recordedType: string | undefined): boolean {
  return (
    change.changeType === 'UPDATE' &&
    ((change.propertyChanges?.some((pc) => pc.requiresReplacement && !isReplacementCeiling(pc)) ??
      false) ||
      (recordedType !== undefined && recordedType !== change.resourceType))
  );
}

describe('updateReplacesForCertain (go-to-k/cdkd#8790)', () => {
  const rows = allRows();
  const changeTypes = ['UPDATE', 'CREATE', 'DELETE', 'NO_CHANGE'] as const;
  const recordedTypes = [undefined, 'AWS::SQS::Queue', 'AWS::SNS::Topic'];

  it('equals the deploy label it replaced, over every row pair, change type and recorded type', () => {
    let compared = 0;
    let replaced = 0;
    for (const changeType of changeTypes) {
      for (const recordedType of recordedTypes) {
        for (const a of [undefined, ...rows]) {
          for (const b of [undefined, ...rows]) {
            const propertyChanges = [a, b].filter((r): r is PropertyChange => r !== undefined);
            const change: ResourceChange = {
              logicalId: 'R',
              changeType,
              resourceType: 'AWS::SQS::Queue',
              propertyChanges,
            };
            const verdict = updateReplacesForCertain(change, recordedType);
            expect({ changeType, recordedType, propertyChanges, verdict }).toEqual({
              changeType,
              recordedType,
              propertyChanges,
              verdict: formerLabel(change, recordedType),
            });
            compared++;
            if (verdict) replaced++;
          }
        }
      }
    }
    expect(compared).toBe(4 * 3 * (rows.length + 1) ** 2);
    expect(replaced).toBeGreaterThan(50);
    expect(compared - replaced).toBeGreaterThan(50);
  });

  it('on the property half, replaces exactly on a row the destructive report counts as certain', () => {
    for (const row of rows) {
      const change: ResourceChange = {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: 'AWS::SQS::Queue',
        propertyChanges: [row],
      };
      expect({ row, verdict: updateReplacesForCertain(change, 'AWS::SQS::Queue') }).toEqual({
        row,
        verdict: isCertainReplacement(row),
      });
    }
  });

  it('never replaces on a NoEcho promotion, even one without its in-place flag', () => {
    // go-to-k/cdkd#4043: a comparison the engine settles, never a replacement
    // on its own word. No writer sets it alone today; this pins the verdict.
    const change: ResourceChange = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: 'AWS::SQS::Queue',
      propertyChanges: [
        { path: 'P', oldValue: 'a', newValue: 'b', requiresReplacement: true, noEchoPromoted: true },
      ],
    };
    expect(updateReplacesForCertain(change, 'AWS::SQS::Queue')).toBe(false);
  });

  it('reads a prefix rename by its rows: one whose rows are all ceilings is not certain', () => {
    // The UPDATE arm skips such a row when its values resolve unchanged, and
    // re-labels it `Replacing` once a replacement stands (`update/finish.ts`).
    for (const row of rows) {
      const change: ResourceChange = {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: 'AWS::IAM::Role',
        propertyChanges: [row],
        prefixRename: 'drops-prefix',
      };
      expect({ row, verdict: updateReplacesForCertain(change, 'AWS::IAM::Role') }).toEqual({
        row,
        verdict: isCertainReplacement(row),
      });
    }
  });

  it('treats an absent change as no replacement', () => {
    expect(updateReplacesForCertain(undefined, 'AWS::SQS::Queue')).toBe(false);
  });
});
