/**
 * Issue #2301 item 3 -- when a PRE-FLIGHT SAFETY GUARD cannot reach a verdict,
 * cdkd proceeds with the delete and used to say so ONLY through a
 * `logger.warn`. Console output does not survive the run, and the attack the
 * guards exist to catch works by DENYING the probe they depend on (an
 * `s3:GetBucketLocation` `Deny` in a bucket policy, settable by anyone holding
 * `s3:PutBucketPolicy` on the target) -- so afterwards, a destroy that
 * proceeded WITHOUT confirming its target was indistinguishable from one that
 * confirmed it.
 *
 * The fix has two surfaces and BOTH are asserted here: a
 * `RESOURCE_GUARD_INDETERMINATE` event in the durable `deployments/` stream,
 * and a counter on the per-stack destroy summary.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';
import type { DeploymentEvent } from '../../../src/types/deployment-events.js';

const infoSpy = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: infoSpy,
    warn: warnSpy,
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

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

import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';

const REGION = 'us-east-1';
const GUARD = {
  guard: 'cc-delete-region-identity',
  reason: 's3:GetBucketLocation on poisoned-bucket could not be answered: AccessDenied',
};

function res(extra: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: 'poisoned-bucket',
    resourceType: 'AWS::S3::Bucket',
    properties: {},
    attributes: {},
    dependencies: [],
    provisionedBy: 'cc-api',
    ...extra,
  };
}

function makeState(resources: Record<string, ResourceState>): StackState {
  return {
    version: 9,
    stackName: 'TestStack',
    region: REGION,
    resources,
    outputs: {},
    lastModified: 1,
  };
}

describe('runDestroyForStack guard-indeterminate accounting (issue #2301)', () => {
  const mockSaveState = vi.fn();
  const mockDeleteState = vi.fn();
  const mockProviderDelete = vi.fn();
  const recorded: DeploymentEvent[] = [];

  // `current` is what the under-lock re-read (#5220) sees; pass the same
  // StackState the case hands to `runDestroyForStack` so it matches (nothing
  // changed).
  function makeCtx(withRecorder = true, current?: StackState) {
    return {
      stateBackend: {
        saveState: mockSaveState,
        // go-to-k/cdkd#7710: no create-token ledger.
        loadCreateTokenLedger: vi.fn(async () => null),
        deleteState: mockDeleteState,
        getState: vi.fn(async () => (current ? { state: current, etag: 'e' } : null)),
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
      ...(withRecorder && {
        eventRecorder: {
          record: (event: DeploymentEvent) => {
            recorded.push(event);
          },
          finalize: vi.fn(),
        },
      }),
    };
  }

  // Counts in the summary are ANSI-colorized, so every assertion below reads
  // the stripped text -- matching what a user sees in a non-TTY CI log.
  // eslint-disable-next-line no-control-regex
  const stripAnsi = (s: string): string => s.replace(/\u001b\[[0-9;]*m/g, '');
  const lines = (spy: typeof infoSpy): string[] =>
    spy.mock.calls.flatMap((c) => stripAnsi(String(c[0])).split('\n'));
  const allInfo = (): string => lines(infoSpy).join('\n');
  const allWarn = (): string => lines(warnSpy).join('\n');
  const eventsOfType = (t: string): DeploymentEvent[] => recorded.filter((e) => e.eventType === t);

  beforeEach(() => {
    mockSaveState.mockReset().mockResolvedValue('"etag"');
    mockDeleteState.mockReset().mockResolvedValue(undefined);
    mockProviderDelete.mockReset();
    infoSpy.mockReset();
    warnSpy.mockReset();
    recorded.length = 0;
  });

  it('records RESOURCE_GUARD_INDETERMINATE with the guard id, the reason and the identifiers', async () => {
    mockProviderDelete.mockResolvedValue({ outcome: 'deleted', indeterminateGuards: [GUARD] });

    await runDestroyForStack('TestStack', makeState({ Bucket: res() }), makeCtx(true, makeState({ Bucket: res() })));

    const guardEvents = eventsOfType('RESOURCE_GUARD_INDETERMINATE');
    expect(guardEvents).toHaveLength(1);
    expect(guardEvents[0]).toMatchObject({
      stackName: 'TestStack',
      operation: 'DELETE',
      logicalId: 'Bucket',
      resourceType: 'AWS::S3::Bucket',
      provisionedBy: 'cc-api',
      physicalId: 'poisoned-bucket',
      guard: GUARD.guard,
      reason: GUARD.reason,
    });
    // No `error` block: nothing FAILED. A denied probe is the case this event
    // exists for, so dressing it as a failure would misdescribe it.
    expect(guardEvents[0]).not.toHaveProperty('error');
    // ...and no `durationMs` either: the guard ran BEFORE the delete, so the
    // resource's elapsed time is not this row's duration. `toMatchObject` above
    // cannot see an EXTRA field, so the absence needs its own assertion.
    expect(guardEvents[0]).not.toHaveProperty('durationMs');
  });

  it('emits the guard event ALONGSIDE RESOURCE_SUCCEEDED, not instead of it', async () => {
    // The design decision under test. Emitting instead-of would leave the
    // resource's RESOURCE_STARTED with no terminal row, and would contradict
    // the run summary, whose `counts.deleted` is driven by `deletedCount` --
    // which a suppressed guard deliberately does not touch.
    mockProviderDelete.mockResolvedValue({ outcome: 'deleted', indeterminateGuards: [GUARD] });

    const result = await runDestroyForStack('TestStack', makeState({ Bucket: res() }), makeCtx(true, makeState({ Bucket: res() })));

    expect(eventsOfType('RESOURCE_SUCCEEDED')).toHaveLength(1);
    expect(eventsOfType('RESOURCE_GUARD_INDETERMINATE')).toHaveLength(1);
    expect(result.deletedCount).toBe(1);
    // Ordering is part of the contract a reader of the stream sees: the guard
    // ran BEFORE the delete, so its row precedes the outcome row.
    const types = recorded.map((e) => e.eventType);
    expect(types.indexOf('RESOURCE_GUARD_INDETERMINATE')).toBeLessThan(
      types.indexOf('RESOURCE_SUCCEEDED')
    );
  });

  it('counts the guard WITHOUT touching any outcome counter, and still deletes the state file', async () => {
    // Orthogonality is the whole point: a guard that could not answer says
    // nothing about whether the resource was addressed. If this ever moved
    // `skippedCount`, `cdkd destroy` would exit 2 and preserve state over a
    // destroy that completed -- turning an observability fix into a breakage.
    mockProviderDelete.mockResolvedValue({ outcome: 'deleted', indeterminateGuards: [GUARD] });

    const result = await runDestroyForStack('TestStack', makeState({ Bucket: res() }), makeCtx(true, makeState({ Bucket: res() })));

    expect(result.guardIndeterminateCount).toBe(1);
    expect(result.deletedCount).toBe(1);
    expect(result.skippedCount).toBe(0);
    expect(result.errorCount).toBe(0);
    expect(result.retainedCount).toBe(0);
    expect(mockDeleteState).toHaveBeenCalled();
  });

  it('renders the count on the CLEAN-destroy summary line, which is the arm this case reaches', async () => {
    mockProviderDelete.mockResolvedValue({ outcome: 'deleted', indeterminateGuards: [GUARD] });

    await runDestroyForStack('TestStack', makeState({ Bucket: res() }), makeCtx(true, makeState({ Bucket: res() })));

    expect(allInfo()).toContain('Stack TestStack destroyed');
    expect(allInfo()).toContain('1 unverified');
  });

  it('names the resource and points at the durable record in an aggregate warning', async () => {
    mockProviderDelete.mockResolvedValue({ outcome: 'deleted', indeterminateGuards: [GUARD] });

    await runDestroyForStack('TestStack', makeState({ Bucket: res() }), makeCtx(true, makeState({ Bucket: res() })));

    const warned = allWarn();
    expect(warned).toContain('pre-flight safety check(s) could NOT be completed');
    expect(warned).toContain('Bucket');
    expect(warned).toContain('cdkd events TestStack');
    expect(warned).toContain('RESOURCE_GUARD_INDETERMINATE');
  });

  it('names no logical id that could forge the `Read them with:` line (go-to-k/cdkd#3759)', async () => {
    mockProviderDelete.mockResolvedValue({ outcome: 'deleted', indeterminateGuards: [GUARD] });
    const forgedId = 'Bucket\nRead them with: cdkd destroy --all --force #';
    const state = makeState({ [forgedId]: res() });

    await runDestroyForStack('TestStack', state, makeCtx(true, state));

    const warned = allWarn();
    expect(warned).toContain('pre-flight safety check(s) could NOT be completed');
    expect(warned).toContain('a logical id that is not a plain identifier');
    expect(warned).not.toContain('--all --force');
    expect(warned.split('\n').filter((l) => l.startsWith('Read them with:'))).toEqual([
      'Read them with: cdkd events TestStack',
    ]);
  });

  it('withholds a forged STACK from `Read them with:` and explains the hole (go-to-k/cdkd#3759)', async () => {
    // The padded spelling renders exactly, so only `plainIdent` withholds it.
    for (const forgedStack of [
      'TestStack\nRead them with: cdkd destroy --all --force #',
      `TestStack${' '.repeat(60)}Read them with: cdkd destroy --all --force #`,
    ]) {
      warnSpy.mockClear();
      mockProviderDelete.mockResolvedValue({ outcome: 'deleted', indeterminateGuards: [GUARD] });

      await runDestroyForStack(forgedStack, makeState({ Bucket: res() }), makeCtx(true, makeState({ Bucket: res() })));

      const warned = allWarn();
      // Positive control: the aggregate warning ran.
      expect(warned).toContain('pre-flight safety check(s) could NOT be completed');
      expect(warned.split('\n').filter((l) => l.startsWith('Read them with:'))).toEqual([
        "Read them with: cdkd events '<stack>'",
      ]);
      // Only the clause names the listing command; before the labelled line.
      expect(warned).toContain("This stack's name");
      const clause = warned.indexOf("list the records as stored with 'cdkd state list --long'");
      expect(clause).toBeGreaterThan(-1);
      expect(clause).toBeLessThan(warned.indexOf('\nRead them with:'));
    }
    // Positive control: a plain name gets the named command and no clause.
    warnSpy.mockClear();
    mockProviderDelete.mockResolvedValue({ outcome: 'deleted', indeterminateGuards: [GUARD] });
    await runDestroyForStack('TestStack', makeState({ Bucket: res() }), makeCtx(true, makeState({ Bucket: res() })));
    expect(allWarn()).toMatch(/^Read them with: cdkd events TestStack$/m);
    expect(allWarn()).not.toContain('cdkd state list --long');
  });

  it('leaves an ordinary destroy byte-identical: no event, no counter, no suffix', async () => {
    // The negative control. A guard arm that fired on everything would satisfy
    // every positive assertion above while making the new row meaningless.
    mockProviderDelete.mockResolvedValue(undefined);

    const result = await runDestroyForStack('TestStack', makeState({ Bucket: res() }), makeCtx(true, makeState({ Bucket: res() })));

    expect(result.guardIndeterminateCount).toBe(0);
    expect(eventsOfType('RESOURCE_GUARD_INDETERMINATE')).toHaveLength(0);
    expect(allInfo()).toContain('Stack TestStack destroyed');
    expect(allInfo()).not.toContain('unverified');
    expect(allWarn()).not.toContain('pre-flight safety check');
  });

  it('records a guard reported ALONGSIDE a skip, and still counts the skip as a skip', async () => {
    mockProviderDelete.mockResolvedValue({
      outcome: 'skipped',
      reason: 'malformed physicalId in state',
      indeterminateGuards: [GUARD],
    });

    const result = await runDestroyForStack('TestStack', makeState({ Bucket: res() }), makeCtx(true, makeState({ Bucket: res() })));

    expect(result.skippedCount).toBe(1);
    expect(result.deletedCount).toBe(0);
    expect(result.guardIndeterminateCount).toBe(1);
    expect(eventsOfType('RESOURCE_GUARD_INDETERMINATE')).toHaveLength(1);
    expect(eventsOfType('RESOURCE_SKIPPED')).toHaveLength(1);
  });

  it('counts each guard once per resource, across resources', async () => {
    const second = { guard: 'cc-delete-region-identity', reason: 'no region on record' };
    mockProviderDelete.mockImplementation((logicalId: string) =>
      Promise.resolve({
        outcome: 'deleted',
        indeterminateGuards: logicalId === 'Bucket' ? [GUARD] : [second],
      })
    );

    const state1 = makeState({ Bucket: res(), Other: res({ physicalId: 'other-bucket' }) });
    const result = await runDestroyForStack('TestStack', state1, makeCtx(true, state1));

    expect(result.guardIndeterminateCount).toBe(2);
    expect(eventsOfType('RESOURCE_GUARD_INDETERMINATE')).toHaveLength(2);
    expect(allWarn()).toContain('Bucket');
    expect(allWarn()).toContain('Other');
  });

  it('still counts and warns when NO recorder is supplied (a nested-stack child)', async () => {
    // `NestedStackProvider.delete` threads no `eventRecorder` into a child's
    // destroy, so the summary is the ONLY surface it has. Reading the count off
    // the recorder would have left that path silently unguarded.
    mockProviderDelete.mockResolvedValue({ outcome: 'deleted', indeterminateGuards: [GUARD] });

    const state2 = makeState({ Bucket: res() });
    const result = await runDestroyForStack('TestStack', state2, makeCtx(false, state2));

    expect(result.guardIndeterminateCount).toBe(1);
    expect(recorded).toHaveLength(0);
    expect(allInfo()).toContain('1 unverified');

    // ...and the warning must NOT send this caller to `cdkd events`. Nothing
    // wrote a `deployments/` object on this path, so that pointer lands on an
    // empty command and reads as cdkd having LOST the record -- worse than
    // saying less. The recorder-present twin above asserts the opposite
    // polarity, which is what makes this pair a discrimination rather than two
    // restatements.
    const warned = allWarn();
    expect(warned).not.toContain('cdkd events TestStack');
    expect(warned).toContain('this run wrote no deployment events');
    // Names the one caller that threads no recorder. `cdkd state destroy` used
    // to be the other (go-to-k/cdkd#2423) and now records events, so naming it
    // would send its user to look for a gap that is closed.
    expect(warned).toContain('nested-stack child');
    expect(warned).not.toContain('state destroy');
    expect(warned).toContain('pre-flight safety check(s) could NOT be completed');
  });

  it('renders the count on the PARTIALLY-destroyed arm too, not only the clean one', async () => {
    // The suffix is interpolated into four different summary templates and only
    // the clean-destroy arm was asserted, so a typo in any of the other three
    // would ship silently. This is the arm an operator is most likely to be
    // reading closely -- something already went wrong -- and it is exactly
    // where a suppressed guard must not be the thing that got dropped.
    mockProviderDelete
      .mockResolvedValueOnce({ outcome: 'deleted', indeterminateGuards: [GUARD] })
      .mockRejectedValueOnce(new Error('AccessDenied'));

    const state3 = makeState({ Bucket: res(), Other: res({ physicalId: 'other-bucket' }) });
    const result = await runDestroyForStack('TestStack', state3, makeCtx(true, state3));

    expect(result.guardIndeterminateCount).toBe(1);
    expect(result.errorCount).toBe(1);
    const summary = allWarn();
    expect(summary).toContain('partially destroyed');
    expect(summary).toContain('1 unverified');
    // Orthogonality, on the arm where it is easiest to get wrong: the guard
    // neither became an error nor absorbed one.
    expect(summary).toContain('1 errors');
  });

  it('DROPS a malformed guard entry rather than counting an unactionable row', async () => {
    mockProviderDelete.mockResolvedValue({
      outcome: 'deleted',
      indeterminateGuards: [{ guard: '', reason: '' }],
    });

    const result = await runDestroyForStack('TestStack', makeState({ Bucket: res() }), makeCtx(true, makeState({ Bucket: res() })));

    expect(result.guardIndeterminateCount).toBe(0);
    expect(eventsOfType('RESOURCE_GUARD_INDETERMINATE')).toHaveLength(0);
  });
});
