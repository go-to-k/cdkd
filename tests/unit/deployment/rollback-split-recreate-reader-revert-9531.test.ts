/**
 * A create-first reversal of A whose new copy no entry can list runs in two steps when a revert
 * names A's old copy: the re-create, then the new copy's delete. A reader T whose revert does not
 * need the re-create runs before it, so its failure holds A; one whose revert needs it runs in
 * between, and when it fails the delete is warned of.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { runScenario, T_NEW, type Scenario } from './_listed-copy-readers-driver.js';
import {
  noteDeletedCopy,
  warnReaderOfDeletedCopy,
} from '../../../src/deployment/rollback-executor/delete-first-readers.js';
import type { ResourceState } from '../../../src/types/state.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor/types.js';

const opOf = (logicalId: string): CompletedOperation => ({
  logicalId,
  changeType: 'UPDATE',
  resourceType: 'AWS::SNS::Topic',
});

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

vi.mock('../../../src/deployment/replacement-name-holder.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/replacement-name-holder.js')>();
  return {
    ...actual,
    reverseReplacementNewHoldsName: vi.fn(() => ({
      holds: true,
      known: true,
      diagnosis: 'the new resource holds the name',
    })),
  };
});

/** The issue's repro: T updated in place reading A in both records, its revert failing. */
const issue = (extra: Partial<Scenario> = {}): Scenario => ({
  arm: 'create',
  source: 'loaded',
  shape: 'settled',
  automatic: false,
  targetSkip: 'restored',
  targetReadsReplaced: 'renamed',
  unlistableRead: true,
  targetRevertFails: true,
  ...extra,
});

const WARNING =
  "  Rollback: T may still name a copy of A that this rollback no longer keeps: it let the new one go when it re-created the old one. Re-running `cdkd rollback` retries its revert, or `cdkd deploy S` re-converges it.";

describe("a split reversal whose new copy cannot be listed, under a reader whose revert needs its re-create (#9531)", () => {
  it('runs the reader between the two steps and warns when it fails', async () => {
    const run = await runScenario(issue());
    expect(run.steps).toEqual(['A:recreate', 'T:all', 'RA:all', 'A:delete-new']);
    expect(run.deleted).toContain('a-new');
    expect(run.state['A']?.physicalId).toBe('a-old-2');
    expect(run.state['T']?.physicalId).toBe(T_NEW);
    expect(run.state['T']?.dependencies).toContain('A');
    expect(run.warnings.filter((w) => w === WARNING)).toHaveLength(1);
    expect(run.result.failures).toBe(1);
  });

  it('an interrupt after the re-create deletes the copy and warns of the reader left unrun', async () => {
    const run = await runScenario(issue({ targetRevertFails: false, interruptAfterRecreate: true }));
    expect(run.result.interrupted).toBe(true);
    expect(run.touched.filter((id) => id === 'T')).toEqual([]);
    expect(run.deleted).toContain('a-new');
    expect(run.state['T']?.physicalId).toBe(T_NEW);
    expect(run.warnings).toContain(WARNING);
  });

  it('no warning when the revert succeeds', async () => {
    const run = await runScenario(issue({ targetRevertFails: false }));
    expect(run.deleted).toContain('a-new');
    expect(run.state['A']?.physicalId).toBe('a-old-2');
    expect(run.result.failures).toBe(0);
    expect(run.warnings.join('\n')).not.toContain('may still name a copy');
  });

  for (const nested of [{ nested: true }, { nestedChildStack: 'Parent-Child' }]) {
    it(`a nested child's rollback names the top-level deploy (${Object.keys(nested)[0]})`, async () => {
      const run = await runScenario(issue(nested));
      expect(run.warnings.join('\n')).toContain(
        'T may still name a copy of A that this rollback no longer keeps: it let the new one go when it re-created the old one.'
      );
      expect(run.warnings.join('\n')).toContain(
        'or a deploy of the top-level stack re-converges it.'
      );
    });
  }

  it('warns when the reader fails in an older segment, after the newer one deleted the copy', async () => {
    const run = await runScenario(
      issue({
        targetSkip: 'absent-baseline',
        segments: [['T'], ['RA', 'A']],
        olderTargetUpdate: true,
      })
    );
    expect(run.deleted).toContain('a-new');
    expect(run.state['T']?.physicalId).toBe(T_NEW);
    expect(run.warnings).toContain(WARNING);
  });

  for (const [arm, how] of [
    ['one-step', 're-created the old one'],
    ['readopt', 're-adopted the old one'],
  ] as const) {
    it(`warns the same way after a ${arm} reversal in a newer segment`, async () => {
      const run = await runScenario(
        issue({
          targetReadsReplaced: arm === 'readopt' ? 'readopt' : 'renamed',
          ...(arm === 'one-step' && { renamedOneStep: true }),
          targetSkip: 'absent-baseline',
          segments: [['T'], ['RA', 'A']],
          olderTargetUpdate: true,
        })
      );
      expect(run.deleted).toContain('a-new');
      expect(run.warnings.join('\n')).toContain(
        `T may still name a copy of A that this rollback no longer keeps: it let the new one go when it ${how}.`
      );
    });
  }

  it('control: a listable new copy is kept for the failed reader, with no warning', async () => {
    const run = await runScenario(issue({ unlistableRead: false }));
    expect(run.live.has('a-new')).toBe(true);
    expect(run.deleted).not.toContain('a-new');
    expect(run.warnings.join('\n')).not.toContain('may still name a copy');
  });
});

