import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { readdirSync, readFileSync } from 'node:fs';
import { setStdinIsTty } from '../../../stdin-tty.js';
import type { StackState } from '../../../../src/types/state.js';
import { noteTokenCreated } from '../../../../src/provisioning/providers/create-token-ledger.js';

vi.mock('../../../../src/utils/logger.js', () => {
  const l = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn(), child: () => l };
  return { getLogger: () => l };
});

vi.mock('../../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

// A ProviderRegistry stub whose getProviderFor returns a shared spyable
// provider so the replay path (CREATE delete / UPDATE update) can be driven.
const replayProvider = {
  delete: vi.fn(async (_logicalId: string, ..._rest: unknown[]): Promise<void> => undefined),
  update: vi.fn(
    async (_logicalId: string, ..._rest: unknown[]): Promise<{ physicalId: string; wasReplaced?: boolean }> => ({
      physicalId: 'p',
    })
  ),
  // go-to-k/cdkd#4658: a journaled orphan's live identity matches its token.
  // Offered only for the types whose real provider implements it (below).
  resourceIdentity: vi.fn(async (): Promise<unknown> => 'created-token'),
};
vi.mock('../../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: ({ resourceType }: { resourceType: string }) => ({
      provider: [
        'AWS::Kinesis::Stream',
        'AWS::RDS::DBCluster',
        'AWS::RDS::DBInstance',
        'AWS::DocDB::DBCluster',
        'AWS::DocDB::DBInstance',
        'AWS::Neptune::DBCluster',
        'AWS::Neptune::DBInstance',
      ].includes(resourceType)
        ? replayProvider
        : { delete: replayProvider.delete, update: replayProvider.update },
    }),
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));

// The `AWS::EC2::Volume` + `DeletionPolicy: Snapshot` plan cases reach the
// pre-delete snapshot dispatcher, which would otherwise issue REAL EC2
// DescribeSnapshots / CreateSnapshot calls (or pay IMDS timeouts on a
// credential-less CI). The type sets / identifier builder / refusal factories
// stay REAL so the label cases still pin the actual routing matrix.
vi.mock('../../../../src/provisioning/final-snapshot.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../../src/provisioning/final-snapshot.js')>();
  return {
    ...actual,
    createPreDeleteFinalSnapshot: vi.fn(async () => 'snap-unit'),
  };
});
// go-to-k/cdkd#6047: the live read-replica read, stubbed so no case reaches a
// real RDS client (it answers a standalone instance).
vi.mock('../../../../src/provisioning/providers/rds/read-replica.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../../../src/provisioning/providers/rds/read-replica.js')
    >();
  return { ...actual, describeDBInstanceInRegion: vi.fn(async () => ({})) };
});

const nestedCtx = vi.hoisted(() => ({ last: undefined as Record<string, unknown> | undefined }));
vi.mock('../../../../src/provisioning/nested-stack-context.js', () => ({
  getCurrentNestedStackContext: () => undefined,
  withNestedStackContext: (ctx: Record<string, unknown>, fn: () => unknown) => {
    nestedCtx.last = ctx;
    return fn();
  },
}));

vi.mock('../../../../src/provisioning/resource-name.js', () => ({
  fallbackNamePathFor: () => undefined,
  // go-to-k/cdkd#5064 phase 2: a replay binds the record's name generation.
  withNameGeneration: (_binding: unknown, fn: () => unknown) => fn(),
  isNameGeneration: (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
  stackInstanceNameSuffix: () => '000000000000',
  withStackScope: (_name: string, fn: () => unknown) => fn(),
  withSkipPrefix: (_skip: boolean, fn: () => unknown) => fn(),
  getCurrentSkipPrefix: () => true,
  // The rollback masker reads the type's name property (issue #4037).
  explicitNamePropertyFor: () => undefined,
}));

vi.mock('../../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn().mockResolvedValue(undefined) }),
}));

// readline: this file drives `rollbackCommand`'s confirmation prompt, which
// every other case in it skips via `force: true`. Mocked so the TTY control
// below can answer it, and so a REGRESSION (the guard removed from
// `confirmOrRefuse`) reds the refusal case by CONSTRUCTING an interface
// rather than hanging. The hang itself is fenced against REAL readline in
// `tests/unit/cli/non-interactive-confirm-guards.test.ts`.
const readlineQuestion = vi.hoisted(() => vi.fn<(p: string) => Promise<string>>());
const readlineClose = vi.hoisted(() => vi.fn());
const createInterfaceMock = vi.hoisted(() =>
  vi.fn(() => ({ question: readlineQuestion, close: readlineClose }))
);
vi.mock('node:readline/promises', () => ({ createInterface: createInterfaceMock }));

const setupMock = vi.fn();
vi.mock('../../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../../src/cli/commands/state.js')>(
    '../../../../src/cli/commands/state.js'
  );
  return {
    ...actual,
    setupStateBackend: (...args: unknown[]) => setupMock(...args),
  };
});

import { displayIdent, displayStackName, cutMarker } from '../../../../src/utils/display-safe.js';
import {
  backendErrorText,
  rerunRollback,
  rollbackCommand,
} from '../../../../src/cli/commands/rollback.js';
import { CdkdError, PartialFailureError } from '../../../../src/utils/error-handler.js';
import {
  PASTE_PAYLOADS,
  expectNoCommandBesideDisplay,
  expectOnlyDisplayResidual,
  spansThatRun,
  withPasteDir,
} from '../../utils/paste-harness.js';
import { readAtKeyRegion } from '../../_state-read-double.js';

interface FakeBackend {
  listStacks: ReturnType<typeof vi.fn>;
  listRawKeys: ReturnType<typeof vi.fn>;
  getState: ReturnType<typeof vi.fn>;
  loadRollbackJournal: ReturnType<typeof vi.fn>;
  purgeRollbackJournalVersions: ReturnType<typeof vi.fn>;
  rollbackJournalReadAbsent: ReturnType<typeof vi.fn>;
  warmConnections: ReturnType<typeof vi.fn>;
  saveState: ReturnType<typeof vi.fn>;
  addRollbackJournalEvidence: ReturnType<typeof vi.fn>;
  popRollbackJournalSegment: ReturnType<typeof vi.fn>;
  setRollbackJournalFailedOperations: ReturnType<typeof vi.fn>;
  deleteState: ReturnType<typeof vi.fn>;
  deleteRollbackJournal: ReturnType<typeof vi.fn>;
  readOwnStateWrite: ReturnType<typeof vi.fn>;
  stackRef: ReturnType<typeof vi.fn>;
  listTopLevelPrefixes?: ReturnType<typeof vi.fn>;
  listNestedStackNames?: ReturnType<typeof vi.fn>;
  getRegistryMarker?: ReturnType<typeof vi.fn>;
  claimRegistryMarker?: ReturnType<typeof vi.fn>;
  setCustomResourceResponseBucket?: ReturnType<typeof vi.fn>;
  loadCreateTokenLedger?: ReturnType<typeof vi.fn>;
  saveCreateTokenLedger?: ReturnType<typeof vi.fn>;
}

/**
 * Lock spies hoisted out of `installSetup` so a case can assert them.
 * `cdkd rollback` acquires the stack lock BEFORE its confirmation prompt, so
 * the refusal has to release it on the way out -- the guarantee
 * `docs/cli-destroy.md` states for all four commands that hold a lock at
 * their prompt. A stuck lock blocks every other session against that stack,
 * which is a worse outcome than the run that failed. Re-created per test in
 * `installSetup` so counts do not accumulate across cases.
 */
let mockAcquireLockWithRetry: ReturnType<typeof vi.fn>;
let mockReleaseLock: ReturnType<typeof vi.fn>;
/** The top-level lock the nested pending-record judgement reads (issue #3754). */
let mockGetLockInfo: ReturnType<typeof vi.fn>;

function installSetup(backend: Partial<FakeBackend>): FakeBackend {
  mockAcquireLockWithRetry = vi.fn().mockResolvedValue(undefined);
  mockReleaseLock = vi.fn().mockResolvedValue(undefined);
  mockGetLockInfo = vi.fn().mockResolvedValue(null);
  const full: FakeBackend = {
    listTopLevelPrefixes: vi.fn().mockResolvedValue([]),
    getRegistryMarker: vi.fn().mockResolvedValue(null),
    claimRegistryMarker: vi.fn().mockResolvedValue('claimed'),
    listStacks: vi.fn().mockResolvedValue([]),
    listRawKeys: vi.fn().mockResolvedValue([]),
    getState: vi.fn().mockResolvedValue(null),
    loadRollbackJournal: vi.fn().mockResolvedValue(null),
    purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
    rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
    warmConnections: vi.fn().mockResolvedValue(undefined),
    saveState: vi.fn().mockResolvedValue('etag-1'),
    addRollbackJournalEvidence: vi.fn(async () => undefined),
    popRollbackJournalSegment: vi.fn().mockResolvedValue(0),
    setRollbackJournalFailedOperations: vi.fn().mockResolvedValue(undefined),
    deleteState: vi.fn().mockResolvedValue(undefined),
    // go-to-k/cdkd#7704: no ledger, so nothing holds the emptied record.
    loadCreateTokenLedger: vi.fn(async () => null),
    deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
    // go-to-k/cdkd#7523: a failed save's retry finds this run's own write
    // (the lost-response case), unless a case says otherwise.
    readOwnStateWrite: vi.fn().mockResolvedValue({ kind: 'own', etag: 'etag-own' }),
    stackRef: vi.fn((stack: string, region: string) => `${stack} (${region})`),
    ...backend,
  };
  setupMock.mockResolvedValue({
    stateBackend: full,
    lockManager: {
      acquireLockWithRetry: mockAcquireLockWithRetry,
      releaseLock: mockReleaseLock,
      getLockInfo: mockGetLockInfo,
    },
    awsClients: {},
    region: 'us-east-1',
    bucket: 'b',
    prefix: 'cdkd',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
    dispose: vi.fn(),
  });
  return full;
}

const baseOpts = { statePrefix: 'cdkd', verbose: false, force: true };

/**
 * `cdkd rollback`'s source: `rollback.ts` plus every module under `rollback/`
 * (go-to-k/cdkd#5835), read recursively, with the import and re-export
 * statements the split added removed, so a reference total still counts uses
 * and declarations rather than the modules' wiring. Order-free: the fences
 * below count and match; none reads an order.
 */
function rollbackFamilySource(): string {
  const entry = new URL('../../../../src/cli/commands/rollback.ts', import.meta.url);
  const dir = new URL('../../../../src/cli/commands/rollback/', import.meta.url);
  const modules = readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ts'))
    .map((name) => new URL(name.split('\\').join('/'), dir));
  // Floor: a derivation that lost the directory would read the entry alone.
  expect(modules.length).toBeGreaterThan(2);
  return [entry, ...modules]
    .map((file) => {
      const text = readFileSync(file, 'utf8');
      // Per-file floor: a module read as nothing cannot pass for one read.
      expect(text.trim().length, String(file)).toBeGreaterThan(0);
      return text.replace(/^(?:import|export) (?:type )?\{[^}]*\} from '[^']+';$/gm, '');
    })
    .join('\n');
}

/**
 * `safeStack` renders in `src/cli/commands/rollback.ts` and the modules under
 * `rollback/`: every place a cdkd
 * state-record STACK NAME reaches a message. A LITERAL, not a number derived
 * from the file it guards -- a population computed from the subject cannot
 * notice the subject shrinking.
 */
// Three of the twelve were the `cdkd rollback <stack>` retry hints; since
// go-to-k/cdkd#3436 the name reaches those through `pasteableCommand`'s gate on
// a labelled line instead of through `safeStack` inside prose quotes, so they
// are no longer renders of this helper.
//
// Went 9 -> 10 in go-to-k/cdkd#3370: the divergent-record-region refusal names
// the stack it will not roll back.
//
// Went 10 -> 8 in go-to-k/cdkd#3760: the multi-journal candidate list and the
// lock-release warning name a stack through `plainOrDescribed` /
// `quotedOrDescribed`, since each is printed near a labelled command line.
//
// Went 8 -> 11 in go-to-k/cdkd#3754: the refusal of a journal holding a nested
// child's pending record names the child and its parent, and the plan preview
// names the nested child whose journal a row's revert replays.
//
// Went 11 -> 12 in the same issue's review round: the refusal of a plain
// rollback over a failed nested child names that child.
//
// Went 12 -> 13 in the parent review round: the pending-record refusal names
// the stack, the parent whose journal it could not read, and the top-level
// stack to roll back (one render more than the parent-only wording).
//
// Went 13 -> 11 in go-to-k/cdkd#3950's S1 rows: the divergent-record-region
// refusal and the nothing-to-roll-back error carry a remedy, so they name the
// stack through `plainOrDescribed`, which caps at the stack-ref width itself.
//
// Went 11 -> 10 in go-to-k/cdkd#4214: the nested-child refusal names the child
// through `plainOrDescribed`, beside its `--revert-failed` remedy.
//
// Went 10 -> 5 in go-to-k/cdkd#3760's rollback rows: the plan header, the
// prompt and both completion lines name the stack through `stackRegionShown`,
// and the nested-child plan preview through `plainOrDescribed`, since each is
// printed in a run that can end in a `Re-run with:` row.
const EXPECTED_STACK_NAME_RENDERS = 5;

/**
 * Bare `safe` references in the same file -- 1 declaration plus every render of
 * a region, logical id, resource type or change type, none of which needs the
 * wider stack-name cap. Exact, so a stack name ADDED through the weak helper
 * moves a number instead of slipping past a pattern.
 *
 * Went 59 -> 58 in go-to-k/cdkd#3397: the `--role-arn` note moved OFF `safe()`
 * onto `safeRoleArn()`, because an AWS-legal role ARN reaches 613 code points
 * and the 255 default was cutting it inside the sentence that names it. That is
 * the fence behaving as designed -- it refused the first cut of that fix, which
 * spelled the cap inline at the site, and the refusal is what produced the
 * named helper.
 *
 * Went 58 -> 62 in go-to-k/cdkd#2668: the plan labels render a replacement's
 * OLD type beside its new one (`replacementTypes`), plus the two new labels
 * (`refuse-replacement-routing`, `skip-failed-type-change`). All resource types
 * and logical ids; no stack name among them.
 *
 * Went 62 -> 63 in go-to-k/cdkd#3370: the divergent-record-region refusal
 * renders the KEY's region beside the stack it names.
 *
 * Went 63 -> 61 in go-to-k/cdkd#3760: the candidate list and the lock-release
 * warning name a region through `plainOrDescribed`.
 *
 * Went 61 -> 63 in go-to-k/cdkd#3754: the nested-pending refusal renders the
 * region, and the nested plan preview renders a failed read's error text.
 *
 * Went 63 -> 65 in its parent review round: the pending-record judgement
 * renders the error text of an unreadable parent journal and of an unreadable
 * top-level lock, plus the region in its refusal.
 *
 * Went 65 -> 63 in the next round: those two error texts render through
 * `backendErrorText`, like every other backend error in the file.
 *
 * Went 63 -> 61 in go-to-k/cdkd#3950's S1 rows: the same two messages name
 * their region through `plainOrDescribed`.
 */
//
// Went 61 -> 54 in go-to-k/cdkd#4214: the `left as-is` label and the two
// Snapshot delete labels name their journal values through `logicalIdShown` /
// `resourceTypeShown` / `plainOrDescribed`, beside `--revert-failed` and
// `--skip-final-snapshot`.
//
// Went 54 -> 50 in go-to-k/cdkd#3760's rollback rows: the plan header, the
// prompt and both completion lines name their region through
// `stackRegionShown`.
//
// Went 50 -> 49 in its parent review round: the nested-child preview's
// failed-read line renders the backend's error through `backendErrorText`,
// which withholds text re-spelling a padded child name.
//
// 49 -> 50 (go-to-k/cdkd#2631): the plan label for a replacement whose old
// delete was not confirmed renders the op's logical id, as its siblings do.
//
// 50 -> 49 with no render change (go-to-k/cdkd#5835): the one-file count also
// matched the `'../../utils/display-safe.js'` import path, and the split's
// family read drops import statements (`rollbackFamilySource`), so that
// non-reference no longer counts. Every `safe` reference is where it was.
//
// 49 -> 51 (go-to-k/cdkd#6101): the `restore-policies` plan label renders the
// op's logical id and type, as the `revert` row does.
//
// 51 -> 52 (go-to-k/cdkd#7421): the first-deploy refusal renders the logical
// ids of the in-flight creates whose outcome is unknown.
//
// 52 -> 53 (go-to-k/cdkd#7726): the `skip-failed-mismatch` plan label renders
// the op's change type (a failed UPDATE takes it too now), as the
// `skip-failed-noop` row does.
// 53 -> 55 (go-to-k/cdkd#9435): the `refuse-stale-update` label renders the op's logical id and
// type.
// 55 -> 57 (go-to-k/cdkd#9446): the plan's held-reversal label renders the op's logical id and
// type.
// 57 -> 59 (go-to-k/cdkd#9446): the plan's run-time-decided label renders the op's logical id and
// type.
// 59 -> 61 (go-to-k/cdkd#9713): the plan row of a moved custom-resource id renders the op's
// logical id and type.
// 61 -> 62 (go-to-k/cdkd#9562): the plan's link-stop line renders the logical ids the run skips.
const EXPECTED_SAFE_REFERENCES = 62;

/**
 * Bare `safeRoleArn` references -- 1 declaration plus the role-ARN renders of
 * the `--role-arn` note on the journal's newest segment.
 *
 * A THIRD exact total rather than folding ARNs into one of the two above, for
 * the reason the `safe` note gives about stack names: a shared count is
 * satisfied by a render moving between helpers, and moving an ARN onto the
 * 255-code-point helper is exactly the regression this file now guards.
 */
//
// Went 1 -> 2 in go-to-k/cdkd#4214: the note tests the render against the raw
// value before naming it beside `--role-arn`, and describes it otherwise.
const EXPECTED_ROLE_ARN_RENDERS = 2;

/** A journal + state pair with ONE replayable CREATE, enough to reach the prompt. */
function installOneCreateSegment(stackName = 'S'): FakeBackend {
  const createOp = {
    logicalId: 'Bucket',
    changeType: 'CREATE',
    resourceType: 'AWS::S3::Bucket',
    physicalId: 'phys-Bucket',
  };
  return installSetup({
    listStacks: vi.fn().mockResolvedValue([{ stackName, region: 'us-east-1' }]),
    getState: vi.fn().mockResolvedValue({
      state: {
        version: 8,
        stackName,
        region: 'us-east-1',
        resources: {
          Bucket: {
            physicalId: 'phys-Bucket',
            resourceType: 'AWS::S3::Bucket',
            properties: {},
            attributes: {},
            dependencies: [],
          },
        },
        outputs: {},
        lastModified: 1,
      },
      etag: 'e0',
    }),
    loadRollbackJournal: vi.fn().mockResolvedValue({
      journalVersion: 1,
      stackName,
      region: 'us-east-1',
      segments: [
        { timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [createOp] },
      ],
    }),
  });
}

