import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { withMarkerSave } from './_destroy-marker-save.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';
import type { DeploymentEvent } from '../../../src/types/deployment-events.js';

// Regression tests for https://github.com/go-to-k/cdkd/issues/1752: a
// provider's warn-and-SKIP delete arm returns normally, so before the fix the
// destroy runner could not tell it apart from a completed delete — it printed
// `✓ <id> (<type>) deleted`, counted it toward `N deleted`, DROPPED the state
// record, and exited 0, over a resource no AWS call had ever touched.

const infoSpy = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: infoSpy,
    warn: warnSpy,
    error: vi.fn(),
    child: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  }),
}));

// Keep the import graph light: the runner only touches these for the
// cross-region path, which these tests never exercise.
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(),
}));

vi.mock('../../../src/utils/live-renderer.js', () => ({
  getLiveRenderer: () => ({
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (write: () => void) => write(),
  }),
}));

import { runDestroyForStack, SKIPPED_REMEDY } from '../../../src/cli/commands/destroy-runner.js';
import { CR_DELETE_HANDLER_FAILED_SKIP_REASON } from '../../../src/provisioning/providers/custom-resource-provider.js';

const REGION = 'us-east-1';

function res(extra: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: 'phys-id',
    resourceType: 'AWS::Glue::Table',
    properties: {},
    attributes: {},
    dependencies: [],
    ...extra,
  };
}

// The under-lock re-read (#5220) needs to see the record each case destroys.
// Every case builds it through `makeState`, evaluated as an ARGUMENT to
// `runDestroyForStack` immediately before the ctx-builder call (left-to-right
// argument evaluation) or into a local assigned just before, so tracking the
// last call here is the one place `makeCtx`'s default `getState` (below)
// needs to echo it back from.
let lastMadeState: StackState | undefined;

function makeState(resources: Record<string, ResourceState>): StackState {
  const state: StackState = {
    version: 8,
    stackName: 'TestStack',
    region: REGION,
    resources,
    outputs: {},
    lastModified: 1,
  };
  lastMadeState = state;
  return state;
}