describe("a reader whose revert does not need A's re-create runs before it (#9531)", () => {
  it('and its failure holds A up front', async () => {
    const run = await runScenario(issue({ targetOldReadsNothing: true }));
    expect(run.steps).toEqual(['T:all', 'A:recreate', 'RA:all', 'A:delete-new']);
    expect(run.live.has('a-new')).toBe(true);
    expect(run.deleted).not.toContain('a-new');
    expect(run.touched.filter((id) => id === 'A')).toEqual([]);
    expect(run.state['A']?.physicalId).toBe('a-new');
    expect(run.warnings.join('\n')).toContain(
      'Not reversing the replacement of A yet: T did not revert and still uses its new resource (a-new), which this reversal cannot keep.'
    );
  });

  it('even where the base order puts it after the re-create', async () => {
    const run = await runScenario(
      issue({ targetOldReadsNothing: true, renamedReaderLast: true })
    );
    expect(run.steps).toEqual(['T:all', 'A:recreate', 'RA:all', 'A:delete-new']);
    expect(run.live.has('a-new')).toBe(true);
    expect(run.deleted).not.toContain('a-new');
    expect(run.state['A']?.physicalId).toBe('a-new');
    expect(run.warnings.join('\n')).toContain(
      'Not reversing the replacement of A yet: T did not revert and still uses its new resource (a-new), which this reversal cannot keep.'
    );
    expect(run.warnings.join('\n')).not.toContain('may still name a copy');
  });

  it('and its success lets A go', async () => {
    const run = await runScenario(
      issue({ targetOldReadsNothing: true, targetRevertFails: false })
    );
    expect(run.steps).toEqual(['T:all', 'A:recreate', 'RA:all', 'A:delete-new']);
    expect(run.deleted).toContain('a-new');
    expect(run.state['A']?.physicalId).toBe('a-old-2');
    expect(run.result.failures).toBe(0);
  });
});

describe('the warning for a reader left on a deleted copy (#9531)', () => {
  const bag = (): Record<string, ResourceState> => ({
    T: {
      physicalId: 't-1',
      resourceType: 'AWS::SNS::Topic',
      properties: {},
      attributes: {},
      dependencies: ['A', 'B'],
    },
  });
  const ctx = {};

  it('names only a deploy for a reader whose revert AWS refuses for good', () => {
    const state = bag();
    noteDeletedCopy(state, opOf('A'), 'after');
    const warn = vi.fn();
    expect(warnReaderOfDeletedCopy('T', state, { warn }, ctx, 'S', true)).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      "  Rollback: T may still name a copy of A that this rollback no longer keeps: it let the new one go when it re-created the old one. AWS refuses its revert for good, so a re-run cannot move it on: `cdkd deploy S` re-converges it."
    );
  });

  it('warns once per reader and copy, naming only the copies not yet warned of', () => {
    const state = bag();
    noteDeletedCopy(state, opOf('B'), 'first');
    const warn = vi.fn();
    expect(warnReaderOfDeletedCopy('T', state, { warn }, ctx, 'S')).toBe(true);
    noteDeletedCopy(state, opOf('A'), 'after');
    expect(warnReaderOfDeletedCopy('T', state, { warn }, ctx, 'S')).toBe(true);
    expect(warnReaderOfDeletedCopy('T', state, { warn }, ctx, 'S')).toBe(false);
    expect(warn.mock.calls.map((c) => String(c[0]).split(':')[1])).toEqual([
      ' T may still name a copy of B that no longer exists',
      ' T may still name a copy of A that this rollback no longer keeps',
    ]);
  });

  it('says the rollback found a copy already gone rather than that it deleted it', () => {
    const state = bag();
    noteDeletedCopy(state, opOf('A'), 'gone');
    const warn = vi.fn();
    warnReaderOfDeletedCopy('T', state, { warn }, ctx, 'S');
    expect(String(warn.mock.calls[0]?.[0])).toContain(
      'T may still name a copy of A that this rollback no longer keeps: it found the new one already gone when it re-created the old one.'
    );
  });

  it('names mixed reversals together', () => {
    const state = bag();
    noteDeletedCopy(state, opOf('A'), 'readopt');
    noteDeletedCopy(state, opOf('B'), 'first');
    const warn = vi.fn();
    warnReaderOfDeletedCopy('T', state, { warn }, ctx, 'S');
    expect(String(warn.mock.calls[0]?.[0])).toContain(
      'T may still name copies of A, B that this rollback no longer keeps: it let the new ones go when it reversed their replacements.'
    );
  });
});