describe('rollbackCommand', () => {
  let originalIsTTY: boolean | undefined;
  beforeEach(() => {
    originalIsTTY = process.stdin.isTTY;
    vi.clearAllMocks();
  });
  afterEach(() => setStdinIsTty(originalIsTTY));

  /**
   * Issue [#2275](https://github.com/go-to-k/cdkd/issues/2275), the ROUTING
   * half — the ONE site that had none.
   *
   * `tests/unit/cli/non-interactive-confirm-guards.test.ts` probes this
   * command's prompt HELPER directly; what a helper-level probe cannot see is
   * whether the COMMAND's own call site still reaches it. Every OTHER case in
   * this file (and in `tests/unit/cli/rollback-lock-release-ordering.test.ts`)
   * hardcodes `force: true` via `baseOpts`, so `skipConfirmation` is true and
   * the prompt is never reached by any of them — the guard could be deleted
   * from `rollback.ts` and both suites would stay green.
   *
   * `force: false, yes: false` is what makes the gate live. The pair below is
   * a two-sided fence: this one asserts the refusal happens BEFORE an
   * interface exists, and the TTY control asserts the site is still reached
   * with its shipped `(y/N): ` suffix — so neither a deleted guard nor a
   * guard that refuses unconditionally survives both.
   */
  it("replays under the stack's create-token ledger: a Retain it honours rotates it (go-to-k/cdkd#4438)", async () => {
    const op = {
      logicalId: 'Fs',
      changeType: 'CREATE',
      resourceType: 'AWS::EFS::FileSystem',
      physicalId: 'fs-1',
    };
    const backend = installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({
        state: {
          version: 8,
          stackName: 'S',
          region: 'us-east-1',
          resources: {
            Fs: {
              physicalId: 'fs-1',
              resourceType: 'AWS::EFS::FileSystem',
              properties: {},
              attributes: {},
              dependencies: [],
              deletionPolicy: 'Retain',
            },
          },
          outputs: {},
          lastModified: 1,
        },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [
          { timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [op] },
        ],
      }),
      loadCreateTokenLedger: vi.fn().mockResolvedValue({
        ledgerVersion: 1,
        nonce: 'n-0',
        sent: { Fs: { base: 'b', token: 't', firstSentAt: 1 } },
      }),
      saveCreateTokenLedger: vi.fn().mockResolvedValue(undefined),
    });

    await rollbackCommand('S', { ...baseOpts }).catch(() => undefined);

    expect(backend.loadCreateTokenLedger).toHaveBeenCalledWith('S', 'us-east-1');
    const [stack, region, doc] = backend.saveCreateTokenLedger!.mock.calls[0]!;
    expect([stack, region]).toEqual(['S', 'us-east-1']);
    expect(doc.nonce).not.toBe('n-0');
    expect(doc.sent.Fs).toBeUndefined();
  });

  it('writes what a create the replay sent returned, though the replay then fails (go-to-k/cdkd#9145)', async () => {
    const op = {
      logicalId: 'Fs',
      changeType: 'CREATE',
      resourceType: 'AWS::EFS::FileSystem',
      physicalId: 'fs-1',
    };
    const backend = installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({
        state: {
          version: 8,
          stackName: 'S',
          region: 'us-east-1',
          resources: {
            Fs: {
              physicalId: 'fs-1',
              resourceType: 'AWS::EFS::FileSystem',
              properties: {},
              attributes: {},
              dependencies: [],
            },
          },
          outputs: {},
          lastModified: 1,
        },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [
          { timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [op] },
        ],
      }),
      loadCreateTokenLedger: vi.fn().mockResolvedValue({
        ledgerVersion: 1,
        nonce: 'n-0',
        sent: { Fs: { base: 'b', token: 't', firstSentAt: 1 } },
      }),
      saveCreateTokenLedger: vi.fn().mockResolvedValue(undefined),
    });

    replayProvider.delete.mockImplementationOnce(async () => {
      noteTokenCreated('t', 'AWS::EFS::FileSystem', 'fs-9');
      throw new Error('refused');
    });
    await rollbackCommand('S', { ...baseOpts }).catch(() => undefined);

    expect(backend.saveCreateTokenLedger!.mock.calls.at(-1)![2].sent.Fs).toMatchObject({
      token: 't',
      createdId: 'fs-9',
    });
  });

  it('REFUSES a non-interactive run when neither --force nor --yes is passed', async () => {
    setStdinIsTty(undefined);
    const backend = installOneCreateSegment();

    const err = await rollbackCommand('S', {
      ...baseOpts,
      force: false,
      yes: false,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(CdkdError);
    expect((err as CdkdError).code).toBe('NON_INTERACTIVE_CONFIRM');
    expect((err as Error).message).toContain('The cdkd rollback confirmation prompt cannot run');
    expect((err as Error).message).toContain('--force');
    expect((err as Error).message).toContain('-y / --yes');
    // Refused BEFORE the interface exists, which is the whole point: there is
    // no window in which a never-settling question could be awaited.
    expect(createInterfaceMock).not.toHaveBeenCalled();
    expect(readlineQuestion).not.toHaveBeenCalled();
    // Nothing replayed, nothing persisted, journal untouched.
    expect(replayProvider.delete).not.toHaveBeenCalled();
    expect(replayProvider.update).not.toHaveBeenCalled();
    expect(backend.saveState).not.toHaveBeenCalled();
    expect(backend.popRollbackJournalSegment).not.toHaveBeenCalled();
    expect(backend.deleteState).not.toHaveBeenCalled();
    // ...and the lock taken before the prompt is handed back, not leaked.
    expect(mockAcquireLockWithRetry).toHaveBeenCalledTimes(1);
    expect(mockReleaseLock).toHaveBeenCalledTimes(1);
  });

  it('still PROMPTS on a TTY, with its shipped (y/N): suffix, and a decline stops it', async () => {
    // The other half of the fence. Without it a guard that refused
    // unconditionally — or a call site deleted outright — would satisfy the
    // case above while breaking every interactive run. It also pins the
    // SUFFIX, which is user-visible output only this site and
    // `cdkd state orphan` spell as `(y/N): `.
    setStdinIsTty(true);
    readlineQuestion.mockResolvedValue('n');
    const backend = installOneCreateSegment();

    await expect(
      rollbackCommand('S', { ...baseOpts, force: false, yes: false })
    ).resolves.toBeUndefined();

    expect(readlineQuestion).toHaveBeenCalledTimes(1);
    expect((readlineQuestion.mock.calls as unknown[][])[0]![0]).toBe("Roll back S (us-east-1)? (y/N): ");
    // A decline is a different outcome from a refusal, reached through the
    // same code: the command returns cleanly and replays nothing.
    expect(replayProvider.delete).not.toHaveBeenCalled();
    expect(backend.popRollbackJournalSegment).not.toHaveBeenCalled();
  });

  it('no arg + no journals → returns without error', async () => {
    installSetup({ listRawKeys: vi.fn().mockResolvedValue([]) });
    await expect(rollbackCommand(undefined, { ...baseOpts })).resolves.toBeUndefined();
  });

  it('no arg + multiple journals → throws multi-candidate error', async () => {
    installSetup({
      listRawKeys: vi.fn().mockResolvedValue([
        'cdkd/A/us-east-1/rollback-journal.json',
        'cdkd/B/us-east-1/rollback-journal.json',
      ]),
    });
    await expect(rollbackCommand(undefined, { ...baseOpts })).rejects.toThrow(/Multiple stacks/);
  });

  it('no arg: a nested child journal whose parent also has one is not a separate candidate (#3754)', async () => {
    const backend = installSetup({
      listRawKeys: vi.fn().mockResolvedValue([
        'cdkd/A/us-east-1/rollback-journal.json',
        'cdkd/A~Child/us-east-1/rollback-journal.json',
      ]),
    });
    // Resolves to `A` alone, so it proceeds to A's journal load instead of
    // refusing with the multi-candidate list.
    await expect(rollbackCommand(undefined, { ...baseOpts })).rejects.toThrow(/Nothing to roll back for/);
    expect(backend.loadRollbackJournal).toHaveBeenCalledWith('A', 'us-east-1');
  });

  it('CONTROL: an ORPHANED nested child journal (no parent candidate) is still offered', async () => {
    installSetup({
      listRawKeys: vi.fn().mockResolvedValue([
        'cdkd/B/us-east-1/rollback-journal.json',
        'cdkd/A~Child/us-east-1/rollback-journal.json',
      ]),
    });
    await expect(rollbackCommand(undefined, { ...baseOpts })).rejects.toThrow(/Multiple stacks/);
  });

  it('named stack with no journal → throws nothing-to-roll-back', async () => {
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({ state: { resources: {}, outputs: {} }, etag: 'e' }),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
    });
    await expect(rollbackCommand('S', { ...baseOpts })).rejects.toThrow(/Nothing to roll back/);
  });

  it('journal present but state.json missing → throws corruption error', async () => {
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue(null),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [{ timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [] }],
      }),
    });
    await expect(rollbackCommand('S', { ...baseOpts })).rejects.toThrow(/state appears corrupted|state\.json is missing/i);
  });

  it('replays a real CREATE segment → deletes the resource, saves state, pops the journal', async () => {
    replayProvider.delete.mockClear();
    const createOp = {
      logicalId: 'Bucket',
      changeType: 'CREATE',
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'phys-Bucket',
    };
    const backend = installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({
        state: {
          version: 8,
          stackName: 'S',
          region: 'us-east-1',
          resources: { Bucket: { physicalId: 'phys-Bucket', resourceType: 'AWS::S3::Bucket', properties: {}, attributes: {}, dependencies: [] } },
          outputs: {},
          lastModified: 1,
        },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [{ timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [createOp] }],
      }),
    });
    await expect(rollbackCommand('S', { ...baseOpts })).resolves.toBeUndefined();
    expect(replayProvider.delete).toHaveBeenCalledWith(
      'Bucket',
      'phys-Bucket',
      'AWS::S3::Bucket',
      undefined,
      expect.objectContaining({ expectedRegion: 'us-east-1' })
    );
    expect(backend.saveState).toHaveBeenCalled(); // state persisted after the delete
    expect(backend.popRollbackJournalSegment).toHaveBeenCalled();
    // Not an initialDeploy → state.json NOT deleted.
    expect(backend.deleteState).not.toHaveBeenCalled();
  });

  it('a per-op provider failure → exit code 2 (PartialFailureError), journal kept', async () => {
    replayProvider.delete.mockClear();
    replayProvider.delete.mockRejectedValueOnce(new Error('AWS delete boom'));
    const createOp = {
      logicalId: 'Bucket',
      changeType: 'CREATE',
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'phys-Bucket',
    };
    const backend = installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({
        state: {
          version: 8,
          stackName: 'S',
          region: 'us-east-1',
          resources: { Bucket: { physicalId: 'phys-Bucket', resourceType: 'AWS::S3::Bucket', properties: {}, attributes: {}, dependencies: [] } },
          outputs: {},
          lastModified: 1,
        },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [{ timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [createOp] }],
      }),
    });
    const err = await rollbackCommand('S', { ...baseOpts }).catch((e) => e);
    expect(err).toBeInstanceOf(PartialFailureError);
    expect((err as PartialFailureError).exitCode).toBe(2);
    // Failed segment is NOT popped (kept for re-run).
    expect(backend.popRollbackJournalSegment).not.toHaveBeenCalled();
  });

  it('a skip-with-warning op (unrecoverable DELETE) → exit code 2 but segment still pops', async () => {
    const deleteOp = { logicalId: 'Gone', changeType: 'DELETE', resourceType: 'AWS::S3::Bucket' };
    const backend = installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({
        state: { version: 8, stackName: 'S', region: 'us-east-1', resources: {}, outputs: {}, lastModified: 1 },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [{ timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [deleteOp] }],
      }),
    });
    const err = await rollbackCommand('S', { ...baseOpts }).catch((e) => e);
    expect(err).toBeInstanceOf(PartialFailureError);
    // A warning (not a failure) still pops the segment.
    expect(backend.popRollbackJournalSegment).toHaveBeenCalled();
  });

  it('--revert-failed off: journaled failed op is left as-is, segment still pops (#1198)', async () => {
    replayProvider.update.mockClear();
    const failedOp = {
      logicalId: 'Q',
      changeType: 'UPDATE',
      resourceType: 'AWS::SQS::Queue',
      physicalId: 'phys-Q',
      previousState: { physicalId: 'phys-Q', resourceType: 'AWS::SQS::Queue', properties: { a: 1 }, attributes: {}, dependencies: [] },
      attemptedProperties: { a: 2 },
    };
    const backend = installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({
        state: {
          version: 8,
          stackName: 'S',
          region: 'us-east-1',
          resources: { Q: { physicalId: 'phys-Q', resourceType: 'AWS::SQS::Queue', properties: { a: 1 }, attributes: {}, dependencies: [] } },
          outputs: {},
          lastModified: 1,
        },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [{ timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [], failedOperations: [failedOp] }],
      }),
    });
    await expect(rollbackCommand('S', { ...baseOpts })).resolves.toBeUndefined();
    expect(replayProvider.update).not.toHaveBeenCalled();
    expect(backend.popRollbackJournalSegment).toHaveBeenCalled();
  });

  it('--revert-failed on: force-reverts the failed UPDATE with previous-vs-attempted (#1198)', async () => {
    replayProvider.update.mockClear();
    const failedOp = {
      logicalId: 'Q',
      changeType: 'UPDATE',
      resourceType: 'AWS::SQS::Queue',
      physicalId: 'phys-Q',
      previousState: { physicalId: 'phys-Q', resourceType: 'AWS::SQS::Queue', properties: { a: 1 }, attributes: {}, dependencies: [] },
      attemptedProperties: { a: 2 },
    };
    const backend = installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({
        state: {
          version: 8,
          stackName: 'S',
          region: 'us-east-1',
          resources: { Q: { physicalId: 'phys-Q', resourceType: 'AWS::SQS::Queue', properties: { a: 1 }, attributes: {}, dependencies: [] } },
          outputs: {},
          lastModified: 1,
        },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [{ timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [], failedOperations: [failedOp] }],
      }),
    });
    await expect(rollbackCommand('S', { ...baseOpts, revertFailed: true })).resolves.toBeUndefined();
    expect(replayProvider.update).toHaveBeenCalledWith(
      'Q',
      'phys-Q',
      'AWS::SQS::Queue',
      { a: 1 }, // desired = previous properties
      { a: 2 }, // previous side of the diff = ATTEMPTED properties
      // EXACT object, not `objectContaining`: `toHaveBeenCalledWith(a, b, c)`
      // was itself an ARITY-STRICT #1463-style fence (no 6th argument at all),
      // and the loose form would admit any field a later change added silently.
      // This site and the property-driven replacement are the ONLY fences
      // covering the main CREATE path, so it would have removed cover from the
      // most-travelled site.
      //
      // `expectedRegion` is the rollback context's own region, threaded for
      // issue #2301 item 1 so a Cloud-Control-routed revert-failed cannot be
      // applied against a client pointing somewhere else. It stays in the
      // EXACT object for the same arity-strict reason as the rest.
      //
      // `replayingState` is issue #3141 and it is CORRECT here — an earlier
      // version of this comment cited it as the leak the exact form exists to
      // catch, which was true only while the field was `CreateContext`-only.
      // `UpdateContext` has its own since #3141, and this arm's desired bag IS
      // `previousState.properties`, a cdkd state record: without the flag a
      // provider refusal written for a bad TEMPLATE fires on a bag the user
      // cannot edit and the force-revert cannot complete. The exact form still
      // does its job — it now pins the flag's PRESENCE here as tightly as it
      // pinned its absence before, and `deploy-engine-provider-secret-masker`
      // carries the matching negative control for the template path.
      // `beforeReplace` / `beforeOldDelete` mark the record before an update that replaces the
      // resource deletes it (go-to-k/cdkd#9242).
      { maskSecrets: expect.any(Function), markAttempted: expect.any(Function), beforeReplace: expect.any(Function), beforeOldDelete: expect.any(Function), maskStackSecretNames: expect.any(Function), expectedRegion: 'us-east-1', replayingState: true, runningOperationWaits: { count: 0 }, previousIsAttempted: true, recordSecretProperties: new Set(), recordedAttributes: {}, removedProperties: new Set() }
    );
    expect(backend.saveState).toHaveBeenCalled();
    expect(backend.popRollbackJournalSegment).toHaveBeenCalled();
    // Idempotency: the replayed failed-ops are stripped from the journal so a
    // later completed-op failure re-run cannot re-issue the revert.
    expect(backend.setRollbackJournalFailedOperations).toHaveBeenCalledWith('S', 'us-east-1', []);
  });

  // go-to-k/cdkd#5064 phase 2: the failed replacement's create may have made a
  // resource under the generation it asked for, so the reverted record's
  // high-water mark is raised to it; without --revert-failed nothing moves.
  it.each([
    [true, 2],
    [false, undefined],
  ])('--revert-failed %s: the record remembers the generation the failed replacement asked for', async (revertFailed, high) => {
    const record = { physicalId: 'phys-Q', resourceType: 'AWS::SQS::Queue', properties: { a: 1 }, attributes: {}, dependencies: [] };
    const failedOp = {
      logicalId: 'Q',
      changeType: 'UPDATE',
      resourceType: 'AWS::SQS::Queue',
      physicalId: 'phys-Q',
      previousState: record,
      attemptedProperties: { a: 2 },
      nameGeneration: 2,
    };
    const backend = installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({
        state: { version: 13, stackName: 'S', region: 'us-east-1', resources: { Q: record }, outputs: {}, lastModified: 1 },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [{ timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [], failedOperations: [failedOp] }],
      }),
    });
    await rollbackCommand('S', { ...baseOpts, revertFailed });
    const saved = backend.saveState.mock.calls.map((c) => (c[2] as StackState).resources['Q']);
    if (high === undefined) {
      for (const r of saved) expect(r?.nameGenerationHigh).toBeUndefined();
    } else {
      expect(saved.at(-1)?.nameGenerationHigh).toBe(high);
    }
  });

  it('--revert-failed on: a failed-op revert failure keeps the segment (exit 2)', async () => {
    replayProvider.update.mockClear();
    replayProvider.update.mockRejectedValueOnce(new Error('revert boom'));
    const failedOp = {
      logicalId: 'Q',
      changeType: 'UPDATE',
      resourceType: 'AWS::SQS::Queue',
      physicalId: 'phys-Q',
      previousState: { physicalId: 'phys-Q', resourceType: 'AWS::SQS::Queue', properties: { a: 1 }, attributes: {}, dependencies: [] },
      attemptedProperties: { a: 2 },
    };
    const backend = installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({
        state: {
          version: 8,
          stackName: 'S',
          region: 'us-east-1',
          resources: { Q: { physicalId: 'phys-Q', resourceType: 'AWS::SQS::Queue', properties: { a: 1 }, attributes: {}, dependencies: [] } },
          outputs: {},
          lastModified: 1,
        },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [{ timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [], failedOperations: [failedOp] }],
      }),
    });
    const err = await rollbackCommand('S', { ...baseOpts, revertFailed: true }).catch((e) => e);
    expect(err).toBeInstanceOf(PartialFailureError);
    expect(backend.popRollbackJournalSegment).not.toHaveBeenCalled();
    // Failed revert → the failed-op stays in the journal for the re-run
    // (remaining list unchanged, so no strip write is issued).
    expect(backend.setRollbackJournalFailedOperations).not.toHaveBeenCalled();
  });

  it('initialDeploy segment with empty ops → pops journal and deletes state.json', async () => {
    const backend = installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({ state: { resources: {}, outputs: {}, region: 'us-east-1', stackName: 'S', version: 8, lastModified: 1 }, etag: 'e' }),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [{ timestamp: 1, reason: 'no-rollback-failure', initialDeploy: true, operations: [] }],
      }),
    });
    await expect(rollbackCommand('S', { ...baseOpts })).resolves.toBeUndefined();
    expect(backend.popRollbackJournalSegment).toHaveBeenCalled();
    expect(backend.deleteState).toHaveBeenCalledWith('S', 'us-east-1');
  });

  it('keeps the record that names an import while a nested stack holds something (go-to-k/cdkd#8951)', async () => {
    const base = { resources: {}, outputs: {}, region: 'us-east-1', version: 8, lastModified: 1 };
    const imports = [{ exportName: 'E', sourceStack: 'P', sourceRegion: 'us-east-1' }];
    const orphans = [
      { logicalId: 'Q', orphanedAt: 1, state: { physicalId: 'q', resourceType: 'AWS::SQS::Queue', properties: {} } },
    ];
    const backend = installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      listNestedStackNames: vi.fn().mockResolvedValue(['S~Child']),
      getState: vi.fn(async (name: string) => ({
        state: name === 'S' ? { ...base, stackName: 'S', imports } : { ...base, stackName: name, orphans },
        etag: 'e',
      })),
      loadRollbackJournal: vi.fn(async (name: string) =>
        name === 'S'
          ? {
              journalVersion: 1,
              stackName: 'S',
              region: 'us-east-1',
              segments: [{ timestamp: 1, reason: 'auto-rollback-clean', initialDeploy: true, operations: [] }],
            }
          : null
      ),
    });
    await expect(rollbackCommand('S', { ...baseOpts })).resolves.toBeUndefined();
    expect(backend.popRollbackJournalSegment).toHaveBeenCalled();
    expect(backend.deleteState).not.toHaveBeenCalled();
  });
});

describe('rollbackCommand corruption path', () => {
  beforeEach(() => vi.clearAllMocks());

  it('journal-without-state is a HARD error (exit 1, plain Error — NOT PartialFailureError)', async () => {
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue(null),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [{ timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [] }],
      }),
    });
    const err = await rollbackCommand('S', { ...baseOpts }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(PartialFailureError); // hard error → exit 1, not partial
  });
});

/**
 * `--skip-final-snapshot` + `finalSnapshotClients` wiring (issue #1358).
 *
 * These pin the CLI -> `RollbackExecutorContext` plumbing specifically: the
 * executor's own behavior is covered in
 * `tests/unit/deployment/rollback-executor.test.ts`, but nothing there fails
 * if `rollbackCommand` stops PASSING the flag / the clients — the executor
 * just falls back to its defaults and the flag silently stops working.
 */
describe('rollbackCommand — DeletionPolicy: Snapshot wiring (#1358)', () => {
  beforeEach(() => vi.clearAllMocks());

  function installSnapshotStack(resourceType: string): FakeBackend {
    const createOp = {
      logicalId: 'D',
      changeType: 'CREATE',
      resourceType,
      physicalId: 'phys-D',
      provisionedBy: 'sdk',
    };
    return installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({
        state: {
          version: 8,
          stackName: 'S',
          region: 'us-east-1',
          resources: {
            D: {
              physicalId: 'phys-D',
              resourceType,
              properties: {},
              attributes: {},
              dependencies: [],
              deletionPolicy: 'Snapshot',
              provisionedBy: 'sdk',
            },
          },
          outputs: {},
          lastModified: 1,
        },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [
          { timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [createOp] },
        ],
      }),
    });
  }

  it('default: threads a final-snapshot identifier into the rollback delete', async () => {
    installSnapshotStack('AWS::RDS::DBInstance');
    await rollbackCommand('S', { ...baseOpts });
    expect(replayProvider.delete).toHaveBeenCalledOnce();
    expect(replayProvider.delete.mock.calls[0]![4]).toEqual(
      expect.objectContaining({
        finalSnapshotIdentifier: expect.stringMatching(/^phys-d-final-\d{8}-\d{6}$/),
      })
    );
  });

  it('--skip-final-snapshot: plain delete, no identifier (the flag actually reaches the executor)', async () => {
    installSnapshotStack('AWS::RDS::DBInstance');
    await rollbackCommand('S', { ...baseOpts, skipFinalSnapshot: true });
    expect(replayProvider.delete).toHaveBeenCalledOnce();
    expect(replayProvider.delete.mock.calls[0]![4]).not.toHaveProperty('finalSnapshotIdentifier');
  });

  it('the plan preview labels the Snapshot action, and says so when the flag skips it', async () => {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const info = getLogger().info as unknown as ReturnType<typeof vi.fn>;

    installSnapshotStack('AWS::RDS::DBInstance');
    await rollbackCommand('S', { ...baseOpts });
    const planned = info.mock.calls.map((c) => String(c[0]));
    expect(planned.some((l) => /final snapshot, then delete/.test(l))).toBe(true);

    vi.clearAllMocks();
    installSnapshotStack('AWS::RDS::DBInstance');
    await rollbackCommand('S', { ...baseOpts, skipFinalSnapshot: true });
    const skipped = info.mock.calls.map((c) => String(c[0]));
    expect(skipped.some((l) => /NO final snapshot \(--skip-final-snapshot\)/.test(l))).toBe(true);
  });

  describe('the replacement labels do not promise a delete the replay will skip (issue #2598)', () => {
    // The #1366 class, one layer over from the Snapshot case above: both
    // `reverse-replacement` labels said "delete new" unconditionally, and
    // `UpdateReplacePolicy: Retain` on the NEW copy means the replay leaves it
    // alone. Coverage gap found by the test reviewer on PR 2634 — the
    // mechanism (`RollbackPlanItem.retainsNewResource`) was pinned in the
    // executor suite, but the TEXT the user confirms was not.
    function installReplacementStack(opts: {
      newCopyPolicy?: 'Retain';
      oldResourceRetained: boolean;
      /** The OLD record's type (issue #2668); defaults to the op's own. */
      previousType?: string;
      /** The stamped journal field; omitted = a journal written before it existed. */
      previousResourceType?: string;
      /** A failed in-flight op recorded beside the completed one. */
      failedOperations?: unknown[];
      /** go-to-k/cdkd#2631: the deploy did not confirm the old delete. */
      oldResourceMaySurvive?: 'kept' | 'unconfirmed' | 'deferred';
    }): void {
      const op = {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: 'AWS::SQS::Queue',
        physicalId: 'phys-new',
        provisionedBy: 'sdk',
        oldResourceRetained: opts.oldResourceRetained,
        ...(opts.oldResourceMaySurvive && { oldResourceMaySurvive: opts.oldResourceMaySurvive }),
        ...(opts.previousResourceType !== undefined && {
          previousResourceType: opts.previousResourceType,
        }),
        previousState: {
          physicalId: 'phys-old',
          resourceType: opts.previousType ?? 'AWS::SQS::Queue',
          properties: { a: 1 },
          attributes: {},
          dependencies: [],
        },
      };
      installSetup({
        listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
        getState: vi.fn().mockResolvedValue({
          state: {
            version: 8,
            stackName: 'S',
            region: 'us-east-1',
            resources: {
              R: {
                physicalId: 'phys-new',
                resourceType: 'AWS::SQS::Queue',
                properties: { a: 2 },
                attributes: {},
                dependencies: [],
                provisionedBy: 'sdk',
                ...(opts.newCopyPolicy && { updateReplacePolicy: opts.newCopyPolicy }),
              },
            },
            outputs: {},
            lastModified: 1,
          },
          etag: 'e0',
        }),
        loadRollbackJournal: vi.fn().mockResolvedValue({
          journalVersion: 1,
          stackName: 'S',
          region: 'us-east-1',
          segments: [
            {
              timestamp: 1,
              reason: 'no-rollback-failure',
              initialDeploy: false,
              operations: [op],
              ...(opts.failedOperations && { failedOperations: opts.failedOperations }),
            },
          ],
        }),
      });
    }

    /**
     * Run the command for its PLAN PREVIEW only. The preview is printed before
     * the replay, and this suite's shared `replayProvider` stub has no
     * `create`, so a reverse-replacement's re-create fails and the command
     * ends in `PartialFailureError`. Swallowed deliberately: these cases are
     * about the TEXT the user confirms, and the replay behaviour has its own
     * coverage in `rollback-executor-retain-new-resource.test.ts`.
     */
    async function plannedLines(): Promise<string[]> {
      const { getLogger } = await import('../../../../src/utils/logger.js');
      const info = getLogger().info as unknown as ReturnType<typeof vi.fn>;
      return info.mock.calls.map((c) => String(c[0]));
    }

    async function runForPlan(): Promise<string[]> {
      await rollbackCommand('S', { ...baseOpts }).catch(() => undefined);
      return plannedLines();
    }

    it('re-adopt: announces the retained new copy instead of promising a delete', async () => {
      installReplacementStack({ newCopyPolicy: 'Retain', oldResourceRetained: true });
      const lines = await runForPlan();
      expect(lines.some((l) => /new one RETAINED \(UpdateReplacePolicy: Retain\)/.test(l))).toBe(
        true
      );
      // The pre-fix text must be GONE, not merely joined by the new one — a
      // label carrying both would still mislead.
      expect(lines.some((l) => /delete new, re-adopt retained old resource/.test(l))).toBe(false);
    });

    it('re-create: announces the retention AND that a name collision refuses', async () => {
      installReplacementStack({ newCopyPolicy: 'Retain', oldResourceRetained: false });
      const lines = await runForPlan();
      expect(lines.some((l) => /new one RETAINED \(UpdateReplacePolicy: Retain\)/.test(l))).toBe(
        true
      );
      // The replay REFUSES this op when the re-create collides with the name
      // the pinned copy holds, and the plan cannot know in advance — so the
      // label has to carry the possibility rather than promise the happy path.
      expect(lines.some((l) => /REFUSED instead if the re-create collides/.test(l))).toBe(true);
      expect(lines.some((l) => /re-create old resource, delete new/.test(l))).toBe(false);
    });

    it('re-create WITHOUT the policy still promises the delete', async () => {
      // The other polarity. Without it, a label hard-wired to the retain text
      // would pass the cases above.
      installReplacementStack({ oldResourceRetained: false });
      const lines = await runForPlan();
      expect(lines.some((l) => /re-create old resource, delete new/.test(l))).toBe(true);
      expect(lines.some((l) => /RETAINED \(UpdateReplacePolicy: Retain\)/.test(l))).toBe(false);
    });

    // go-to-k/cdkd#2631: the replay reads AWS for the old resource first, so
    // the label must not promise the re-create.
    it.each([
      ['kept' as const, undefined, 'delete new]'],
      ['kept' as const, 'Retain' as const, 'new one RETAINED (UpdateReplacePolicy: Retain) and left untracked]'],
      ['unconfirmed' as const, undefined, 'delete new]'],
      ['unconfirmed' as const, 'Retain' as const, 'new one RETAINED (UpdateReplacePolicy: Retain) and left untracked]'],
      // go-to-k/cdkd#6374: a delete left for the deploy's cleanup phase.
      ['deferred' as const, undefined, 'delete new]'],
      ['deferred' as const, 'Retain' as const, 'new one RETAINED (UpdateReplacePolicy: Retain) and left untracked]'],
    ])('an old delete the deploy did not confirm (%s, new copy policy %s) names its outcomes', async (verdict, policy, tail) => {
      installReplacementStack({
        oldResourceRetained: false,
        oldResourceMaySurvive: verdict,
        ...(policy && { newCopyPolicy: policy }),
      });
      const lines = await runForPlan();
      const line = lines.find((l) => l.includes('reverse-replace R'));
      expect(line).toContain(
        '[the deploy did not confirm deleting the old resource: re-create it if AWS reports it gone, ' +
          (verdict === 'kept'
            ? 're-adopt it if AWS still has it (its delete was refused or never sent), '
            : verdict === 'deferred'
              ? 're-adopt it if AWS still has it (its delete waits for the deploy to succeed), '
              : 'REFUSED if AWS still has it (its delete may still be running, or only partly ran), ') +
          'REFUSED if cdkd cannot tell; ' +
          tail
      );
      expect(lines.some((l) => /re-create old resource, delete new/.test(l))).toBe(false);
    });

    describe('a replacement that changed the resource Type (issue #2668)', () => {
      const reverseLine = (lines: string[]): string | undefined =>
        lines.find((l) => l.includes('reverse-replace R'));

      it('shows from NEW to OLD, from the stamped field', async () => {
        installReplacementStack({
          oldResourceRetained: false,
          previousType: 'AWS::SSM::Parameter',
          previousResourceType: 'AWS::SSM::Parameter',
        });
        expect(reverseLine(await runForPlan())).toContain(
          '(from AWS::SQS::Queue to AWS::SSM::Parameter)'
        );
      });

      it('shows from NEW to OLD for a LEGACY journal too (previous record only)', async () => {
        installReplacementStack({ oldResourceRetained: false, previousType: 'AWS::SSM::Parameter' });
        expect(reverseLine(await runForPlan())).toContain(
          '(from AWS::SQS::Queue to AWS::SSM::Parameter)'
        );
      });

      it('a pasted Type-change row, or the pair dragged from its brackets, redirects nothing (go-to-k/cdkd#4239)', async () => {
        // Pasted, ` -> ` was `-` plus a `>` redirect onto the OLD type, so the
        // pair alone created a file named after it, even for a real type. The
        // whole row is inert under bash, whose `(` stops it first; a non-plain
        // type inside it is the #3950 display residual (go-to-k/cdkd#4229).
        installReplacementStack({
          oldResourceRetained: false,
          previousType: 'AWS::SSM::Parameter',
          previousResourceType: 'AWS::SSM::Parameter',
        });
        const line = reverseLine(await runForPlan())!;
        const pair = /\(([^()]* to [^()]*)\)/.exec(line)?.[1];
        expect(pair).toBe('from AWS::SQS::Queue to AWS::SSM::Parameter');
        withPasteDir((dir) => {
          expect(spansThatRun(line, dir)).toEqual([]);
          expect(spansThatRun(pair!, dir)).toEqual([]);
          // CONTROL: the pre-fix spelling of the same pair truncates a file.
          expect(spansThatRun('AWS::SQS::Queue -> AWS::SSM::Parameter', dir)).not.toEqual([]);
        });
      }, 60_000);

      it('CONTROL: an ordinary replacement shows the single type, no arrow', async () => {
        installReplacementStack({ oldResourceRetained: false });
        const line = reverseLine(await runForPlan());
        expect(line).toContain('(AWS::SQS::Queue)');
        expect(line).not.toContain('->');
        expect(line).not.toContain('(from ');
      });

      it('an unroutable op is labelled REFUSED with the reason, never as a skip or a reverse', async () => {
        installReplacementStack({
          oldResourceRetained: false,
          previousType: 'AWS::SSM::Parameter',
          previousResourceType: 'AWS::SNS::Topic',
        });
        const lines = await runForPlan();
        const refused = lines.find((l) => l.includes('(REFUSED) R'));
        expect(refused).toBeDefined();
        expect(refused).toContain('two different types');
        expect(reverseLine(lines)).toBeUndefined();
        expect(lines.some((l) => /- skip\s+R /.test(l))).toBe(false);
      });

      it('--revert-failed labels a failed Type change as a skip naming both types', async () => {
        installReplacementStack({
          oldResourceRetained: false,
          failedOperations: [
            {
              logicalId: 'R',
              changeType: 'UPDATE',
              resourceType: 'AWS::SNS::Topic',
              physicalId: 'phys-new',
              previousState: {
                physicalId: 'phys-new',
                resourceType: 'AWS::SQS::Queue',
                properties: { a: 1 },
                attributes: {},
                dependencies: [],
              },
            },
          ],
        });
        await rollbackCommand('S', { ...baseOpts, revertFailed: true }).catch(() => undefined);
        const lines = await plannedLines();
        const failed = lines.find((l) => l.includes('failed Type change is a replacement'));
        expect(failed).toBeDefined();
        expect(failed).toContain('(from AWS::SQS::Queue to AWS::SNS::Topic)');
        // go-to-k/cdkd#4239: the pair dragged from the brackets redirects nothing.
        const pair = /\(([^()]* to [^()]*)\)/.exec(failed!)?.[1];
        expect(pair).toBe('from AWS::SQS::Queue to AWS::SNS::Topic');
        withPasteDir((dir) => {
          expect(spansThatRun(pair!, dir)).toEqual([]);
          expect(spansThatRun(failed!, dir)).toEqual([]);
        });
        expect(lines.some((l) => /FAILED update — remote state unknown/.test(l))).toBe(false);
      });

      // go-to-k/cdkd#4604: a plain rollback whose segment stays (the completed
      // reverse-replacement fails here: the stub has no `create`) strips a
      // replacement orphan's failed UPDATE with the orphan, so a later
      // `--revert-failed` never force-reverts the resource it never wrote to.
      it("a plain rollback strips a replacement orphan's failed UPDATE with it", async () => {
        installReplacementStack({
          oldResourceRetained: false,
          failedOperations: [
            {
              logicalId: 'R',
              changeType: 'UPDATE',
              resourceType: 'AWS::SQS::Queue',
              physicalId: 'phys-new',
              previousState: {
                physicalId: 'phys-new',
                resourceType: 'AWS::SQS::Queue',
                properties: { a: 2 },
                attributes: {},
                dependencies: [],
              },
              attemptedProperties: { a: 3 },
            },
            {
              logicalId: 'R',
              changeType: 'CREATE',
              resourceType: 'AWS::SQS::Queue',
              provisionedBy: 'sdk',
              physicalId: 'phys-orphan',
              physicalIdRecoveredFromError: true,
              replacedPhysicalId: 'phys-new',
              replacedResourceType: 'AWS::SQS::Queue',
            },
          ],
        });
        await rollbackCommand('S', { ...baseOpts }).catch(() => undefined);
        expect(replayProvider.update).not.toHaveBeenCalled();
        // go-to-k/cdkd#4658: an SQS queue journals no creation identity, so
        // the orphan is kept (a warned skip) rather than deleted; it is still
        // settled, and its UPDATE goes with it.
        expect(replayProvider.delete.mock.calls.map((c: unknown[]) => c[1])).not.toContain('phys-orphan');
        const backend = (await setupMock.mock.results.at(-1)!.value).stateBackend as {
          setRollbackJournalFailedOperations: ReturnType<typeof vi.fn>;
        };
        expect(backend.setRollbackJournalFailedOperations).toHaveBeenCalledWith('S', 'us-east-1', []);
      });

      // go-to-k/cdkd#4604: the plan the user confirms shows the failed UPDATE
      // beside its orphan as a skip, never a force-revert.
      it('--revert-failed previews a replacement orphan\'s failed UPDATE as nothing to revert', async () => {
        installReplacementStack({
          oldResourceRetained: false,
          failedOperations: [
            {
              logicalId: 'R',
              changeType: 'UPDATE',
              resourceType: 'AWS::SQS::Queue',
              physicalId: 'phys-new',
              previousState: {
                physicalId: 'phys-new',
                resourceType: 'AWS::SQS::Queue',
                properties: { a: 2 },
                attributes: {},
                dependencies: [],
              },
            },
            {
              logicalId: 'R',
              changeType: 'CREATE',
              resourceType: 'AWS::SQS::Queue',
              provisionedBy: 'sdk',
              physicalId: 'phys-orphan',
              physicalIdRecoveredFromError: true,
              replacedPhysicalId: 'phys-new',
              replacedResourceType: 'AWS::SQS::Queue',
            },
          ],
        });
        await rollbackCommand('S', { ...baseOpts, revertFailed: true }).catch(() => undefined);
        const lines = await plannedLines();
        expect(lines.some((l) => /FAILED update — remote state unknown/.test(l))).toBe(false);
        expect(lines.some((l) => /- skip\s+R .*failed UPDATE left nothing to revert/.test(l))).toBe(true);
      });

      // go-to-k/cdkd#4604: the preview keeps the record under a replacement
      // orphan's id (the replaced resource), so the completed ops are planned
      // against the state the replay really leaves.
      it.each([
        ['Delete', undefined, 'AWS::SQS::Queue'],
        ['Retain', 'Retain', 'AWS::SQS::Queue'],
        // The final-snapshot arm: a snapshot-capable type across a Type change.
        ['Snapshot', 'Snapshot', 'AWS::RDS::DBInstance'],
      ] as const)(
        'previews a replacement orphan (%s) without dropping the replaced record',
        async (_label, deletionPolicy, orphanType) => {
          installReplacementStack({
            oldResourceRetained: false,
            failedOperations: [
              {
                logicalId: 'R',
                changeType: 'CREATE',
                resourceType: orphanType,
                provisionedBy: 'sdk',
                physicalId: 'phys-orphan',
                physicalIdRecoveredFromError: true,
                replacedPhysicalId: 'phys-new',
                replacedResourceType: 'AWS::SQS::Queue',
                ...(deletionPolicy && { deletionPolicy }),
              },
            ],
          });
          await rollbackCommand('S', { ...baseOpts, revertFailed: true }).catch(() => undefined);
          const lines = await plannedLines();
          if (deletionPolicy === undefined) {
            expect(lines.some((l) => l.includes("[FAILED replacement's new resource, never recorded in state"))).toBe(true);
          }
          expect(reverseLine(lines)).toBeDefined();
        }
      );
    });

    it('re-adopt WITHOUT the policy still promises the delete', async () => {
      // The readopt arm's own negative. The previous revision of this file
      // asserted "both labels" from ONE case and left this arm unpinned:
      // hard-wiring the readopt default label to the retain text kept all 34
      // cases green. Both arms now carry a positive AND a negative.
      installReplacementStack({ oldResourceRetained: true });
      const lines = await runForPlan();
      expect(lines.some((l) => /delete new, re-adopt retained old resource/.test(l))).toBe(true);
      expect(lines.some((l) => /RETAINED \(UpdateReplacePolicy: Retain\)/.test(l))).toBe(false);
    });
  });
});