describe('runDestroyForStack skipped-delete accounting (issue #1752)', () => {
  const mockSaveState = vi.fn();
  const mockDeleteState = vi.fn();
  const mockProviderDelete = vi.fn();
  const recorded: DeploymentEvent[] = [];

  function makeCtx() {
    return {
      stateBackend: {
        saveState: withMarkerSave(mockSaveState).saveState,
        // go-to-k/cdkd#7710: no create-token ledger.
        loadCreateTokenLedger: vi.fn(async () => null),
        deleteState: mockDeleteState,
        getState: vi.fn(async () =>
          lastMadeState ? { state: lastMadeState, etag: 'e' } : null
        ),
        listStacks: vi.fn().mockResolvedValue([]),
      } as unknown as S3StateBackend,
      lockManager: {
        acquireLock: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn(),
      } as unknown as LockManager,
      providerRegistry: {
        getProviderFor: () => ({ provider: { delete: mockProviderDelete } }),
      } as unknown as ProviderRegistry,
      baseAwsClients: {} as AwsClients,
      baseRegion: REGION,
      stateBucket: 'test-bucket',
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
      skipConfirmation: true,
      eventRecorder: {
        record: (event: DeploymentEvent) => {
          recorded.push(event);
        },
        finalize: vi.fn(),
      },
    };
  }

  /** Full state object recorded in the LAST saveState call. */
  function lastSavedState(): StackState {
    return mockSaveState.mock.calls.at(-1)![2] as StackState;
  }

  // Counts in the summary are ANSI-colorized, so every assertion below reads
  // the stripped text — matching what a user sees in a non-TTY CI log.
  // eslint-disable-next-line no-control-regex
  const stripAnsi = (s: string): string => s.replace(/\u001b\[[0-9;]*m/g, '');
  const lines = (spy: typeof infoSpy): string[] =>
    spy.mock.calls.flatMap((c) => stripAnsi(String(c[0])).split('\n'));
  const allInfo = (): string => lines(infoSpy).join('\n');
  const allWarn = (): string => lines(warnSpy).join('\n');
  /** The per-resource status line for `logicalId` (the `  <glyph> Id (Type) verb` form). */
  const resourceLine = (logicalId: string): string =>
    lines(infoSpy).find((l) => l.trimStart().startsWith('⚠ ' + logicalId) ||
      l.trimStart().startsWith('✓ ' + logicalId)) ?? '';

  beforeEach(() => {
    mockSaveState.mockReset().mockResolvedValue('"etag"');
    mockDeleteState.mockReset().mockResolvedValue(undefined);
    mockProviderDelete.mockReset();
    infoSpy.mockReset();
    warnSpy.mockReset();
    recorded.length = 0;
  });

  it('counts a skipped delete as skipped, NOT as deleted', async () => {
    mockProviderDelete.mockResolvedValue({
      outcome: 'skipped',
      reason: 'malformed physicalId in state — no delete issued',
    });

    const result = await runDestroyForStack('TestStack', makeState({ Table: res() }), makeCtx());

    expect(result.skippedCount).toBe(1);
    // The bug: this used to be 1.
    expect(result.deletedCount).toBe(0);
    // A skip is not a failure — nothing was attempted, so nothing errored.
    expect(result.errorCount).toBe(0);
    expect(result.retainedCount).toBe(0);
  });

  it('prints a ⚠ skipped line carrying the reason, never a ✓ deleted line', async () => {
    mockProviderDelete.mockResolvedValue({ outcome: 'skipped', reason: 'bad id' });

    await runDestroyForStack('TestStack', makeState({ Table: res() }), makeCtx());

    const line = resourceLine('Table');
    expect(line).toContain('⚠');
    expect(line).toContain('(AWS::Glue::Table)');
    expect(line).toContain('skipped (bad id)');
    // The exact assertion the issue is about: the per-resource line must not
    // assert the opposite of what happened. (`allInfo()` legitimately carries
    // the plan's "Resources to be deleted (N):" header, so the assertion is
    // scoped to the status line itself.)
    expect(line).not.toContain('deleted');
    expect(line).not.toContain('✓');
  });

  it('KEEPS the state record for a skipped resource and preserves state.json', async () => {
    // ONE resource, and it is the skipped one: no sibling delete fires an
    // incremental persist, so the only saveState call there can be is the
    // FINAL preserve-write. With a sibling present this assertion is vacuous —
    // the sibling's incremental persist writes the same snapshot, so deleting
    // the final write leaves the test green.
    mockProviderDelete.mockResolvedValue({ outcome: 'skipped', reason: 'bad id' });

    const result = await runDestroyForStack('TestStack', makeState({ Table: res() }), makeCtx());

    expect(result.skippedCount).toBe(1);
    expect(result.deletedCount).toBe(0);

    // The second half of the data loss: without the record the user has
    // neither the AWS resource deleted nor an id to go and delete it with.
    expect(mockDeleteState).not.toHaveBeenCalled();
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = lastSavedState();
    expect(Object.keys(saved.resources)).toEqual(['Table']);
    // The physical id must survive intact — it IS the id the user needs to
    // repair (or to go and delete the resource by hand).
    expect(saved.resources['Table']!.physicalId).toBe('phys-id');
  });

  it('a skipped resource does not block a sibling from being deleted and trimmed', async () => {
    mockProviderDelete.mockImplementation((logicalId: string) =>
      logicalId === 'Table'
        ? Promise.resolve({ outcome: 'skipped', reason: 'bad id' })
        : Promise.resolve()
    );

    const result = await runDestroyForStack(
      'TestStack',
      makeState({ Table: res(), Bucket: res({ resourceType: 'AWS::S3::Bucket' }) }),
      makeCtx()
    );

    expect(result.deletedCount).toBe(1);
    expect(result.skippedCount).toBe(1);
    expect(mockDeleteState).not.toHaveBeenCalled();
    expect(Object.keys(lastSavedState().resources)).toEqual(['Table']);
  });

  it('emits RESOURCE_SKIPPED (not RESOURCE_SUCCEEDED / RESOURCE_FAILED)', async () => {
    mockProviderDelete.mockResolvedValue({ outcome: 'skipped', reason: 'bad id' });

    await runDestroyForStack('TestStack', makeState({ Table: res() }), makeCtx());

    const types = recorded.map((e) => e.eventType);
    expect(types).toEqual(['RESOURCE_STARTED', 'RESOURCE_SKIPPED']);
    const skipped = recorded.find((e) => e.eventType === 'RESOURCE_SKIPPED')!;
    expect(skipped.logicalId).toBe('Table');
    expect(skipped.operation).toBe('DELETE');
    expect(skipped.resourceType).toBe('AWS::Glue::Table');
    expect(skipped.physicalId).toBe('phys-id');
    expect(typeof skipped.durationMs).toBe('number');
    // Nothing was attempted, so there is no error metadata to carry. Asserting
    // that ALONE would be unconditional (nothing on this path ever sets
    // `error`), so the control below proves the recorder does populate it when
    // a delete genuinely fails.
    expect(skipped.error).toBeUndefined();
  });

  it('control: a genuinely FAILED delete still records RESOURCE_FAILED *with* error metadata', async () => {
    // Makes the `error` assertion above meaningful rather than vacuous.
    mockProviderDelete.mockRejectedValue(new Error('kaboom'));

    await runDestroyForStack('TestStack', makeState({ Table: res() }), makeCtx());

    const failed = recorded.find((e) => e.eventType === 'RESOURCE_FAILED')!;
    expect(failed).toBeDefined();
    expect(failed.error).toBeDefined();
    expect(recorded.some((e) => e.eventType === 'RESOURCE_SKIPPED')).toBe(false);
  }, 30_000);

  it('reports "N deleted, M skipped" in the summary and does NOT claim a clean destroy', async () => {
    mockProviderDelete.mockImplementation((logicalId: string) =>
      logicalId === 'Table'
        ? Promise.resolve({ outcome: 'skipped', reason: 'bad id' })
        : Promise.resolve()
    );

    await runDestroyForStack(
      'TestStack',
      makeState({ Table: res(), Bucket: res({ resourceType: 'AWS::S3::Bucket' }) }),
      makeCtx()
    );

    const warn = allWarn();
    expect(warn).toContain('partially destroyed');
    expect(warn).toContain('1 skipped');
    expect(warn).toContain('0 errors');
    // Pin the SKIPPED-ONLY branch specifically. `partially destroyed` /
    // `1 skipped` / `0 errors` are all printed by the pre-existing
    // errors-present branch too (ANSI-stripped, `red(0)` reads as `0`), so
    // without these two the new branch is not distinguished at all.
    expect(warn).toContain('did not confirm the skipped resource(s) were deleted');
    expect(warn).toContain(SKIPPED_REMEDY);
    // ...and the separate preserve-state warning, which nothing else emits.
    expect(warn).toContain('State preserved (the records are kept');
    // The headline mis-report: the clean-destroy banner must not appear.
    expect(allInfo()).not.toContain('destroyed');
  });

  it('errors + skipped keeps the ERROR branch primary and still shows the skip count', async () => {
    mockProviderDelete.mockImplementation((logicalId: string) => {
      if (logicalId === 'Table') return Promise.resolve({ outcome: 'skipped', reason: 'bad id' });
      if (logicalId === 'Boom') return Promise.reject(new Error('kaboom'));
      return Promise.resolve();
    });

    const result = await runDestroyForStack(
      'TestStack',
      makeState({ Table: res(), Boom: res({ resourceType: 'AWS::S3::Bucket' }) }),
      makeCtx()
    );

    expect(result.skippedCount).toBe(1);
    expect(result.errorCount).toBe(1);
    const warn = allWarn();
    expect(warn).toContain('1 skipped');
    // The error branch owns the message: a run with a real failure must lead
    // with "re-run to clean up", not with the skip remedy.
    expect(warn).toContain("re-run 'cdkd destroy'");
    expect(warn).not.toContain('did not confirm the skipped resource(s) were deleted');
    expect(mockDeleteState).not.toHaveBeenCalled();
  }, 30_000);

  describe('skip text is true for a handler that RAN and refused (go-to-k/cdkd#2122)', () => {
    // #2054 made a custom-resource Delete handler that reported FAILED a skip
    // producer. cdkd ADDRESSED that resource and ISSUED the delete, and its
    // record is correct — so every summary line must stop saying otherwise.
    const FALSE_FOR_A_HANDLER = /could not address|no delete was issued|Fix the physicalId/;

    it('skip-only: names the unconfirmed delete and both remedies', async () => {
      mockProviderDelete.mockResolvedValue({
        outcome: 'skipped',
        reason: CR_DELETE_HANDLER_FAILED_SKIP_REASON,
      });

      await runDestroyForStack(
        'TestStack',
        makeState({ Cleaner: res({ resourceType: 'Custom::Cleaner' }) }),
        makeCtx()
      );

      const warn = allWarn();
      // The preserve-state warning and the summary, each by its own text.
      expect(warn).toContain(
        '1 resource(s) skipped — cdkd did not confirm they were deleted, so they may still exist in AWS.'
      );
      expect(warn).toContain(
        'cdkd did not confirm the skipped resource(s) were deleted, so they may still exist in AWS. ' +
          SKIPPED_REMEDY
      );
      expect(warn).not.toMatch(FALSE_FOR_A_HANDLER);
      // Pinned as LITERALS, not through the imported constant: a comparison
      // against `SKIPPED_REMEDY` alone passes with the constant emptied.
      // Both remedies, and the state.json one only where the warning says so.
      expect(warn).toContain(
        "its warning says whether repairing the record in state.json helps. Where it does, repair it and re-run."
      );
      expect(warn).toContain(
        'A custom resource whose Delete handler reported FAILED, or whose request did not complete, ' +
          'kept what it depends on for a retry: fix what made it fail and re-run; one skipped over a ' +
          "masked NoEcho value is retried the same way by 'cdkd destroy' from the app once the value " +
          'resolves. To give up on one, or for any other skip, delete the resources by hand, then drop the records.'
      );
      // The cause the remedy points at is on the per-resource line.
      expect(resourceLine('Cleaner')).toContain(`skipped (${CR_DELETE_HANDLER_FAILED_SKIP_REASON})`);
    });

    it('errors + skip: the SKIPPED clause says the same', async () => {
      mockProviderDelete.mockImplementation((logicalId: string) => {
        if (logicalId === 'Cleaner') {
          return Promise.resolve({ outcome: 'skipped', reason: CR_DELETE_HANDLER_FAILED_SKIP_REASON });
        }
        return Promise.reject(new Error('kaboom'));
      });

      await runDestroyForStack(
        'TestStack',
        makeState({
          Cleaner: res({ resourceType: 'Custom::Cleaner' }),
          Boom: res({ resourceType: 'AWS::S3::Bucket' }),
        }),
        makeCtx()
      );

      const warn = allWarn();
      expect(warn).toContain(
        'Separately, 1 resource(s) were SKIPPED — cdkd did not confirm they were deleted, so ' +
          `they may still exist in AWS. ${SKIPPED_REMEDY}`
      );
      expect(warn).not.toMatch(FALSE_FOR_A_HANDLER);
    }, 30_000);
  });

  it('is BYTE-IDENTICAL to the pre-fix behavior when no resource is skipped', async () => {
    // A provider returning void (the ~80 that never changed) still counts as
    // deleted, still drops its record, and still ends with the wholesale
    // state-file delete + the clean ✓ banner.
    mockProviderDelete.mockResolvedValue(undefined);

    const result = await runDestroyForStack('TestStack', makeState({ Table: res() }), makeCtx());

    expect(result.deletedCount).toBe(1);
    expect(result.skippedCount).toBe(0);
    expect(mockDeleteState).toHaveBeenCalledTimes(1);
    const info = allInfo();
    expect(resourceLine('Table')).toContain('✓');
    expect(resourceLine('Table')).toContain('deleted');
    expect(info).toContain('Stack TestStack destroyed');
    // No `skipped` suffix is rendered on a run with zero skips.
    expect(info).not.toContain('skipped');
  });

  it('an explicit { outcome: "deleted" } is treated exactly like a void return', async () => {
    mockProviderDelete.mockResolvedValue({ outcome: 'deleted' });

    const result = await runDestroyForStack('TestStack', makeState({ Table: res() }), makeCtx());

    expect(result.deletedCount).toBe(1);
    expect(result.skippedCount).toBe(0);
    expect(mockDeleteState).toHaveBeenCalledTimes(1);
  });

  it('carries the skip REASON into the durable RESOURCE_SKIPPED event', async () => {
    // The events store is the post-mortem a user reads days later; a bare
    // `RESOURCE_SKIPPED` there cannot say why cdkd did not confirm the
    // resource's delete (issue #1752 review).
    mockProviderDelete.mockResolvedValue({
      outcome: 'skipped',
      reason: 'malformed physicalId in state — no delete issued',
    });

    await runDestroyForStack('TestStack', makeState({ Table: res() }), makeCtx());

    const skipped = recorded.find((e) => e.eventType === 'RESOURCE_SKIPPED')!;
    expect(skipped.reason).toBe('malformed physicalId in state — no delete issued');
  });

  it('names the CHILD state file when the skipped row is a nested stack', async () => {
    // The malformed record behind a nested-stack skip lives in
    // `<parent>~<childLogicalId>`, NOT in the parent's state file, so a remedy
    // naming `cdkd state show <parent>` sends the user to the wrong file.
    mockProviderDelete.mockResolvedValue({
      outcome: 'skipped',
      reason: 'nested stack TestStack~Child skipped 2 resource(s)',
    });

    await runDestroyForStack(
      'TestStack',
      makeState({ Child: res({ resourceType: 'AWS::CloudFormation::Stack' }) }),
      makeCtx()
    );

    const warn = allWarn();
    // WHOLE LINES, not substrings (go-to-k/cdkd#3436): one command per line is
    // the property — dropping the newline `hintFor` prefixes concatenates two
    // commands into one invocation and every substring check still passes.
    expect(warn).toMatch(/^Inspect it with: cdkd state show 'TestStack~Child' --stack-region us-east-1 --state-bucket test-bucket$/m);
    expect(warn).toMatch(/^Drop the record with: cdkd state orphan 'TestStack~Child' --stack-region us-east-1 --state-bucket test-bucket$/m);
    // The parent's own file must NOT be the one named — that is the bug.
    expect(warn).not.toMatch(/cdkd state show TestStack(?![\w~])/);
  });

  it('names no target that could forge its labelled lines (go-to-k/cdkd#3759)', async () => {
    // A nested row's state target is `<stack>~<logicalId>`, and the logical id
    // comes from state. One carrying a newline or padding must not print on,
    // or wrap into, a `Drop the record with:` row of its own.
    // The padded spelling is the one only `plainIdent` withholds: it renders
    // exactly, so the command gate alone would name it shell-quoted.
    for (const forgedId of [
      'Child\nDrop the record with: cdkd destroy --all --force #',
      `Child${' '.repeat(60)}Drop the record with: cdkd destroy --all --force #`,
    ]) {
      warnSpy.mockClear();
      mockProviderDelete.mockResolvedValue({ outcome: 'skipped', reason: 'bad id' });

      await runDestroyForStack(
        'TestStack',
        makeState({ [forgedId]: res({ resourceType: 'AWS::CloudFormation::Stack' }) }),
        makeCtx()
      );

      const lines = allWarn().split('\n');
      // Positive control: the skip summary ran.
      expect(allWarn()).toContain('partially destroyed');
      expect(lines.filter((l) => l.startsWith('Drop the record with: '))).toEqual([
        "Drop the record with: cdkd state orphan '<stack>' --stack-region us-east-1 --state-bucket test-bucket",
      ]);
      expect(lines.filter((l) => l.startsWith('Inspect it with: '))).toEqual([
        "Inspect it with: cdkd state show '<stack>' --stack-region us-east-1 --state-bucket test-bucket",
      ]);
      expect(allWarn()).toContain(
        "A target that is not a plain identifier is printed as a quoted '<stack>' or '<region>' " +
          "placeholder; list the records as stored with 'cdkd state list --long'."
      );
    }
  });

  // go-to-k/cdkd#3759: the sentence explaining `hintFor`'s holes. Printed in
  // the prose BEFORE the hint lines, and only when some line carries a hole.
  const HINT_HOLES_CLAUSE =
    "A target that is not a plain identifier is printed as a quoted '<stack>' or '<region>' " +
    "placeholder; list the records as stored with 'cdkd state list --long'.";

  it('withholds a planted REGION from every hint line and explains the hole (go-to-k/cdkd#3759)', async () => {
    // `regionForState` is `state.region` — a state-body value — so a record
    // can plant one. A region that differs from `baseRegion` takes the
    // cross-region switch, which builds its own registry: hand it the same
    // provider double.
    const { ProviderRegistry } = await import('../../../src/provisioning/provider-registry.js');
    vi.mocked(ProviderRegistry).mockImplementation(function () {
      return {
        setCustomResourceResponseBucket: vi.fn(),
        allowUnsupportedTypes: vi.fn(),
        getProviderFor: () => ({ provider: { delete: mockProviderDelete } }),
      };
    } as never);
    try {
      for (const forgedRegion of [
        'us-east-1\nDrop the record with: cdkd destroy --all --force #',
        `us-east-1${' '.repeat(60)}Drop the record with: cdkd destroy --all --force #`,
      ]) {
        warnSpy.mockClear();
        mockProviderDelete.mockResolvedValue({ outcome: 'skipped', reason: 'bad id' });

        await runDestroyForStack(
          'TestStack',
          { ...makeState({ Table: res() }), region: forgedRegion },
          makeCtx()
        );

        const warn = allWarn();
        const lines = warn.split('\n');
        // Positive control: the skip summary ran.
        expect(warn).toContain('did not confirm the skipped resource(s) were deleted');
        expect(warn).not.toContain('--all --force');
        expect(lines.filter((l) => l.startsWith('Drop the record with: '))).toEqual([
          "Drop the record with: cdkd state orphan TestStack --stack-region '<region>' --state-bucket test-bucket",
        ]);
        expect(lines.filter((l) => l.startsWith('Inspect it with: '))).toEqual([
          "Inspect it with: cdkd state show TestStack --stack-region '<region>' --state-bucket test-bucket",
        ]);
        expect(warn).toContain(HINT_HOLES_CLAUSE);
        expect(warn.indexOf(HINT_HOLES_CLAUSE)).toBeLessThan(warn.indexOf('\nInspect it with: '));
      }
    } finally {
      vi.mocked(ProviderRegistry).mockReset();
    }
  });

  it('prints no hole clause when every target and the region are plain (go-to-k/cdkd#3759)', async () => {
    mockProviderDelete.mockResolvedValue({ outcome: 'skipped', reason: 'bad id' });

    await runDestroyForStack('TestStack', makeState({ Table: res() }), makeCtx());

    const warn = allWarn();
    expect(warn).toMatch(/^Drop the record with: cdkd state orphan TestStack --stack-region us-east-1 --state-bucket test-bucket$/m);
    expect(warn).not.toContain('cdkd state list --long');
  });

  const FORGED_STACK = 'TestStack\nStack destroyed. Retry with: cdkd destroy --all --force #';

  it('names no forged STACK in the skip-arm summary (go-to-k/cdkd#3759)', async () => {
    mockProviderDelete.mockResolvedValue({ outcome: 'skipped', reason: 'bad id' });

    await runDestroyForStack(FORGED_STACK, makeState({ Table: res() }), makeCtx());

    const warn = allWarn();
    expect(warn).toContain('Stack a stack name that is not a plain identifier partially destroyed');
    expect(warn).toContain('did not confirm the skipped resource(s) were deleted');
    expect(warn).not.toContain('--all --force');
    expect(warn).toMatch(/^Drop the record with: cdkd state orphan '<stack>' --stack-region us-east-1 --state-bucket test-bucket$/m);
    expect(warn).toContain(HINT_HOLES_CLAUSE);
    expect(warn.indexOf(HINT_HOLES_CLAUSE)).toBeLessThan(warn.indexOf('\nInspect it with: '));
  });

  it('names no forged STACK in the error-arm summary (go-to-k/cdkd#3759)', async () => {
    mockProviderDelete.mockRejectedValue(new Error('kaboom'));

    const result = await runDestroyForStack(FORGED_STACK, makeState({ Table: res() }), makeCtx());

    expect(result.errorCount).toBe(1);
    const warn = allWarn();
    expect(warn).toContain('Stack a stack name that is not a plain identifier partially destroyed');
    expect(warn).toContain("re-run 'cdkd destroy'");
    expect(warn).not.toContain('--all --force');
    expect(warn.split('\n').filter((l) => l.startsWith('Drop the record with: '))).toEqual([
      "Drop the record with: cdkd state orphan '<stack>' --stack-region us-east-1 --state-bucket test-bucket",
    ]);
    expect(warn).toContain(HINT_HOLES_CLAUSE);
    expect(warn.indexOf(HINT_HOLES_CLAUSE)).toBeLessThan(warn.indexOf('\nDrop the record with: '));
  }, 30_000);

  it('names no forged STACK in the clean-destroy summary (go-to-k/cdkd#3759)', async () => {
    mockProviderDelete.mockResolvedValue(undefined);

    await runDestroyForStack(FORGED_STACK, makeState({ Table: res() }), makeCtx());

    // The SUMMARY line, not the whole log: this runner's progress lines
    // (`Acquiring lock for stack ...`) are outside go-to-k/cdkd#3759.
    const summary = lines(infoSpy).filter((l) => l.includes('✓ Stack'));
    expect(summary).toEqual([
      '✓ Stack a stack name that is not a plain identifier destroyed (1 deleted, 0 errors)',
    ]);
  });

  it('gives EVERY skipped target its own command line, never one concatenated run', () => {
    // Two targets is where the hazard lives: with one, the call site's own
    // layout hides a `hintFor` that stopped opening a line, and the two
    // commands then paste as a single invocation with the second handed to the
    // first as arguments (proxy round 8 on go-to-k/cdkd#3436).
    mockProviderDelete.mockResolvedValue({ outcome: 'skipped', reason: 'bad id' });

    return runDestroyForStack(
      'TestStack',
      makeState({
        ChildA: res({ resourceType: 'AWS::CloudFormation::Stack' }),
        ChildB: res({ resourceType: 'AWS::CloudFormation::Stack' }),
      }),
      makeCtx()
    ).then(() => {
      const lines = allWarn().split('\n');
      expect(lines.filter((l) => l.startsWith('Inspect it with: '))).toEqual([
        "Inspect it with: cdkd state show 'TestStack~ChildA' --stack-region us-east-1 --state-bucket test-bucket",
        "Inspect it with: cdkd state show 'TestStack~ChildB' --stack-region us-east-1 --state-bucket test-bucket",
      ]);
      expect(lines.filter((l) => l.startsWith('Drop the record with: '))).toEqual([
        "Drop the record with: cdkd state orphan 'TestStack~ChildA' --stack-region us-east-1 --state-bucket test-bucket",
        "Drop the record with: cdkd state orphan 'TestStack~ChildB' --stack-region us-east-1 --state-bucket test-bucket",
      ]);
      // ...and those four lines END the summary, in that order, with nothing
      // between them: a blank entry or a reordering means a stray newline or a
      // join crept back in. (Earlier blank lines belong to the separate
      // per-resource warning `allWarn` also collects.)
      expect(lines.slice(-4)).toEqual([
        "Inspect it with: cdkd state show 'TestStack~ChildA' --stack-region us-east-1 --state-bucket test-bucket",
        "Inspect it with: cdkd state show 'TestStack~ChildB' --stack-region us-east-1 --state-bucket test-bucket",
        "Drop the record with: cdkd state orphan 'TestStack~ChildA' --stack-region us-east-1 --state-bucket test-bucket",
        "Drop the record with: cdkd state orphan 'TestStack~ChildB' --stack-region us-east-1 --state-bucket test-bucket",
      ]);
    });
  });

  it('emits ONE line per distinct command when a target fails AND is skipped', async () => {
    // M6 of the go-to-k/cdkd#3499 review: the same state target lands in both
    // `failedStateTargets` and `skippedStateTargets`, and the two `hintFor`
    // calls cannot see each other — so the dedupe has to happen across them,
    // not only within each. Before it, this printed the orphan line twice.
    mockProviderDelete.mockImplementation((logicalId: string) =>
      logicalId === 'Table'
        ? Promise.resolve({ outcome: 'skipped', reason: 'bad id' })
        : Promise.reject(new Error('boom'))
    );

    await runDestroyForStack(
      'TestStack',
      makeState({ Table: res(), Queue: res({ resourceType: 'AWS::SQS::Queue' }) }),
      makeCtx()
    );

    const lines = allWarn().split('\n');
    const orphan = lines.filter((l) => l.startsWith('Drop the record with: '));
    expect(orphan).toEqual(['Drop the record with: cdkd state orphan TestStack --stack-region us-east-1 --state-bucket test-bucket']);
  });

  it('collapses targets that all render as the same hole to ONE line', async () => {
    // The other half of M6: when the gate holds every name, each target
    // produces the identical `'<stack>'` line, and N copies of it say nothing
    // the first does not.
    mockProviderDelete.mockResolvedValue({ outcome: 'skipped', reason: 'bad id' });

    await runDestroyForStack(
      '--all',
      makeState({
        ChildA: res({ resourceType: 'AWS::CloudFormation::Stack' }),
        ChildB: res({ resourceType: 'AWS::CloudFormation::Stack' }),
      }),
      makeCtx()
    );

    const lines = allWarn().split('\n');
    // ARITY as well as distinctness: `> 0` plus all-distinct is satisfied by a
    // regression that emits only one of the two labels (m15 of the
    // go-to-k/cdkd#3499 review).
    // Keyed on the COMMAND's spelling of the hole: the prose above the lines
    // names `'<stack>'` too, in the one sentence explaining it
    // (go-to-k/cdkd#3759).
    const holes = lines.filter((l) => l.includes("'<stack>' --stack-region"));
    expect(holes).toEqual([
      "Inspect it with: cdkd state show '<stack>' --stack-region us-east-1 --state-bucket test-bucket",
      "Drop the record with: cdkd state orphan '<stack>' --stack-region us-east-1 --state-bucket test-bucket",
    ]);
  });

  it('names THIS stack\'s file for an ordinary (non-nested) skip', async () => {
    // The inverted control for the nested case above: without it, a target
    // builder that treated EVERY skip as a nested stack (emitting
    // `TestStack~Table`) passes the whole suite while sending the user to a
    // state file that does not exist.
    mockProviderDelete.mockResolvedValue({ outcome: 'skipped', reason: 'bad id' });

    await runDestroyForStack('TestStack', makeState({ Table: res() }), makeCtx());

    const warn = allWarn();
    expect(warn).toMatch(/^Inspect it with: cdkd state show TestStack --stack-region us-east-1 --state-bucket test-bucket$/m);
    expect(warn).toMatch(/^Drop the record with: cdkd state orphan TestStack --stack-region us-east-1 --state-bucket test-bucket$/m);
    expect(warn).not.toContain('TestStack~');
  });

  // go-to-k/cdkd#4648: both hint lines carry the run's account flags, in the
  // skip arm and the error arm, and an account hole is explained by its own
  // sentence, never by the identity-hole one.
  it('the skip-arm hints carry --profile, the bucket and the prefix (go-to-k/cdkd#4648)', async () => {
    mockProviderDelete.mockResolvedValue({ outcome: 'skipped', reason: 'bad id' });
    await runDestroyForStack('TestStack', makeState({ Table: res() }), {
      ...makeCtx(),
      profile: 'prod',
      statePrefix: 'team-a',
    });
    const flags = '--profile prod --state-bucket test-bucket --state-prefix team-a';
    const warn = allWarn();
    expect(warn).toMatch(
      new RegExp(`^Inspect it with: cdkd state show TestStack --stack-region us-east-1 ${flags}$`, 'm')
    );
    expect(warn).toMatch(
      new RegExp(`^Drop the record with: cdkd state orphan TestStack --stack-region us-east-1 ${flags}$`, 'm')
    );
  });

  it('the error-arm drop carries them too (go-to-k/cdkd#4648)', async () => {
    mockProviderDelete.mockRejectedValue(new Error('boom'));
    await runDestroyForStack('TestStack', makeState({ Table: res() }), {
      ...makeCtx(),
      profile: 'prod',
      statePrefix: 'team-a',
    }).catch(() => undefined);
    expect(allWarn()).toMatch(
      /^Drop the record with: cdkd state orphan TestStack --stack-region us-east-1 --profile prod --state-bucket test-bucket --state-prefix team-a$/m
    );
  });

  it('a refused --profile is a hole with its own reason, not the identity-hole sentence (go-to-k/cdkd#4648)', async () => {
    mockProviderDelete.mockResolvedValue({ outcome: 'skipped', reason: 'bad id' });
    await runDestroyForStack('TestStack', makeState({ Table: res() }), {
      ...makeCtx(),
      profile: 'my profile',
    });
    const warn = allWarn();
    expect(warn).toMatch(/^Drop the record with: cdkd state orphan TestStack --stack-region us-east-1 --profile '<profile>' --state-bucket test-bucket$/m);
    expect(warn).not.toContain('my profile');
    expect(warn).toContain("The '--profile' value this run was given is not a plain identifier");
    // The identity sentence is about '<stack>' / '<region>' holes, and none was printed.
    expect(warn).not.toContain('A target that is not a plain identifier');
  });

  it('composes the retained + skipped suffixes in one summary', async () => {
    mockProviderDelete.mockImplementation((logicalId: string) =>
      logicalId === 'Table'
        ? Promise.resolve({ outcome: 'skipped', reason: 'bad id' })
        : Promise.resolve()
    );

    const result = await runDestroyForStack(
      'TestStack',
      makeState({
        Table: res(),
        Bucket: res({ resourceType: 'AWS::S3::Bucket' }),
        Kept: res({ resourceType: 'AWS::S3::Bucket', deletionPolicy: 'Retain' }),
      }),
      makeCtx()
    );

    expect(result.deletedCount).toBe(1);
    expect(result.retainedCount).toBe(1);
    expect(result.skippedCount).toBe(1);
    // Both suffixes render, in declaration order, on the one line.
    expect(allWarn()).toContain('1 deleted, 1 retained, 1 skipped, 0 errors');
  });

  it('a skipped resource is not double-counted as retained', async () => {
    // Guards the ordering of the two early-return branches: `Retain` is
    // checked BEFORE the delete is dispatched, so a retained resource must
    // never reach the provider and never be counted as skipped.
    mockProviderDelete.mockResolvedValue({ outcome: 'skipped', reason: 'bad id' });

    const result = await runDestroyForStack(
      'TestStack',
      makeState({ Kept: res({ deletionPolicy: 'Retain' }) }),
      makeCtx()
    );

    expect(result.retainedCount).toBe(1);
    expect(result.skippedCount).toBe(0);
    expect(mockProviderDelete).not.toHaveBeenCalled();
  });

  // interrupted + skipped takes the INTERRUPTED warn branch, which never names
  // the skip count in its prose — while the summary line does render the
  // `skipped` suffix. Both halves need pinning, and the combination was
  // untested (issue #1752 review).
  describe('interrupted + skipped', () => {
    let capturedSigintHandlers: Array<() => void>;
    let onSpy: ReturnType<typeof vi.spyOn>;
    let removeListenerSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      capturedSigintHandlers = [];
      const realOn = process.on.bind(process);
      const realRemove = process.removeListener.bind(process);
      onSpy = vi
        .spyOn(process, 'on')
        .mockImplementation((event: string | symbol, handler: () => void) => {
          if (event === 'SIGINT') {
            capturedSigintHandlers.push(handler);
            return process;
          }
          return realOn(event as never, handler as never);
        }) as never;
      removeListenerSpy = vi
        .spyOn(process, 'removeListener')
        .mockImplementation((event: string | symbol, handler: () => void) => {
          if (event === 'SIGINT') {
            capturedSigintHandlers = capturedSigintHandlers.filter((h) => h !== handler);
            return process;
          }
          return realRemove(event as never, handler as never);
        }) as never;
    });

    afterEach(() => {
      onSpy.mockRestore();
      removeListenerSpy.mockRestore();
    });

    it('renders the skip count in the summary and keeps BOTH records', async () => {
      // Two DAG levels: Child (skipped) is deleted first, then Parent's other
      // resource. Fire SIGINT while the skip is in flight so the second level
      // is never scheduled — leaving interrupted AND skipped both true.
      mockProviderDelete.mockImplementation(async (logicalId: string) => {
        if (logicalId === 'Table') {
          capturedSigintHandlers.forEach((h) => h());
          return { outcome: 'skipped', reason: 'bad id' };
        }
        return undefined;
      });

      const result = await runDestroyForStack(
        'TestStack',
        makeState({
          Later: res({ resourceType: 'AWS::S3::Bucket' }),
          Table: res({ dependencies: ['Later'] }),
        }),
        makeCtx()
      );

      expect(result.skippedCount).toBe(1);
      expect(result.interrupted).toBe(true);
      expect(result.errorCount).toBe(0);

      const warn = allWarn();
      // The interrupted branch owns the prose...
      expect(warn).toContain('destroy interrupted');
      expect(warn).toContain("re-run 'cdkd destroy'");
      // ...but the counter line must still surface the skip, or an interrupted
      // run silently hides that a resource is unaddressable.
      expect(warn).toContain('1 skipped');

      // Neither record may be dropped: the skipped one because cdkd could not
      // address it, the not-yet-attempted one because it was never tried.
      expect(mockDeleteState).not.toHaveBeenCalled();
      expect(Object.keys(lastSavedState().resources).sort()).toEqual(['Later', 'Table']);
    }, 30_000);

    it('names no forged STACK in the interrupted summary (go-to-k/cdkd#3759)', async () => {
      mockProviderDelete.mockImplementation(async (logicalId: string) => {
        if (logicalId === 'Table') {
          capturedSigintHandlers.forEach((h) => h());
          return { outcome: 'skipped', reason: 'bad id' };
        }
        return undefined;
      });

      const result = await runDestroyForStack(
        FORGED_STACK,
        makeState({
          Later: res({ resourceType: 'AWS::S3::Bucket' }),
          Table: res({ dependencies: ['Later'] }),
        }),
        makeCtx()
      );

      expect(result.interrupted).toBe(true);
      const summary = lines(warnSpy).filter((l) => l.includes('⚠ Stack'));
      expect(summary).toHaveLength(1);
      expect(summary[0]).toMatch(
        /^⚠ Stack a stack name that is not a plain identifier destroy interrupted \(/
      );
      expect(summary[0]).not.toContain('--all --force');
    }, 30_000);
  });

  it('a skip on a RETRIED delete does not leak the previous attempt outcome', async () => {
    // First attempt throws a retryable error, second attempt skips. The
    // outcome must reflect the LAST attempt, not be lost by an assignment
    // that lives outside the retry loop.
    mockProviderDelete
      .mockRejectedValueOnce(new Error('Rate exceeded: Too Many Requests'))
      .mockResolvedValue({ outcome: 'skipped', reason: 'bad id' });

    const result = await runDestroyForStack('TestStack', makeState({ Table: res() }), makeCtx());

    expect(result.skippedCount).toBe(1);
    expect(result.deletedCount).toBe(0);
    expect(result.errorCount).toBe(0);
  }, 30_000);
});
