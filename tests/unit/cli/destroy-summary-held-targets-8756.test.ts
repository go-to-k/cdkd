import { describe, it, expect, vi } from 'vite-plus/test';
import {
  makeSummaryHints,
  printDestroySummary,
} from '../../../src/cli/commands/destroy-runner/under-lock-steps.js';
import type {
  DestroyLogger,
  DestroyRunnerContext,
  DestroyRunnerResult,
} from '../../../src/cli/commands/destroy-runner/types.js';

// go-to-k/cdkd#8756: every arm of the per-stack summary that prints a
// "Drop the record with" line must withhold a record that keeps blocked
// resources: this stack's while it keeps any, and a nested child's whose own
// run kept any (`heldChildTargets`). Driven per arm, the journaled-orphan
// failure arm included (Codex review X1: it bypassed the filter).

// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string): string => s.replace(/\u001b\[[0-9;]*m/g, '');

function result(extra: Partial<DestroyRunnerResult>): DestroyRunnerResult {
  return {
    stackName: 'S',
    cancelled: false,
    skippedEmpty: false,
    deletedCount: 0,
    retainedCount: 0,
    skippedCount: 0,
    guardIndeterminateCount: 0,
    journaledOrphanSkips: 0,
    stateDeleted: false,
    blockedCount: 0,
    retrySkippedCount: 0,
    errorCount: 0,
    interrupted: false,
    ...extra,
  };
}

function summary(
  r: DestroyRunnerResult,
  skipped: string[],
  failed: string[],
  journaledOrphanFailures = 0
): string {
  const lines: string[] = [];
  const logger = {
    info: (m: string) => lines.push(stripAnsi(String(m))),
    warn: (m: string) => lines.push(stripAnsi(String(m))),
    debug: vi.fn(),
    error: vi.fn(),
  } as unknown as DestroyLogger;
  const { hintFor, hintHolesClause } = makeSummaryHints('us-east-1', {} as never);
  printDestroySummary({
    result: r,
    ctx: {} as DestroyRunnerContext,
    stackName: 'S',
    logger,
    preserveState: true,
    guardIndeterminateTargets: new Set(),
    skippedStateTargets: new Set(skipped),
    failedStateTargets: new Set(failed),
    hintFor,
    hintHolesClause,
    journaledOrphanFailures,
  });
  return lines.join('\n');
}

const HELD_CHILD = /Drop the record with: cdkd state orphan 'S~Child'/;
const WHOLE_STACK = /Drop the record with: cdkd state orphan S /;

describe('the destroy summary withholds the whole-record drop of a held record, in every arm (#8756)', () => {
  it('skip-only arm', () => {
    const text = summary(result({ skippedCount: 1, heldChildTargets: ['S~Child'] }), ['S~Child'], []);
    expect(text).toMatch(/Stack S partially destroyed/);
    expect(text).not.toMatch(HELD_CHILD);
    expect(text).toContain('Do not drop the whole record of a stack that keeps blocked resources');
  });

  it('error arm, the failed target and the skipped one', () => {
    const text = summary(
      result({ errorCount: 1, skippedCount: 1, blockedCount: 2, heldChildTargets: ['S~Child'] }),
      ['S~Child'],
      ['S']
    );
    expect(text).toMatch(/1 errors/);
    expect(text).not.toMatch(HELD_CHILD);
    expect(text).not.toMatch(WHOLE_STACK);
  });

  it('error arm with a journaled-orphan failure (the arm that bypassed the filter)', () => {
    const text = summary(
      result({ errorCount: 1, skippedCount: 1, heldChildTargets: ['S~Child'] }),
      ['S~Child'],
      ['S'],
      1
    );
    expect(text).toMatch(/only the rollback journal records/);
    expect(text).toMatch(/Inspect it with: cdkd state show 'S~Child'/);
    expect(text).not.toMatch(HELD_CHILD);
  });

  it('a child that kept nothing still gets its drop line (the filter is not a blanket)', () => {
    const text = summary(result({ errorCount: 1, skippedCount: 1 }), ['S~Child'], ['S'], 1);
    expect(text).toMatch(HELD_CHILD);
  });
});