describe('createRollbackCommand option surface', () => {
  it('declares --skip-final-snapshot on the rollback subcommand itself (#1097 class)', async () => {
    const { createRollbackCommand } = await import('../../../../src/cli/commands/rollback.js');
    const flags = createRollbackCommand()
      .options.map((o) => o.long)
      .filter((f): f is string => typeof f === 'string');
    // Dropping the `.addOption(skipFinalSnapshotOption)` line yields
    // `error: unknown option '--skip-final-snapshot'` at runtime with every
    // unit test still green - exactly the issue #1097 failure class.
    expect(flags).toContain('--skip-final-snapshot');
  });
});

/**
 * `DeletionPolicy` on `--revert-failed`'s delete of a FAILED in-flight
 * CREATE (issue #1362). Same plumbing question as the #1358 block above,
 * one path over: nothing in the executor's own suite fails if
 * `rollbackCommand` stops passing the flag / the clients on THIS path, and
 * the plan preview is the only place the user sees what is about to happen.
 */
describe('rollbackCommand — DeletionPolicy on a failed CREATE (#1362)', () => {
  beforeEach(() => vi.clearAllMocks());

  function installFailedCreateStack(
    resourceType: string,
    deletionPolicy: 'Snapshot' | 'Retain' | 'Delete',
    opts: { initialDeploy?: boolean; stackInstanceId?: string; nameGeneration?: number } = {}
  ): FakeBackend {
    const failedOp = {
      logicalId: 'D',
      changeType: 'CREATE',
      resourceType,
      physicalId: 'phys-D',
      provisionedBy: 'sdk',
      attemptedProperties: {},
    };
    return installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({
        state: {
          version: 8,
          stackName: 'S',
          region: 'us-east-1',
          resources: {
            D: {
              physicalId: 'phys-D',
              resourceType,
              properties: {},
              attributes: {},
              dependencies: [],
              deletionPolicy,
              provisionedBy: 'sdk',
              ...(opts.nameGeneration !== undefined && { nameGeneration: opts.nameGeneration }),
            },
          },
          outputs: {},
          ...(opts.stackInstanceId !== undefined && { stackInstanceId: opts.stackInstanceId }),
          lastModified: 1,
        },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [
          {
            timestamp: 1,
            reason: 'auto-rollback-clean',
            initialDeploy: opts.initialDeploy ?? false,
            operations: [],
            failedOperations: [failedOp],
          },
        ],
      }),
    });
  }

  it('Snapshot: threads a final-snapshot identifier into the --revert-failed delete', async () => {
    installFailedCreateStack('AWS::RDS::DBInstance', 'Snapshot');
    await rollbackCommand('S', { ...baseOpts, revertFailed: true });
    expect(replayProvider.delete).toHaveBeenCalledOnce();
    expect(replayProvider.delete.mock.calls[0]![4]).toEqual(
      expect.objectContaining({
        finalSnapshotIdentifier: expect.stringMatching(/^phys-d-final-\d{8}-\d{6}$/),
      })
    );
  });

  it('Snapshot + --skip-final-snapshot: plain delete (the flag reaches THIS path too)', async () => {
    installFailedCreateStack('AWS::RDS::DBInstance', 'Snapshot');
    await rollbackCommand('S', { ...baseOpts, revertFailed: true, skipFinalSnapshot: true });
    expect(replayProvider.delete).toHaveBeenCalledOnce();
    expect(replayProvider.delete.mock.calls[0]![4]).not.toHaveProperty('finalSnapshotIdentifier');
  });

  it('Retain: no delete at all — the resource is left in AWS', async () => {
    installFailedCreateStack('AWS::EC2::Volume', 'Retain');
    await rollbackCommand('S', { ...baseOpts, revertFailed: true });
    expect(replayProvider.delete).not.toHaveBeenCalled();
  });

  // go-to-k/cdkd#5064 phase 2: on a stack with an instance id the logical id
  // retires at the orphan's generation, so a re-add asks for a new name.
  it.each([
    ['3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f', { D: 0 }],
    [undefined, undefined],
  ])('Retain on a stack with id %s: retiredNameGenerations %j', async (stackInstanceId, retired) => {
    const backend = installFailedCreateStack('AWS::EC2::Volume', 'Retain', {
      ...(stackInstanceId !== undefined && { stackInstanceId }),
    });
    await rollbackCommand('S', { ...baseOpts, revertFailed: true });
    const saved = backend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(saved.retiredNameGenerations).toEqual(retired);
  });

  // go-to-k/cdkd#5064: a CREATE `--revert-failed` deletes retires its
  // generation, so the next create asks for a new name; legacy retires nothing.
  it.each([
    ['3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f', undefined, { D: 0 }],
    ['3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f', 2, { D: 2 }],
    [undefined, undefined, undefined],
  ])(
    'a deleted failed CREATE on a stack with id %s (generation %s): retiredNameGenerations %j',
    async (stackInstanceId, nameGeneration, retired) => {
      const backend = installFailedCreateStack('AWS::EC2::Volume', 'Delete', {
        ...(stackInstanceId !== undefined && { stackInstanceId }),
        ...(nameGeneration !== undefined && { nameGeneration }),
      });
      await rollbackCommand('S', { ...baseOpts, revertFailed: true });
      expect(replayProvider.delete).toHaveBeenCalledOnce();
      // Every save once the record left carries it (the per-op save included).
      for (const call of backend.saveState.mock.calls) {
        const saved = call[2] as StackState;
        if (saved.resources['D'] === undefined) expect(saved.retiredNameGenerations).toEqual(retired);
      }
      const last = backend.saveState.mock.calls.at(-1)![2] as StackState;
      expect(last.resources['D']).toBeUndefined();
      expect(last.retiredNameGenerations).toEqual(retired);
    }
  );

  it('a completed CREATE the replay deletes retires its generation (go-to-k/cdkd#5064)', async () => {
    const backend = installOneCreateSegment();
    const loaded = (await (backend.getState as () => Promise<unknown>)()) as { state: StackState };
    loaded.state.stackInstanceId = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
    loaded.state.resources['Bucket']!.nameGeneration = 1;
    backend.getState.mockResolvedValue(loaded);
    await rollbackCommand('S', { ...baseOpts });
    expect(replayProvider.delete).toHaveBeenCalledOnce();
    const last = backend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(last.resources['Bucket']).toBeUndefined();
    expect(last.retiredNameGenerations).toEqual({ Bucket: 1 });
  });

  it('Retain: the resource left in AWS is RECORDED in the saved state (#2934)', async () => {
    const backend = installFailedCreateStack('AWS::EC2::Volume', 'Retain');
    await rollbackCommand('S', { ...baseOpts, revertFailed: true });

    // The command's OWN wiring, which the executor's tests cannot reach: this
    // is what proves `onOrphan: (record) => mintedOrphans.push(record)` is
    // actually passed, and that the saved literal spreads the merged set.
    // Delete either and the executor stays correct while cdkd persists a state
    // that has forgotten a live, billing AWS resource.
    const saved = backend.saveState.mock.calls.at(-1)![2] as { orphans?: unknown[] };
    expect(saved.orphans).toHaveLength(1);
    expect((saved.orphans![0] as { logicalId: string }).logicalId).toBe('D');
    // And the resource really did leave `resources` — otherwise the record
    // could be present for a resource still managed, which proves nothing.
    expect((saved as unknown as { resources: Record<string, unknown> }).resources).not.toHaveProperty(
      'D'
    );
  });

  it('Retain on an INITIAL deploy: state.json survives because a record was minted (#2934)', async () => {
    // `initialDeploy: true` is load-bearing and was the first version's bug:
    // the delete guard only fires on an initial-deploy segment, so a case built
    // on `false` asserted nothing — probing the guard away left it GREEN.
    const backend = installFailedCreateStack('AWS::EC2::Volume', 'Retain', {
      initialDeploy: true,
    });
    await rollbackCommand('S', { ...baseOpts, revertFailed: true });

    // The twin of the `initialDeploy segment with empty ops` case above, which
    // asserts the DELETE. Dropping `&& survivingOrphans.length === 0` deletes
    // `state.json` in the same run that minted the record — the reported
    // first-deploy-fails flow exactly, where `resources` ends up empty and the
    // record is the only trace of what is still standing in AWS.
    expect(backend.deleteState).not.toHaveBeenCalled();
  });

  it('the plan preview labels each policy, and says so when the flag skips the snapshot', async () => {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const info = getLogger().info as unknown as ReturnType<typeof vi.fn>;
    const lines = (): string[] => info.mock.calls.map((c) => String(c[0]));

    installFailedCreateStack('AWS::RDS::DBInstance', 'Snapshot');
    await rollbackCommand('S', { ...baseOpts, revertFailed: true });
    expect(
      lines().some((l) => /FAILED create, DeletionPolicy Snapshot — final snapshot, then delete/.test(l))
    ).toBe(true);

    vi.clearAllMocks();
    installFailedCreateStack('AWS::RDS::DBInstance', 'Snapshot');
    await rollbackCommand('S', { ...baseOpts, revertFailed: true, skipFinalSnapshot: true });
    expect(lines().some((l) => /NO final snapshot \(--skip-final-snapshot\)/.test(l))).toBe(true);

    vi.clearAllMocks();
    installFailedCreateStack('AWS::EC2::Volume', 'Retain');
    await rollbackCommand('S', { ...baseOpts, revertFailed: true });
    expect(
      lines().some((l) => /orphan.*FAILED create, DeletionPolicy Retain — left in AWS/.test(l))
    ).toBe(true);
  });
});

/**
 * Issue #1366: the plan preview must not promise a final snapshot for a
 * shape the replay is about to REFUSE. Both label functions consult the same
 * mechanism matrix the executor runs, keyed on the route the delete will take.
 */
describe('rollbackCommand — plan preview vs the refusal matrix (#1366)', () => {
  beforeEach(() => vi.clearAllMocks());

  function installSnapshotPlan(
    resourceType: string,
    provisionedBy: 'sdk' | 'cc-api',
    kind: 'completed' | 'failed',
    opProperties: Record<string, unknown> = {}
  ): FakeBackend {
    const op = {
      logicalId: 'D',
      changeType: 'CREATE',
      resourceType,
      physicalId: 'phys-D',
      // The JOURNAL deliberately disagrees with the record below, so a label
      // reading the journaled route instead of the effective one is visible.
      provisionedBy: 'sdk',
      ...(kind === 'completed' && { properties: opProperties }),
      ...(kind === 'failed' && { attemptedProperties: opProperties }),
    };
    return installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({
        state: {
          version: 8,
          stackName: 'S',
          region: 'us-east-1',
          resources: {
            D: {
              physicalId: 'phys-D',
              resourceType,
              properties: {},
              attributes: {},
              dependencies: [],
              deletionPolicy: 'Snapshot',
              provisionedBy,
            },
          },
          outputs: {},
          lastModified: 1,
        },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [
          {
            timestamp: 1,
            reason: 'auto-rollback-clean',
            initialDeploy: false,
            operations: kind === 'completed' ? [op] : [],
            ...(kind === 'failed' && { failedOperations: [op] }),
          },
        ],
      }),
    });
  }

  async function planLines(
    resourceType: string,
    provisionedBy: 'sdk' | 'cc-api',
    kind: 'completed' | 'failed',
    opProperties: Record<string, unknown> = {}
  ): Promise<string[]> {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const info = getLogger().info as unknown as ReturnType<typeof vi.fn>;
    installSnapshotPlan(resourceType, provisionedBy, kind, opProperties);
    await rollbackCommand('S', {
      ...baseOpts,
      ...(kind === 'failed' && { revertFailed: true }),
    }).catch(() => undefined); // a refused plan exits 2; the label is the subject
    return info.mock.calls.map((c) => String(c[0]));
  }

  it.each(['completed', 'failed'] as const)(
    'go-to-k/cdkd#7906: %s CREATE, a cc-api Neptune cluster in a global cluster: the plan reads the op bag and says it will REFUSE',
    async (kind) => {
      const refused = await planLines('AWS::Neptune::DBCluster', 'cc-api', kind, {
        GlobalClusterIdentifier: 'g1',
      });
      expect(refused.some((l) => /will REFUSE it/.test(l))).toBe(true);
      vi.clearAllMocks();
      const handed = await planLines('AWS::Neptune::DBCluster', 'cc-api', kind, {});
      expect(handed.some((l) => /final snapshot, then delete/.test(l))).toBe(true);
    }
  );

  it('go-to-k/cdkd#9446: the plan reads the record\'s listed copies, as the run does', async () => {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const info = getLogger().info as unknown as ReturnType<typeof vi.fn>;
    const record = (physicalId: string, dependencies: string[]) => ({
      physicalId,
      resourceType: 'AWS::SNS::Topic',
      properties: {},
      attributes: {},
      dependencies,
      provisionedBy: 'sdk',
    });
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({
        state: {
          version: 8,
          stackName: 'S',
          region: 'us-east-1',
          resources: { R: record('phys-R', []) },
          supersededResources: [{ logicalId: 'Q', state: record('phys-Q-old', ['R']) }],
          outputs: {},
          lastModified: 1,
        },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [
          {
            timestamp: 1,
            reason: 'no-rollback-failure',
            initialDeploy: false,
            operations: [
              { logicalId: 'R', changeType: 'CREATE', resourceType: 'AWS::SNS::Topic', provisionedBy: 'sdk', physicalId: 'phys-R', properties: {} },
            ],
          },
        ],
      }),
    });
    await rollbackCommand('S', baseOpts).catch(() => undefined);
    const lines = info.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => /- keep +R\b/.test(l))).toBe(true);
  });

  it('go-to-k/cdkd#8543: completed CREATE, cc-api-routed DocDB cluster: the plan promises the snapshot', async () => {
    const lines = await planLines('AWS::DocDB::DBCluster', 'cc-api', 'completed');
    expect(lines.some((l) => /final snapshot, then delete/.test(l))).toBe(true);
    expect(lines.some((l) => /will REFUSE it/.test(l))).toBe(false);
  });

  it('go-to-k/cdkd#7906: completed CREATE, cc-api-routed RDS instance: the plan promises the snapshot', async () => {
    const lines = await planLines('AWS::RDS::DBInstance', 'cc-api', 'completed');
    expect(lines.some((l) => /final snapshot, then delete/.test(l))).toBe(true);
    expect(lines.some((l) => /will REFUSE it/.test(l))).toBe(false);
  });

  it('completed CREATE, a type cdkd cannot snapshot at all: the plan says it will REFUSE', async () => {
    const lines = await planLines('AWS::S3::Bucket', 'sdk', 'completed');
    expect(lines.some((l) => /will REFUSE it/.test(l))).toBe(true);
    expect(lines.some((l) => /unless AWS reports/.test(l))).toBe(false);
  });

  it('completed CREATE, a snapshottable shape: the plan still promises the snapshot', async () => {
    const { createPreDeleteFinalSnapshot } = await import(
      '../../../../src/provisioning/final-snapshot.js'
    );
    const lines = await planLines('AWS::EC2::Volume', 'cc-api', 'completed');
    expect(lines.some((l) => /final snapshot, then delete/.test(l))).toBe(true);
    expect(lines.some((l) => /will REFUSE it/.test(l))).toBe(false);
    // The promise is kept AND the dispatcher is the stub — an un-intercepted
    // call here would be a real EC2 DescribeSnapshots/CreateSnapshot.
    expect(vi.mocked(createPreDeleteFinalSnapshot)).toHaveBeenCalledWith(
      'AWS::EC2::Volume',
      'phys-D',
      'D',
      expect.anything(),
      expect.anything(),
      { attemptStartedAt: expect.any(Number), recorded: expect.anything() }
    );
  });

  it('failed CREATE (--revert-failed) carries the same verdict', async () => {
    const refused = await planLines('AWS::Neptune::DBCluster', 'cc-api', 'failed', {
      GlobalClusterIdentifier: 'g1',
    });
    expect(refused.some((l) => /FAILED create, DeletionPolicy Snapshot .*will REFUSE it/.test(l))).toBe(
      true
    );

    vi.clearAllMocks();
    const ok = await planLines('AWS::EC2::Volume', 'cc-api', 'failed');
    expect(ok.some((l) => /FAILED create, DeletionPolicy Snapshot — final snapshot, then delete/.test(l))).toBe(
      true
    );
  });

  it('a payload resource type is described on the label that names --skip-final-snapshot (go-to-k/cdkd#4214)', async () => {
    for (const { value: payload } of PASTE_PAYLOADS) {
      for (const kind of ['completed', 'failed'] as const) {
        vi.clearAllMocks();
        const lines = await planLines(payload, 'sdk', kind);
        const label = lines.findLast((l) => /--skip-final-snapshot/.test(l) && /- delete/.test(l));
        expect(label, `${kind} ${payload}`).toContain(
          '- delete   D (a resource type that is not a plain identifier) ['
        );
        expect(label).toContain('re-run with --skip-final-snapshot');
        withPasteDir((dir) => {
          expectNoCommandBesideDisplay(label!, payload);
          expect(spansThatRun(label!, dir), payload).toEqual([]);
        });
      }
    }
  }, 120_000);

  it('--skip-final-snapshot wins over the refusal note (nothing is refused under the opt-out)', async () => {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const info = getLogger().info as unknown as ReturnType<typeof vi.fn>;
    installSnapshotPlan('AWS::RDS::DBInstance', 'cc-api', 'completed');
    await rollbackCommand('S', { ...baseOpts, skipFinalSnapshot: true });
    const lines = info.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => /NO final snapshot \(--skip-final-snapshot\)/.test(l))).toBe(true);
    expect(lines.some((l) => /will REFUSE it/.test(l))).toBe(false);
  });
});

/**
 * Issue #1368: the plan preview must not unwind a record for an op the
 * replay will REFUSE. Only observable across SEGMENTS — the preview state is
 * what the NEXT (older) segment's plan is classified against, so a wrongly
 * dropped record turns the older segment's real work into
 * `skip — already reverted` in the one preview the user reads before `y`.
 */
describe('rollbackCommand — plan preview vs a refused Snapshot delete (#1368)', () => {
  beforeEach(() => vi.clearAllMocks());

  /**
   * TWO segments touching the SAME logical id, under a Snapshot policy on a
   * cc-api-routed atomic record (by default a Neptune cluster in a global
   * cluster, the shape the replay refuses).
   */
  function installTwoSegmentPlan(
    kind: 'completed' | 'failed',
    resourceType: string,
    opProperties: Record<string, unknown>
  ): FakeBackend {
    const op = {
      logicalId: 'D',
      changeType: 'CREATE',
      resourceType,
      physicalId: 'phys-D',
      provisionedBy: 'sdk',
      ...(kind === 'completed' && { properties: opProperties }),
      ...(kind === 'failed' && { attemptedProperties: opProperties }),
    };
    const segment = (reason: string) => ({
      timestamp: 1,
      reason,
      initialDeploy: false,
      operations: kind === 'completed' ? [op] : [],
      ...(kind === 'failed' && { failedOperations: [op] }),
    });
    return installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({
        state: {
          version: 8,
          stackName: 'S',
          region: 'us-east-1',
          resources: {
            D: {
              physicalId: 'phys-D',
              resourceType,
              properties: {},
              attributes: {},
              dependencies: [],
              deletionPolicy: 'Snapshot',
              provisionedBy: 'cc-api',
            },
          },
          outputs: {},
          lastModified: 1,
        },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        // Oldest first; the preview walks newest-first.
        segments: [segment('no-rollback-failure'), segment('auto-rollback-clean')],
      }),
    });
  }

  async function planLinesFor(
    kind: 'completed' | 'failed',
    opts: Record<string, unknown> = {},
    resourceType = 'AWS::Neptune::DBCluster',
    opProperties: Record<string, unknown> = { GlobalClusterIdentifier: 'g1' }
  ): Promise<string[]> {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const info = getLogger().info as unknown as ReturnType<typeof vi.fn>;
    installTwoSegmentPlan(kind, resourceType, opProperties);
    await rollbackCommand('S', {
      ...baseOpts,
      ...(kind === 'failed' && { revertFailed: true }),
      ...opts,
    }).catch(() => undefined); // the refusal exits 2; the preview is the subject
    return info.mock.calls.map((c) => String(c[0]));
  }

  describe.each([
    ['AWS::Neptune::DBCluster', { GlobalClusterIdentifier: 'g1' }],
    ['AWS::RDS::DBCluster', { GlobalClusterIdentifier: { Ref: 'G' } }],
  ])('go-to-k/cdkd#7906: a cc-api %s its op bag keeps on Cloud Control', (type, bag) => {
    it('completed CREATE: the preview keeps its record (refused), and unwinds it with no membership', async () => {
      const kept = await planLinesFor('completed', {}, type, bag);
      expect(kept.some((l) => /already reverted/.test(l))).toBe(false);
      vi.clearAllMocks();
      const handed = await planLinesFor('completed', {}, type, {});
      expect(handed.some((l) => /already reverted/.test(l))).toBe(true);
    });

    it('failed CREATE (--revert-failed): the preview keeps its record too', async () => {
      const kept = await planLinesFor('failed', {}, type, bag);
      expect(kept.some((l) => /left nothing to revert/.test(l))).toBe(false);
      vi.clearAllMocks();
      const handed = await planLinesFor('failed', {}, type, {});
      expect(handed.some((l) => /left nothing to revert/.test(l))).toBe(true);
    });
  });

  it('a refused completed-CREATE keeps its record, so the older segment is not mislabelled', async () => {
    const lines = await planLinesFor('completed');
    // Both segments describe the same real work...
    expect(lines.filter((l) => /will REFUSE it/.test(l))).toHaveLength(2);
    // ...and neither is downgraded to a no-op by a preview that unwound a
    // delete which never happens.
    expect(lines.some((l) => /already reverted/.test(l))).toBe(false);
  });

  it('a refused failed-CREATE (--revert-failed) keeps its record too', async () => {
    const lines = await planLinesFor('failed');
    expect(lines.filter((l) => /FAILED create.*will REFUSE it/.test(l))).toHaveLength(2);
    expect(lines.some((l) => /left nothing to revert/.test(l))).toBe(false);
  });

  it('--skip-final-snapshot: nothing is refused, so the preview DOES unwind (opposite polarity)', async () => {
    const lines = await planLinesFor('completed', { skipFinalSnapshot: true });
    // The newest segment deletes for real, so the older segment's item for
    // the same id correctly becomes a no-op.
    expect(lines.filter((l) => /NO final snapshot \(--skip-final-snapshot\)/.test(l))).toHaveLength(
      1
    );
    expect(lines.some((l) => /already reverted/.test(l))).toBe(true);
  });

  it('a snapshottable shape still unwinds the preview (the carve-out is refusal-only)', async () => {
    // Same two-segment journal, but a type cdkd CAN snapshot on this route —
    // the delete WILL happen, so the record must still be unwound and the
    // older segment's item correctly becomes a no-op.
    const lines = await planLinesFor('completed', {}, 'AWS::EC2::Volume');
    expect(lines.filter((l) => /final snapshot, then delete/.test(l))).toHaveLength(1);
    expect(lines.some((l) => /already reverted/.test(l))).toBe(true);
  });
});

/**
 * Issue [#3064](https://github.com/go-to-k/cdkd/issues/3064): the plan preview
 * is what the user CONFIRMS against, so a forged row here is worse than a
 * forged diagnostic line -- the confirmation attests to something other than
 * what will run.
 *
 * `rollback-journal.json` is a sibling of `state.json` in the same bucket and
 * carries no more validation than an unchecked cast, so every field the
 * preview renders is attacker-writable.
 *
 * Two dimensions per site. The HOLE is the guard being dropped. The CLASS is
 * `asciiOnly` being swapped for the denylist, which still removes a newline
 * but leaves the invisible formatters and bidi marks that `display-safe.ts`
 * names as its residual -- a control byte is in BOTH classes and cannot tell
 * them apart, which is why every fixture below carries a zero-width space too.
 */
describe('rollbackCommand — a planted journal cannot forge a plan row (#3064)', () => {
  let originalIsTTY: boolean | undefined;
  beforeEach(() => {
    originalIsTTY = process.stdin.isTTY;
    vi.clearAllMocks();
  });
  afterEach(() => setStdinIsTty(originalIsTTY));

  const CTRL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
  const INVISIBLE = /[\u200b-\u200f\ufeff]/;

  const FORGED_ID = 'Vic\u200btim\n  - delete   RealDatabase (AWS::RDS::DBInstance)';
  const FORGED_TYPE = 'AWS::S3::Buc\u200bket\n  - delete   RealBucket (AWS::S3::Bucket)';

  function installForgedJournal(
    kind: 'completed' | 'failed',
    opOverride: Record<string, unknown> = {},
    roleArnOverride?: string
  ): FakeBackend {
    const op = {
      logicalId: FORGED_ID,
      changeType: 'CRE\u200bATE\n  forged-change-type',
      resourceType: FORGED_TYPE,
      physicalId: 'phys-D',
      provisionedBy: 'sdk',
      ...(kind === 'failed' && { attemptedProperties: {} }),
      ...opOverride,
    };
    return installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({
        state: {
          version: 8,
          stackName: 'S',
          region: 'us-east-1',
          resources: {},
          outputs: {},
          lastModified: 1,
        },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [
          {
            runId: '2026\u200b0101\n  - delete   RealQueue (AWS::SQS::Queue)',
            timestamp: 1,
            reason: 'auto-rollb\u200back-clean\n  - delete   RealTable (AWS::DynamoDB::Table)',
            // Rendered in its own `Note:` line directly ABOVE the plan header --
            // the one journal field the first fix round did not enumerate.
            roleArn:
              roleArnOverride ??
              'arn:aws:iam::1:role/De\u200bploy\n  - delete   RealRole (AWS::IAM::Role)',
            initialDeploy: false,
            operations: kind === 'completed' ? [op] : [],
            ...(kind === 'failed' && { failedOperations: [op] }),
          },
        ],
      }),
    });
  }

  async function forgedPlanLines(
    kind: 'completed' | 'failed',
    opts: Record<string, unknown> = {},
    opOverride: Record<string, unknown> = {},
    roleArnOverride?: string
  ): Promise<string[]> {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const info = getLogger().info as unknown as ReturnType<typeof vi.fn>;
    installForgedJournal(kind, opOverride, roleArnOverride);
    await rollbackCommand('S', { ...baseOpts, ...opts }).catch(() => undefined);
    return info.mock.calls.map((c) => String(c[0]));
  }

  /**
   * The plan's own first line begins with a newline (it separates segments), so
   * "contains no newline" is the wrong assertion. What must hold is that no
   * line the journal CONTRIBUTED text to gained a second one -- i.e. the
   * forged rows never become rows.
   */
  const forgedRowCount = (lines: string[]): number =>
    lines.join('\n').split('\n').filter((l) => /^\s*- delete\s+Real/.test(l)).length;

  it('the completed-operation label cannot inject a row', async () => {
    const lines = await forgedPlanLines('completed');

    expect(forgedRowCount(lines)).toBe(0);
    for (const line of lines) {
      expect(line.replace(/^\n/, '')).not.toMatch(CTRL);
      expect(line).not.toMatch(INVISIBLE);
    }
    // Removed, not censored: the operator still sees what the journal claimed.
    expect(lines.join('\n')).toContain('Vic tim');
  });

  it('an all-ASCII id cannot plant the row\'s own annotation wording -- its boundary is quoted (#3092)', async () => {
    // Survives the allowlist untouched: no newline, no invisible. Un-quoted,
    // the row read `- skip     X (AWS::RDS::DBInstance) -- already reverted
    // (AWS::S3::Bucket) — already reverted`, and a reader stops at the first
    // `(type)`.
    const spoof = 'X (AWS::RDS::DBInstance) -- already reverted';
    const lines = await forgedPlanLines('completed', {}, {
      logicalId: spoof,
      resourceType: 'AWS::S3::Bucket',
      changeType: 'CREATE',
    });
    const rows = lines.join('\n').split('\n').filter((l) => /^\s*- /.test(l));

    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain(`- skip     "${spoof}" (AWS::S3::Bucket) — already reverted`);
    // Outside the quotes, the annotation appears exactly once: the genuine one.
    expect(rows[0]!.replace(`"${spoof}"`, '').split('already reverted')).toHaveLength(2);
  });

  it('a MAXIMAL role ARN in the --role-arn note is NOT cut (issue #3397 review)', async () => {
    // The BEHAVIOURAL half of `safeRoleArn`. The source-shape assertions above
    // pin that the helper exists and which cap it names; only this one proves
    // an AWS-legal ARN survives the render. Before the helper this value went
    // through `safe()`'s 255 default and came back
    // `[cut: 358 more characters withheld]` -- inside `pass --role-arn to
    // match`, the sentence whose only job is to say which role to pass back.
    //
    // 613 code points: `arn:` + `aws-us-gov` + `:iam::` + 12 + `:role`, then a
    // 512-character path (its own slashes included) and a 64-character name.
    const path = `/${'p'.repeat(510)}/`;
    const maximalArn = `arn:aws-us-gov:iam::123456789012:role${path}${'n'.repeat(64)}`;
    expect(Array.from(maximalArn).length).toBe(613);

    const lines = await forgedPlanLines('completed', {}, {}, maximalArn);
    const note = lines.find((l) => l.includes('the failed deploy ran with --role-arn'));

    expect(note, 'the --role-arn note was not rendered at all').toBeDefined();
    expect(note, 'a legitimate maximal ARN was truncated in the message naming it').toContain(
      maximalArn
    );
    expect(note).not.toContain('withheld');
    // ...and the note still carries its remedy, so the assertion above is not
    // satisfied by a line that is nothing but the ARN.
    expect(note).toContain('pass --role-arn to match');
  });

  it('a value past the identifier cap is cut and the cut is named (#3092)', async () => {
    const long = 'A'.repeat(300);
    const lines = await forgedPlanLines('completed', {}, {
      logicalId: long,
      resourceType: 'AWS::S3::Bucket',
      changeType: 'CREATE',
    });
    const row = lines.join('\n').split('\n').find((l) => /^\s*- skip/.test(l));

    expect(row).toBeDefined();
    expect(row).not.toContain(long);
    expect(row).toContain(`${'A'.repeat(255)} ${cutMarker(45, 'A'.repeat(45))} (AWS::S3::Bucket)`);
  });

  it('the failed-operation label cannot inject a row', async () => {
    const lines = await forgedPlanLines('failed', { revertFailed: true });

    expect(forgedRowCount(lines)).toBe(0);
    for (const line of lines) {
      expect(line.replace(/^\n/, '')).not.toMatch(CTRL);
      expect(line).not.toMatch(INVISIBLE);
    }
  });

  it('the not-reverting `left as-is` label cannot inject a row', async () => {
    // `--revert-failed` OFF is a different label function from the two above,
    // and it renders the failed op's changeType as well.
    const lines = await forgedPlanLines('failed');

    expect(forgedRowCount(lines)).toBe(0);
    for (const line of lines) {
      expect(line.replace(/^\n/, '')).not.toMatch(CTRL);
      expect(line).not.toMatch(INVISIBLE);
    }
    // Described, not shown: the label names `--revert-failed`, and a line
    // that displays a journal value carries no command (go-to-k/cdkd#4214).
    const leftAsIs = lines.find((l) => l.includes('(left as-is)'));
    expect(leftAsIs).toContain(
      '(left as-is) a logical id that is not a plain identifier (a resource type that is not a ' +
        'plain identifier) — its a change type that is not a plain identifier FAILED mid-deploy'
    );
    expect(leftAsIs).not.toMatch(/Vic|Buc|CRE/);
  });

  it('the SEGMENT header cannot inject a row through its reason or run id', async () => {
    const lines = await forgedPlanLines('completed');
    const header = lines.find((l) => l.includes('Segment 1/1'));

    expect(header).toBeDefined();
    expect(header!.replace(/^\n/, '')).not.toMatch(CTRL);
    expect(header).not.toMatch(INVISIBLE);
    expect(header).toContain('auto-rollb ack-clean');
    expect(header).toContain('2026 0101');
  });

  it('the `--role-arn` NOTE above the plan cannot inject a row', async () => {
    // A journal field the first round's enumeration missed: it is not an op
    // field and not a segment-header field, and it prints INSIDE the block the
    // user confirms against.
    const lines = await forgedPlanLines('completed');
    const note = lines.find((l) => l.includes('ran with --role-arn'));

    expect(note).toBeDefined();
    expect(note).not.toMatch(CTRL);
    expect(note).not.toMatch(INVISIBLE);
    // Described, not shown: the note names `--role-arn` (go-to-k/cdkd#4214).
    expect(note).toContain(
      'ran with --role-arn and a role ARN that is not a plain identifier (read it from the rollback journal);'
    );
    expect(note).not.toContain('De');
    expect(forgedRowCount(lines)).toBe(0);
  });

  // go-to-k/cdkd#7367: a create AWS refused for a taken name made nothing, so
  // the plan names no --revert-failed for it and names the record holding the
  // name as not to be deleted; an op without the verdict keeps the old line.
  it('a failed CREATE AWS refused for a taken name is left as-is without --revert-failed advice (go-to-k/cdkd#7367)', async () => {
    const base = { logicalId: 'TableB', resourceType: 'AWS::DynamoDB::Table', changeType: 'CREATE', physicalId: undefined };
    const lines = await forgedPlanLines('failed', {}, { ...base, nameTakenAtCreate: true, nameHeldBy: 'TableA' });
    expect(lines.findLast((l) => l.includes('(left as-is)'))).toBe(
      '  - (left as-is) TableB (AWS::DynamoDB::Table) — its CREATE FAILED mid-deploy: AWS refused its create ' +
        'because another resource already holds its name, so nothing was created and there is nothing of it to ' +
        "revert or delete. This stack's TableA holds that name — a construct moved or renamed keeps its explicit " +
        "name under a new logical id. Do not delete or import that resource: it is already this stack's. Keep " +
        "the construct's old logical id, or give the new resource another name"
    );
    const control = await forgedPlanLines('failed', {}, base);
    expect(control.findLast((l) => l.includes('(left as-is)'))).toBe(
      '  - (left as-is) TableB (AWS::DynamoDB::Table) — its CREATE FAILED mid-deploy; pass --revert-failed to attempt reverting it'
    );
    // No holder of the stack's own: the row asks to confirm the holder, and
    // still suggests no --revert-failed (it has nothing to act on).
    const unknown = await forgedPlanLines('failed', {}, { ...base, nameTakenAtCreate: true });
    const unknownRow = unknown.findLast((l) => l.includes('(left as-is)'));
    expect(unknownRow).toContain('confirm who holds the name before deleting it');
    expect(unknownRow).not.toContain('nothing was created');
    expect(unknownRow).not.toContain('pass --revert-failed');
  }, 120_000);

  // go-to-k/cdkd#7367: the `--revert-failed` plan's skip row, through the command.
  it('the --revert-failed plan row of a create AWS refused for a taken name carries the name-taken advice (go-to-k/cdkd#7367)', async () => {
    const base = { logicalId: 'TableB', resourceType: 'AWS::DynamoDB::Table', changeType: 'CREATE', physicalId: undefined };
    const held = await forgedPlanLines('failed', { revertFailed: true }, { ...base, nameTakenAtCreate: true, nameHeldBy: 'TableA' });
    const heldRow = held.findLast((l) => l.includes('- skip     TableB'));
    expect(heldRow).toContain('— failed CREATE: AWS refused its create because another resource already holds its name, so nothing was created');
    expect(heldRow).toContain("This stack's TableA holds that name");
    const unknown = await forgedPlanLines('failed', { revertFailed: true }, { ...base, nameTakenAtCreate: true });
    const unknownRow = unknown.findLast((l) => l.includes('- skip     TableB'));
    expect(unknownRow).toContain('confirm who holds the name before deleting it');
    expect(unknownRow).not.toContain('nothing was created');
    const control = await forgedPlanLines('failed', { revertFailed: true }, base);
    expect(control.findLast((l) => l.includes('- skip     TableB'))).toBe(
      '  - skip     TableB (AWS::DynamoDB::Table) — failed CREATE recorded no physical id'
    );
  }, 120_000);

  it('a payload id, type, change type or role ARN is described beside --revert-failed / --role-arn (go-to-k/cdkd#4214)', async () => {
    for (const { value: payload } of PASTE_PAYLOADS) {
      const lines = await forgedPlanLines(
        'failed',
        {},
        { logicalId: payload, resourceType: payload, changeType: payload },
        `arn:aws:iam::1:role/${payload}`
      );
      // `findLast`: the logger mock accumulates across the loop's runs.
      const leftAsIs = lines.findLast((l) => l.includes('(left as-is)'));
      const note = lines.findLast((l) => l.includes('ran with --role-arn'));
      expect(leftAsIs, payload).toContain('pass --revert-failed');
      expect(note, payload).toContain('a role ARN that is not a plain identifier');
      withPasteDir((dir) => {
        for (const line of [leftAsIs!, note!]) {
          expect(line, payload).not.toContain(payload);
          expectNoCommandBesideDisplay(line, payload);
          expect(spansThatRun(line, dir), payload).toEqual([]);
        }
      });
    }
    // A plain value that is not a role ARN is described too (review of #4270).
    // The last one IS a role ARN to `isIamRoleArn` (no space, `[!-~]` path)
    // but not a plain identifier, so it pins the identity half of the gate.
    for (const notArn of ['--state-bucket=evil', '~root', 'arn:aws:iam::1:role/x$(id)']) {
      const lines = await forgedPlanLines('completed', {}, {}, notArn);
      const note = lines.findLast((l) => l.includes('ran with --role-arn'));
      expect(note, notArn).toContain('a role ARN that is not a plain identifier');
      expect(note, notArn).not.toContain(notArn);
    }
    // CONTROL: plain values keep their spelling.
    const plain = await forgedPlanLines(
      'failed',
      {},
      { logicalId: 'Bucket', resourceType: 'AWS::S3::Bucket', changeType: 'CREATE' },
      'arn:aws:iam::1:role/Deploy'
    );
    expect(plain.findLast((l) => l.includes('(left as-is)'))).toBe(
      '  - (left as-is) Bucket (AWS::S3::Bucket) — its CREATE FAILED mid-deploy; pass --revert-failed to attempt reverting it'
    );
    expect(plain.findLast((l) => l.includes('ran with --role-arn'))).toContain(
      'ran with --role-arn arn:aws:iam::1:role/Deploy;'
    );
  }, 120_000);

  it('a field that sanitizes to NOTHING renders the placeholder, not an empty slot', async () => {
    // `logicalId: '\u200b'` is all invisibles. Without the fallback the row
    // reads `- skip      (AWS::...)`, i.e. as if the id were absent -- while
    // the replay still keys on the raw `'\u200b'`. The predicate's
    // `|| UNRENDERABLE` is what keeps the slot visibly filled.
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const info = getLogger().info as unknown as ReturnType<typeof vi.fn>;
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({
        state: { version: 8, stackName: 'S', region: 'us-east-1', resources: {}, outputs: {}, lastModified: 1 },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [
          {
            timestamp: 1,
            reason: 'auto-rollback-clean',
            initialDeploy: false,
            operations: [
              {
                logicalId: '\u200b',
                changeType: 'CREATE',
                resourceType: 'AWS::S3::Bucket',
                physicalId: 'p',
                provisionedBy: 'sdk',
              },
            ],
          },
        ],
      }),
    });
    await rollbackCommand('S', { ...baseOpts }).catch(() => undefined);
    const row = info.mock.calls.map((c) => String(c[0])).find((l) => /^\s*- skip/.test(l));

    expect(row).toBeDefined();
    expect(row).toContain('<unrenderable> (AWS::S3::Bucket)');
  });

  it('the stack name and region reach every message sanitized on the no-arg path', async () => {
    // With no positional argument the command picks the single journaled
    // stack from a RAW KEY SCAN, so `stackName` / `region` are S3 key segments
    // there -- the same population `state.ts` guards. The plan header and the
    // confirmation prompt are the two lines that matter most.
    const hostileStack = 'Gho\u200bst\n  - delete   RealDatabase (AWS::RDS::DBInstance)';
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const info = getLogger().info as unknown as ReturnType<typeof vi.fn>;
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: hostileStack, region: 'us-east-1' }]),
      listRawKeys: vi.fn().mockResolvedValue([
        `cdkd/${hostileStack}/us-east-1/rollback-journal.json`,
      ]),
      getState: vi.fn().mockResolvedValue({
        state: {
          version: 8,
          stackName: hostileStack,
          region: 'us-east-1',
          resources: {},
          outputs: {},
          lastModified: 1,
        },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: hostileStack,
        region: 'us-east-1',
        segments: [
          { timestamp: 1, reason: 'auto-rollback-clean', initialDeploy: false, operations: [] },
        ],
      }),
    });
    await rollbackCommand(undefined, { ...baseOpts }).catch(() => undefined);
    const lines = info.mock.calls.map((c) => String(c[0]));

    expect(forgedRowCount(lines)).toBe(0);
    for (const line of lines) {
      expect(line.replace(/^\n/, '')).not.toMatch(CTRL);
      expect(line).not.toMatch(INVISIBLE);
    }
    expect(
      lines.some((l) => l.includes('Rollback plan for a stack name that is not a plain identifier (us-east-1):'))
    ).toBe(true);
    expect(lines.join('\n')).not.toContain('Gho st');
  });

  it('the CONFIRMATION PROMPT itself is sanitized', async () => {
    // The prompt is the one line the user answers `y` to. It is reached only
    // without `--force` / `--yes` and on a TTY; the readline mock at the top
    // of this file records the exact text handed to `question()`.
    const hostileStack = 'Gho\u200bst\n  - delete   RealDatabase (AWS::RDS::DBInstance)';
    setStdinIsTty(true);
    readlineQuestion.mockResolvedValue('n');
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: hostileStack, region: 'us-east-1' }]),
      listRawKeys: vi.fn().mockResolvedValue([
        `cdkd/${hostileStack}/us-east-1/rollback-journal.json`,
      ]),
      getState: vi.fn().mockResolvedValue({
        state: {
          version: 8,
          stackName: hostileStack,
          region: 'us-east-1',
          resources: {},
          outputs: {},
          lastModified: 1,
        },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: hostileStack,
        region: 'us-east-1',
        segments: [
          { timestamp: 1, reason: 'auto-rollback-clean', initialDeploy: false, operations: [] },
        ],
      }),
    });
    await rollbackCommand(undefined, { ...baseOpts, force: false, yes: false }).catch(
      () => undefined
    );

    expect(readlineQuestion).toHaveBeenCalledTimes(1);
    const prompt = String(readlineQuestion.mock.calls[0]![0]);
    expect(prompt).not.toMatch(CTRL);
    expect(prompt).not.toMatch(INVISIBLE);
    expect(prompt).toContain('Roll back a stack name that is not a plain identifier (us-east-1)?');
    expect(prompt).not.toContain('Gho');
  });

  it('the previewState LOOKUPS stay keyed on the RAW logicalId', async () => {
    // The one place sanitizing is WRONG. The preview classifies each older
    // segment against a running copy of state that the newer segments' plan
    // has already mutated, and those mutations index by `op.logicalId`. A
    // sanitized key would delete the wrong entry (nothing), so the older
    // segment's op on the same id would classify as a live `revert` instead
    // of `no longer in state`. This fixture is the only one in the suite whose
    // journal id differs from its sanitized form AND exists in state, which is
    // what makes the two keys observable as different -- an ASCII id cannot.
    const X = 'Vic\u200btim';
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const info = getLogger().info as unknown as ReturnType<typeof vi.fn>;
    const record = {
      physicalId: 'phys-X',
      resourceType: 'AWS::S3::Bucket',
      properties: {},
      attributes: {},
      dependencies: [],
      provisionedBy: 'sdk',
    };
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({
        state: {
          version: 8,
          stackName: 'S',
          region: 'us-east-1',
          resources: { [X]: record },
          outputs: {},
          lastModified: 1,
        },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [
          // OLDER: an update of X, replayed second.
          {
            timestamp: 1,
            reason: 'auto-rollback-clean',
            initialDeploy: false,
            operations: [
              {
                logicalId: X,
                changeType: 'UPDATE',
                resourceType: 'AWS::S3::Bucket',
                physicalId: 'phys-X',
                provisionedBy: 'sdk',
                previousState: { ...record, properties: { Old: true } },
              },
            ],
          },
          // NEWER: the create of X, replayed first; its `delete` removes X
          // from the preview, so the older UPDATE must then read as gone.
          {
            timestamp: 2,
            reason: 'auto-rollback-clean',
            initialDeploy: false,
            operations: [
              {
                logicalId: X,
                changeType: 'CREATE',
                resourceType: 'AWS::S3::Bucket',
                physicalId: 'phys-X',
                provisionedBy: 'sdk',
              },
            ],
          },
        ],
      }),
    });
    await rollbackCommand('S', { ...baseOpts }).catch(() => undefined);
    const rows = info.mock.calls.map((c) => String(c[0])).filter((l) => /^\s*- /.test(l));

    expect(rows.some((l) => /^\s*- delete\s+"Vic tim/.test(l))).toBe(true);
    expect(rows.some((l) => /^\s*- skip\s+"Vic tim" .*no longer in state/.test(l))).toBe(true);
    expect(rows.some((l) => /^\s*- revert\s+Vic tim/.test(l))).toBe(false);
  });

  it('the REGION reaches the plan header and the prompt sanitized', async () => {
    // Every other fixture in this file uses `us-east-1`, so un-sanitizing the
    // REGION half of a `${safe(stackName)} (${safe(region)})` pair reddened
    // nothing while the stack-name half was fenced. The region is an S3 key
    // segment on the no-arg path exactly as the stack name is.
    const hostileRegion = 'us-\u200beast-1\n  - delete   RealDatabase (AWS::RDS::DBInstance)';
    setStdinIsTty(true);
    readlineQuestion.mockResolvedValue('n');
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const info = getLogger().info as unknown as ReturnType<typeof vi.fn>;
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: hostileRegion }]),
      listRawKeys: vi.fn().mockResolvedValue([`cdkd/S/${hostileRegion}/rollback-journal.json`]),
      getState: vi.fn().mockResolvedValue({
        state: {
          version: 8,
          stackName: 'S',
          region: hostileRegion,
          resources: {},
          outputs: {},
          lastModified: 1,
        },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: 'S',
        region: hostileRegion,
        segments: [
          { timestamp: 1, reason: 'auto-rollback-clean', initialDeploy: false, operations: [] },
        ],
      }),
    });
    await rollbackCommand(undefined, { ...baseOpts, force: false, yes: false }).catch(
      () => undefined
    );
    const lines = info.mock.calls.map((c) => String(c[0]));
    const prompt = String(readlineQuestion.mock.calls[0]?.[0] ?? '');

    expect(forgedRowCount(lines)).toBe(0);
    expect(
      lines.some((l) => l.includes('Rollback plan for S (a region that is not a plain identifier):'))
    ).toBe(true);
    expect(prompt).not.toMatch(CTRL);
    expect(prompt).not.toMatch(INVISIBLE);
    expect(prompt).toContain('Roll back S (a region that is not a plain identifier)?');
    expect(prompt).not.toContain('us-');
  });

  it('the multi-journal CANDIDATE LIST cannot inject a row', async () => {
    // Reached with no argument when more than one stack has a journal. The
    // names and regions come straight from a raw key scan.
    const a = 'Al\u200bpha\n  - delete   RealDatabase (AWS::RDS::DBInstance)';
    const b = 'Be\u200bta';
    installSetup({
      listRawKeys: vi.fn().mockResolvedValue([
        `cdkd/${a}/us-east-1/rollback-journal.json`,
        `cdkd/${b}/eu-\u200bwest-1/rollback-journal.json`,
      ]),
    });
    const caught = await rollbackCommand(undefined, { ...baseOpts }).catch((e: unknown) => e);
    const message = (caught as Error).message;

    expect(message).toContain('Multiple stacks have a rollback journal');
    // The list's own newlines are structural; the forged row must not be one.
    expect(message.split('\n').filter((l) => /^\s*- delete\s+Real/.test(l))).toHaveLength(0);
    expect(message).not.toMatch(INVISIBLE);
    // go-to-k/cdkd#3760: a name or region that is not a plain identifier is
    // described, never printed, so neither planted spelling survives.
    expect(message).not.toContain('Al pha');
    expect(message).not.toContain('west-1');
    expect(message).toContain(
      '  - a stack name that is not a plain identifier (us-east-1)\n' +
        '  - a stack name that is not a plain identifier (a region that is not a plain identifier)'
    );
  });

  it('the CANDIDATE LIST cannot wrap a padded name into a counterfeit row (#3760)', async () => {
    // No newline and no invisible character: interior padding alone would
    // wrap on a terminal of the right width, so a folding helper let it through.
    const padded = `ProdStack${' '.repeat(60)}Re-run with: cdkd destroy --all --force #`;
    installSetup({
      listRawKeys: vi.fn().mockResolvedValue([
        `cdkd/${padded}/us-east-1/rollback-journal.json`,
        `cdkd/Other/us-east-1/rollback-journal.json`,
      ]),
    });
    const caught = await rollbackCommand(undefined, { ...baseOpts }).catch((e: unknown) => e);
    const message = (caught as Error).message;

    expect(message).toContain('Multiple stacks have a rollback journal');
    expect(message).not.toContain('cdkd destroy');
    expect(message).toContain('  - a stack name that is not a plain identifier (us-east-1)');
    // A plain sibling keeps its identity.
    expect(message).toContain('  - Other (us-east-1)');
    // A described row says where the records are listed as stored.
    expect(message).toContain("list the records as stored with 'cdkd state list --long'");
  });

  it('the CANDIDATE LIST points to the stored records for a described REGION alone (#3760)', async () => {
    installSetup({
      listRawKeys: vi.fn().mockResolvedValue([
        `cdkd/Plain/us${' '.repeat(60)}Re-run with: evil #/rollback-journal.json`,
        `cdkd/Other/us-east-1/rollback-journal.json`,
      ]),
    });
    const caught = await rollbackCommand(undefined, { ...baseOpts }).catch((e: unknown) => e);
    const message = (caught as Error).message;

    expect(message).toContain('  - Plain (a region that is not a plain identifier)');
    expect(message).toContain("list the records as stored with 'cdkd state list --long'");
    expect(message).not.toContain('evil');
  });

  it('the CANDIDATE LIST does not cut a legitimate deep nested-stack name', async () => {
    // Issue #3164's cap, at this list rather than at `cdkd state list`. A cdkd
    // state-record name is NOT a CloudFormation stack name: a nested-stack
    // child's is `${parent}~${logicalId}`, applied once per nesting level, so a
    // legitimate deep child runs past `displayIdent`'s 255 default. These rows
    // are what the user copies a `cdkd rollback <stack>` argument OUT of, so a
    // cut one hands them an argument that resolves to nothing -- which is worse
    // than a long row, and is a byte change on a LEGITIMATE value either way.
    //
    // The expected value is built from its own literals (`128`, `255`, `4`)
    // rather than from the constant the subject reads, so a mutation of that
    // constant cannot move both sides together.
    const deepest = `${'R'.repeat(128)}${`~${'L'.repeat(255)}`.repeat(4)}`;
    expect(deepest).toHaveLength(1152);

    installSetup({
      listRawKeys: vi.fn().mockResolvedValue([
        `cdkd/${deepest}/us-east-1/rollback-journal.json`,
        `cdkd/Other/us-east-1/rollback-journal.json`,
      ]),
    });
    const caught = await rollbackCommand(undefined, { ...baseOpts }).catch((e: unknown) => e);
    const message = (caught as Error).message;

    expect(message).toContain(`  - ${deepest} (us-east-1)`);
    expect(message).not.toContain('[cut:');
    // Nothing is described, so no pointer is printed.
    expect(message).not.toContain('cdkd state list --long');
  });

  it('the CANDIDATE LIST does not print a planted name past the stack-name cap', async () => {
    // The FLOOR half. Widening a cap is one-sided without it: site-local
    // over-loosening (`maxCodePoints: 999999`) stays green against the case
    // above, so only this one distinguishes "the right cap" from "no cap".
    // Since go-to-k/cdkd#3760 a name past the cap is not a plain identifier, so
    // it is described rather than cut.
    const planted = `P${'q'.repeat(1152)}`;

    installSetup({
      listRawKeys: vi.fn().mockResolvedValue([
        `cdkd/${planted}/us-east-1/rollback-journal.json`,
        `cdkd/Other/us-east-1/rollback-journal.json`,
      ]),
    });
    const caught = await rollbackCommand(undefined, { ...baseOpts }).catch((e: unknown) => e);
    const message = (caught as Error).message;

    expect(message).not.toContain('qqqq');
    expect(message).toContain('  - a stack name that is not a plain identifier (us-east-1)');
  });

  it('every stack-name render in this file takes the wider cap, not just the candidate list', () => {
    // PORTED from `state-ref-display-boundary.test.ts`'s fence, after the first
    // version here was measured green under SIX evasions: a new
    // `safe(ref.stackName)` site, `const aliasSafe = safe`, `{ s: safe }.s(...)`,
    // `safe(String(stackName))`, and two existing sites reverted through a
    // template literal. That version was a two-spelling blacklist plus a `>= 10`
    // floor against 11 real sites -- it could not see a rename, and ten of the
    // twelve sites have no other behavioural coverage, so it was their only
    // guard.
    //
    // The working shape counts BARE references against an EXACT total. An alias
    // or an object property is still a reference and still counts, so every
    // evasion above moves the number instead of slipping past a pattern.
    const src = rollbackFamilySource();
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

    // Prove the scan SAW its input first: a stripper that ate the code as well
    // as the comments would satisfy an equality of two zeroes.
    expect(code.length).toBeGreaterThan(20_000);
    expect(code).toContain('function safeStack');
    expect(code).toContain('function safe');

    const safeStackRefs = code.match(/\bsafeStack\b/g) ?? [];
    const safeStackDecls = code.match(/\bfunction\s+safeStack\b/g) ?? [];
    expect(safeStackDecls).toHaveLength(1);

    // 1 declaration + the stack-name renders. One of them is the corrupted-state
    // key path, which joined its segments BEFORE sanitizing and so rendered the
    // whole `prefix/stack/region` under the identifier default.
    expect(safeStackRefs).toHaveLength(safeStackDecls.length + EXPECTED_STACK_NAME_RENDERS);

    // The `safeStack` total alone catches a render MOVED off the wide cap; it
    // cannot see one ADDED through the weak helper, because that leaves the
    // count untouched -- measured, and it is the first of the six evasions that
    // defeated this fence's previous version. So `safe` carries an exact total
    // too. It is deliberately NOT a spelling blacklist: an alias, an object
    // property and a `safe(String(x))` wrapper are all still references and all
    // still counted.
    //
    // Adding a legitimate `safe(...)` render means updating this number, which
    // is the forcing function -- the reviewer has to say which helper the new
    // value belongs in.
    const safeRefs = code.match(/\bsafe\b/g) ?? [];
    expect(safeRefs).toHaveLength(EXPECTED_SAFE_REFERENCES);

    // The ROLE-ARN class, tracked the same way and for the same reason
    // (go-to-k/cdkd#3397). `\bsafe\b` does not match inside `safeRoleArn` --
    // both sides of the boundary are word characters -- so this total is
    // independent of the one above, exactly as `safeStack`'s is.
    expect(code).toContain('function safeRoleArn');
    const roleArnDecls = code.match(/\bfunction\s+safeRoleArn\b/g) ?? [];
    expect(roleArnDecls).toHaveLength(1);
    const roleArnRefs = code.match(/\bsafeRoleArn\b/g) ?? [];
    expect(roleArnRefs).toHaveLength(roleArnDecls.length + EXPECTED_ROLE_ARN_RENDERS);

    // ...and the cap it carries is the ARN one. Without this the helper could
    // be quietly re-pointed at the 255 default and every count above would
    // still balance -- the "a fence must watch the field it claims" rule.
    expect(code).toMatch(
      /function safeRoleArn\([^)]*\)[^{]*\{\s*return displayIdent\(value, \{ maxCodePoints: ROLE_ARN_MAX_CODE_POINTS \}\);/
    );
  });

  it('the comment stripper does not remove code', () => {
    // Companion to the fence above, ported with it: both totals are exact, so
    // a stripper that ate a line carrying a reference would UNDER-count and
    // read as "no change". Pinned on inputs whose answer is known by eye,
    // including the shape that makes a naive `//` rule wrong -- a `://` inside
    // a URL string.
    const strip = (x: string): string =>
      x.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

    expect(strip('a(); // safeStack\nb();')).toBe('a(); \nb();');
    expect(strip('/* safeStack */ keep();')).toBe(' keep();');
    expect(strip("const u = 'https://x/y'; safe(r);")).toBe("const u = 'https://x/y'; safe(r);");
  });

  it('SOURCE SHAPE: no plan-label arm interpolates a journal field bare', () => {
    // The per-arm wiring fence. `safe()` itself is pinned above, but each of
    // the ~20 label arms wires it separately, and a hostile fixture reaches
    // only the arms its classification lands on. Reading the source closes the
    // rest at once: a bare `${op.logicalId}` / `${op.resourceType}` /
    // `${op.changeType}` / `${fop.*}` anywhere in this file is a rendered
    // journal field that escaped the predicate. The `previewState[op.logicalId]`
    // LOOKUPS are bracket access, not `${...}`, so they are not matched -- and
    // must not be.
    const src = rollbackFamilySource();
    const bare = src.match(/\$\{(?:op|fop)\.(?:logicalId|resourceType|changeType)\}/g) ?? [];

    expect(bare).toEqual([]);
    // The fence sees its input: the wrapped form must be present in numbers.
    expect((src.match(/\$\{safe\((?:op|fop)\.(?:logicalId|resourceType|changeType)\)\}/g) ?? []).length)
      .toBeGreaterThan(20);
  });

  it('a free-form SDK error message takes the DENYLIST, not the allowlist, and cannot forge a row', async () => {
    // The lock-release failure is the most reachable of the free-form renders:
    // any rejection from `releaseLock` lands here. S3's own text echoes the KEY,
    // which embeds the stack name -- so this is journal-adjacent even though
    // the message is the SDK's. Two things are pinned: the newline is gone
    // (the forgery), and a benign non-ASCII character SURVIVES (the class --
    // `asciiOnly` would eat the accented name, which is what makes it the
    // wrong class for prose an operator has to read).
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const warn = getLogger().warn as unknown as ReturnType<typeof vi.fn>;
    installOneCreateSegment();
    mockReleaseLock.mockRejectedValueOnce(
      new Error('AccessDenied for caf\u00e9\n  - delete   RealDatabase (AWS::RDS::DBInstance)')
    );
    await rollbackCommand('S', { ...baseOpts }).catch(() => undefined);
    const line = warn.mock.calls.map((c) => String(c[0])).find((l) => l.includes('Failed to release lock'));

    expect(line).toBeDefined();
    expect(line!.split('\n')).toHaveLength(1);
    expect(line).not.toMatch(CTRL);
    expect(line).toContain('caf\u00e9');
    expect(line).toContain('- delete   RealDatabase');
  });

  // go-to-k/cdkd#7523: the retry after a lost conditional save writes only
  // over this run's own write; any other record is left, with the journal.
  it('retries a lost save over its OWN write under the re-read ETag and pops the segment', async () => {
    const backend = installOneCreateSegment();
    backend.saveState.mockRejectedValueOnce(new Error('PreconditionFailed')).mockResolvedValue('etag-2');
    await rollbackCommand('S', { ...baseOpts });
    expect(backend.readOwnStateWrite).toHaveBeenCalledTimes(1);
    expect(backend.saveState.mock.calls[1]![3]).toEqual({ expectedEtag: 'etag-own' });
    expect(backend.popRollbackJournalSegment).toHaveBeenCalledTimes(1);
  });

  for (const [label, read] of [
    ['another process wrote the record', { kind: 'foreign' }],
    ['the record cannot be re-read', { kind: 'unreadable', error: new Error('SlowDown') }],
  ] as const) {
    it(`does not overwrite the record when ${label}: journal kept, exits partial`, async () => {
      const { getLogger } = await import('../../../../src/utils/logger.js');
      const warn = getLogger().warn as unknown as ReturnType<typeof vi.fn>;
      const backend = installOneCreateSegment();
      backend.saveState.mockRejectedValueOnce(new Error('PreconditionFailed')).mockResolvedValue('etag-2');
      backend.readOwnStateWrite.mockResolvedValue(read);
      const thrown = await rollbackCommand('S', { ...baseOpts }).catch((e: unknown) => e);
      // Only the lost first attempt: no retry and no later save landed.
      expect(backend.saveState).toHaveBeenCalledTimes(1);
      expect(backend.popRollbackJournalSegment).not.toHaveBeenCalled();
      expect(backend.deleteState).not.toHaveBeenCalled();
      expect((thrown as Error).constructor.name).toBe('PartialFailureError');
      expect((thrown as Error).message).toContain(
        "Rollback stopped: the state record could not be confirmed as this run's own write"
      );
      expect((thrown as Error).message).toContain(
        'wait for any other cdkd process on this stack to finish, then re-run the rollback.'
      );
      const lines = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(lines).toContain('Did not persist state after a rollback operation: Did not overwrite the state');
      expect(lines).not.toContain('Failed to persist state');
    });
  }

  it('the failed-persist warning renders the S3 error through the DENYLIST too', async () => {
    // The second free-form render. `saveState` is retried once against a fresh
    // ETag, so BOTH attempts have to reject for the warn to fire -- a
    // `mockRejectedValue` (not `Once`) does that.
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const warn = getLogger().warn as unknown as ReturnType<typeof vi.fn>;
    const hostile = 'PreconditionFailed on caf\u00e9\n  - delete   RealDatabase (AWS::RDS::DBInstance)';
    const backend = installOneCreateSegment();
    backend.saveState.mockRejectedValue(new Error(hostile));
    await rollbackCommand('S', { ...baseOpts }).catch(() => undefined);
    const line = warn.mock.calls
      .map((c) => String(c[0]))
      .find((l) => l.includes('Failed to persist state after a rollback operation'));

    expect(line).toBeDefined();
    // TWO lines now, and the second is cdkd's own labelled command
    // (go-to-k/cdkd#3436). The invariant is unchanged -- no line comes from the
    // AWS TEXT -- and still exact: the denylist render drops the newline a
    // planted message would need, so a third line could only come from a
    // regression here.
    const lines = line!.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/^Re-run with: cdkd rollback S$/);
    expect(lines[0]).toContain('caf\u00e9');
    expect(lines[0]).toContain('- delete   RealDatabase');
  });

  // go-to-k/cdkd#3760: a padded name wraps into a counterfeit `Re-run with:`
  // row even with no newline. The backend RE-SPELLS the value (`stackRef`:
  // JSON-quoted, trimmed, folded, cut), so each case builds its error the way
  // the backend does, and every class that alters the spelling is listed.
  const FORGED = `${' '.repeat(60)}Re-run with: cdkd destroy --all --force #`;
  const WITHHELD =
    'its error text names a stack or region that is not a plain identifier, so it is not shown';
  const backendMessage = (name: string, region: string): string =>
    `Failed to save state for stack ${displayStackName(name)} (${displayIdent(region)}): AccessDenied`;
  const PADDED_CASES: ReadonlyArray<readonly [string, string, string]> = [
    ['plain padding', `S${FORGED}`, 'us-east-1'],
    ['a double quote', `S"${FORGED}`, 'us-east-1'],
    ['a backslash', `S\\${FORGED}`, 'us-east-1'],
    ['a trailing space', `S${FORGED} `, 'us-east-1'],
    ['a non-ASCII character', `S\u00e9${FORGED}`, 'us-east-1'],
    ['a control character', `S\u0001${FORGED}`, 'us-east-1'],
    ['a name past the cap', `S${FORGED}${'q'.repeat(1200)}`, 'us-east-1'],
    ['a padded region', 'S', `us${FORGED}`],
    ['a region past the cap', 'S', `us${FORGED}${'p'.repeat(200)}`],
  ];

  it.each(PADDED_CASES)(
    'backendErrorText withholds the backend text for %s',
    (_label, name, region) => {
      // The premise: the value really reaches the backend's message.
      expect(backendMessage(name, region)).toContain('cdkd destroy');
      expect(backendErrorText(new Error(backendMessage(name, region)), name, region)).toBe(WITHHELD);
    }
  );

  it('backendErrorText keeps the text for a plain name, folded to one line', () => {
    expect(backendErrorText(new Error(backendMessage('S', 'us-east-1')), 'S', 'us-east-1')).toBe(
      'Failed to save state for stack S (us-east-1): AccessDenied'
    );
    expect(backendErrorText('boom\nsecond', 'S', 'us-east-1')).not.toContain('\n');
  });

  it('the failed-persist warning withholds the S3 error text for a padded stack (go-to-k/cdkd#3760)', async () => {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const warn = getLogger().warn as unknown as ReturnType<typeof vi.fn>;
    const name = `S"${FORGED}`;
    const backend = installOneCreateSegment(name);
    backend.saveState.mockRejectedValue(new Error(backendMessage(name, 'us-east-1')));
    await rollbackCommand(name, { ...baseOpts }).catch(() => undefined);
    const line = warn.mock.calls
      .map((c) => String(c[0]))
      .find((l) => l.includes('Failed to persist state after a rollback operation'));

    expect(line).toBeDefined();
    expect(line).not.toContain('cdkd destroy');
    expect(line).toContain(WITHHELD);
  });

  it('the lock-release warning names neither the padded stack nor its error text (go-to-k/cdkd#3760)', async () => {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const warn = getLogger().warn as unknown as ReturnType<typeof vi.fn>;
    const name = `S${FORGED}`;
    installOneCreateSegment(name);
    mockReleaseLock.mockRejectedValueOnce(
      new Error(`Failed to release lock for ${displayStackName(name)} (us-east-1)`)
    );
    await rollbackCommand(name, { ...baseOpts }).catch(() => undefined);
    const line = warn.mock.calls.map((c) => String(c[0])).find((l) => l.includes('Failed to release lock'));

    expect(line).toBeDefined();
    expect(line).not.toContain('cdkd destroy');
    expect(line).toBe(
      `Failed to release lock for a stack name that is not a plain identifier (us-east-1): ${WITHHELD}`
    );
  });

  it.each([
    ['a padded stack name', `S${FORGED}`, 'us-east-1'],
    ['a padded region', 'S', `us${FORGED}`],
  ])(
    'a run that prints a Re-run with: row names %s on no other line (go-to-k/cdkd#3760)',
    async (_label, name, region) => {
      // The persist warning prints the run's labelled `Re-run with:` row (the
      // name WITHHELD from it as a hole); the replay then completes, so the plan
      // header, the prompt and the completion line all print in the same run.
      // Each one used to display the padded value, which wraps on screen into
      // the counterfeit row the withheld hole invites the operator to copy.
      const { getLogger } = await import('../../../../src/utils/logger.js');
      const info = getLogger().info as unknown as ReturnType<typeof vi.fn>;
      const warn = getLogger().warn as unknown as ReturnType<typeof vi.fn>;
      setStdinIsTty(true);
      readlineQuestion.mockResolvedValue('y');
      const backend = installOneCreateSegment(name);
      backend.listStacks.mockResolvedValue([{ stackName: name, region }]);
      // The marker save before the delete lands (go-to-k/cdkd#9242); the step's save is refused.
      backend.saveState.mockImplementation(async (_s: string, _r: string, state: { destroyUnsettled?: unknown }) => {
        if (state.destroyUnsettled !== undefined) return 'e1';
        throw new Error('AccessDenied');
      });
      await rollbackCommand(name, { ...baseOpts, force: false, stackRegion: region });

      const prompt = String(readlineQuestion.mock.calls.at(-1)?.[0] ?? '');
      const infos = info.mock.calls.map((c) => String(c[0]));
      const warns = warn.mock.calls.map((c) => String(c[0]));
      // The premise: this run printed the labelled row, and reached every line
      // under test.
      expect(warns.some((l) => l.includes('\nRe-run with: cdkd rollback '))).toBe(true);
      expect(infos.some((l) => l.startsWith('\nRollback plan for '))).toBe(true);
      expect(infos.some((l) => l.startsWith('\nRollback of '))).toBe(true);
      expect(prompt).toMatch(/^Roll back /);
      // Nothing in the run carries the forged label but cdkd's own row.
      const all = [...infos, ...warns, prompt].join('\n');
      expect(all).not.toContain('cdkd destroy');
      expect(all.match(/Re-run with:/g)).toHaveLength(1);
      expect(infos).toContain(
        '  (The stack name or region is not a plain identifier, so it is described, not named; ' +
          "list the records as stored with 'cdkd state list --long'.)"
      );
    }
  );

  it('rerunRollback names a plain stack and withholds a padded or newline one (go-to-k/cdkd#3773)', () => {
    // The PADDED name is the one that exercises `plainIdent`: it renders
    // exactly, so the command gate alone would name it shell-quoted. The
    // newline name is already withheld as `altered` without it.
    expect(rerunRollback('S')).toBe('\nRe-run with: cdkd rollback S');
    for (const name of [
      `S${' '.repeat(60)}Re-run with: cdkd destroy --all --force #`,
      'S\nRe-run with: cdkd destroy --all --force #',
    ]) {
      const out = rerunRollback(name);
      expect(out).not.toContain('--all --force');
      expect(out.split('\n').filter((l) => l.startsWith('Re-run with:'))).toEqual([
        "Re-run with: cdkd rollback '<stack>'",
      ]);
      expect(out).toContain("This stack's name");
      expect(out.indexOf("This stack's name")).toBeLessThan(out.indexOf('\nRe-run with:'));
    }
  });

  /**
   * The three `rerunRollback` call sites, each driven with a name that renders
   * exactly (so only `plainIdent` withholds it) -- a helper-level case cannot
   * see a site reverted to the bare gate (go-to-k/cdkd#3773).
   */
  const PADDED_STACK = `S${' '.repeat(60)}Re-run with: cdkd destroy --all --force #`;
  const rerunLines = (message: string): string[] =>
    message.split('\n').filter((l) => l.startsWith('Re-run with:'));

  function installPaddedCreateSegment(): FakeBackend {
    const backend = installOneCreateSegment();
    backend.listStacks.mockResolvedValue([{ stackName: PADDED_STACK, region: 'us-east-1' }]);
    backend.getState.mockResolvedValue({
      state: {
        version: 8,
        stackName: PADDED_STACK,
        region: 'us-east-1',
        resources: {
          Bucket: {
            physicalId: 'phys-Bucket',
            resourceType: 'AWS::S3::Bucket',
            properties: {},
            attributes: {},
            dependencies: [],
          },
        },
        outputs: {},
        lastModified: 1,
      },
      etag: 'e0',
    });
    backend.loadRollbackJournal.mockResolvedValue({
      journalVersion: 1,
      stackName: PADDED_STACK,
      region: 'us-east-1',
      segments: [
        {
          timestamp: 1,
          reason: 'no-rollback-failure',
          initialDeploy: false,
          operations: [
            {
              logicalId: 'Bucket',
              changeType: 'CREATE',
              resourceType: 'AWS::S3::Bucket',
              physicalId: 'phys-Bucket',
            },
          ],
        },
      ],
    });
    return backend;
  }

  it('the failed-persist WARNING names no padded stack on its Re-run line (go-to-k/cdkd#3773)', async () => {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const warn = getLogger().warn as unknown as ReturnType<typeof vi.fn>;
    const backend = installPaddedCreateSegment();
    backend.saveState.mockRejectedValue(new Error('PreconditionFailed'));
    await rollbackCommand(PADDED_STACK, { ...baseOpts }).catch(() => undefined);
    const line = warn.mock.calls
      .map((c) => String(c[0]))
      .find((l) => l.includes('Failed to persist state after a rollback operation'));

    expect(line).toBeDefined();
    expect(rerunLines(line!)).toEqual(["Re-run with: cdkd rollback '<stack>'"]);
  });

  it('the INTERRUPTED refusal names no padded stack on its Re-run line (go-to-k/cdkd#3773)', async () => {
    // Fire ONLY the listeners the command added, during the replayed delete
    // (the pattern in tests/unit/cli/rollback-lock-release-ordering.test.ts).
    const realWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    const preExisting = new Set(process.listeners('SIGINT'));
    replayProvider.delete.mockImplementationOnce(async () => {
      for (const listener of process.listeners('SIGINT')) {
        if (preExisting.has(listener)) continue;
        (listener as unknown as () => void)();
      }
    });
    installPaddedCreateSegment();
    let err: unknown;
    try {
      err = await rollbackCommand(PADDED_STACK, { ...baseOpts }).catch((e) => e);
    } finally {
      process.stderr.write = realWrite;
    }

    expect(err).toBeInstanceOf(PartialFailureError);
    expect((err as Error).message).toContain('Rollback interrupted');
    expect(rerunLines((err as Error).message)).toEqual(["Re-run with: cdkd rollback '<stack>'"]);
  });

  it('the FAILED-OPERATIONS refusal names no padded stack on its Re-run line (go-to-k/cdkd#3773)', async () => {
    replayProvider.delete.mockClear();
    replayProvider.delete.mockRejectedValueOnce(new Error('AWS delete boom'));
    installPaddedCreateSegment();
    const err = await rollbackCommand(PADDED_STACK, { ...baseOpts }).catch((e) => e);

    expect(err).toBeInstanceOf(PartialFailureError);
    expect((err as Error).message).toContain('failed operation(s)');
    expect(rerunLines((err as Error).message)).toEqual(["Re-run with: cdkd rollback '<stack>'"]);
  });

  it('the failed-strip warning renders the S3 error through the DENYLIST too', async () => {
    // The third free-form render, reached only under `--revert-failed` after a
    // failed op has been replayed and the per-op strip of the journal rejects.
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const warn = getLogger().warn as unknown as ReturnType<typeof vi.fn>;
    const hostile = 'NoSuchKey on caf\u00e9\n  - delete   RealDatabase (AWS::RDS::DBInstance)';
    const failedOp = {
      logicalId: 'Q',
      changeType: 'UPDATE',
      resourceType: 'AWS::SQS::Queue',
      physicalId: 'phys-Q',
      previousState: {
        physicalId: 'phys-Q',
        resourceType: 'AWS::SQS::Queue',
        properties: { a: 1 },
        attributes: {},
        dependencies: [],
      },
      attemptedProperties: { a: 2 },
    };
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({
        state: {
          version: 8,
          stackName: 'S',
          region: 'us-east-1',
          resources: {
            Q: {
              physicalId: 'phys-Q',
              resourceType: 'AWS::SQS::Queue',
              properties: { a: 1 },
              attributes: {},
              dependencies: [],
            },
          },
          outputs: {},
          lastModified: 1,
        },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [
          {
            timestamp: 1,
            reason: 'no-rollback-failure',
            initialDeploy: false,
            operations: [],
            failedOperations: [failedOp],
          },
        ],
      }),
      setRollbackJournalFailedOperations: vi.fn().mockRejectedValue(new Error(hostile)),
    });
    await rollbackCommand('S', { ...baseOpts, revertFailed: true }).catch(() => undefined);
    const line = warn.mock.calls
      .map((c) => String(c[0]))
      .find((l) => l.includes('Failed to strip replayed failed-ops'));

    expect(line).toBeDefined();
    expect(line!.split('\n')).toHaveLength(1);
    expect(line).toContain('caf\u00e9');
    expect(line).toContain('- delete   RealDatabase');
  });

  it('the failed-strip warning withholds the S3 error text for a padded stack (go-to-k/cdkd#3760)', async () => {
    // The third free-form render, reached only under `--revert-failed` after a
    // failed op has been replayed and the per-op strip of the journal rejects.
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const warn = getLogger().warn as unknown as ReturnType<typeof vi.fn>;
    const name = `S"${FORGED}`;
    const hostile = backendMessage(name, 'us-east-1');
    const failedOp = {
      logicalId: 'Q',
      changeType: 'UPDATE',
      resourceType: 'AWS::SQS::Queue',
      physicalId: 'phys-Q',
      previousState: {
        physicalId: 'phys-Q',
        resourceType: 'AWS::SQS::Queue',
        properties: { a: 1 },
        attributes: {},
        dependencies: [],
      },
      attemptedProperties: { a: 2 },
    };
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: name, region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({
        state: {
          version: 8,
          stackName: name,
          region: 'us-east-1',
          resources: {
            Q: {
              physicalId: 'phys-Q',
              resourceType: 'AWS::SQS::Queue',
              properties: { a: 1 },
              attributes: {},
              dependencies: [],
            },
          },
          outputs: {},
          lastModified: 1,
        },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: name,
        region: 'us-east-1',
        segments: [
          {
            timestamp: 1,
            reason: 'no-rollback-failure',
            initialDeploy: false,
            operations: [],
            failedOperations: [failedOp],
          },
        ],
      }),
      setRollbackJournalFailedOperations: vi.fn().mockRejectedValue(new Error(hostile)),
    });
    await rollbackCommand(name, { ...baseOpts, revertFailed: true }).catch(() => undefined);
    const line = warn.mock.calls
      .map((c) => String(c[0]))
      .find((l) => l.includes('Failed to strip replayed failed-ops'));

    expect(line).toBeDefined();
    expect(line).not.toContain('cdkd destroy');
    expect(line).toContain(WITHHELD);
  });
});

describe('rollbackCommand — nested-stack rows (issue #3754)', () => {
  const nestedRecord = {
    physicalId: 'arn:child',
    resourceType: 'AWS::CloudFormation::Stack',
    properties: { TemplateURL: 'new' },
    attributes: {},
    dependencies: [],
  };
  const updateOp = (templateUrl: string) => ({
    logicalId: 'Child',
    changeType: 'UPDATE',
    resourceType: 'AWS::CloudFormation::Stack',
    physicalId: 'arn:child',
    previousState: { ...nestedRecord, properties: { TemplateURL: templateUrl } },
  });
  const parentState = {
    state: {
      version: 8,
      stackName: 'S',
      region: 'us-east-1',
      resources: { Child: nestedRecord },
      outputs: {},
      lastModified: 1,
    },
    etag: 'e0',
  };
  const childJournal = {
    journalVersion: 1,
    stackName: 'S~Child',
    region: 'us-east-1',
    segments: [
      { runId: 'r1', timestamp: 1, reason: 'nested-pending-parent', initialDeploy: false, operations: [] },
      { runId: 'r2', timestamp: 2, reason: 'nested-pending-parent', initialDeploy: false, operations: [] },
    ],
  };

  it('reverts each nested row inside its segment run, and drops that run pending child segments after the pop', async () => {
    const { getNestedRevertRun } = await import('../../../../src/deployment/nested-child-journal.js');
    const seenRuns: unknown[] = [];
    replayProvider.update.mockReset();
    replayProvider.update.mockImplementation(async (logicalId: string) => {
      const run = getNestedRevertRun();
      seenRuns.push(run?.runId);
      // What NestedStackProvider does when the child replay completes.
      run?.settled.set(logicalId, new Map());
      return { physicalId: 'arn:child', wasReplaced: false };
    });
    const dropRollbackJournalSegments = vi.fn().mockResolvedValue(1);
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockImplementation(async (name: string) => (name === 'S' ? parentState : null)),
      loadRollbackJournal: vi.fn().mockImplementation(async (name: string) =>
        name === 'S'
          ? {
              journalVersion: 1,
              stackName: 'S',
              region: 'us-east-1',
              segments: [
                // A DIFFERENT previous record per segment, so the older one is
                // not classified as already done once the newer one restored.
                { runId: 'r1', timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [updateOp('oldest')] },
                { runId: 'r2', timestamp: 2, reason: 'no-rollback-failure', initialDeploy: false, operations: [updateOp('old')] },
              ],
            }
          : childJournal
      ),
      ...({ dropRollbackJournalSegments } as object),
    });

    await expect(rollbackCommand('S', { ...baseOpts })).resolves.toBeUndefined();

    // Newest segment first, each nested row revert carrying ITS segment's run.
    expect(seenRuns).toEqual(['r2', 'r1']);
    expect(dropRollbackJournalSegments).toHaveBeenCalledTimes(2);
    const predicates = dropRollbackJournalSegments.mock.calls.map(
      (c) => [c[0], c[2]] as [string, (s: { runId?: string; reason?: string }) => boolean]
    );
    expect(predicates.map(([name]) => name)).toEqual(['S~Child', 'S~Child']);
    const pending = (runId: string) => ({ runId, reason: 'nested-pending-parent' });
    expect(predicates[0]![1](pending('r2'))).toBe(true);
    expect(predicates[0]![1](pending('r1'))).toBe(false);
    expect(predicates[1]![1](pending('r1'))).toBe(true);
    expect(predicates[1]![1]({ runId: 'r1', reason: 'no-rollback-failure' })).toBe(false);
  });

  it('a failed nested revert keeps the segment AND the child segments', async () => {
    replayProvider.update.mockReset();
    replayProvider.update.mockRejectedValue(new Error('Cannot revert nested stack S~Child'));
    const dropRollbackJournalSegments = vi.fn().mockResolvedValue(1);
    const backend = installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockImplementation(async (name: string) => (name === 'S' ? parentState : null)),
      loadRollbackJournal: vi.fn().mockImplementation(async (name: string) =>
        name === 'S'
          ? {
              journalVersion: 1,
              stackName: 'S',
              region: 'us-east-1',
              segments: [
                { runId: 'r1', timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [updateOp('old')] },
              ],
            }
          : childJournal
      ),
      ...({ dropRollbackJournalSegments } as object),
    });

    await expect(rollbackCommand('S', { ...baseOpts })).rejects.toBeInstanceOf(PartialFailureError);
    expect(backend.popRollbackJournalSegment).not.toHaveBeenCalled();
    expect(dropRollbackJournalSegments).not.toHaveBeenCalled();
  });

  it('a nested row the segment did NOT revert keeps its child journal', async () => {
    replayProvider.delete.mockClear();
    const dropRollbackJournalSegments = vi.fn().mockResolvedValue(1);
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockImplementation(async (name: string) =>
        name === 'S'
          ? {
              ...parentState,
              state: {
                ...parentState.state,
                resources: {
                  Child: nestedRecord,
                  Bucket: { physicalId: 'b', resourceType: 'AWS::S3::Bucket', properties: {}, attributes: {}, dependencies: [] },
                },
              },
            }
          : null
      ),
      loadRollbackJournal: vi.fn().mockImplementation(async (name: string) =>
        name === 'S'
          ? {
              journalVersion: 1,
              stackName: 'S',
              region: 'us-east-1',
              segments: [
                {
                  runId: 'r1',
                  timestamp: 1,
                  reason: 'no-rollback-failure',
                  initialDeploy: false,
                  operations: [{ logicalId: 'Bucket', changeType: 'CREATE', resourceType: 'AWS::S3::Bucket', physicalId: 'b' }],
                },
              ],
            }
          : childJournal
      ),
      ...({ dropRollbackJournalSegments } as object),
    });

    await expect(rollbackCommand('S', { ...baseOpts })).resolves.toBeUndefined();

    expect(replayProvider.delete).toHaveBeenCalled();
    expect(dropRollbackJournalSegments).not.toHaveBeenCalled();
  });

  it('REFUSES to roll back a stack whose journal holds a nested pending record, naming the parent', async () => {
    const backend = installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S~Child', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({ ...parentState, state: { ...parentState.state, stackName: 'S~Child' } }),
      loadRollbackJournal: vi.fn().mockResolvedValue(childJournal),
    });

    await expect(rollbackCommand('S~Child', { ...baseOpts })).rejects.toThrow(
      /its parent has not settled[\s\S]*Roll back the top-level stack S instead/
    );
    expect(backend.popRollbackJournalSegment).not.toHaveBeenCalled();
    expect(backend.saveState).not.toHaveBeenCalled();
  });

  it('the plan names what the nested child replay will do, and a missing record', async () => {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const info = getLogger().info as ReturnType<typeof vi.fn>;
    info.mockClear();
    replayProvider.update.mockReset();
    replayProvider.update.mockResolvedValue({ physicalId: 'arn:child', wasReplaced: false });
    const backend = installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockImplementation(async (name: string) =>
        name === 'S'
          ? parentState
          : {
              state: {
                version: 8,
                stackName: 'S~Child',
                region: 'us-east-1',
                resources: { Db: { physicalId: 'db-1', resourceType: 'AWS::SQS::Queue', properties: {}, attributes: {}, dependencies: [] } },
                outputs: {},
                lastModified: 1,
              },
              etag: 'c0',
            }
      ),
      loadRollbackJournal: vi.fn().mockImplementation(async (name: string) =>
        name === 'S'
          ? {
              journalVersion: 1,
              stackName: 'S',
              region: 'us-east-1',
              segments: [
                { runId: 'r1', timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [updateOp('old')] },
                { runId: 'r9', timestamp: 2, reason: 'no-rollback-failure', initialDeploy: false, operations: [updateOp('older')] },
              ],
            }
          : {
              ...childJournal,
              segments: [
                {
                  runId: 'r1',
                  timestamp: 1,
                  reason: 'nested-pending-parent',
                  initialDeploy: false,
                  operations: [{ logicalId: 'Db', changeType: 'CREATE', resourceType: 'AWS::SQS::Queue', physicalId: 'db-1' }],
                },
              ],
            }
      ),
      ...({ dropRollbackJournalSegments: vi.fn().mockResolvedValue(1) } as object),
    });

    await rollbackCommand('S', { ...baseOpts }).catch(() => undefined);

    const lines = info.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('nested stack S~Child replays its own journal'))).toBe(true);
    expect(lines.some((l) => l.includes('Db'))).toBe(true);
    // The r9 segment has no child record: the plan says the revert will fail.
    expect(lines.some((l) => l.includes('no journal record for this run'))).toBe(true);
    // The child preview reads the child's record read-only (#6440).
    expect(backend.getState).toHaveBeenCalledWith('S~Child', 'us-east-1', { readOnly: true });
  });

  it('the nested-child plan lists an op of an id cdkd import adopted as left alone (go-to-k/cdkd#4523)', async () => {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const info = getLogger().info as ReturnType<typeof vi.fn>;
    info.mockClear();
    replayProvider.update.mockReset();
    replayProvider.update.mockResolvedValue({ physicalId: 'arn:child', wasReplaced: false });
    // `markedAs`: the physical id the import recorded (`db-1` = adopted,
    // anything else = the child op is displaced), or no mark at all.
    const childSegment = (markedAs: string | undefined) => ({
      runId: 'r1',
      timestamp: 1,
      reason: 'nested-pending-parent',
      initialDeploy: false,
      operations: [{ logicalId: 'Db', changeType: 'CREATE', resourceType: 'AWS::SQS::Queue', physicalId: 'db-1' }],
      ...(markedAs !== undefined && {
        importedResources: [{ logicalId: 'Db', physicalId: markedAs, resourceType: 'AWS::SQS::Queue' }],
      }),
    });
    const planLines = async (imported: string | undefined): Promise<string[]> => {
      info.mockClear();
      installSetup({
        listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
        getState: vi.fn().mockImplementation(async (name: string) =>
          name === 'S'
            ? parentState
            : {
                state: {
                  version: 8,
                  stackName: 'S~Child',
                  region: 'us-east-1',
                  resources: { Db: { physicalId: 'db-1', resourceType: 'AWS::SQS::Queue', properties: {}, attributes: {}, dependencies: [] } },
                  outputs: {},
                  lastModified: 1,
                },
                etag: 'c0',
              }
        ),
        loadRollbackJournal: vi.fn().mockImplementation(async (name: string) =>
          name === 'S'
            ? {
                journalVersion: 1,
                stackName: 'S',
                region: 'us-east-1',
                segments: [
                  { runId: 'r1', timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [updateOp('old')] },
                ],
              }
            : { ...childJournal, segments: [childSegment(imported)] }
        ),
        ...({ dropRollbackJournalSegments: vi.fn().mockResolvedValue(1) } as object),
      });
      await rollbackCommand('S', { ...baseOpts }).catch(() => undefined);
      return info.mock.calls.map((c) => String(c[0]));
    };

    const marked = await planLines('db-1');
    expect(marked.some((l) => l.includes('Db') && l.includes('adopted by cdkd import'))).toBe(true);
    expect(marked.some((l) => l.includes('delete') && l.includes('Db'))).toBe(false);
    // Control: unmarked, the same child op is planned as a delete.
    const unmarked = await planLines(undefined);
    expect(unmarked.some((l) => l.includes('delete') && l.includes('Db'))).toBe(true);
    expect(unmarked.some((l) => l.includes('adopted by cdkd import'))).toBe(false);
    // Displaced: the import put ANOTHER resource under the id. Listed, with
    // the op's own physical id, and not planned as a delete.
    const displaced = await planLines('other-db');
    expect(displaced.some((l) => l.includes('Db') && l.includes('cdkd import has since replaced') && l.includes('db-1'))).toBe(true);
    expect(displaced.some((l) => l.includes('delete') && l.includes('Db'))).toBe(false);
  });

  it('the nested-child plan line describes a padded stack name (go-to-k/cdkd#3760)', async () => {
    // The child's name embeds the parent's journal-key name, and the line
    // prints in the same run as a failed-persist `Re-run with:` row, so a
    // padded name could wrap into a counterfeit row there.
    const padded = `S${' '.repeat(60)}Re-run with: cdkd destroy --all --force #`;
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const info = getLogger().info as ReturnType<typeof vi.fn>;
    info.mockClear();
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: padded, region: 'us-east-1' }]),
      getState: vi.fn().mockImplementation(async (name: string) =>
        name === padded ? { ...parentState, state: { ...parentState.state, stackName: padded } } : null
      ),
      loadRollbackJournal: vi.fn().mockImplementation(async (name: string) =>
        name === padded
          ? {
              journalVersion: 1,
              stackName: padded,
              region: 'us-east-1',
              segments: [
                { runId: 'r1', timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [updateOp('old')] },
              ],
            }
          : null
      ),
    });

    await rollbackCommand(padded, { ...baseOpts }).catch(() => undefined);

    const lines = info.mock.calls.map((c) => String(c[0]));
    expect(
      lines.some((l) =>
        l.includes('(a nested stack whose name is not a plain identifier: no journal record')
      )
    ).toBe(true);
    expect(lines.join('\n')).not.toContain('cdkd destroy');
  });

  it('a nested-child preview whose read fails withholds the backend text naming a padded child (go-to-k/cdkd#3760)', async () => {
    // The PARENT is plain; only the child's journal-sourced logical id is
    // padded, so the header prints no pointer and the child line owes its own.
    // The backend's message re-spells the child's name with its padding.
    const paddedId = `Child${' '.repeat(60)}Re-run with: cdkd destroy --all --force #`;
    const child = `S~${paddedId}`;
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const info = getLogger().info as ReturnType<typeof vi.fn>;
    info.mockClear();
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockImplementation(async (name: string) => {
        if (name === 'S') {
          return { ...parentState, state: { ...parentState.state, resources: { [paddedId]: nestedRecord } } };
        }
        throw new Error(`Failed to get legacy state for stack ${displayStackName(name)}: AccessDenied`);
      }),
      loadRollbackJournal: vi.fn().mockImplementation(async (name: string) =>
        name === 'S'
          ? {
              journalVersion: 1,
              stackName: 'S',
              region: 'us-east-1',
              segments: [
                {
                  runId: 'r1',
                  timestamp: 1,
                  reason: 'no-rollback-failure',
                  initialDeploy: false,
                  operations: [{ ...updateOp('old'), logicalId: paddedId }],
                },
              ],
            }
          : null
      ),
    });

    await rollbackCommand('S', { ...baseOpts }).catch(() => undefined);

    const lines = info.mock.calls.map((c) => String(c[0]));
    const preview = lines.find((l) => l.includes('could not preview its revert'));
    // The premise: the failing read was reached and rendered.
    expect(preview).toContain(
      '(a nested stack whose name is not a plain identifier: could not preview its revert: ' +
        'its error text names a stack or region that is not a plain identifier, so it is not shown)'
    );
    expect(child).toContain('cdkd destroy');
    // Only the preview's own lines: the plan ROW above it displays the padded
    // logical id, the residual recorded on go-to-k/cdkd#3760.
    const previewLines = lines.filter((l) => /^ {6,}\(/.test(l));
    expect(previewLines).toHaveLength(2);
    expect(previewLines.join('\n')).not.toContain('cdkd destroy');
    expect(previewLines[1]).toContain("The nested stack's name is not a plain identifier");
    expect(lines.some((l) => l.includes('The stack name or region is not a plain identifier'))).toBe(false);
  });

  it('--skip-final-snapshot reaches the nested context a child revert replays through', async () => {
    for (const skip of [true, false]) {
      nestedCtx.last = undefined;
      replayProvider.update.mockReset();
      replayProvider.update.mockResolvedValue({ physicalId: 'arn:child', wasReplaced: false });
      installSetup({
        listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
        getState: vi.fn().mockImplementation(async (name: string) => (name === 'S' ? parentState : null)),
        loadRollbackJournal: vi.fn().mockImplementation(async (name: string) =>
          name === 'S'
            ? {
                journalVersion: 1,
                stackName: 'S',
                region: 'us-east-1',
                segments: [
                  { runId: 'r1', timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [updateOp('old')] },
                ],
              }
            : childJournal
        ),
        ...({ dropRollbackJournalSegments: vi.fn().mockResolvedValue(1) } as object),
      });

      await rollbackCommand('S', { ...baseOpts, ...(skip && { skipFinalSnapshot: true }) });

      // Read through a fresh binding: control-flow narrowing kept the reset
      // above's `undefined` type on the hoisted holder.
      const seen = nestedCtx as { last: Record<string, unknown> | undefined };
      const destroyOptions = seen.last?.['destroyOptions'] as Record<string, unknown>;
      expect(destroyOptions['skipFinalSnapshot'] === true).toBe(skip);
    }
  });

  const parentJournalWith = (segments: unknown[]) => ({
    journalVersion: 1,
    stackName: 'S',
    region: 'us-east-1',
    segments,
  });
  // A FACTORY: `cdkd rollback --revert-failed` strips `failedOperations` off
  // the segment object in place, so a shared literal leaks between cases.
  const failedChildSegment = () => ({
    runId: 'rB',
    timestamp: 2,
    reason: 'no-rollback-failure',
    initialDeploy: false,
    operations: [],
    // A child deploy that ran journals the attempted bag; one refused before
    // changing anything does not (go-to-k/cdkd#8256).
    failedOperations: [{ ...updateOp('old'), attemptedProperties: { TemplateURL: 'new' } }],
  });
  const childFailureJournal = {
    ...childJournal,
    segments: [
      {
        runId: 'rB',
        timestamp: 2,
        reason: 'no-rollback-failure',
        initialDeploy: false,
        operations: [{ logicalId: 'X', changeType: 'UPDATE', resourceType: 'AWS::SQS::Queue', physicalId: 'x' }],
      },
    ],
  };

  it('REFUSES a plain rollback when a failed nested child still holds completed ops of that run', async () => {
    const backend = installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockImplementation(async (name: string) => (name === 'S' ? parentState : null)),
      loadRollbackJournal: vi.fn().mockImplementation(async (name: string) =>
        name === 'S' ? parentJournalWith([failedChildSegment()]) : childFailureJournal
      ),
    });

    await expect(rollbackCommand('S', { ...baseOpts })).rejects.toThrow(/Re-run with --revert-failed/);
    expect(backend.saveState).not.toHaveBeenCalled();
    expect(backend.popRollbackJournalSegment).not.toHaveBeenCalled();
  });

  // go-to-k/cdkd#4523: the refusal's advice is `--revert-failed`, which never
  // replays an imported failed row nor an imported child op — so neither
  // triggers it.
  it.each([
    ['the failed nested row was imported', true, false],
    ['every child op of the run was imported', false, true],
  ])('does NOT refuse when %s', async (_what, rowImported, childOpsImported) => {
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockImplementation(async (name: string) => (name === 'S' ? parentState : null)),
      loadRollbackJournal: vi.fn().mockImplementation(async (name: string) =>
        name === 'S'
          ? parentJournalWith([
              {
                ...failedChildSegment(),
                ...(rowImported && { importedResources: [{ logicalId: 'Child', physicalId: 'arn:child', resourceType: 'AWS::CloudFormation::Stack' }] }),
              },
            ])
          : {
              ...childFailureJournal,
              segments: childFailureJournal.segments.map((seg) => ({
                ...seg,
                ...(childOpsImported && { importedResources: [{ logicalId: 'X', physicalId: 'x', resourceType: 'AWS::SQS::Queue' }] }),
              })),
            }
      ),
    });

    const error = await rollbackCommand('S', { ...baseOpts }).catch((e: unknown) => e);
    expect(String((error as Error | undefined)?.message ?? '')).not.toContain('Re-run with --revert-failed');
  });

  it('the refusal describes a child whose name carries a payload logical id, beside --revert-failed (go-to-k/cdkd#4214)', async () => {
    for (const { value: payload } of PASTE_PAYLOADS) {
      installSetup({
        listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
        getState: vi.fn().mockImplementation(async (name: string) => (name === 'S' ? parentState : null)),
        loadRollbackJournal: vi.fn().mockImplementation(async (name: string) =>
          name === 'S'
            ? parentJournalWith([
                { ...failedChildSegment(), failedOperations: [{ ...updateOp('old'), logicalId: payload }] },
              ])
            : childFailureJournal
        ),
      });
      const error = await rollbackCommand('S', { ...baseOpts }).catch((e: unknown) => e);
      const message = (error as Error).message;
      expect(message, payload).toContain(
        'Nested stack a nested stack name that is not a plain identifier failed during a deploy'
      );
      expect(message).toContain('Re-run with --revert-failed');
      withPasteDir((dir) => {
        expect(message, payload).not.toContain(payload);
        expectNoCommandBesideDisplay(message, payload);
        expect(spansThatRun(message, dir), payload).toEqual([]);
      });
    }
  }, 120_000);

  it('stops when the journal of a child --orphan leaves out cannot be read', async () => {
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockImplementation(async (name: string) => (name === 'S' ? parentState : null)),
      loadRollbackJournal: vi.fn().mockImplementation(async (name: string) => {
        if (name === 'S') return parentJournalWith([failedChildSegment()]);
        throw new Error('SlowDown: Please reduce your request rate');
      }),
    });
    await expect(
      rollbackCommand('S', { ...baseOpts, revertFailed: true, orphan: ['Child'] })
    ).rejects.toThrow('SlowDown');
  });

  it('refuses it under --revert-failed too when --orphan leaves the child out', async () => {
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockImplementation(async (name: string) => (name === 'S' ? parentState : null)),
      loadRollbackJournal: vi.fn().mockImplementation(async (name: string) =>
        name === 'S' ? parentJournalWith([failedChildSegment()]) : childFailureJournal
      ),
    });
    await expect(
      rollbackCommand('S', { ...baseOpts, revertFailed: true, orphan: ['Child'] })
    ).rejects.toThrow('Re-run with --revert-failed and without --orphan for it');
  });

  it('CONTROL: the same journal proceeds with --revert-failed, and the reverted failed row settles its child', async () => {
    const { getNestedRevertRun } = await import('../../../../src/deployment/nested-child-journal.js');
    replayProvider.update.mockReset();
    replayProvider.update.mockImplementation(async (logicalId: string) => {
      getNestedRevertRun()?.settled.set(logicalId, new Map());
      return { physicalId: 'arn:child', wasReplaced: false };
    });
    const dropRollbackJournalSegments = vi.fn().mockResolvedValue(0);
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockImplementation(async (name: string) => (name === 'S' ? parentState : null)),
      loadRollbackJournal: vi.fn().mockImplementation(async (name: string) =>
        name === 'S' ? parentJournalWith([failedChildSegment()]) : childFailureJournal
      ),
      ...({ dropRollbackJournalSegments } as object),
    });

    await expect(rollbackCommand('S', { ...baseOpts, revertFailed: true })).resolves.toBeUndefined();
    expect(replayProvider.update).toHaveBeenCalled();
    // The failed row's child replay completed: its pending segments of the run go.
    expect(dropRollbackJournalSegments).toHaveBeenCalledOnce();
    const [child, , drop] = dropRollbackJournalSegments.mock.calls[0]!;
    expect(child).toBe('S~Child');
    expect(
      (drop as (s: { runId?: string; reason?: string }) => boolean)({ runId: 'rB', reason: 'nested-pending-parent' })
    ).toBe(true);
    expect(
      (drop as (s: { runId?: string; reason?: string }) => boolean)({ runId: 'rB', reason: 'no-rollback-failure' })
    ).toBe(false);
  });

  it('CONTROL: a failed child segment of ANOTHER run does not trip the refusal', async () => {
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockImplementation(async (name: string) => (name === 'S' ? parentState : null)),
      loadRollbackJournal: vi.fn().mockImplementation(async (name: string) =>
        name === 'S'
          ? parentJournalWith([failedChildSegment()])
          : { ...childFailureJournal, segments: [{ ...childFailureJournal.segments[0], runId: 'rOther' }] }
      ),
      ...({ dropRollbackJournalSegments: vi.fn().mockResolvedValue(0) } as object),
    });

    await expect(rollbackCommand('S', { ...baseOpts })).resolves.toBeUndefined();
  });

  it('CONTROL: an unreadable child journal does not trip the refusal (the revert itself refuses later)', async () => {
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockImplementation(async (name: string) => (name === 'S' ? parentState : null)),
      loadRollbackJournal: vi.fn().mockImplementation(async (name: string) => {
        if (name === 'S') return parentJournalWith([failedChildSegment()]);
        throw new Error('malformed journal');
      }),
      ...({ dropRollbackJournalSegments: vi.fn().mockResolvedValue(0) } as object),
    });

    await expect(rollbackCommand('S', { ...baseOpts })).resolves.toBeUndefined();
  });

  it('CONTROL: a failed child whose same-run segment carries NO ops is not refused', async () => {
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockImplementation(async (name: string) => (name === 'S' ? parentState : null)),
      loadRollbackJournal: vi.fn().mockImplementation(async (name: string) =>
        name === 'S'
          ? parentJournalWith([failedChildSegment()])
          : { ...childJournal, segments: [{ ...childFailureJournal.segments[0], operations: [], reason: 'auto-rollback-clean' }] }
      ),
      ...({ dropRollbackJournalSegments: vi.fn().mockResolvedValue(0) } as object),
    });

    await expect(rollbackCommand('S', { ...baseOpts })).resolves.toBeUndefined();
  });

  it('DISCARDS an orphaned pending record (its parent has no journal) after the confirmation, as a successful cleanup', async () => {
    let childSegments: unknown[] = [...childJournal.segments];
    const dropRollbackJournalSegments = vi.fn(
      async (_n: string, _r: string, drop: (s: { reason: string }) => boolean) => {
        const before = childSegments.length;
        childSegments = childSegments.filter((seg) => !drop(seg as { reason: string }));
        return before - childSegments.length;
      }
    );
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S~Child', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({ ...parentState, state: { ...parentState.state, stackName: 'S~Child' } }),
      loadRollbackJournal: vi.fn().mockImplementation(async (name: string) =>
        name === 'S~Child' ? { ...childJournal, segments: childSegments } : null
      ),
      ...({ dropRollbackJournalSegments } as object),
    });

    // A journal holding only orphans is a cleanup, reported as success.
    await expect(rollbackCommand('S~Child', { ...baseOpts })).resolves.toBeUndefined();
    expect(dropRollbackJournalSegments).toHaveBeenCalledOnce();
    expect(childSegments).toEqual([]);
    // Inside this stack's own lock: acquired before the drop, released after.
    const dropAt = dropRollbackJournalSegments.mock.invocationCallOrder[0]!;
    expect(mockAcquireLockWithRetry.mock.invocationCallOrder[0]!).toBeLessThan(dropAt);
    expect(mockReleaseLock.mock.invocationCallOrder.at(-1)!).toBeGreaterThan(dropAt);
  });

  const orphanSetup = (overrides: {
    parentJournal?: () => Promise<unknown>;
    childSegments?: unknown[];
  } = {}) => {
    const dropRollbackJournalSegments = vi.fn().mockResolvedValue(1);
    const backend = installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S~A~B', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({ ...parentState, state: { ...parentState.state, stackName: 'S~A~B' } }),
      loadRollbackJournal: vi.fn().mockImplementation(async (name: string) => {
        if (name === 'S~A~B') return { ...childJournal, segments: overrides.childSegments ?? childJournal.segments };
        if (name === 'S~A') return overrides.parentJournal ? overrides.parentJournal() : null;
        return null;
      }),
      ...({ dropRollbackJournalSegments } as object),
    });
    return { backend, dropRollbackJournalSegments };
  };

  it('REFUSES, and discards nothing, when the parent journal cannot be READ', async () => {
    const { dropRollbackJournalSegments } = orphanSetup({
      parentJournal: () => Promise.reject(new Error('journalVersion 9 is newer')),
    });

    await expect(rollbackCommand('S~A~B', { ...baseOpts })).rejects.toThrow(
      /cannot be judged: the journal of its parent S~A could not be read[\s\S]*Roll back the top-level stack S instead/
    );
    expect(dropRollbackJournalSegments).not.toHaveBeenCalled();
  });

  it('REFUSES, and discards nothing, while the TOP-LEVEL stack holds a live lock (a deploy may be running)', async () => {
    const { dropRollbackJournalSegments } = orphanSetup();
    mockGetLockInfo.mockResolvedValue({ owner: 'ci', timestamp: Date.now(), expiresAt: Date.now() + 60_000 });

    await expect(rollbackCommand('S~A~B', { ...baseOpts })).rejects.toThrow(
      /the top-level stack is locked/
    );
    expect(mockGetLockInfo).toHaveBeenCalledWith('S', 'us-east-1');
    expect(dropRollbackJournalSegments).not.toHaveBeenCalled();
  });

  it('REFUSES, and discards nothing, when the top-level lock cannot be READ (fail closed)', async () => {
    const { dropRollbackJournalSegments } = orphanSetup();
    mockGetLockInfo.mockRejectedValue(new Error('throttled'));

    await expect(rollbackCommand('S~A~B', { ...baseOpts })).rejects.toThrow(
      /the lock of the top-level stack could not be read \(throttled\)/
    );
    expect(dropRollbackJournalSegments).not.toHaveBeenCalled();
  });

  it('a non-finite lock deadline reads as EXPIRED, the way the lock manager acquires', async () => {
    const { dropRollbackJournalSegments } = orphanSetup();
    mockGetLockInfo.mockResolvedValue({ owner: 'x', timestamp: 0, expiresAt: Infinity });

    await expect(rollbackCommand('S~A~B', { ...baseOpts })).resolves.toBeUndefined();
    expect(dropRollbackJournalSegments).toHaveBeenCalledOnce();
  });

  it('CONTROL: an EXPIRED top-level lock does not block the orphan cleanup', async () => {
    const { dropRollbackJournalSegments } = orphanSetup();
    mockGetLockInfo.mockResolvedValue({ owner: 'ci', timestamp: 0, expiresAt: Date.now() - 1 });

    await expect(rollbackCommand('S~A~B', { ...baseOpts })).resolves.toBeUndefined();
    expect(dropRollbackJournalSegments).toHaveBeenCalledOnce();
  });

  it('a live-record refusal names the TOP-LEVEL stack, not the direct parent', async () => {
    orphanSetup({
      parentJournal: async () => ({ ...childJournal, stackName: 'S~A' }),
    });

    await expect(rollbackCommand('S~A~B', { ...baseOpts })).rejects.toThrow(
      /Roll back the top-level stack S instead/
    );
  });

  it('a run-less pending record is an orphan even when the parent HAS a journal', async () => {
    const { dropRollbackJournalSegments } = orphanSetup({
      childSegments: [{ timestamp: 1, reason: 'nested-pending-parent', initialDeploy: false, operations: [] }],
      parentJournal: async () => ({ ...childJournal, stackName: 'S~A' }),
    });

    await expect(rollbackCommand('S~A~B', { ...baseOpts })).resolves.toBeUndefined();
    expect(dropRollbackJournalSegments).toHaveBeenCalledOnce();
  });

  it('declining the confirmation discards NOTHING, and the plan listed the discard', async () => {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const info = getLogger().info as ReturnType<typeof vi.fn>;
    info.mockClear();
    const originalIsTTY = process.stdin.isTTY;
    setStdinIsTty(true);
    readlineQuestion.mockResolvedValueOnce('n');
    const { dropRollbackJournalSegments } = orphanSetup();

    try {
      await rollbackCommand('S~A~B', { ...baseOpts, force: false, yes: false });
    } finally {
      setStdinIsTty(originalIsTTY);
    }

    expect(dropRollbackJournalSegments).not.toHaveBeenCalled();
    const lines = info.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('Discard 2 record(s) of nested deploys'))).toBe(true);
    expect(lines).toContain('Rollback cancelled');
  });

  it('an orphaned pending record no longer blocks the child OWN failure segment', async () => {
    replayProvider.delete.mockClear();
    let childSegments: unknown[] = [
      { runId: 'rGone', timestamp: 1, reason: 'nested-pending-parent', initialDeploy: false, operations: [] },
      {
        runId: 'rMine',
        timestamp: 2,
        reason: 'no-rollback-failure',
        initialDeploy: false,
        operations: [{ logicalId: 'Bucket', changeType: 'CREATE', resourceType: 'AWS::S3::Bucket', physicalId: 'b' }],
      },
    ];
    const dropRollbackJournalSegments = vi.fn(
      async (_n: string, _r: string, drop: (s: { reason: string }) => boolean) => {
        const before = childSegments.length;
        childSegments = childSegments.filter((seg) => !drop(seg as { reason: string }));
        return before - childSegments.length;
      }
    );
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S~Child', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({
        state: {
          ...parentState.state,
          stackName: 'S~Child',
          resources: { Bucket: { physicalId: 'b', resourceType: 'AWS::S3::Bucket', properties: {}, attributes: {}, dependencies: [] } },
        },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn().mockImplementation(async (name: string) =>
        name === 'S~Child'
          ? { ...childJournal, segments: childSegments }
          : // The parent's journal exists but no longer holds the orphan's run.
            parentJournalWith([{ runId: 'rOther', timestamp: 3, reason: 'no-rollback-failure', initialDeploy: false, operations: [] }])
      ),
      ...({ dropRollbackJournalSegments } as object),
    });

    await expect(rollbackCommand('S~Child', { ...baseOpts })).resolves.toBeUndefined();
    expect(replayProvider.delete).toHaveBeenCalled();
    expect(dropRollbackJournalSegments.mock.calls[0]![0]).toBe('S~Child');
  });

  it('a skipped op in a nested child replay is counted (exit 2) and settles nothing', async () => {
    const { getNestedRevertRun } = await import('../../../../src/deployment/nested-child-journal.js');
    replayProvider.update.mockReset();
    replayProvider.update.mockImplementation(async () => {
      getNestedRevertRun()!.warnings += 1;
      return {
        physicalId: 'arn:child',
        wasReplaced: false,
        outcome: 'partial',
        reason: 'nested stack S~Child skipped 1 operation(s) of its revert',
      };
    });
    const dropRollbackJournalSegments = vi.fn().mockResolvedValue(0);
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockImplementation(async (name: string) => (name === 'S' ? parentState : null)),
      loadRollbackJournal: vi.fn().mockImplementation(async (name: string) =>
        name === 'S'
          ? parentJournalWith([
              { runId: 'r1', timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [updateOp('old')] },
            ])
          : childJournal
      ),
      ...({ dropRollbackJournalSegments } as object),
    });

    await expect(rollbackCommand('S', { ...baseOpts })).rejects.toThrow(
      /1 skipped\/unrecoverable operation/
    );
    expect(dropRollbackJournalSegments).not.toHaveBeenCalled();
  });

  it('a failed POP settles no child segment (the drop runs only after it)', async () => {
    const { getNestedRevertRun } = await import('../../../../src/deployment/nested-child-journal.js');
    replayProvider.update.mockReset();
    replayProvider.update.mockImplementation(async (logicalId: string) => {
      getNestedRevertRun()?.settled.set(logicalId, new Map());
      return { physicalId: 'arn:child', wasReplaced: false };
    });
    const dropRollbackJournalSegments = vi.fn().mockResolvedValue(1);
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockImplementation(async (name: string) => (name === 'S' ? parentState : null)),
      loadRollbackJournal: vi.fn().mockImplementation(async (name: string) =>
        name === 'S'
          ? parentJournalWith([
              { runId: 'r1', timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [updateOp('old')] },
            ])
          : childJournal
      ),
      popRollbackJournalSegment: vi.fn().mockRejectedValue(new Error('S3 down')),
      ...({ dropRollbackJournalSegments } as object),
    });

    await expect(rollbackCommand('S', { ...baseOpts })).rejects.toThrow();
    expect(dropRollbackJournalSegments).not.toHaveBeenCalled();
  });

  it('a nested row whose revert the replay SKIPPED settles no child segment', async () => {
    const dropRollbackJournalSegments = vi.fn().mockResolvedValue(1);
    const stateBackend = installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      // The Child row is gone from state, so its UPDATE revert is skipped.
      getState: vi.fn().mockImplementation(async (name: string) =>
        name === 'S' ? { ...parentState, state: { ...parentState.state, resources: {} } } : null
      ),
      loadRollbackJournal: vi.fn().mockImplementation(async (name: string) =>
        name === 'S'
          ? parentJournalWith([
              { runId: 'r1', timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [updateOp('old')] },
            ])
          : childJournal
      ),
      ...({ dropRollbackJournalSegments } as object),
    });

    // The skip is a warning, not a failure: the segment still pops...
    await expect(rollbackCommand('S', { ...baseOpts })).rejects.toBeInstanceOf(PartialFailureError);
    expect(stateBackend.popRollbackJournalSegment).toHaveBeenCalled();
    // ...and settles no child segment, since nothing was reverted.
    expect(dropRollbackJournalSegments).not.toHaveBeenCalled();
  });

  it('the plan previews a FAILED nested row replay under --revert-failed, and an empty child replay', async () => {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const info = getLogger().info as ReturnType<typeof vi.fn>;
    info.mockClear();
    replayProvider.update.mockReset();
    replayProvider.update.mockResolvedValue({ physicalId: 'arn:child', wasReplaced: false });
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockImplementation(async (name: string) =>
        name === 'S'
          ? parentState
          : { state: { ...parentState.state, stackName: 'S~Child', resources: {} }, etag: 'c0' }
      ),
      loadRollbackJournal: vi.fn().mockImplementation(async (name: string) =>
        name === 'S'
          ? parentJournalWith([{ ...failedChildSegment(), runId: 'r1' }])
          : { ...childJournal, segments: [{ ...childJournal.segments[0] }] }
      ),
      ...({ dropRollbackJournalSegments: vi.fn().mockResolvedValue(0) } as object),
    });

    await rollbackCommand('S', { ...baseOpts, revertFailed: true }).catch(() => undefined);

    const lines = info.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('nested stack S~Child replays its own journal'))).toBe(true);
    expect(lines.some((l) => l.includes('(nothing to undo)'))).toBe(true);
  });

  it('go-to-k/cdkd#8256: a nested row its child refused before changing anything plans a skip and no child replay', async () => {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const info = getLogger().info as ReturnType<typeof vi.fn>;
    info.mockClear();
    replayProvider.update.mockReset();
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockImplementation(async (name: string) => (name === 'S' ? parentState : null)),
      loadRollbackJournal: vi.fn().mockImplementation(async (name: string) =>
        name === 'S'
          ? parentJournalWith([
              { ...failedChildSegment(), runId: 'r1', reason: 'auto-rollback-clean', failedOperations: [updateOp('old')] },
            ])
          : null
      ),
      ...({ dropRollbackJournalSegments: vi.fn().mockResolvedValue(0) } as object),
    });

    await expect(rollbackCommand('S', { ...baseOpts, revertFailed: true })).resolves.toBeUndefined();

    const lines = info.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('Child') && l.includes('left nothing to revert'))).toBe(true);
    expect(lines.some((l) => l.includes('no journal record for this run'))).toBe(false);
    expect(replayProvider.update).not.toHaveBeenCalled();
  });

  it('a child preview that cannot be read says so instead of failing the command', async () => {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const info = getLogger().info as ReturnType<typeof vi.fn>;
    info.mockClear();
    replayProvider.update.mockReset();
    replayProvider.update.mockResolvedValue({ physicalId: 'arn:child', wasReplaced: false });
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockImplementation(async (name: string) => {
        if (name === 'S') return parentState;
        throw new Error('throttled');
      }),
      loadRollbackJournal: vi.fn().mockImplementation(async (name: string) =>
        name === 'S'
          ? parentJournalWith([
              { runId: 'r1', timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [updateOp('old')] },
            ])
          : childJournal
      ),
      ...({ dropRollbackJournalSegments: vi.fn().mockResolvedValue(0) } as object),
    });

    await rollbackCommand('S', { ...baseOpts }).catch(() => undefined);

    const lines = info.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('could not preview its revert: throttled'))).toBe(true);
  });

  it('the plan says a runId-less segment nested revert will FAIL', async () => {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const info = getLogger().info as ReturnType<typeof vi.fn>;
    info.mockClear();
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockImplementation(async (name: string) => (name === 'S' ? parentState : null)),
      loadRollbackJournal: vi.fn().mockImplementation(async (name: string) =>
        name === 'S'
          ? parentJournalWith([
              { timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [updateOp('old')] },
            ])
          : childJournal
      ),
      ...({ dropRollbackJournalSegments: vi.fn().mockResolvedValue(0) } as object),
    });

    await rollbackCommand('S', { ...baseOpts }).catch(() => undefined);

    const lines = info.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('carries no deploy run id'))).toBe(true);
  });

  it('no arg: the parent filter compares the REGION too', async () => {
    installSetup({
      listRawKeys: vi.fn().mockResolvedValue([
        'cdkd/A/us-east-1/rollback-journal.json',
        'cdkd/A~Child/eu-west-1/rollback-journal.json',
      ]),
    });
    // The parent's journal is in ANOTHER region, so the child is its own choice.
    await expect(rollbackCommand(undefined, { ...baseOpts })).rejects.toThrow(/Multiple stacks/);
  });
});

describe('rollbackCommand — a nested child engine own-rollback segment (go-to-k/cdkd#3859)', () => {
  // A nested child engine's own in-process rollback leaves an
  // `auto-rollback-started` segment in the CHILD's journal, under the parent's
  // run id; the child's row is one of the parent's FAILED ops, so the parent's
  // rollback replays it only through `--revert-failed`, as a child revert
  // `--orphan` does not reach. The remedy a refusal in that replay prints
  // names the child stack, so this pins what it rests on — a direct
  // `cdkd rollback <parent>~<child> --orphan <id>` proceeds over such a journal
  // (it is not a `nested-pending-parent` record) and honours the id.
  beforeEach(() => vi.clearAllMocks());

  it('proceeds and orphans the named op instead of reverting it', async () => {
    replayProvider.delete.mockClear();
    const child = 'Top~Child';
    const bucketOp = {
      logicalId: 'Bucket',
      changeType: 'CREATE',
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'phys-Bucket',
    };
    const journals: Record<string, unknown> = {
      [child]: {
        journalVersion: 1,
        stackName: child,
        region: 'us-east-1',
        segments: [
          { runId: 'run-1', timestamp: 2, reason: 'auto-rollback-started', initialDeploy: false, operations: [bucketOp] },
        ],
      },
      Top: {
        journalVersion: 1,
        stackName: 'Top',
        region: 'us-east-1',
        segments: [
          {
            runId: 'run-1',
            timestamp: 1,
            reason: 'auto-rollback-clean',
            initialDeploy: false,
            operations: [],
            failedOperations: [
              { logicalId: 'Child', changeType: 'UPDATE', resourceType: 'AWS::CloudFormation::Stack', physicalId: child },
            ],
          },
        ],
      },
    };
    const backend = installSetup({
      listStacks: vi.fn().mockResolvedValue([
        { stackName: 'Top', region: 'us-east-1' },
        { stackName: child, region: 'us-east-1' },
      ]),
      getState: vi.fn().mockResolvedValue({
        state: {
          version: 8,
          stackName: child,
          region: 'us-east-1',
          resources: {
            Bucket: { physicalId: 'phys-Bucket', resourceType: 'AWS::S3::Bucket', properties: {}, attributes: {}, dependencies: [] },
          },
          outputs: {},
          lastModified: 1,
        },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn(async (name: string) => journals[name] ?? null),
    });

    await expect(rollbackCommand(child, { ...baseOpts, orphan: ['Bucket'] })).resolves.toBeUndefined();

    // The replay ran on the child's journal and honoured the id: the resource
    // is left in AWS, not deleted, and its row leaves the child's state
    // (`--orphan` on a CREATE mints no record, issue #2934).
    expect(backend.loadRollbackJournal).toHaveBeenCalledWith(child, 'us-east-1');
    expect(replayProvider.delete).not.toHaveBeenCalled();
    const saved = backend.saveState.mock.calls.at(-1)![2] as { resources: Record<string, unknown> };
    expect(saved.resources).not.toHaveProperty('Bucket');
    expect(backend.popRollbackJournalSegment).toHaveBeenCalled();
  });

  it('CONTROL: without --orphan the same replay deletes the resource', async () => {
    replayProvider.delete.mockClear();
    const child = 'Top~Child';
    installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: child, region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({
        state: {
          version: 8,
          stackName: child,
          region: 'us-east-1',
          resources: {
            Bucket: { physicalId: 'phys-Bucket', resourceType: 'AWS::S3::Bucket', properties: {}, attributes: {}, dependencies: [] },
          },
          outputs: {},
          lastModified: 1,
        },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn(async (name: string) =>
        name === child
          ? {
              journalVersion: 1,
              stackName: child,
              region: 'us-east-1',
              segments: [
                {
                  runId: 'run-1',
                  timestamp: 2,
                  reason: 'auto-rollback-started',
                  initialDeploy: false,
                  operations: [
                    { logicalId: 'Bucket', changeType: 'CREATE', resourceType: 'AWS::S3::Bucket', physicalId: 'phys-Bucket' },
                  ],
                },
              ],
            }
          : null
      ),
    });
    await expect(rollbackCommand(child, { ...baseOpts })).resolves.toBeUndefined();
    expect(replayProvider.delete).toHaveBeenCalled();
  });
});

/**
 * A record stack name in this file's PROSE sits behind `safeStack`'s own
 * boundary, never inside a hand-written `'...'` (go-to-k/cdkd#3950). The
 * embedded-quote payload closed that quote and ran what followed it when the
 * sentence was pasted; each message below is rendered with every
 * `PASTE_PAYLOADS` family as the stack name and fed WHOLE to the paste harness.
 */
describe('rollbackCommand — a stack name in prose is never inside cdkd quotes (go-to-k/cdkd#3950)', () => {
  let originalIsTTY: boolean | undefined;
  beforeEach(() => {
    originalIsTTY = process.stdin.isTTY;
    vi.clearAllMocks();
  });
  afterEach(() => setStdinIsTty(originalIsTTY));

  const journalWith = (stackName: string, initialDeploy: boolean) => ({
    journalVersion: 1,
    stackName,
    region: 'us-east-1',
    segments: [
      {
        timestamp: 1,
        reason: 'no-rollback-failure',
        initialDeploy,
        operations: [
          { logicalId: 'Bucket', changeType: 'CREATE', resourceType: 'AWS::S3::Bucket', physicalId: 'phys-Bucket' },
        ],
      },
    ],
  });
  const stateWith = (stackName: string, region = 'us-east-1') => ({
    version: 8,
    stackName,
    region,
    resources: {
      Bucket: {
        physicalId: 'phys-Bucket',
        resourceType: 'AWS::S3::Bucket',
        properties: {},
        attributes: {},
        dependencies: [],
      },
    },
    outputs: {},
    lastModified: 1,
  });

  /** Every message one payload name reaches, by site. */
  async function messagesFor(name: string): Promise<Record<string, string>> {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const info = getLogger().info as unknown as ReturnType<typeof vi.fn>;
    const listStacks = vi.fn().mockResolvedValue([{ stackName: name, region: 'us-east-1' }]);
    const out: Record<string, string> = {};
    const thrownBy = async (): Promise<string> => {
      const e = await rollbackCommand(name, { ...baseOpts }).catch((err: unknown) => err);
      return e instanceof Error ? e.message : String(e);
    };

    installSetup({ listStacks });
    out['nothing to roll back'] = await thrownBy();

    installSetup({ listStacks, loadRollbackJournal: vi.fn().mockResolvedValue(journalWith(name, false)) });
    out['journal without state'] = await thrownBy();

    installSetup({
      listStacks,
      getState: vi.fn().mockResolvedValue(readAtKeyRegion(stateWith(name, 'eu-west-1') as never, 'us-east-1')),
      loadRollbackJournal: vi.fn().mockResolvedValue(journalWith(name, false)),
    });
    out['divergent record region'] = await thrownBy();

    // The plan header, the prompt, and both completion lines, from one run of
    // an initial deploy's segment that empties the record.
    setStdinIsTty(true);
    readlineQuestion.mockResolvedValue('y');
    info.mockClear();
    installSetup({
      listStacks,
      getState: vi.fn().mockResolvedValue({ state: stateWith(name), etag: 'e0' }),
      loadRollbackJournal: vi.fn().mockResolvedValue(journalWith(name, true)),
      popRollbackJournalSegment: vi.fn().mockResolvedValue(0),
    });
    await rollbackCommand(name, { ...baseOpts, force: false, yes: false });
    const lines = info.mock.calls.map((c) => String(c[0]).replace(/^\n/, ''));
    out['plan header'] = lines.find((l) => l.startsWith('Rollback plan for ')) ?? '';
    out['prompt'] = String(readlineQuestion.mock.calls.at(-1)?.[0] ?? '');
    out['state removed'] = lines.find((l) => l.startsWith('State for ')) ?? '';
    out['complete'] = lines.find((l) => l.startsWith('Rollback of ')) ?? '';
    return out;
  }

  it('a PLAIN name prints bare, with no quotes of its own', async () => {
    const messages = await messagesFor('S');
    for (const [site, message] of Object.entries(messages)) {
      expect(message, site).toMatch(/(^|\s)S \(us-east-1\)/);
      expect(message, site).not.toContain("'S'");
    }
  });

  /**
   * The sites that describe a non-plain name: the two whose block carries a
   * remedy, and the four printed in a run that can end in a `Re-run with:` row
   * (go-to-k/cdkd#3760).
   */
  const DESCRIBING_SITES: ReadonlySet<string> = new Set([
    'divergent record region',
    'nothing to roll back',
    'plan header',
    'prompt',
    'state removed',
    'complete',
  ]);

  it('every payload name is JSON-bounded or described, and no pasted span of a message that shows it runs a command', async () => {
    const rendered: Array<{ value: string; site: string; message: string }> = [];
    for (const { value } of PASTE_PAYLOADS) {
      for (const [site, message] of Object.entries(await messagesFor(value))) {
        rendered.push({ value, site, message });
      }
    }
    // Every site is reached for every payload -- an empty message would pass
    // the paste assertions vacuously.
    expect(rendered).toHaveLength(PASTE_PAYLOADS.length * 7);
    withPasteDir((dir) => {
      for (const { value, site, message } of rendered) {
        const label = `${site}: ${value}`;
        // The boundary, pinned DIRECTLY: the paste alone cannot see it where a
        // parenthesis after the name aborts the span anyway. The
        // `DESCRIBING_SITES` describe the name instead: the two blocks that
        // carry a remedy (the S1 cases below) and the four lines printed in a
        // run that can end in a `Re-run with:` row (go-to-k/cdkd#3760).
        if (DESCRIBING_SITES.has(site)) {
          expect(message, label).toContain('a stack name that is not a plain identifier (us-east-1)');
          expect(message, label).not.toContain(value);
          continue;
        }
        expect(message, label).toContain(`${displayStackName(value)} (us-east-1)`);
        expect(message, label).not.toContain(`'${displayStackName(value)}'`);
        expect(message, label).not.toContain(`'${value}'`);
        // Under the harness's OPERATOR_FLIP a displayed value holding `'` runs:
        // the go-to-k/cdkd#3950 residual, tracked for its fix by go-to-k/cdkd#4229.
        expectOnlyDisplayResidual(message, dir, value);
      }
    });
  }, 120_000);

  it('both remedy-carrying refusals describe a hostile REGION too (go-to-k/cdkd#3950)', async () => {
    // The region is a state-key segment, so it is as untrusted as the name,
    // and it sits on the same line as the remedy.
    const region = 'us-east-1$(touch OWNED)';
    const listStacks = vi.fn().mockResolvedValue([{ stackName: 'S', region }]);
    const thrownBy = async (): Promise<string> => {
      const e = await rollbackCommand('S', { ...baseOpts }).catch((err: unknown) => err);
      return e instanceof Error ? e.message : String(e);
    };
    installSetup({ listStacks });
    const nothing = await thrownBy();
    installSetup({
      listStacks,
      getState: vi.fn().mockResolvedValue(readAtKeyRegion(stateWith('S', 'eu-west-1') as never, region)),
      loadRollbackJournal: vi.fn().mockResolvedValue(journalWith('S', false)),
    });
    const divergent = await thrownBy();
    expect(nothing).toContain("Nothing to roll back for S (a region that is not a plain identifier). Run 'cdkd deploy'");
    expect(divergent).toContain('cdkd will not roll back S (a region that is not a plain identifier): the state record');
    for (const message of [nothing, divergent]) {
      expect(message).not.toContain(region);
      expectNoCommandBesideDisplay(message, region);
    }
  });

  // Former S1 rows (go-to-k/cdkd#3950, the maintainer's 11:51Z rule): a block
  // that displays an untrusted value carries no pasteable command. Both keep
  // their remedy and describe a stack name or region that is not plain. The
  // remedy is asserted first, so a mistyped site key or a message that lost
  // its remedy cannot pass for the wrong reason.
  for (const [site, command] of [
    ['divergent record region', 'Re-run with --verbose'],
    ['nothing to roll back', "Run 'cdkd deploy'"],
  ] as const) {
    it(`${site}: a block that carries a remedy displays no payload`, async () => {
      for (const { value } of PASTE_PAYLOADS) {
        const message = (await messagesFor(value))[site];
        expect(message, `${site}: ${value}`).toContain(command);
        expectNoCommandBesideDisplay(message!, value);
      }
    });
  }

  it('CONTROL: the pre-fix hand-quoted spelling runs the embedded-quote payload', () => {
    // Proves the harness sees the class this block fences: the same prompt
    // with cdkd's own quotes around the name runs when pasted.
    const value = "x'$(touch OWNED) #";
    withPasteDir((dir) => {
      expect(spansThatRun(`Roll back '${displayStackName(value)}' (us-east-1)?`, dir)).not.toEqual([]);
    });
  }, 120_000);
});

/**
 * go-to-k/cdkd#1710: a proven failed-CREATE orphan has no state record, so the
 * command names what it deletes, and a later journal entry that took the id
 * over keeps it from being deleted at all.
 */
describe('cdkd rollback --revert-failed: a proven failed-CREATE orphan (go-to-k/cdkd#1710)', () => {
  beforeEach(() => vi.clearAllMocks());

  const orphanOp = {
    logicalId: 'O',
    changeType: 'CREATE',
    resourceType: 'AWS::Kinesis::Stream',
    physicalId: 'orphan-stream',
    provisionedBy: 'sdk',
    physicalIdRecoveredFromError: true,
    createdResourceIdentity: 'created-token',
    attemptedProperties: {},
  };

  function install(segments: unknown[], orphans?: unknown[]): FakeBackend {
    return installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({
        state: {
          version: 8,
          stackName: 'S',
          region: 'us-east-1',
          resources: {},
          outputs: {},
          lastModified: 1,
          ...(orphans && { orphans }),
        },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments,
      }),
    });
  }

  it('deletes it and names its physical id in the plan', async () => {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const info = getLogger().info as unknown as ReturnType<typeof vi.fn>;
    install([
      { timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [], failedOperations: [structuredClone(orphanOp)] },
    ]);
    await rollbackCommand('S', { ...baseOpts, revertFailed: true });
    expect(replayProvider.delete).toHaveBeenCalledOnce();
    expect(replayProvider.delete.mock.calls[0]![1]).toBe('orphan-stream');
    expect(
      info.mock.calls
        .map((c) => String(c[0]))
        .some((l) => l.includes('[FAILED create, never recorded in state: orphan-stream]'))
    ).toBe(true);
  });

  // A later deploy re-created the stream under the same logical id and its
  // rollback retained it: nothing in state says so, only the newer segment.
  it('does not delete it when a newer segment recorded an op of its logical id', async () => {
    install([
      { timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [], failedOperations: [structuredClone(orphanOp)] },
      {
        timestamp: 2,
        reason: 'auto-rollback-clean',
        initialDeploy: false,
        operations: [{ logicalId: 'O', changeType: 'CREATE', resourceType: 'AWS::Kinesis::Stream', physicalId: 'orphan-stream' }],
      },
    ]);
    await rollbackCommand('S', { ...baseOpts, revertFailed: true }).catch(() => undefined);
    expect(replayProvider.delete).not.toHaveBeenCalled();
  });

  // The orphan was deleted by hand, the template switched to Retain, and the
  // redeploy made and orphaned the same stream again. The newer entry's
  // Retain keeps it; the older entry's Delete must not then remove it.
  it('does not delete it under an older entry when a newer one of the same id retains it', async () => {
    install([
      { timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [], failedOperations: [{ ...structuredClone(orphanOp), deletionPolicy: 'Delete' }] },
      { timestamp: 2, reason: 'no-rollback-failure', initialDeploy: false, operations: [], failedOperations: [{ ...structuredClone(orphanOp), deletionPolicy: 'Retain' }] },
    ]);
    await rollbackCommand('S', { ...baseOpts, revertFailed: true }).catch(() => undefined);
    expect(replayProvider.delete).not.toHaveBeenCalled();
  });

  // The common retry: the redeploy's CreateStream collided with the orphan's
  // name (unmarked, no id). The orphan is still deleted.
  it('still deletes it after a redeploy whose CREATE collided with it', async () => {
    install([
      { timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [], failedOperations: [structuredClone(orphanOp)] },
      {
        timestamp: 2,
        reason: 'no-rollback-failure',
        initialDeploy: false,
        operations: [],
        failedOperations: [{ logicalId: 'O', changeType: 'CREATE', resourceType: 'AWS::Kinesis::Stream', provisionedBy: 'sdk' }],
      },
    ]);
    await rollbackCommand('S', { ...baseOpts, revertFailed: true }).catch(() => undefined);
    expect(replayProvider.delete).toHaveBeenCalledOnce();
    expect(replayProvider.delete.mock.calls[0]![1]).toBe('orphan-stream');
  });

  // The default flow's Retain case: a later deploy re-created the stream, its
  // clean automatic rollback RETAINED it and re-recorded a failed-only segment,
  // and state keeps the stream only as a rollback-orphan record.
  it('does not delete it when a rollback-orphan record holds its physical id', async () => {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const info = getLogger().info as unknown as ReturnType<typeof vi.fn>;
    install(
      [
        { timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [], failedOperations: [structuredClone(orphanOp)] },
      ],
      [
        {
          logicalId: 'Renamed',
          orphanedAt: 2,
          state: { physicalId: 'orphan-stream', resourceType: 'AWS::Kinesis::Stream', properties: {}, attributes: {}, dependencies: [] },
        },
      ]
    );
    await rollbackCommand('S', { ...baseOpts, revertFailed: true }).catch(() => undefined);
    expect(replayProvider.delete).not.toHaveBeenCalled();
    // The plan line is where the operator sees the id before confirming.
    expect(
      info.mock.calls
        .map((c) => String(c[0]))
        .some((l) => l.includes('failed CREATE created orphan-stream before failing'))
    ).toBe(true);
  });

  // The plan line is the operator's only view of what is deleted or left; a
  // name derived from a secret reference must not print.
  it.each([
    ['the delete label', true],
    ['the superseded label', false],
  ] as const)('masks a secret-derived physical id in %s', async (_label, flag) => {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const info = getLogger().info as unknown as ReturnType<typeof vi.fn>;
    const secretOp = {
      ...structuredClone(orphanOp),
      resourceType: 'AWS::IAM::Role',
      physicalId: 'alice-secret-role',
      physicalIdRecoveredFromError: flag,
      attemptedProperties: { RoleName: '{{resolve:secretsmanager:role-name:SecretString:name::}}' },
    };
    install([
      { timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [], failedOperations: [secretOp] },
    ]);
    await rollbackCommand('S', { ...baseOpts, revertFailed: true }).catch(() => undefined);
    const lines = info.mock.calls.map((c) => String(c[0]));
    const planLine = lines.find((l) => l.includes(flag ? 'never recorded in state' : 'before failing'));
    expect(planLine, lines.join('\n')).toBeDefined();
    expect(planLine).not.toContain('alice-secret-role');
  });
});

/**
 * go-to-k/cdkd#4584: a plain `cdkd rollback` pops the segment, which is the
 * proven orphan's only record — so it deletes the orphan first, as
 * `--revert-failed` does, and leaves every other failed op as-is.
 */
describe('cdkd rollback (no --revert-failed): a proven failed-CREATE orphan (go-to-k/cdkd#4584)', () => {
  beforeEach(() => vi.clearAllMocks());

  const orphanOp = {
    logicalId: 'O',
    changeType: 'CREATE',
    resourceType: 'AWS::Kinesis::Stream',
    physicalId: 'orphan-stream',
    provisionedBy: 'sdk',
    physicalIdRecoveredFromError: true,
    createdResourceIdentity: 'created-token',
    attemptedProperties: {},
  };
  // An ordinary failed UPDATE: still opt-in.
  const failedUpdate = {
    logicalId: 'Q',
    changeType: 'UPDATE',
    resourceType: 'AWS::SQS::Queue',
    physicalId: 'q-1',
    provisionedBy: 'sdk',
    previousState: { physicalId: 'q-1', resourceType: 'AWS::SQS::Queue', properties: { A: 1 } },
    attemptedProperties: { A: 2 },
  };

  function install(failedOperations: unknown[], resources: Record<string, unknown> = {}): FakeBackend {
    return installSetup({
      listStacks: vi.fn().mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]),
      getState: vi.fn().mockResolvedValue({
        state: { version: 8, stackName: 'S', region: 'us-east-1', resources, outputs: {}, lastModified: 1 },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [
          { timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [], failedOperations },
        ],
      }),
    });
  }

  it('deletes it, names it in the plan, and pops the segment', async () => {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const info = getLogger().info as unknown as ReturnType<typeof vi.fn>;
    const backend = install([structuredClone(orphanOp)]);
    await rollbackCommand('S', baseOpts);
    expect(replayProvider.delete).toHaveBeenCalledOnce();
    expect(replayProvider.delete.mock.calls[0]![1]).toBe('orphan-stream');
    const lines = info.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('[FAILED create, never recorded in state: orphan-stream]'))).toBe(true);
    expect(lines.some((l) => l.includes('(left as-is) O '))).toBe(false);
    expect(backend.popRollbackJournalSegment).toHaveBeenCalledOnce();
  });

  it('keeps it in AWS under a journaled Retain, acted on rather than left', async () => {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const info = getLogger().info as unknown as ReturnType<typeof vi.fn>;
    const backend = install([{ ...structuredClone(orphanOp), deletionPolicy: 'Retain' }]);
    await rollbackCommand('S', baseOpts);
    expect(replayProvider.delete).not.toHaveBeenCalled();
    expect(
      info.mock.calls
        .map((c) => String(c[0]))
        .some((l) => /leaving partially-created O \(AWS::Kinesis::Stream\) in AWS \(DeletionPolicy: Retain\)/.test(l))
    ).toBe(true);
    expect(backend.popRollbackJournalSegment).toHaveBeenCalledOnce();
  });

  // go-to-k/cdkd#4658: deleted by hand and recreated under its name.
  it('keeps one whose live identity is another: a warned skip, exit 2, the segment popped', async () => {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const warn = getLogger().warn as unknown as ReturnType<typeof vi.fn>;
    const backend = install([structuredClone(orphanOp)]);
    replayProvider.resourceIdentity.mockResolvedValueOnce('recreated-token');
    const err = await rollbackCommand('S', baseOpts).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(replayProvider.delete).not.toHaveBeenCalled();
    expect(err).toBeInstanceOf(PartialFailureError);
    expect(String((err as Error).message)).toContain('1 skipped/unrecoverable operation(s)');
    const lines = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(lines).toContain('Skipping failed CREATE of O');
    expect(lines).toContain('orphan-stream');
    expect(lines).toContain('its name was reused');
    expect(backend.popRollbackJournalSegment).toHaveBeenCalledOnce();
  });

  // go-to-k/cdkd#4696: a later `cdkd import` adopted it into stack B.
  it("keeps one another stack's record holds: a warned skip, exit 2", async () => {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const warn = getLogger().warn as unknown as ReturnType<typeof vi.fn>;
    const stateOf = (stackName: string, resources: Record<string, unknown>) => ({
      state: { version: 8, stackName, region: 'us-east-1', resources, outputs: {}, lastModified: 1 },
      etag: 'e0',
    });
    installSetup({
      listStacks: vi.fn().mockResolvedValue([
        { stackName: 'S', region: 'us-east-1' },
        { stackName: 'B', region: 'us-east-1' },
      ]),
      getState: vi.fn(async (name: string) =>
        name === 'B'
          ? stateOf('B', {
              Imported: { physicalId: 'orphan-stream', resourceType: 'AWS::Kinesis::Stream', properties: {} },
            })
          : stateOf('S', {})
      ),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [
          {
            timestamp: 1,
            reason: 'no-rollback-failure',
            initialDeploy: false,
            operations: [],
            failedOperations: [structuredClone(orphanOp)],
          },
        ],
      }),
    });
    const err = await rollbackCommand('S', baseOpts).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(replayProvider.delete).not.toHaveBeenCalled();
    expect(replayProvider.resourceIdentity).not.toHaveBeenCalled();
    expect(err).toBeInstanceOf(PartialFailureError);
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'the state record of stack B (us-east-1) holds a resource'
    );
  });

  // No verdict: the entry stays in the journal, as a failed delete's does.
  it('keeps the segment when another stack\'s record cannot be read: exit 2, journal preserved', async () => {
    const stateOf = (stackName: string) => ({
      state: { version: 8, stackName, region: 'us-east-1', resources: {}, outputs: {}, lastModified: 1 },
      etag: 'e0',
    });
    const backend = installSetup({
      listStacks: vi.fn().mockResolvedValue([
        { stackName: 'S', region: 'us-east-1' },
        { stackName: 'B', region: 'us-east-1' },
      ]),
      getState: vi.fn(async (name: string) => {
        if (name === 'B') throw new Error('AccessDenied');
        return stateOf(name);
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [
          {
            timestamp: 1,
            reason: 'no-rollback-failure',
            initialDeploy: false,
            operations: [],
            failedOperations: [structuredClone(orphanOp)],
          },
        ],
      }),
    });
    const err = await rollbackCommand('S', baseOpts).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(replayProvider.delete).not.toHaveBeenCalled();
    expect(replayProvider.resourceIdentity).not.toHaveBeenCalled();
    expect(err).toBeInstanceOf(PartialFailureError);
    expect(String((err as Error).message)).toContain('1 failed operation(s). Journal preserved');
    expect(String((err as Error).message)).toContain('--drop-failed');
    expect(backend.popRollbackJournalSegment).not.toHaveBeenCalled();
  });

  // A token was journaled, but the live read gave no answer: retried, never settled.
  it('keeps the segment when the live identity read gives no answer: exit 2, journal preserved', async () => {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const warn = getLogger().warn as unknown as ReturnType<typeof vi.fn>;
    const backend = install([structuredClone(orphanOp)]);
    replayProvider.resourceIdentity.mockResolvedValueOnce(undefined);
    const err = await rollbackCommand('S', baseOpts).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(replayProvider.delete).not.toHaveBeenCalled();
    expect(err).toBeInstanceOf(PartialFailureError);
    expect(String((err as Error).message)).toContain('1 failed operation(s). Journal preserved');
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'removes only that record and leaves the resource in AWS'
    );
    expect(backend.popRollbackJournalSegment).not.toHaveBeenCalled();
  });

  // go-to-k/cdkd#4658: an SQS queue's provider records no creation identity,
  // so nothing proves the queue under the name is the one the deploy made.
  it('keeps a name-keyed orphan whose type records no identity: a warned skip, exit 2', async () => {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const warn = getLogger().warn as unknown as ReturnType<typeof vi.fn>;
    const queueOrphan = {
      logicalId: 'Q',
      changeType: 'CREATE',
      resourceType: 'AWS::SQS::Queue',
      physicalId: 'https://sqs.us-east-1.amazonaws.com/123456789012/orders',
      provisionedBy: 'sdk',
      physicalIdRecoveredFromError: true,
      attemptedProperties: { QueueName: 'orders' },
    };
    const backend = install([queueOrphan]);
    const err = await rollbackCommand('S', baseOpts).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(replayProvider.delete).not.toHaveBeenCalled();
    expect(err).toBeInstanceOf(PartialFailureError);
    expect(String((err as Error).message)).toContain('1 skipped/unrecoverable operation(s)');
    const lines = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(lines).toContain('Skipping failed CREATE of Q');
    expect(lines).toContain('https://sqs.us-east-1.amazonaws.com/123456789012/orders');
    expect(lines).toContain('the journal recorded no identity for it');
    expect(lines).toContain('if it is not in use, delete it by hand');
    expect(backend.popRollbackJournalSegment).toHaveBeenCalledOnce();
  });

  it('leaves the other failed ops as-is, and keeps them when the orphan delete fails', async () => {
    const { getLogger } = await import('../../../../src/utils/logger.js');
    const info = getLogger().info as unknown as ReturnType<typeof vi.fn>;
    const backend = install([structuredClone(failedUpdate), structuredClone(orphanOp)], {
      Q: { physicalId: 'q-1', resourceType: 'AWS::SQS::Queue', properties: { A: 2 } },
    });
    replayProvider.delete.mockRejectedValueOnce(new Error('AccessDenied'));
    await rollbackCommand('S', baseOpts).catch(() => undefined);
    expect(replayProvider.update).not.toHaveBeenCalled();
    expect(info.mock.calls.map((c) => String(c[0])).some((l) => l.includes('(left as-is) Q '))).toBe(true);
    // The failed delete keeps the orphan; the update was never replayed, so it
    // stays too. Nothing is popped.
    expect(backend.setRollbackJournalFailedOperations).not.toHaveBeenCalled();
    expect(backend.popRollbackJournalSegment).not.toHaveBeenCalled();
  });

  // Stripped before the completed ops replay, so a later failure that keeps
  // the segment re-runs only the ops still owed.
  it('strips only the handled orphan from the segment', async () => {
    const backend = install([structuredClone(failedUpdate), structuredClone(orphanOp)], {
      Q: { physicalId: 'q-1', resourceType: 'AWS::SQS::Queue', properties: { A: 2 } },
    });
    await rollbackCommand('S', baseOpts).catch(() => undefined);
    expect(replayProvider.delete).toHaveBeenCalledOnce();
    expect(backend.setRollbackJournalFailedOperations).toHaveBeenCalledOnce();
    const kept = backend.setRollbackJournalFailedOperations.mock.calls[0]![2] as Array<{ logicalId: string }>;
    expect(kept.map((op) => op.logicalId)).toEqual(['Q']);
  });
});
