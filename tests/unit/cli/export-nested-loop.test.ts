/**
 * Unit tests for `runPerStackImportLoop` — the per-stack IMPORT loop
 * driving `cdkd export` for nested-stack trees (issue #464 PR B2,
 * design doc §4.3).
 *
 * Kept in a separate file from export.test.ts so the AWS SDK / waiter /
 * upload-cfn-template vi.mocks don't leak into the rest of the export
 * test surface. Mock pattern mirrors export-template-format.test.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { readAtKeyRegion } from '../_state-read-double.js';
/**
 * Issue [#2275](https://github.com/go-to-k/cdkd/issues/2275): the confirmation
 * prompt this file drives now REFUSES a non-interactive stdin
 * (`CdkdError` / `NON_INTERACTIVE_CONFIRM`, from the shared
 * `confirmOrRefuse` helper) instead of hanging on a `question` an EOF stdin
 * can never settle. Vitest's stdin is NOT a TTY, so every case that exercises
 * the PROMPT has to present as interactive; the refusal cases set it back.
 */
import { setStdinIsTty } from '../../stdin-tty.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PASTE_PAYLOADS, spansThatRun, withPasteDir } from '../utils/paste-harness.js';

const infoSpy = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());
const errorSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: infoSpy,
    warn: warnSpy,
    error: errorSpy,
    child: () => ({
      setLevel: vi.fn(),
      debug: vi.fn(),
      info: infoSpy,
      warn: warnSpy,
      error: errorSpy,
    }),
  }),
}));

const waitChangeSetCreate = vi.hoisted(() => vi.fn(async () => undefined));
const waitStackImport = vi.hoisted(() => vi.fn(async () => undefined));
const waitStackUpdate = vi.hoisted(() => vi.fn(async () => undefined));

const cfnCommands = vi.hoisted(() => {
  class FakeCommand {
    constructor(
      public readonly _name: string,
      public readonly input: Record<string, unknown>
    ) {}
  }
  return {
    CreateChangeSetCommand: class extends FakeCommand {
      constructor(input: Record<string, unknown>) {
        super('CreateChangeSet', input);
      }
    },
    ExecuteChangeSetCommand: class extends FakeCommand {
      constructor(input: Record<string, unknown>) {
        super('ExecuteChangeSet', input);
      }
    },
    DescribeChangeSetCommand: class extends FakeCommand {
      constructor(input: Record<string, unknown>) {
        super('DescribeChangeSet', input);
      }
    },
    DescribeStacksCommand: class extends FakeCommand {
      constructor(input: Record<string, unknown>) {
        super('DescribeStacks', input);
      }
    },
    DescribeTypeCommand: class extends FakeCommand {
      constructor(input: Record<string, unknown>) {
        super('DescribeType', input);
      }
    },
    DescribeStackEventsCommand: class extends FakeCommand {
      constructor(input: Record<string, unknown>) {
        super('DescribeStackEvents', input);
      }
    },
    DeleteChangeSetCommand: class extends FakeCommand {
      constructor(input: Record<string, unknown>) {
        super('DeleteChangeSet', input);
      }
    },
    GetTemplateCommand: class extends FakeCommand {
      constructor(input: Record<string, unknown>) {
        super('GetTemplate', input);
      }
    },
    UpdateStackCommand: class extends FakeCommand {
      constructor(input: Record<string, unknown>) {
        super('UpdateStack', input);
      }
    },
  };
});

vi.mock('@aws-sdk/client-cloudformation', async () => {
  const real = await vi.importActual<Record<string, unknown>>(
    '@aws-sdk/client-cloudformation'
  );
  return {
    ...real,
    CreateChangeSetCommand: cfnCommands.CreateChangeSetCommand,
    ExecuteChangeSetCommand: cfnCommands.ExecuteChangeSetCommand,
    DescribeChangeSetCommand: cfnCommands.DescribeChangeSetCommand,
    DescribeStacksCommand: cfnCommands.DescribeStacksCommand,
    DescribeTypeCommand: cfnCommands.DescribeTypeCommand,
    DescribeStackEventsCommand: cfnCommands.DescribeStackEventsCommand,
    DeleteChangeSetCommand: cfnCommands.DeleteChangeSetCommand,
    GetTemplateCommand: cfnCommands.GetTemplateCommand,
    UpdateStackCommand: cfnCommands.UpdateStackCommand,
    waitUntilChangeSetCreateComplete: waitChangeSetCreate,
    waitUntilStackImportComplete: waitStackImport,
    waitUntilStackUpdateComplete: waitStackUpdate,
  };
});

// Mock uploadCfnTemplate so child-template uploads for the non-leaf-parent
// path return a deterministic URL + a cleanup spy we can assert on.
const uploadCfnTemplateMock = vi.hoisted(() =>
  vi.fn(async (opts: { stackName: string }) => ({
    url: `https://state-bucket.s3.amazonaws.com/cdkd-migrate-tmp/${opts.stackName}/template.json`,
    cleanup: vi.fn(async () => undefined),
  }))
);

vi.mock('../../../src/cli/upload-cfn-template.js', async () => {
  const real = await vi.importActual<Record<string, unknown>>(
    '../../../src/cli/upload-cfn-template.js'
  );
  return {
    ...real,
    uploadCfnTemplate: uploadCfnTemplateMock,
  };
});

// Mock the interactive confirmation prompt so the `--yes`-false cancellation
// path is reachable in tests. Default answer is 'n' (cancel); every test that
// passes `yes: true` skips the prompt entirely, so the default is inert there.
const readlineQuestion = vi.hoisted(() => vi.fn(async () => 'n'));
vi.mock('node:readline/promises', () => ({
  createInterface: () => ({
    question: readlineQuestion,
    close: vi.fn(),
  }),
}));

import {
  buildCdkdStateStackTree,
  runPerStackImportLoop,
  flipStackToUpdateComplete,
  type CdkdStateStackTree,
} from '../../../src/cli/commands/export.js';
import type { StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';

/** No case here reads SSM (go-to-k/cdkd#3915); a read would fail the case by name. */
const UNUSED_SSM = {
  send: () => Promise.reject(new Error('unexpected SSM read')),
} as unknown as AwsClients['ssm'];

interface SendCall {
  name: string;
  input: Record<string, unknown>;
}

/** Build a v6 `StackState` shape with the minimal fields the orchestrator reads. */
function makeState(args: {
  stackName: string;
  region: string;
  resources?: Record<string, { resourceType: string; physicalId?: string }>;
  parentStack?: string;
  parentLogicalId?: string;
}): StackState {
  const resources: StackState['resources'] = {};
  for (const [logicalId, r] of Object.entries(args.resources ?? {})) {
    resources[logicalId] = {
      physicalId: r.physicalId ?? `phy-${logicalId}`,
      resourceType: r.resourceType,
      properties: {},
      attributes: {},
      dependencies: [],
    };
  }
  return {
    version: 6,
    stackName: args.stackName,
    region: args.region,
    resources,
    outputs: {},
    lastModified: 0,
    ...(args.parentStack !== undefined && { parentStack: args.parentStack }),
    ...(args.parentLogicalId !== undefined && { parentLogicalId: args.parentLogicalId }),
    ...(args.parentStack !== undefined && { parentRegion: args.region }),
  };
}

/**
 * Build a configurable mock CFn client. By default:
 *   - CreateChangeSet / ExecuteChangeSet / DeleteChangeSet / DescribeStackEvents:
 *     succeed silently.
 *   - DescribeType: succeeds with a `BucketName` PrimaryIdentifier so
 *     `buildImportPlan`'s identifier resolution works for AWS::S3::Bucket.
 *   - DescribeStacks: returns a synthetic stack with StackId = `arn:aws:cloudformation:...:stack/<name>/<uuid>`.
 *     The orchestrator uses this immediately post-IMPORT to capture the
 *     child stack ARN for the parent's adoption iteration.
 *   - DescribeStacks (pre-flight via assertCfnStackAbsent): throws "does
 *     not exist" so the orchestrator proceeds.
 *   - GetTemplate: returns a deterministic JSON body keyed by stack name.
 */
function buildCfnClient(overrides?: {
  describeStacksPreflight?: (stackName: string) => Promise<unknown>;
  describeStacksPostImport?: (stackName: string) => Promise<unknown>;
  createChangeSet?: (input: Record<string, unknown>) => Promise<unknown>;
}): { client: AwsClients['cloudFormation']; calls: SendCall[] } {
  const calls: SendCall[] = [];
  // Pre-flight DescribeStacks: every CFn name in the tree is checked once
  // before any AWS write. Returns "does not exist" so the orchestrator
  // proceeds. Post-IMPORT DescribeStacks (called after each per-stack
  // IMPORT) returns the synthetic ARN.
  const describeStacksCallsByStackName = new Map<string, number>();
  const describeStacksPreflight =
    overrides?.describeStacksPreflight ??
    (async () => {
      throw new Error('Stack does not exist');
    });
  const describeStacksPostImport =
    overrides?.describeStacksPostImport ??
    (async (stackName: string) => ({
      Stacks: [
        {
          StackId: `arn:aws:cloudformation:us-east-1:123456789012:stack/${stackName}/uuid-${stackName}`,
          StackName: stackName,
        },
      ],
    }));

  const send = vi.fn(async (cmd: { _name: string; input: Record<string, unknown> }) => {
    calls.push({ name: cmd._name, input: cmd.input });
    switch (cmd._name) {
      case 'DescribeStacks': {
        const stackName = String(cmd.input['StackName']);
        const count = (describeStacksCallsByStackName.get(stackName) ?? 0) + 1;
        describeStacksCallsByStackName.set(stackName, count);
        // First call per stack name = pre-flight. Subsequent = post-IMPORT.
        if (count === 1) {
          return describeStacksPreflight(stackName);
        }
        return describeStacksPostImport(stackName);
      }
      case 'DescribeType': {
        const t = String(cmd.input['TypeName']);
        // Minimal handler for the integ-fixture-shape types.
        const schemaMap: Record<string, string> = {
          'AWS::S3::Bucket': '"BucketName"',
          'AWS::SSM::Parameter': '"Name"',
          'AWS::CloudFormation::Stack': '"StackId"',
          // The `sgr-...` rule id, which cdkd resolves from state and — since
          // issue #1791 — backfills from AWS when state does not carry it.
          'AWS::EC2::SecurityGroupIngress': '"Id"',
        };
        const idField = schemaMap[t];
        if (!idField) {
          throw new Error(`DescribeType: unmocked type '${t}'`);
        }
        return { Schema: `{"primaryIdentifier": ["/properties/${idField.slice(1, -1)}"]}` };
      }
      case 'CreateChangeSet':
        if (overrides?.createChangeSet) {
          return overrides.createChangeSet(cmd.input);
        }
        return {};
      case 'GetTemplate':
        return {
          TemplateBody: JSON.stringify({
            Resources: {
              GetTemplateChildLeaf: {
                Type: 'AWS::SSM::Parameter',
                Properties: { Name: 'get-template-child-leaf', Type: 'String', Value: 'x' },
              },
            },
          }),
        };
      case 'DescribeStackEvents':
        return { StackEvents: [] };
      default:
        return {};
    }
  });
  return {
    client: { send } as unknown as AwsClients['cloudFormation'],
    calls,
  };
}

function buildStateBackend(
  initialStates: Record<string, StackState>,
  /** Reject to drive the state-deletion FAILURE block (go-to-k/cdkd#3328 round 4). */
  deleteStateFn?: (stackName: string, region: string) => Promise<void>
): {
  backend: S3StateBackend;
  deleted: Array<{ stackName: string; region: string }>;
  /** `delete:` / `tombstone:` / `release:<stack>`, in order (go-to-k/cdkd#4705). */
  events: string[];
} {
  const deleted: Array<{ stackName: string; region: string }> = [];
  const events: string[] = [];
  const backend = {
    async getState(stackName: string, region: string) {
      const s = initialStates[`${stackName}|${region}`];
      if (!s) return null;
      // Through the shared mirror, not a literal record: `getState` adopts the
      // KEY's region and reports a divergent body separately (#3328), and the
      // walker's region-mismatch refusal reads the REPORT.
      return readAtKeyRegion(s, region);
    },
    async deleteState(stackName: string, region: string) {
      if (deleteStateFn) await deleteStateFn(stackName, region);
      deleted.push({ stackName, region });
      events.push(`delete:${stackName}`);
    },
    async releaseRegistryMarker(stackName: string) {
      events.push(`release:${stackName}`);
      return 'released';
    },
    async ensureRetainedTombstone(stackName: string) {
      events.push(`tombstone:${stackName}`);
    },
  } as unknown as S3StateBackend;
  return { backend, deleted, events };
}

function buildLockManager(opts?: { acquireFn?: (stackName: string) => Promise<boolean> }): {
  manager: LockManager;
  acquired: Array<{ stackName: string; region: string }>;
  released: Array<{ stackName: string; region: string }>;
} {
  const acquired: Array<{ stackName: string; region: string }> = [];
  const released: Array<{ stackName: string; region: string }> = [];
  const manager = {
    // The orchestrator switched to `acquireLockWithRetry` (#589 Minor 2),
    // which throws (does NOT return false) on terminal acquisition failure.
    // Mirror that contract so the lock-contention test exercises the real
    // error-wrapping path. No real retry/delay — `acquireFn` resolves the
    // terminal outcome synchronously for the test.
    async acquireLockWithRetry(stackName: string, region: string) {
      const ok = opts?.acquireFn ? await opts.acquireFn(stackName) : true;
      if (!ok) {
        throw new Error(
          `Failed to acquire lock for stack '${stackName}' (${region}) after retries.`
        );
      }
      acquired.push({ stackName, region });
    },
    async releaseLock(stackName: string, region: string) {
      released.push({ stackName, region });
    },
  } as unknown as LockManager;
  return { manager, acquired, released };
}

const STATE_BUCKET = 'cdkd-state-test';

let originalIsTTY: boolean | undefined;
beforeEach(() => {
  originalIsTTY = process.stdin.isTTY;
  setStdinIsTty(true);
});
afterEach(() => {
  setStdinIsTty(originalIsTTY);
});

/** `orphanCommandFor`'s note for a stack name that is not a string (go-to-k/cdkd#3924 M4). */
const NONSTRING_STACK_NOTE =
  "The next line's command names neither value, because its record's stack name is not a " +
  "string. List the records with 'cdkd state list --json' run with the same account flags " +
  "as the next line's command, and act on the one whose " +
  'stackName and region match, replacing each quoted hole, quotes included, with the ' +
  'value decoded from its JSON string, then shell-quoted.';

/** `orphanCommandFor`'s note for a region that is not a string (go-to-k/cdkd#3924 M4). */
const NONSTRING_NOTE =
  "The next line's command names neither value, because its record's region is not a " +
  "string. List the records with 'cdkd state list --json' run with the same account flags " +
  "as the next line's command, and act on the one whose " +
  'stackName and region match, replacing each quoted hole, quotes included, with the ' +
  'value decoded from its JSON string, then shell-quoted.';

/** `orphanCommandFor`'s note for a region `displaySafe` alters (go-to-k/cdkd#3436). */
const REGION_ALT_NOTE =
  "The next line's command names neither value, because its record's region does NOT " +
  'render exactly (another record may render identically). List the records with ' +
  // Every run carries a resolved bucket, so the listing pointer says to carry
  // the same account flags (go-to-k/cdkd#4648).
  "'cdkd state list --json' run with the same account flags as the next line's command, and " +
  "act on the one whose stackName and region match, replacing " +
  'each quoted hole, quotes included, with the value decoded from its JSON string, then shell-quoted.';

describe('runPerStackImportLoop (issue #464 PR B2) — leaf-only happy path', () => {
  beforeEach(() => {
    infoSpy.mockReset();
    warnSpy.mockReset();
    errorSpy.mockReset();
    uploadCfnTemplateMock.mockClear();
    waitChangeSetCreate.mockReset();
    waitChangeSetCreate.mockResolvedValue(undefined);
    waitStackImport.mockReset();
    waitStackImport.mockResolvedValue(undefined);
    waitStackUpdate.mockReset();
    waitStackUpdate.mockResolvedValue(undefined);
  });

  it('submits one IMPORT changeset for a single-node tree and deletes state', async () => {
    const root = makeState({
      stackName: 'Root',
      region: 'us-east-1',
      resources: { MyBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'my-bucket-123' } },
    });
    const { backend: stateBackend, deleted } = buildStateBackend({
      'Root|us-east-1': root,
    });
    const { manager: lockManager, acquired, released } = buildLockManager();
    const { client: cfnClient, calls } = buildCfnClient();

    const rootTemplate = {
      Resources: {
        MyBucket: {
          Type: 'AWS::S3::Bucket',
          Properties: { BucketName: 'my-bucket-123' },
        },
      },
    };
    const tree: CdkdStateStackTree = {
      stackName: 'Root',
      region: 'us-east-1',
      state: root,
      nestedChildren: new Map(),
    };

    const result = await runPerStackImportLoop({
      lockRecovery: { stateBucket: 'bkt' },
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: {},
      rootTemplateFormat: 'json',
      tree,
      rootTemplate,
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: {
        cfnClient,
        stateBackend,
        lockManager,
        uploadOpts: { stateBucket: STATE_BUCKET },
        exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
        lockOwner: 'tester@host:1234',
        publishAssets: async () => 0,
        ssmClient: UNUSED_SSM,
      },
      options: {
        dryRun: false,
        yes: true,
        includeNonImportable: false,
        recreateImportUnsupported: true,
      },
    });

    expect(result.outcome).toBe('success');
    expect(result.importedStacks).toHaveLength(1);
    expect(result.importedStacks[0]!.cdkdStackName).toBe('Root');
    expect(result.importedStacks[0]!.cfnStackName).toBe('Root');

    // ONE IMPORT changeset (no nested adoption for a leaf-only tree), then
    // phase 2's UPDATE with nothing to create (go-to-k/cdkd#7436): it takes
    // the injected `DeletionPolicy: Delete` back out of the stack's template.
    const createCalls = calls.filter((c) => c.name === 'CreateChangeSet');
    expect(createCalls.map((c) => c.input['ChangeSetType'])).toEqual(['IMPORT', 'UPDATE']);
    const bucketIn = (i: number) =>
      (JSON.parse(String(createCalls[i]!.input['TemplateBody'])) as {
        Resources: Record<string, Record<string, unknown>>;
      }).Resources['MyBucket']!;
    expect(bucketIn(0)['DeletionPolicy']).toBe('Delete');
    expect(bucketIn(1)).not.toHaveProperty('DeletionPolicy');
    // No GetTemplate (no nested adoption) and no uploadCfnTemplate.
    expect(calls.find((c) => c.name === 'GetTemplate')).toBeUndefined();
    expect(uploadCfnTemplateMock).not.toHaveBeenCalled();
    // No UpdateStack flip: the root is never adopted as a nested member,
    // so the IMPORT_COMPLETE → UPDATE_COMPLETE transition is unnecessary.
    expect(calls.find((c) => c.name === 'UpdateStack')).toBeUndefined();

    // Per-non-root-child lock acquisition: NONE for a leaf-only tree.
    // (The root's lock is acquired by the outer exportCommand, not the orchestrator.)
    expect(acquired).toEqual([]);
    expect(released).toEqual([]);

    // State deletion: leaf-first → root alone.
    expect(deleted).toEqual([{ stackName: 'Root', region: 'us-east-1' }]);
  });

  it('sanitizes every record-derived value in the state-deletion FAILURE block (go-to-k/cdkd#3328)', async () => {
    // The block round 4 hardened and round 5 found unfenced. Its per-failure
    // warn and its multi-line SUMMARY both render a stack name minted from the
    // record's own keys, and the summary's rows look like
    // `  - cdkd/<stack>/<region>/state.json: <reason>` and end by telling the
    // operator to orphan every record listed — so a planted newline forges a
    // row naming a healthy stack, and an AWS message can forge one too.
    // A CFn-LEGAL name: a hostile one is refused by `cdkd2cfnStackName` long
    // before the deletion block, so the fixture would never reach the code it
    // means to fence (measured — that refusal was the third unfenced raw
    // rendering, and it is sanitized in the same change).
    const hostile = 'Root';
    const root = makeState({
      stackName: hostile,
      region: 'us-east-1',
      resources: { MyBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'my-bucket-123' } },
    });
    const { backend: stateBackend } = buildStateBackend(
      { [`${hostile}|us-east-1`]: root },
      () => {
        throw new Error('denied\n  - cdkd/OtherStack/us-east-1/state.json: AccessDenied');
      }
    );
    const { manager: lockManager } = buildLockManager();
    const { client: cfnClient } = buildCfnClient();
    const rootTemplate = {
      Resources: {
        MyBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'my-bucket-123' } },
      },
    };
    const tree: CdkdStateStackTree = {
      stackName: hostile,
      region: 'us-east-1',
      state: root,
      nestedChildren: new Map(),
    };

    const thrown = await runPerStackImportLoop({
      lockRecovery: { stateBucket: 'bkt' },
      rootStackName: hostile,
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: {},
      rootTemplateFormat: 'json',
      tree,
      rootTemplate,
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: {
        cfnClient,
        stateBackend,
        lockManager,
        uploadOpts: { stateBucket: STATE_BUCKET },
        exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
        lockOwner: 'tester@host:1234',
        publishAssets: async () => 0,
        ssmClient: UNUSED_SSM,
      },
      options: {
        dryRun: false,
        yes: true,
        includeNonImportable: false,
        recreateImportUnsupported: true,
      },
    }).catch((e: unknown) => e);

    const summary = (thrown as Error).message;
    const warned = warnSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
    // NO line of either surface may read as one of the summary's own rows for a
    // stack this run never touched — the forged-row harm, from both the NAME
    // and the AWS message.
    for (const text of [summary, warned]) {
      const forged = text
        .split('\n')
        // `'?`: a row names its key through `quotedOrNotShown` since
        // go-to-k/cdkd#4205, so a real one reads `- 'cdkd/...'`.
        .filter((line) => /^\s*- '?cdkd\/(ProdStack|OtherStack)\//.test(line));
      expect(forged, `forged rows in: ${text}`).toEqual([]);
    }
    // The legitimate row, pinned in its own spelling, so a change of row
    // format is seen here and not only as a vacuous "no forged row".
    expect(summary.split('\n').filter((l) => l.startsWith('  - '))).toEqual([
      "  - 'cdkd/Root/us-east-1/state.json': denied   - cdkd/OtherStack/us-east-1/state.json: AccessDenied",
    ]);
    // Not vacuous: the block really ran and really named the failure.
    expect(summary).toContain('state.json');
    expect(warned).toContain('Failed to delete cdkd state');
    // And the remedy carries the region flag, whose omission drops the record
    // for that name in EVERY region. The hole is QUOTED since
    // go-to-k/cdkd#3436: a bare `<region>` is two shell redirections, so the
    // command an operator pastes has to spell the placeholder the way
    // `commandHole` does.
    expect(summary).toContain(`--stack-region '<region>'`);
    expect(summary).not.toContain('--stack-region <region>');
    // ...and it is on its own labelled line rather than inside a prose quoted
    // span, which is the other half of the same rule.
    // With the run's account flags (go-to-k/cdkd#4648): this run's bucket.
    expect(summary).toMatch(
      /^Recover with: cdkd state orphan '<stack>' --stack-region '<region>' --state-bucket bkt$/m
    );
    // The per-failure warn ends on its command, alone on a labelled line
    // after the sentence (go-to-k/cdkd#3436): on the sentence's own line an
    // apostrophe would flip the shell quote around a shell-quoted name.
    const warnLine = warnSpy.mock.calls
      .map((c: unknown[]) => String(c[0]))
      .find((w) => w.startsWith('Failed to delete cdkd state'))!;
    expect(
      warnLine.endsWith(
        'The stack IS CFn-managed; clean up its state record.\n' +
          'Clean up with: cdkd state orphan Root --stack-region us-east-1 --state-bucket bkt'
      )
    ).toBe(true);
  });

  it('names no payload stack raw in the state-deletion summary rows, and no row runs (go-to-k/cdkd#4205)', async () => {
    // The rows printed `cdkd/<stack>/<region>/state.json` through the raw
    // `safeSegment`, in a message the operator pastes from (it ends on
    // `Recover with:`). A payload cdkd name reaches it with a valid
    // CloudFormation override, as `cdkd export --cfn-stack-name` allows.
    const rows: Array<[string, string]> = [];
    for (const { label, value } of PASTE_PAYLOADS) {
      const name = `Root${value}`;
      const root = makeState({
        stackName: name,
        region: 'us-east-1',
        resources: { MyBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'my-bucket-123' } },
      });
      const { backend: stateBackend } = buildStateBackend({ [`${name}|us-east-1`]: root }, () => {
        throw new Error('denied');
      });
      const { manager: lockManager } = buildLockManager();
      const { client: cfnClient } = buildCfnClient();
      const thrown = await runPerStackImportLoop({
        lockRecovery: { stateBucket: 'bkt' },
        rootStackName: name,
        rootRegion: 'us-east-1',
        rootStackInfoNestedTemplates: {},
        rootTemplateFormat: 'json',
        tree: { stackName: name, region: 'us-east-1', state: root, nestedChildren: new Map() },
        rootTemplate: {
          Resources: {
            MyBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'my-bucket-123' } },
          },
        },
        cfnStackNameOverrides: { root: 'RootCfn', childMap: new Map() },
        rootParameters: [],
        deps: {
          cfnClient,
          stateBackend,
          lockManager,
          uploadOpts: { stateBucket: STATE_BUCKET },
          exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
          lockOwner: 'tester@host:1234',
          publishAssets: async () => 0,
          ssmClient: UNUSED_SSM,
        },
        options: {
          dryRun: false,
          yes: true,
          includeNonImportable: false,
          recreateImportUnsupported: true,
        },
      }).catch((e: unknown) => e);
      const summary = (thrown as Error).message;
      const row = summary.split('\n').find((l) => l.startsWith('  - '));
      expect(row, `${label}: ${summary}`).toBe(
        '  - (not shown: it is not a plain identifier): denied'
      );
      rows.push([label, summary]);
    }
    // The REAL summary, pasted whole: its rows and the `Recover with:` line.
    withPasteDir((dir) => {
      for (const [label, summary] of rows) expect(spansThatRun(summary, dir), label).toEqual([]);
    });
  }, 120_000);

  it('puts the gate reason BEFORE the withheld orphan command in the state-deletion warn (go-to-k/cdkd#3436)', async () => {
    // A region `displaySafe` alters (a zero-width space) is WITHHELD, so the
    // warn carries a non-empty note, which must precede the command line.
    const region = 'us-east-1\u200b';
    const root = makeState({
      stackName: 'Root',
      region,
      resources: { MyBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'my-bucket-123' } },
    });
    const { backend: stateBackend } = buildStateBackend({ [`Root|${region}`]: root }, () => {
      throw new Error('denied');
    });
    const { manager: lockManager } = buildLockManager();
    const { client: cfnClient } = buildCfnClient();
    await runPerStackImportLoop({
      lockRecovery: { stateBucket: 'bkt' },
      rootStackName: 'Root',
      rootRegion: region,
      rootStackInfoNestedTemplates: {},
      rootTemplateFormat: 'json',
      tree: { stackName: 'Root', region, state: root, nestedChildren: new Map() },
      rootTemplate: {
        Resources: {
          MyBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'my-bucket-123' } },
        },
      },
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: {
        cfnClient,
        stateBackend,
        lockManager,
        uploadOpts: { stateBucket: STATE_BUCKET },
        exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
        lockOwner: 'tester@host:1234',
        publishAssets: async () => 0,
        ssmClient: UNUSED_SSM,
      },
      options: {
        dryRun: false,
        yes: true,
        includeNonImportable: false,
        recreateImportUnsupported: true,
      },
    }).catch((e: unknown) => e);

    const warnLine = warnSpy.mock.calls
      .map((c: unknown[]) => String(c[0]))
      .find((w) => w.startsWith('Failed to delete cdkd state'))!;
    expect(
      warnLine.endsWith(
        'The stack IS CFn-managed; clean up its state record. ' +
          REGION_ALT_NOTE +
          '\n' +
          "Clean up with: cdkd state orphan '<stack>' --stack-region '<region>' --state-bucket bkt"
      )
    ).toBe(true);
  });

  it('fails CLOSED on a non-string region in the state-deletion warn, without throwing out of the cleanup loop (go-to-k/cdkd#3924 M4)', async () => {
    // A NUMERIC region (body content is unvalidated): the gate withholds it,
    // and nothing on the warn path may throw, or the leaf-first cleanup loop
    // would stop before its aggregate refusal.
    const region = 123 as unknown as string;
    const root = makeState({
      stackName: 'Root',
      region,
      resources: { MyBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'my-bucket-123' } },
    });
    const { backend: stateBackend } = buildStateBackend({ [`Root|${region}`]: root }, () => {
      throw new Error('denied');
    });
    const { manager: lockManager } = buildLockManager();
    const { client: cfnClient } = buildCfnClient();
    const thrown = await runPerStackImportLoop({
      lockRecovery: { stateBucket: 'bkt' },
      rootStackName: 'Root',
      rootRegion: region,
      rootStackInfoNestedTemplates: {},
      rootTemplateFormat: 'json',
      tree: { stackName: 'Root', region, state: root, nestedChildren: new Map() },
      rootTemplate: {
        Resources: {
          MyBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'my-bucket-123' } },
        },
      },
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: {
        cfnClient,
        stateBackend,
        lockManager,
        uploadOpts: { stateBucket: STATE_BUCKET },
        exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
        lockOwner: 'tester@host:1234',
        publishAssets: async () => 0,
        ssmClient: UNUSED_SSM,
      },
      options: {
        dryRun: false,
        yes: true,
        includeNonImportable: false,
        recreateImportUnsupported: true,
      },
    }).catch((e: unknown) => e);
    // The loop ran ON past this warn to its end: the aggregate refusal is
    // what it throws after every record, not a TypeError from the warn.
    expect(thrown).not.toBeInstanceOf(TypeError);
    expect((thrown as Error).message).toContain('1 cdkd state record(s) could not be deleted');

    const warnLine = warnSpy.mock.calls
      .map((c: unknown[]) => String(c[0]))
      .find((w) => w.startsWith('Failed to delete cdkd state'))!;
    expect(
      warnLine.endsWith(
        'The stack IS CFn-managed; clean up its state record. ' +
          NONSTRING_NOTE +
          '\n' +
          "Clean up with: cdkd state orphan '<stack>' --stack-region '<region>' --state-bucket bkt"
      )
    ).toBe(true);
  });

  it('fails CLOSED on a non-string STACK NAME in the state-deletion warn, without throwing out of the cleanup loop (go-to-k/cdkd#3924 M4)', async () => {
    // A NUMERIC stack name, reachable here only through a CFn-name override
    // (`cdkd2cfnStackName` would refuse it): the leading-`-` check must not
    // call `.startsWith` on it inside the warn's `catch`.
    const region = 'us-east-1';
    const stack = 123 as unknown as string;
    const root = makeState({
      stackName: stack,
      region,
      resources: { MyBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'my-bucket-123' } },
    });
    const { backend: stateBackend } = buildStateBackend({ [`${stack}|${region}`]: root }, () => {
      throw new Error('denied');
    });
    const { manager: lockManager } = buildLockManager();
    const { client: cfnClient } = buildCfnClient();
    const thrown = await runPerStackImportLoop({
      lockRecovery: { stateBucket: 'bkt' },
      rootStackName: stack,
      rootRegion: region,
      rootStackInfoNestedTemplates: {},
      rootTemplateFormat: 'json',
      tree: { stackName: stack, region, state: root, nestedChildren: new Map() },
      rootTemplate: {
        Resources: {
          MyBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'my-bucket-123' } },
        },
      },
      cfnStackNameOverrides: { root: 'RootCfn', childMap: new Map() },
      rootParameters: [],
      deps: {
        cfnClient,
        stateBackend,
        lockManager,
        uploadOpts: { stateBucket: STATE_BUCKET },
        exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
        lockOwner: 'tester@host:1234',
        publishAssets: async () => 0,
        ssmClient: UNUSED_SSM,
      },
      options: {
        dryRun: false,
        yes: true,
        includeNonImportable: false,
        recreateImportUnsupported: true,
      },
    }).catch((e: unknown) => e);
    // The loop ran ON past this warn to its end: the aggregate refusal is
    // what it throws after every record, not a TypeError from the warn.
    expect(thrown).not.toBeInstanceOf(TypeError);
    expect((thrown as Error).message).toContain('1 cdkd state record(s) could not be deleted');

    const warnLine = warnSpy.mock.calls
      .map((c: unknown[]) => String(c[0]))
      .find((w) => w.startsWith('Failed to delete cdkd state'))!;
    expect(
      warnLine.endsWith(
        'The stack IS CFn-managed; clean up its state record. ' +
          NONSTRING_STACK_NOTE +
          '\n' +
          "Clean up with: cdkd state orphan '<stack>' --stack-region '<region>' --state-bucket bkt"
      )
    ).toBe(true);
  });
});

describe('runPerStackImportLoop (issue #464 PR B2) — parent + leaf', () => {
  beforeEach(() => {
    infoSpy.mockReset();
    warnSpy.mockReset();
    errorSpy.mockReset();
    uploadCfnTemplateMock.mockClear();
    waitChangeSetCreate.mockReset();
    waitChangeSetCreate.mockResolvedValue(undefined);
    waitStackImport.mockReset();
    waitStackImport.mockResolvedValue(undefined);
    waitStackUpdate.mockReset();
    waitStackUpdate.mockResolvedValue(undefined);
  });

  // Write nested-stack child template files to a tmpdir so
  // `readNestedChildTemplateFile` runs unmocked. Yields the child path
  // each test can plumb into rootStackInfoNestedTemplates.
  let tmpRoot: string;
  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'cdkd-export-loop-test-'));
  });
  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  function writeFixture(relPath: string, content: Record<string, unknown>): string {
    const abs = join(tmpRoot, relPath);
    writeFileSync(abs, JSON.stringify(content), 'utf-8');
    return abs;
  }

  it('runs a CHILD stack\'s phase 2 for its Outputs alone, before its parent adopts it (go-to-k/cdkd#7436)', async () => {
    const childTemplate = {
      Resources: {
        ChildBucket: {
          Type: 'AWS::S3::Bucket',
          DeletionPolicy: 'Retain',
          Properties: { BucketName: 'child-bucket-456' },
        },
      },
      Outputs: { BucketName: { Value: { Ref: 'ChildBucket' } } },
    };
    const childPath = writeFixture('Child.nested.template.json', childTemplate);

    const root = makeState({
      stackName: 'Root',
      region: 'us-east-1',
      resources: {
        ParentBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'parent-bucket-789' },
        Child: { resourceType: 'AWS::CloudFormation::Stack', physicalId: 'arn:cdkd-local:...' },
      },
    });
    const child = makeState({
      stackName: 'Root~Child',
      region: 'us-east-1',
      resources: {
        ChildBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'child-bucket-456' },
      },
      parentStack: 'Root',
      parentLogicalId: 'Child',
    });
    const { backend: stateBackend, deleted, events } = buildStateBackend({
      'Root|us-east-1': root,
      'Root~Child|us-east-1': child,
    });
    const { manager: lockManager, acquired, released } = buildLockManager();
    const { client: cfnClient, calls } = buildCfnClient();

    const rootTemplate = {
      Resources: {
        ParentBucket: {
          Type: 'AWS::S3::Bucket',
          DeletionPolicy: 'Retain',
          Properties: { BucketName: 'parent-bucket-789' },
        },
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: { TemplateURL: 'https://cdk-asset/.../Child.template.json' },
          Metadata: { 'aws:asset:path': 'Child.nested.template.json' },
        },
      },
    };
    const tree: CdkdStateStackTree = {
      stackName: 'Root',
      region: 'us-east-1',
      state: root,
      nestedChildren: new Map([
        [
          'Child',
          {
            stackName: 'Root~Child',
            region: 'us-east-1',
            state: child,
            nestedChildren: new Map(),
          },
        ],
      ]),
    };

    const result = await runPerStackImportLoop({
      lockRecovery: { stateBucket: 'bkt' },
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: { Child: childPath },
      rootTemplateFormat: 'json',
      tree,
      rootTemplate,
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: {
        cfnClient,
        stateBackend,
        lockManager,
        uploadOpts: { stateBucket: STATE_BUCKET },
        exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
        lockOwner: 'tester@host:1234',
        publishAssets: async () => 0,
        ssmClient: UNUSED_SSM,
      },
      options: {
        dryRun: false,
        yes: true,
        includeNonImportable: false,
        recreateImportUnsupported: true,
      },
    });

    expect(result.outcome).toBe('success');
    const createCalls = calls.filter((c) => c.name === 'CreateChangeSet');
    expect(
      createCalls.map((c) => `${String(c.input['StackName'])}:${String(c.input['ChangeSetType'])}`)
    ).toEqual(['Root-Child-ZIGS2TSDI3K3:IMPORT', 'Root-Child-ZIGS2TSDI3K3:UPDATE', 'Root:IMPORT', 'Root:IMPORT']);
    const bodyOf = (i: number) =>
      JSON.parse(String(createCalls[i]!.input['TemplateBody'])) as Record<string, unknown>;
    expect(bodyOf(0)).not.toHaveProperty('Outputs');
    expect(bodyOf(1)['Outputs']).toEqual(childTemplate.Outputs);
    // The parent reads the child's template only after the child's phase 2.
    const childUpdate = calls.findIndex(
      (c) => c.name === 'CreateChangeSet' && c.input['ChangeSetType'] === 'UPDATE'
    );
    expect(childUpdate).toBeGreaterThan(-1);
    expect(calls.findIndex((c) => c.name === 'GetTemplate')).toBeGreaterThan(childUpdate);
    const info = infoSpy.mock.calls.map((c) => String(c[0]));
    expect(info).toContain(
      "  ✓ Phase 2: stack 'Root-Child-ZIGS2TSDI3K3' updated to the full synthesized template, its Outputs included."
    );
    // The plan names it; the parent, whose template phase 1 submits whole, has none.
    expect(info).toContain(
      "  ['Root~Child'] → CFn stack 'Root-Child-ZIGS2TSDI3K3': 1 leaf import(s), a phase-2 UPDATE restoring its Outputs"
    );
    expect(info.filter((l) => l.includes('a phase-2 UPDATE restoring its Outputs'))).toHaveLength(1);
  });

  it('submits nothing when a nested state changed between the plan and its lock (#9008)', async () => {
    const childTemplate = {
      Resources: {
        ChildBucket: {
          Type: 'AWS::S3::Bucket',
          DeletionPolicy: 'Retain',
          Properties: { BucketName: 'child-bucket-456' },
        },
      },
    };
    const childPath = writeFixture('Child.nested.template.json', childTemplate);

    const root = makeState({
      stackName: 'Root',
      region: 'us-east-1',
      resources: {
        ParentBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'parent-bucket-789' },
        Child: { resourceType: 'AWS::CloudFormation::Stack', physicalId: 'arn:cdkd-local:...' },
      },
    });
    const child = makeState({
      stackName: 'Root~Child',
      region: 'us-east-1',
      resources: {
        ChildBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'child-bucket-456' },
      },
      parentStack: 'Root',
      parentLogicalId: 'Child',
    });
    const { backend: stateBackend, deleted } = buildStateBackend({
      'Root|us-east-1': root,
      'Root~Child|us-east-1': child,
    });
    const { manager: lockManager, released } = buildLockManager();
    const { client: cfnClient, calls } = buildCfnClient();

    const rootTemplate = {
      Resources: {
        ParentBucket: {
          Type: 'AWS::S3::Bucket',
          DeletionPolicy: 'Retain',
          Properties: { BucketName: 'parent-bucket-789' },
        },
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: { TemplateURL: 'https://cdk-asset/.../Child.template.json' },
          Metadata: { 'aws:asset:path': 'Child.nested.template.json' },
        },
      },
    };
    const tree: CdkdStateStackTree = {
      stackName: 'Root',
      region: 'us-east-1',
      state: root,
      nestedChildren: new Map([
        [
          'Child',
          {
            stackName: 'Root~Child',
            region: 'us-east-1',
            state: child,
            etag: 'etag-of-an-older-read',
            nestedChildren: new Map(),
          },
        ],
      ]),
    };

    await expect(runPerStackImportLoop({
      lockRecovery: { stateBucket: 'bkt' },
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: { Child: childPath },
      rootTemplateFormat: 'json',
      tree,
      rootTemplate,
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: {
        cfnClient,
        stateBackend,
        lockManager,
        uploadOpts: { stateBucket: STATE_BUCKET },
        exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
        lockOwner: 'tester@host:1234',
        publishAssets: async () => 0,
        ssmClient: UNUSED_SSM,
      },
      options: {
        dryRun: false,
        yes: true,
        includeNonImportable: false,
        recreateImportUnsupported: true,
      },
    })).rejects.toThrow(/Root~Child.*changed while cdkd export was starting/s);
    expect(calls.map((c) => c.name).filter((name) => !/^(Describe|List|Get)/.test(name))).toEqual([]);
    expect(deleted).toEqual([]);
    expect(released.map((r) => r.stackName)).toContain('Root~Child');
  });

  it('imports leaf first, then parent with child-ARN adoption', async () => {
    const childTemplate = {
      Resources: {
        ChildBucket: {
          Type: 'AWS::S3::Bucket',
          DeletionPolicy: 'Retain',
          Properties: { BucketName: 'child-bucket-456' },
        },
      },
    };
    const childPath = writeFixture('Child.nested.template.json', childTemplate);

    const root = makeState({
      stackName: 'Root',
      region: 'us-east-1',
      resources: {
        ParentBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'parent-bucket-789' },
        Child: { resourceType: 'AWS::CloudFormation::Stack', physicalId: 'arn:cdkd-local:...' },
      },
    });
    const child = makeState({
      stackName: 'Root~Child',
      region: 'us-east-1',
      resources: {
        ChildBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'child-bucket-456' },
      },
      parentStack: 'Root',
      parentLogicalId: 'Child',
    });
    const { backend: stateBackend, deleted, events } = buildStateBackend({
      'Root|us-east-1': root,
      'Root~Child|us-east-1': child,
    });
    const { manager: lockManager, acquired, released } = buildLockManager();
    const { client: cfnClient, calls } = buildCfnClient();

    const rootTemplate = {
      Resources: {
        ParentBucket: {
          Type: 'AWS::S3::Bucket',
          DeletionPolicy: 'Retain',
          Properties: { BucketName: 'parent-bucket-789' },
        },
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: { TemplateURL: 'https://cdk-asset/.../Child.template.json' },
          Metadata: { 'aws:asset:path': 'Child.nested.template.json' },
        },
      },
    };
    const tree: CdkdStateStackTree = {
      stackName: 'Root',
      region: 'us-east-1',
      state: root,
      nestedChildren: new Map([
        [
          'Child',
          {
            stackName: 'Root~Child',
            region: 'us-east-1',
            state: child,
            nestedChildren: new Map(),
          },
        ],
      ]),
    };

    const result = await runPerStackImportLoop({
      lockRecovery: { stateBucket: 'bkt' },
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: { Child: childPath },
      rootTemplateFormat: 'json',
      tree,
      rootTemplate,
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: {
        cfnClient,
        stateBackend,
        lockManager,
        uploadOpts: { stateBucket: STATE_BUCKET },
        exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
        lockOwner: 'tester@host:1234',
        publishAssets: async () => 0,
        ssmClient: UNUSED_SSM,
      },
      options: {
        dryRun: false,
        yes: true,
        includeNonImportable: false,
        recreateImportUnsupported: true,
      },
    });

    expect(result.outcome).toBe('success');
    expect(result.importedStacks).toHaveLength(2);
    // Leaf-first iteration: child first, then root parent.
    expect(result.importedStacks[0]!.cdkdStackName).toBe('Root~Child');
    expect(result.importedStacks[0]!.cfnStackName).toBe('Root-Child-ZIGS2TSDI3K3'); // cdkd2cfnStackName mapping
    expect(result.importedStacks[1]!.cdkdStackName).toBe('Root');
    expect(result.importedStacks[1]!.cfnStackName).toBe('Root');

    // Three IMPORT changesets total: leaf child (Phase 1A, single pass) +
    // parent (Phase 1A leaves-only CREATE-via-IMPORT then Phase 1B
    // UPDATE-via-IMPORT for nested-child adoption per AWS's "Nest an
    // existing stack" 2-step procedure).
    const createCalls = calls.filter((c) => c.name === 'CreateChangeSet');
    expect(createCalls).toHaveLength(3);
    expect(createCalls.map((c) => c.input['StackName'])).toEqual([
      'Root-Child-ZIGS2TSDI3K3', // leaf Phase 1A
      'Root', // parent Phase 1A (leaves only)
      'Root', // parent Phase 1B (nested-child adoption via UPDATE-via-IMPORT)
    ]);

    // Parent's Phase 1A submits ONLY the leaf resource (ParentBucket); the
    // nested-stack row is intentionally absent here so AWS doesn't try to
    // create-and-adopt the child in a single CREATE-via-IMPORT changeset
    // (which it rejects with "Stack <child-arn> is not in an importable
    // status, current stack status is IMPORT_COMPLETE").
    const parentPhase1A = createCalls[1]!;
    const parentPhase1AResources = parentPhase1A.input['ResourcesToImport'] as Array<
      Record<string, unknown>
    >;
    expect(parentPhase1AResources).toHaveLength(1);
    expect(parentPhase1AResources[0]!['ResourceType']).toBe('AWS::S3::Bucket');
    const parentPhase1ABody = String(parentPhase1A.input['TemplateBody']);
    expect(parentPhase1ABody).not.toContain('AWS::CloudFormation::Stack');

    // Parent's Phase 1B is the actual nested-child adoption: ResourcesToImport[]
    // has ONLY the nested-stack row (parent leaves are already imported and
    // owned by the parent stack from Phase 1A).
    const parentPhase1B = createCalls[2]!;
    const parentPhase1BResources = parentPhase1B.input['ResourcesToImport'] as Array<
      Record<string, unknown>
    >;
    expect(parentPhase1BResources).toHaveLength(1);
    const adoption = parentPhase1BResources[0]!;
    expect(adoption['ResourceType']).toBe('AWS::CloudFormation::Stack');
    expect(adoption['LogicalResourceId']).toBe('Child');
    // ResourceIdentifier.StackId must be the child's just-IMPORTed CFn ARN.
    const childArn = (adoption['ResourceIdentifier'] as { StackId: string }).StackId;
    expect(childArn).toContain('stack/Root-Child-ZIGS2TSDI3K3/');

    // Phase 1B's template must carry the nested-stack row with
    // DeletionPolicy: Retain + the rewritten TemplateURL pointing at the
    // uploaded child template.
    const parentPhase1BBody = String(parentPhase1B.input['TemplateBody']);
    expect(parentPhase1BBody).toContain('"DeletionPolicy": "Retain"');
    expect(parentPhase1BBody).toContain(
      'https://state-bucket.s3.amazonaws.com/cdkd-migrate-tmp/Root__nested__Child/template.json'
    );

    // uploadCfnTemplate was called once (for the child's adopted template).
    expect(uploadCfnTemplateMock).toHaveBeenCalledTimes(1);
    expect(uploadCfnTemplateMock.mock.calls[0]![0]).toMatchObject({
      bucket: STATE_BUCKET,
      stackName: 'Root__nested__Child',
    });
    // Its transient upload is cleaned up exactly once, by the loop's
    // `finally` (the cleanup is pushed inside the per-stack phases and drained
    // by `runPerStackImportLoop`, so the two must share one list).
    const successUpload = await uploadCfnTemplateMock.mock.results[0]!.value;
    expect(successUpload.cleanup).toHaveBeenCalledTimes(1);
    // GetTemplate was called for the child stack post-IMPORT.
    expect(calls.filter((c) => c.name === 'GetTemplate')).toHaveLength(1);

    // UpdateStack flip: exactly 1 call against the child after its
    // Phase 1A (flips status from IMPORT_COMPLETE to UPDATE_COMPLETE so
    // the parent's Phase 1B can adopt it — AWS rejects IMPORT_COMPLETE
    // as a non-importable status for nesting). Root never gets flipped.
    const updateStackCalls = calls.filter((c) => c.name === 'UpdateStack');
    expect(updateStackCalls).toHaveLength(1);
    expect(updateStackCalls[0]!.input['StackName']).toBe('Root-Child-ZIGS2TSDI3K3');
    expect(updateStackCalls[0]!.input['UsePreviousTemplate']).toBe(true);
    const flipTags = updateStackCalls[0]!.input['Tags'] as Array<{ Key: string }>;
    expect(flipTags[0]!.Key).toBe('cdkd:nested-export-flip');

    // Per-non-root-child lock acquisition: ONE for the leaf child.
    expect(acquired).toEqual([{ stackName: 'Root~Child', region: 'us-east-1' }]);
    expect(released).toEqual([{ stackName: 'Root~Child', region: 'us-east-1' }]);

    // State deletion: leaf-first → child, then root.
    expect(deleted).toEqual([
      { stackName: 'Root~Child', region: 'us-east-1' },
      { stackName: 'Root', region: 'us-east-1' },
    ]);
    // go-to-k/cdkd#4705: the top-level stack's registry marker goes once its
    // record is gone; a nested child has none.
    // m1: each removed record gets its tombstone, before the release.
    expect(events).toEqual([
      'delete:Root~Child',
      'tombstone:Root~Child',
      'delete:Root',
      'tombstone:Root',
      'release:Root',
    ]);
  });

  it('drops a re-added nested row\'s DependsOn on a phase-2 resource from Phase 1B only (go-to-k/cdkd#7434)', async () => {
    const childPath = writeFixture('Child.nested.template.json', {
      Resources: {
        ChildBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'child-bucket-456' } },
      },
    });
    const child2Path = writeFixture('Child2.nested.template.json', {
      Resources: {
        Child2Bucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'child2-bucket-1' } },
      },
    });
    const root = makeState({
      stackName: 'Root',
      region: 'us-east-1',
      resources: {
        ParentBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'parent-bucket-789' },
        Seed: { resourceType: 'Custom::Seed', physicalId: 'seed-1' },
        Child: { resourceType: 'AWS::CloudFormation::Stack', physicalId: 'arn:cdkd-local:...' },
        Child2: { resourceType: 'AWS::CloudFormation::Stack', physicalId: 'arn:cdkd-local:2' },
      },
    });
    const child2 = makeState({
      stackName: 'Root~Child2',
      region: 'us-east-1',
      resources: {
        Child2Bucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'child2-bucket-1' },
      },
      parentStack: 'Root',
      parentLogicalId: 'Child2',
    });
    const child = makeState({
      stackName: 'Root~Child',
      region: 'us-east-1',
      resources: {
        ChildBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'child-bucket-456' },
      },
      parentStack: 'Root',
      parentLogicalId: 'Child',
    });
    const { backend: stateBackend } = buildStateBackend({
      'Root|us-east-1': root,
      'Root~Child|us-east-1': child,
      'Root~Child2|us-east-1': child2,
    });
    const { manager: lockManager } = buildLockManager();
    const { client: cfnClient, calls } = buildCfnClient();
    const rootTemplate = {
      Resources: {
        ParentBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'parent-bucket-789' } },
        Seed: { Type: 'Custom::Seed', Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:1:function:f' } },
        // CDK lifts a child's dependency on a parent resource onto the row.
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: { TemplateURL: 'https://cdk-asset/.../Child.template.json' },
          Metadata: { 'aws:asset:path': 'Child.nested.template.json' },
          DependsOn: ['ParentBucket', 'Seed', 'Child2'],
        },
        Child2: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: { TemplateURL: 'https://cdk-asset/.../Child2.template.json' },
          Metadata: { 'aws:asset:path': 'Child2.nested.template.json' },
        },
      },
    };
    const tree: CdkdStateStackTree = {
      stackName: 'Root',
      region: 'us-east-1',
      state: root,
      nestedChildren: new Map([
        [
          'Child',
          { stackName: 'Root~Child', region: 'us-east-1', state: child, nestedChildren: new Map() },
        ],
        [
          'Child2',
          { stackName: 'Root~Child2', region: 'us-east-1', state: child2, nestedChildren: new Map() },
        ],
      ]),
    };
    const result = await runPerStackImportLoop({
      lockRecovery: { stateBucket: 'bkt' },
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: { Child: childPath, Child2: child2Path },
      rootTemplateFormat: 'json',
      tree,
      rootTemplate,
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: {
        cfnClient,
        stateBackend,
        lockManager,
        uploadOpts: { stateBucket: STATE_BUCKET },
        exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
        lockOwner: 'tester@host:1234',
        publishAssets: async () => 0,
        ssmClient: UNUSED_SSM,
      },
      options: { dryRun: false, yes: true, includeNonImportable: true, recreateImportUnsupported: true },
    });
    expect(result.outcome).toBe('success');
    const bodies = calls
      .filter((c) => c.name === 'CreateChangeSet' && c.input['StackName'] === 'Root')
      .map((c) => JSON.parse(String(c.input['TemplateBody'])) as { Resources: Record<string, { DependsOn?: unknown }> });
    // [parent 1A, parent 1B, parent phase 2]
    expect(bodies).toHaveLength(3);
    // A sibling nested row stays: Phase 1B adopts it too.
    expect(bodies[1]!.Resources['Child']!.DependsOn).toEqual(['ParentBucket', 'Child2']);
    expect(bodies[2]!.Resources['Child']!.DependsOn).toEqual(['ParentBucket', 'Seed', 'Child2']);
  });

  describe('a property reading a resource Phase 1A / 1B leaves out (go-to-k/cdkd#7445)', () => {
    function fixture(
      child2Parameters: Record<string, unknown>,
      parentTagsRecorded = true,
      dryRun = false
    ) {
      const childPath = writeFixture('Child.nested.template.json', {
        Resources: {
          ChildBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'child-bucket-456' } },
        },
      });
      const child2Path = writeFixture('Child2.nested.template.json', {
        Resources: {
          Child2Bucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'child2-bucket-1' } },
        },
      });
      const root = makeState({
        stackName: 'Root',
        region: 'us-east-1',
        resources: {
          ParentBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'parent-bucket-789' },
          Seed: { resourceType: 'Custom::CDKBucketDeployment', physicalId: 'seed-1' },
          Child: { resourceType: 'AWS::CloudFormation::Stack', physicalId: 'arn:cdkd-local:...' },
          Child2: { resourceType: 'AWS::CloudFormation::Stack', physicalId: 'arn:cdkd-local:2' },
        },
      });
      root.resources['ParentBucket']!.properties = {
        BucketName: 'parent-bucket-789',
        ...(parentTagsRecorded && {
          Tags: [
            { Key: 'seed', Value: 'seed-name' },
            { Key: 'child', Value: 'child-out' },
          ],
        }),
      };
      root.resources['Seed']!.attributes = { DestinationBucketArn: 'seed-name' };
      root.resources['Child']!.attributes = { 'Outputs.Out': 'child-out' };
      root.resources['Child2']!.properties = child2Parameters;
      const child = makeState({
        stackName: 'Root~Child',
        region: 'us-east-1',
        resources: { ChildBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'child-bucket-456' } },
        parentStack: 'Root',
        parentLogicalId: 'Child',
      });
      const child2 = makeState({
        stackName: 'Root~Child2',
        region: 'us-east-1',
        resources: { Child2Bucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'child2-bucket-1' } },
        parentStack: 'Root',
        parentLogicalId: 'Child2',
      });
      const { backend: stateBackend } = buildStateBackend({
        'Root|us-east-1': root,
        'Root~Child|us-east-1': child,
        'Root~Child2|us-east-1': child2,
      });
      const { manager: lockManager } = buildLockManager();
      const { client: cfnClient, calls } = buildCfnClient();
      const seedName = { 'Fn::GetAtt': ['Seed', 'DestinationBucketArn'] };
      const rootTemplate = {
        Resources: {
          ParentBucket: {
            Type: 'AWS::S3::Bucket',
            DeletionPolicy: 'Retain',
            Properties: {
              BucketName: 'parent-bucket-789',
              Tags: [
                { Key: 'seed', Value: seedName },
                { Key: 'child', Value: { 'Fn::GetAtt': ['Child', 'Outputs.Out'] } },
              ],
            },
          },
          Seed: { Type: 'Custom::CDKBucketDeployment', Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:1:function:f' } },
          Child: {
            Type: 'AWS::CloudFormation::Stack',
            Properties: { TemplateURL: 'https://cdk-asset/.../Child.template.json' },
            Metadata: { 'aws:asset:path': 'Child.nested.template.json' },
          },
          Child2: {
            Type: 'AWS::CloudFormation::Stack',
            Properties: {
              TemplateURL: 'https://cdk-asset/.../Child2.template.json',
              Parameters: { P: seedName },
            },
            Metadata: { 'aws:asset:path': 'Child2.nested.template.json' },
          },
        },
      };
      const tree: CdkdStateStackTree = {
        stackName: 'Root',
        region: 'us-east-1',
        state: root,
        nestedChildren: new Map([
          ['Child', { stackName: 'Root~Child', region: 'us-east-1', state: child, nestedChildren: new Map() }],
          ['Child2', { stackName: 'Root~Child2', region: 'us-east-1', state: child2, nestedChildren: new Map() }],
        ]),
      };
      const run = () =>
        runPerStackImportLoop({
          lockRecovery: { stateBucket: 'bkt' },
          rootStackName: 'Root',
          rootRegion: 'us-east-1',
          rootStackInfoNestedTemplates: { Child: childPath, Child2: child2Path },
          rootTemplateFormat: 'json',
          tree,
          rootTemplate,
          cfnStackNameOverrides: { childMap: new Map() },
          rootParameters: [],
          deps: {
            cfnClient,
            stateBackend,
            lockManager,
            uploadOpts: { stateBucket: STATE_BUCKET },
            exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
            lockOwner: 'tester@host:1234',
            publishAssets: async () => 0,
            ssmClient: UNUSED_SSM,
          },
          options: { dryRun, yes: true, includeNonImportable: true, recreateImportUnsupported: true },
        });
      return { run, calls, seedName };
    }

    it('writes the recorded values into Phase 1A and 1B, and phase 2 puts the intrinsics back', async () => {
      const { run, calls, seedName } = fixture({ Parameters: { P: 'seed-name' } });
      const result = await run();
      expect(result.outcome).toBe('success');
      type Body = { Resources: Record<string, { Properties?: Record<string, unknown> }> };
      const bodies = calls
        .filter((c) => c.name === 'CreateChangeSet' && c.input['StackName'] === 'Root')
        .map((c) => JSON.parse(String(c.input['TemplateBody'])) as Body);
      // [parent 1A, parent 1B, parent phase 2]
      expect(bodies).toHaveLength(3);
      const literalTags = [
        { Key: 'seed', Value: 'seed-name' },
        { Key: 'child', Value: 'child-out' },
      ];
      expect(bodies[0]!.Resources['ParentBucket']!.Properties!['Tags']).toEqual(literalTags);
      // 1B repeats 1A's copy: an IMPORT may not change a resource the stack holds.
      expect(bodies[1]!.Resources['ParentBucket']!.Properties!['Tags']).toEqual(literalTags);
      expect(bodies[1]!.Resources['Child2']!.Properties!['Parameters']).toEqual({ P: 'seed-name' });
      expect(bodies[2]!.Resources['ParentBucket']!.Properties!['Tags']).toEqual([
        { Key: 'seed', Value: seedName },
        { Key: 'child', Value: { 'Fn::GetAtt': ['Child', 'Outputs.Out'] } },
      ]);
      expect(bodies[2]!.Resources['Child2']!.Properties!['Parameters']).toEqual({ P: seedName });
    });

    it('lists the positions on --dry-run, never the values, and submits nothing', async () => {
      const { run, calls } = fixture({ Parameters: { P: 'seed-name' } }, true, true);
      await run();
      expect(calls.filter((c) => c.name === 'CreateChangeSet')).toEqual([]);
      const listed = infoSpy.mock.calls
        .map((c) => String(c[0]))
        .filter((l) => l.includes('writes the value cdkd state records'));
      expect(listed).toHaveLength(1);
      expect(listed[0]).toContain("Stack 'Root': Phase 1 writes the value cdkd state records in place of 3 reference(s)");
      expect(listed[0]).toContain('ParentBucket: Tags[0].Value (reads Seed.DestinationBucketArn)');
      expect(listed[0]).toContain('Child2: Parameters.P (reads Seed.DestinationBucketArn)');
      expect(listed[0]).not.toContain('seed-name');
    });

    it("refuses before any changeset when a parent leaf's reference has no recorded value", async () => {
      // The child stacks are IMPORTed before their parent's Phase 1A, so a
      // refusal left to the template build would leave the tree half-migrated.
      const { run, calls } = fixture({ Parameters: { P: 'seed-name' } }, false);
      await expect(run()).rejects.toThrow(
        /ParentBucket \(AWS::S3::Bucket\): Tags reads Seed\.DestinationBucketArn, Child\.Outputs\.Out/
      );
      expect(calls.filter((c) => c.name === 'CreateChangeSet')).toEqual([]);
    });

    it('refuses before any changeset when a row parameter has no recorded value', async () => {
      const { run, calls } = fixture({});
      await expect(run()).rejects.toThrow(
        /Child2 \(AWS::CloudFormation::Stack\): Parameters reads Seed\.DestinationBucketArn, which the phase-1 IMPORT template leaves out/
      );
      expect(calls.filter((c) => c.name === 'CreateChangeSet')).toEqual([]);
    });
  });

  it('honors per-child --cfn-child-stack-name override', async () => {
    const childTemplate = {
      Resources: {
        ChildBucket: {
          Type: 'AWS::S3::Bucket',
          DeletionPolicy: 'Retain',
          Properties: { BucketName: 'child-bucket-456' },
        },
      },
    };
    const childPath = writeFixture('Child.nested.template.json', childTemplate);

    const root = makeState({
      stackName: 'Root',
      region: 'us-east-1',
      resources: {
        ParentBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'parent-bucket-789' },
        Child: { resourceType: 'AWS::CloudFormation::Stack', physicalId: 'arn:cdkd-local:...' },
      },
    });
    const child = makeState({
      stackName: 'Root~Child',
      region: 'us-east-1',
      resources: {
        ChildBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'child-bucket-456' },
      },
      parentStack: 'Root',
      parentLogicalId: 'Child',
    });
    const { backend: stateBackend } = buildStateBackend({
      'Root|us-east-1': root,
      'Root~Child|us-east-1': child,
    });
    const { manager: lockManager } = buildLockManager();
    const { client: cfnClient, calls } = buildCfnClient();

    const rootTemplate = {
      Resources: {
        ParentBucket: {
          Type: 'AWS::S3::Bucket',
          DeletionPolicy: 'Retain',
          Properties: { BucketName: 'parent-bucket-789' },
        },
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: { TemplateURL: 'https://cdk-asset/.../Child.template.json' },
          Metadata: { 'aws:asset:path': 'Child.nested.template.json' },
        },
      },
    };
    const tree: CdkdStateStackTree = {
      stackName: 'Root',
      region: 'us-east-1',
      state: root,
      nestedChildren: new Map([
        [
          'Child',
          {
            stackName: 'Root~Child',
            region: 'us-east-1',
            state: child,
            nestedChildren: new Map(),
          },
        ],
      ]),
    };

    const result = await runPerStackImportLoop({
      lockRecovery: { stateBucket: 'bkt' },
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: { Child: childPath },
      rootTemplateFormat: 'json',
      tree,
      rootTemplate,
      cfnStackNameOverrides: {
        root: 'CustomRootName',
        childMap: new Map([['Root~Child', 'custom-child-name']]),
      },
      rootParameters: [],
      deps: {
        cfnClient,
        stateBackend,
        lockManager,
        uploadOpts: { stateBucket: STATE_BUCKET },
        exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
        lockOwner: 'tester@host:1234',
        publishAssets: async () => 0,
        ssmClient: UNUSED_SSM,
      },
      options: {
        dryRun: false,
        yes: true,
        includeNonImportable: false,
        recreateImportUnsupported: true,
      },
    });

    expect(result.importedStacks.map((s) => s.cfnStackName)).toEqual([
      'custom-child-name',
      'CustomRootName',
    ]);
    // 3 calls: leaf (Phase 1A) + parent (Phase 1A leaves-only) + parent
    // (Phase 1B nested adoption). The per-child override flips both names.
    const createCalls = calls.filter((c) => c.name === 'CreateChangeSet');
    expect(createCalls.map((c) => c.input['StackName'])).toEqual([
      'custom-child-name', // leaf Phase 1A
      'CustomRootName', // parent Phase 1A (leaves only)
      'CustomRootName', // parent Phase 1B (nested adoption)
    ]);
  });
});

// go-to-k/cdkd#6887: each exported CloudFormation stack gets its stack tags. An
// IMPORT change set refuses stack tags, so a non-root stack takes them with its
// flip (which REPLACES the tag set) and the root with a tag-only update after
// its last change set.
describe('runPerStackImportLoop — stack tags (go-to-k/cdkd#6887)', () => {
  let tmpRoot: string;
  beforeEach(() => {
    infoSpy.mockReset();
    warnSpy.mockReset();
    errorSpy.mockReset();
    waitChangeSetCreate.mockReset();
    waitChangeSetCreate.mockResolvedValue(undefined);
    waitStackImport.mockReset();
    waitStackImport.mockResolvedValue(undefined);
    waitStackUpdate.mockReset();
    waitStackUpdate.mockResolvedValue(undefined);
    tmpRoot = mkdtempSync(join(tmpdir(), 'cdkd-export-stack-tags-'));
  });
  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  async function run(
    rowTags: unknown,
    rootStackTags: Record<string, string> | undefined,
    refused?: (error: Error) => void,
    dryRun = false
  ): Promise<SendCall[]> {
    const childPath = join(tmpRoot, 'Child.nested.template.json');
    writeFileSync(
      childPath,
      JSON.stringify({
        Resources: {
          ChildBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'child-b' } },
        },
      }),
      'utf-8'
    );
    const root = makeState({
      stackName: 'Root',
      region: 'us-east-1',
      resources: {
        ParentBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'parent-b' },
        Child: { resourceType: 'AWS::CloudFormation::Stack', physicalId: 'arn:cdkd-local:...' },
      },
    });
    const child = makeState({
      stackName: 'Root~Child',
      region: 'us-east-1',
      resources: { ChildBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'child-b' } },
      parentStack: 'Root',
      parentLogicalId: 'Child',
    });
    const { backend: stateBackend } = buildStateBackend({
      'Root|us-east-1': root,
      'Root~Child|us-east-1': child,
    });
    const { manager: lockManager } = buildLockManager();
    const { client: cfnClient, calls } = buildCfnClient();
    let result: Awaited<ReturnType<typeof runPerStackImportLoop>>;
    try {
      result = await runPerStackImportLoop({
      lockRecovery: { stateBucket: 'bkt' },
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: { Child: childPath },
      rootTemplateFormat: 'json',
      tree: {
        stackName: 'Root',
        region: 'us-east-1',
        state: root,
        nestedChildren: new Map([
          [
            'Child',
            { stackName: 'Root~Child', region: 'us-east-1', state: child, nestedChildren: new Map() },
          ],
        ]),
      },
      rootTemplate: {
        Resources: {
          ParentBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'parent-b' } },
          Child: {
            Type: 'AWS::CloudFormation::Stack',
            Properties: {
              TemplateURL: 'https://cdk-asset/.../Child.template.json',
              ...(rowTags !== undefined && { Tags: rowTags }),
            },
            Metadata: { 'aws:asset:path': 'Child.nested.template.json' },
          },
        },
      },
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      rootStackTags,
      deps: {
        cfnClient,
        stateBackend,
        lockManager,
        uploadOpts: { stateBucket: STATE_BUCKET },
        exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
        lockOwner: 'tester@host:1234',
        publishAssets: async () => 0,
        ssmClient: UNUSED_SSM,
      },
      options: {
        dryRun,
        yes: true,
        includeNonImportable: false,
        recreateImportUnsupported: true,
      },
    });
    } catch (error) {
      if (!refused) throw error;
      refused(error as Error);
      return calls;
    }
    expect(result.outcome).toBe('success');
    return calls;
  }

  it("flips the child with its parent's tags and its row's own (the row winning), and tags the root after its adoption", async () => {
    const calls = await run(
      [
        { Key: 'own', Value: 'row' },
        { Key: 'rowOnly', Value: 'r' },
      ],
      { team: 'core', own: 'root' }
    );

    const updates = calls.filter((c) => c.name === 'UpdateStack');
    expect(updates.map((c) => c.input['StackName'])).toEqual(['Root-Child-ZIGS2TSDI3K3', 'Root']);
    const flipTags = updates[0]!.input['Tags'] as Array<{ Key: string; Value: string }>;
    expect(flipTags.slice(0, -1)).toEqual([
      { Key: 'team', Value: 'core' },
      { Key: 'own', Value: 'row' },
      { Key: 'rowOnly', Value: 'r' },
    ]);
    expect(flipTags.at(-1)!.Key).toBe('cdkd:nested-export-flip');
    expect(updates[1]!.input).toMatchObject({
      UsePreviousTemplate: true,
      Tags: [
        { Key: 'team', Value: 'core' },
        { Key: 'own', Value: 'root' },
      ],
    });
    // The root's tags go on AFTER its last change set (Phase 1B).
    const order = calls
      .filter((c) => c.name === 'UpdateStack' || c.name === 'CreateChangeSet')
      .map((c) => `${c.name}:${String(c.input['StackName'])}`);
    expect(order.at(-1)).toBe('UpdateStack:Root');
    // No IMPORT change set carries stack tags: CloudFormation refuses them.
    for (const create of calls.filter((c) => c.name === 'CreateChangeSet')) {
      expect(create.input['Tags']).toBeUndefined();
    }
  });

  it("flips a child whose row Tags are an intrinsic with its parent's tags alone, WARNED", async () => {
    const calls = await run({ 'Fn::If': ['C', [], []] }, { team: 'core' });

    const flip = calls.find(
      (c) => c.name === 'UpdateStack' && c.input['StackName'] === 'Root-Child-ZIGS2TSDI3K3'
    )!;
    const flipTags = flip.input['Tags'] as Array<{ Key: string; Value: string }>;
    expect(flipTags.slice(0, -1)).toEqual([{ Key: 'team', Value: 'core' }]);
    expect(warnSpy.mock.calls.flat().join('\n')).toContain(
      "The Tags of nested stack row Child in 'Root' are not literal"
    );
  });

  // go-to-k/cdkd#6902: CloudFormation refuses more than 50 stack tags
  // (`Tags must have length less than or equal to 50`, measured), and the flip
  // adds one to the child's, so a child at 50 is refused before any changeset.
  const nTags = (n: number): Record<string, string> =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, 'v']));
  it('exports a child with 49 stack tags: its flip sends 50', async () => {
    const calls = await run(undefined, nTags(49));
    const flip = calls.find(
      (c) => c.name === 'UpdateStack' && c.input['StackName'] === 'Root-Child-ZIGS2TSDI3K3'
    )!;
    expect((flip.input['Tags'] as unknown[]).length).toBe(50);
  });
  it.each([50, 51])('refuses a child with %i stack tags before any changeset, naming it', async (n) => {
    let refusal: Error | undefined;
    const calls = await run(undefined, nTags(n), (error) => {
      refusal = error;
    });
    expect(refusal?.message).toContain(
      `These nested stacks have no room for it: 'Root~Child' (${n} stack tags)`
    );
    expect(refusal?.message).toContain('Nothing was changed.');
    expect(calls.filter((c) => c.name === 'CreateChangeSet' || c.name === 'UpdateStack')).toEqual([]);
  });
  it('refuses on --dry-run too: a plan that cannot run is not reported as one that can', async () => {
    let refusal: Error | undefined;
    await run(
      undefined,
      nTags(50),
      (error) => {
        refusal = error;
      },
      true
    );
    expect(refusal?.message).toContain("'Root~Child' (50 stack tags)");
  });

  it('makes no root tag update for a stack without stack tags', async () => {
    const calls = await run(undefined, undefined);

    const updates = calls.filter((c) => c.name === 'UpdateStack');
    expect(updates.map((c) => c.input['StackName'])).toEqual(['Root-Child-ZIGS2TSDI3K3']);
    expect((updates[0]!.input['Tags'] as unknown[]).length).toBe(1);
  });
});

describe('runPerStackImportLoop (issue #464 PR B2) — gates and failure semantics', () => {
  beforeEach(() => {
    infoSpy.mockReset();
    warnSpy.mockReset();
    errorSpy.mockReset();
    uploadCfnTemplateMock.mockClear();
    waitChangeSetCreate.mockReset();
    waitChangeSetCreate.mockResolvedValue(undefined);
    waitStackImport.mockReset();
    waitStackImport.mockResolvedValue(undefined);
  });

  it('dry-run: prints plan, makes no AWS write, returns dry-run outcome', async () => {
    const root = makeState({
      stackName: 'Root',
      region: 'us-east-1',
      resources: { Bucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'b1' } },
    });
    const { backend: stateBackend, deleted } = buildStateBackend({
      'Root|us-east-1': root,
    });
    const { manager: lockManager, acquired } = buildLockManager();
    const { client: cfnClient, calls } = buildCfnClient();

    const result = await runPerStackImportLoop({
      lockRecovery: { stateBucket: 'bkt' },
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: {},
      rootTemplateFormat: 'json',
      tree: {
        stackName: 'Root',
        region: 'us-east-1',
        state: root,
        nestedChildren: new Map(),
      },
      rootTemplate: {
        Resources: {
          Bucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'b1' } },
        },
      },
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: {
        cfnClient,
        stateBackend,
        lockManager,
        uploadOpts: { stateBucket: STATE_BUCKET },
        exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
        lockOwner: 'tester@host:1234',
        publishAssets: async () => 0,
        ssmClient: UNUSED_SSM,
      },
      options: {
        dryRun: true,
        yes: true,
        includeNonImportable: false,
        recreateImportUnsupported: true,
      },
    });

    expect(result.outcome).toBe('dry-run');
    expect(result.importedStacks).toEqual([]);
    expect(calls.filter((c) => c.name === 'CreateChangeSet')).toHaveLength(0);
    expect(deleted).toEqual([]);
    expect(acquired).toEqual([]);
  });

  it('refuses when a stack in the tree has phase-2 Custom Resources without --include-non-importable', async () => {
    const root = makeState({
      stackName: 'Root',
      region: 'us-east-1',
      resources: {
        Bucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'b1' },
        CR: { resourceType: 'Custom::MyResource', physicalId: 'phy-cr' },
      },
    });
    const { backend: stateBackend } = buildStateBackend({ 'Root|us-east-1': root });
    const { manager: lockManager } = buildLockManager();
    const { client: cfnClient } = buildCfnClient();

    await expect(
      runPerStackImportLoop({
        lockRecovery: { stateBucket: 'bkt' },
        rootStackName: 'Root',
        rootRegion: 'us-east-1',
        rootStackInfoNestedTemplates: {},
        rootTemplateFormat: 'json',
        tree: {
          stackName: 'Root',
          region: 'us-east-1',
          state: root,
          nestedChildren: new Map(),
        },
        rootTemplate: {
          Resources: {
            Bucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'b1' } },
            CR: { Type: 'Custom::MyResource', Properties: {} },
          },
        },
        cfnStackNameOverrides: { childMap: new Map() },
        rootParameters: [],
        deps: {
          cfnClient,
          stateBackend,
          lockManager,
          uploadOpts: { stateBucket: STATE_BUCKET },
          exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
          lockOwner: 'tester@host:1234',
          publishAssets: async () => 0,
          ssmClient: UNUSED_SSM,
        },
        options: {
          dryRun: false,
          yes: true,
          includeNonImportable: false,
          recreateImportUnsupported: true,
        },
      })
    ).rejects.toThrow(/non-importable resource\(s\) \(Custom::\*\)/);
  });

  it('refuses when any stack in the tree has blocked resources (missing state)', async () => {
    const root = makeState({
      stackName: 'Root',
      region: 'us-east-1',
      // State has NO resources, so the template's Bucket has no state entry → blocked.
    });
    const { backend: stateBackend } = buildStateBackend({ 'Root|us-east-1': root });
    const { manager: lockManager } = buildLockManager();
    const { client: cfnClient } = buildCfnClient();

    await expect(
      runPerStackImportLoop({
        lockRecovery: { stateBucket: 'bkt' },
        rootStackName: 'Root',
        rootRegion: 'us-east-1',
        rootStackInfoNestedTemplates: {},
        rootTemplateFormat: 'json',
        tree: {
          stackName: 'Root',
          region: 'us-east-1',
          state: root,
          nestedChildren: new Map(),
        },
        rootTemplate: {
          Resources: {
            Bucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'b1' } },
          },
        },
        cfnStackNameOverrides: { childMap: new Map() },
        rootParameters: [],
        deps: {
          cfnClient,
          stateBackend,
          lockManager,
          uploadOpts: { stateBucket: STATE_BUCKET },
          exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
          lockOwner: 'tester@host:1234',
          publishAssets: async () => 0,
          ssmClient: UNUSED_SSM,
        },
        options: {
          dryRun: false,
          yes: true,
          includeNonImportable: false,
          recreateImportUnsupported: true,
        },
      })
    ).rejects.toThrow(/has 1 resource\(s\) that block migration/);
  });

  it('refuses when lock acquisition for a nested child fails', async () => {
    const childTemplate = {
      Resources: {
        ChildBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'b2' } },
      },
    };
    const tmp = mkdtempSync(join(tmpdir(), 'cdkd-export-loop-lock-test-'));
    try {
      const childPath = join(tmp, 'Child.template.json');
      writeFileSync(childPath, JSON.stringify(childTemplate), 'utf-8');

      const root = makeState({
        stackName: 'Root',
        region: 'us-east-1',
        resources: {
          Child: { resourceType: 'AWS::CloudFormation::Stack', physicalId: 'arn:cdkd-local:...' },
        },
      });
      const child = makeState({
        stackName: 'Root~Child',
        region: 'us-east-1',
        resources: { ChildBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'b2' } },
        parentStack: 'Root',
        parentLogicalId: 'Child',
      });
      const { backend: stateBackend, deleted } = buildStateBackend({
        'Root|us-east-1': root,
        'Root~Child|us-east-1': child,
      });
      const { manager: lockManager } = buildLockManager({
        acquireFn: async () => false, // Lock contention on the child.
      });
      const { client: cfnClient, calls } = buildCfnClient();

      const rootTemplate = {
        Resources: {
          Child: {
            Type: 'AWS::CloudFormation::Stack',
            Properties: { TemplateURL: 'https://cdk-asset/.../Child.template.json' },
            Metadata: { 'aws:asset:path': 'Child.template.json' },
          },
        },
      };
      const tree: CdkdStateStackTree = {
        stackName: 'Root',
        region: 'us-east-1',
        state: root,
        nestedChildren: new Map([
          [
            'Child',
            {
              stackName: 'Root~Child',
              region: 'us-east-1',
              state: child,
              nestedChildren: new Map(),
            },
          ],
        ]),
      };

      await expect(
        runPerStackImportLoop({
      lockRecovery: { stateBucket: 'bkt' },
          rootStackName: 'Root',
          rootRegion: 'us-east-1',
          rootStackInfoNestedTemplates: { Child: childPath },
          rootTemplateFormat: 'json',
          tree,
          rootTemplate,
          cfnStackNameOverrides: { childMap: new Map() },
          rootParameters: [],
          deps: {
            cfnClient,
            stateBackend,
            lockManager,
            uploadOpts: { stateBucket: STATE_BUCKET },
            exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
            lockOwner: 'tester@host:1234',
            publishAssets: async () => 0,
            ssmClient: UNUSED_SSM,
          },
          options: {
            dryRun: false,
            yes: true,
            includeNonImportable: false,
            recreateImportUnsupported: true,
          },
        })
      ).rejects.toThrow(/Could not acquire lock for nested-stack child Root~Child/);

      // No AWS write happened.
      expect(calls.filter((c) => c.name === 'CreateChangeSet')).toEqual([]);
      // No state deleted.
      expect(deleted).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('leaf IMPORT failure: error names imported (none) + remaining stacks; cdkd state preserved', async () => {
    const childTemplate = {
      Resources: {
        ChildBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'b3' } },
      },
    };
    const tmp = mkdtempSync(join(tmpdir(), 'cdkd-export-loop-failure-test-'));
    try {
      const childPath = join(tmp, 'Child.template.json');
      writeFileSync(childPath, JSON.stringify(childTemplate), 'utf-8');

      const root = makeState({
        stackName: 'Root',
        region: 'us-east-1',
        resources: {
          Child: { resourceType: 'AWS::CloudFormation::Stack', physicalId: 'arn:cdkd-local:...' },
        },
      });
      const child = makeState({
        stackName: 'Root~Child',
        region: 'us-east-1',
        resources: { ChildBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'b3' } },
        parentStack: 'Root',
        parentLogicalId: 'Child',
      });
      const { backend: stateBackend, deleted } = buildStateBackend({
        'Root|us-east-1': root,
        'Root~Child|us-east-1': child,
      });
      const { manager: lockManager } = buildLockManager();
      const { client: cfnClient } = buildCfnClient({
        // CreateChangeSet for the leaf throws.
        createChangeSet: async (input) => {
          if (input['StackName'] === 'Root-Child-ZIGS2TSDI3K3') {
            throw new Error('Simulated CFn IMPORT validation error');
          }
          return {};
        },
      });

      const rootTemplate = {
        Resources: {
          Child: {
            Type: 'AWS::CloudFormation::Stack',
            Properties: { TemplateURL: 'https://cdk-asset/.../Child.template.json' },
            Metadata: { 'aws:asset:path': 'Child.template.json' },
          },
        },
      };
      const tree: CdkdStateStackTree = {
        stackName: 'Root',
        region: 'us-east-1',
        state: root,
        nestedChildren: new Map([
          [
            'Child',
            {
              stackName: 'Root~Child',
              region: 'us-east-1',
              state: child,
              nestedChildren: new Map(),
            },
          ],
        ]),
      };

      await expect(
        runPerStackImportLoop({
      lockRecovery: { stateBucket: 'bkt' },
          rootStackName: 'Root',
          rootRegion: 'us-east-1',
          rootStackInfoNestedTemplates: { Child: childPath },
          rootTemplateFormat: 'json',
          tree,
          rootTemplate,
          cfnStackNameOverrides: { childMap: new Map() },
          rootParameters: [],
          deps: {
            cfnClient,
            stateBackend,
            lockManager,
            uploadOpts: { stateBucket: STATE_BUCKET },
            exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
            lockOwner: 'tester@host:1234',
            publishAssets: async () => 0,
            ssmClient: UNUSED_SSM,
          },
          options: {
            dryRun: false,
            yes: true,
            includeNonImportable: false,
            recreateImportUnsupported: true,
          },
        })
      ).rejects.toThrow(
        /Phase 1A IMPORT changeset failed for cdkd stack 'Root~Child' \(CFn name 'Root-Child-ZIGS2TSDI3K3'\)/
      );

      // NO state was deleted — error preserved cdkd state for retry.
      expect(deleted).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Phase 1B failure (after Phase 1A succeeded): error names imported standalone stacks; cdkd state preserved', async () => {
    const childTemplate = {
      Resources: {
        ChildBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'b4' } },
      },
    };
    const tmp = mkdtempSync(join(tmpdir(), 'cdkd-export-loop-1b-fail-test-'));
    try {
      const childPath = join(tmp, 'Child.template.json');
      writeFileSync(childPath, JSON.stringify(childTemplate), 'utf-8');

      const root = makeState({
        stackName: 'Root',
        region: 'us-east-1',
        resources: {
          ParentBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'parent-bucket' },
          Child: {
            resourceType: 'AWS::CloudFormation::Stack',
            physicalId: 'arn:cdkd-local:...',
          },
        },
      });
      const child = makeState({
        stackName: 'Root~Child',
        region: 'us-east-1',
        resources: { ChildBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'b4' } },
        parentStack: 'Root',
        parentLogicalId: 'Child',
      });
      const { backend: stateBackend, deleted } = buildStateBackend({
        'Root|us-east-1': root,
        'Root~Child|us-east-1': child,
      });
      const { manager: lockManager } = buildLockManager();
      // Phase 1A succeeds for both the leaf child AND the parent; Phase
      // 1B (the SECOND CreateChangeSet call against 'Root', after the
      // first 'Root' Phase 1A) is what fails. Distinguish 1A vs 1B by
      // a per-stack call count.
      const createChangeSetCallsByStack = new Map<string, number>();
      const { client: cfnClient, calls } = buildCfnClient({
        createChangeSet: async (input) => {
          const stackName = String(input['StackName']);
          const n = (createChangeSetCallsByStack.get(stackName) ?? 0) + 1;
          createChangeSetCallsByStack.set(stackName, n);
          if (stackName === 'Root' && n === 2) {
            throw new Error(
              'Simulated nested-adoption failure (e.g. template-match validation)'
            );
          }
          return {};
        },
      });

      const rootTemplate = {
        Resources: {
          ParentBucket: {
            Type: 'AWS::S3::Bucket',
            DeletionPolicy: 'Retain',
            Properties: { BucketName: 'parent-bucket' },
          },
          Child: {
            Type: 'AWS::CloudFormation::Stack',
            Properties: { TemplateURL: 'https://cdk-asset/.../Child.template.json' },
            Metadata: { 'aws:asset:path': 'Child.template.json' },
          },
        },
      };
      const tree: CdkdStateStackTree = {
        stackName: 'Root',
        region: 'us-east-1',
        state: root,
        nestedChildren: new Map([
          [
            'Child',
            {
              stackName: 'Root~Child',
              region: 'us-east-1',
              state: child,
              nestedChildren: new Map(),
            },
          ],
        ]),
      };

      await expect(
        runPerStackImportLoop({
      lockRecovery: { stateBucket: 'bkt' },
          rootStackName: 'Root',
          rootRegion: 'us-east-1',
          rootStackInfoNestedTemplates: { Child: childPath },
          rootTemplateFormat: 'json',
          tree,
          rootTemplate,
          cfnStackNameOverrides: { childMap: new Map() },
          rootParameters: [],
          deps: {
            cfnClient,
            stateBackend,
            lockManager,
            uploadOpts: { stateBucket: STATE_BUCKET },
            exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
            lockOwner: 'tester@host:1234',
            publishAssets: async () => 0,
            ssmClient: UNUSED_SSM,
          },
          options: {
            dryRun: false,
            yes: true,
            includeNonImportable: false,
            recreateImportUnsupported: true,
          },
        })
      ).rejects.toThrow(
        /Phase 1B \(nested-child adoption\) IMPORT changeset failed for parent 'Root'/
      );

      // Error message must enumerate stacks that DID succeed (both the
      // leaf child AND the parent's Phase 1A) so the user knows the
      // CFn-side state is partial.
      const matchingCalls = createChangeSetCallsByStack;
      expect(matchingCalls.get('Root-Child-ZIGS2TSDI3K3')).toBe(1);
      expect(matchingCalls.get('Root')).toBe(2);

      // The child template uploaded for the failed adoption is still cleaned
      // up, exactly once, on the failure path.
      expect(uploadCfnTemplateMock).toHaveBeenCalledTimes(1);
      const failedUpload = await uploadCfnTemplateMock.mock.results[0]!.value;
      expect(failedUpload.cleanup).toHaveBeenCalledTimes(1);

      // cdkd state preserved across the entire tree (neither leaf nor
      // root state deleted; user re-runs after fixing the adoption cause).
      expect(deleted).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('runPerStackImportLoop (issue #464 PR B2) — 3-level tree (post-Phase-1B non-root flip)', () => {
  beforeEach(() => {
    infoSpy.mockReset();
    warnSpy.mockReset();
    errorSpy.mockReset();
    uploadCfnTemplateMock.mockClear();
    waitChangeSetCreate.mockReset();
    waitChangeSetCreate.mockResolvedValue(undefined);
    waitStackImport.mockReset();
    waitStackImport.mockResolvedValue(undefined);
    waitStackUpdate.mockReset();
    waitStackUpdate.mockResolvedValue(undefined);
  });

  // A 3-level tree exercises the only otherwise-untested code path:
  // a non-root, non-leaf parent gets flipped to UPDATE_COMPLETE BOTH
  // after Phase 1A AND after Phase 1B (so its OWN parent's later
  // Phase 1B can adopt it). The 2-level happy path only covers
  // post-Phase-1A flips on the leaf; the post-Phase-1B flip branch
  // is unreachable until at least one non-root parent has children.
  it('grandchild + middle parent + root: 5 IMPORT changesets + 3 flips (post-1A + post-1B on middle, post-1A on grandchild)', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cdkd-export-loop-3level-test-'));
    try {
      // CDK synth shape: root template has nested-stack row 'Middle'
      // pointing at middle.nested.template.json; middle template has
      // nested-stack row 'Grandchild' pointing at grand.nested.template.json
      // (sibling of middle template).
      const grandTemplate = {
        Resources: {
          GrandBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'grand-bucket' } },
        },
      };
      const grandPath = join(tmp, 'Grandchild.nested.template.json');
      writeFileSync(grandPath, JSON.stringify(grandTemplate), 'utf-8');
      const middleTemplate = {
        Resources: {
          MiddleBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'middle-bucket' } },
          Grandchild: {
            Type: 'AWS::CloudFormation::Stack',
            Properties: { TemplateURL: 'https://cdk-asset/.../Grandchild.template.json' },
            Metadata: { 'aws:asset:path': 'Grandchild.nested.template.json' },
          },
        },
      };
      const middlePath = join(tmp, 'Middle.nested.template.json');
      writeFileSync(middlePath, JSON.stringify(middleTemplate), 'utf-8');
      const rootTemplate = {
        Resources: {
          RootBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'root-bucket' } },
          Middle: {
            Type: 'AWS::CloudFormation::Stack',
            Properties: { TemplateURL: 'https://cdk-asset/.../Middle.template.json' },
            Metadata: { 'aws:asset:path': 'Middle.nested.template.json' },
          },
        },
      };

      const root = makeState({
        stackName: 'Root',
        region: 'us-east-1',
        resources: {
          RootBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'root-bucket' },
          Middle: { resourceType: 'AWS::CloudFormation::Stack', physicalId: 'arn:cdkd-local:...' },
        },
      });
      const middle = makeState({
        stackName: 'Root~Middle',
        region: 'us-east-1',
        resources: {
          MiddleBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'middle-bucket' },
          Grandchild: {
            resourceType: 'AWS::CloudFormation::Stack',
            physicalId: 'arn:cdkd-local:...',
          },
        },
        parentStack: 'Root',
        parentLogicalId: 'Middle',
      });
      const grand = makeState({
        stackName: 'Root~Middle~Grandchild',
        region: 'us-east-1',
        resources: { GrandBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'grand-bucket' } },
        parentStack: 'Root~Middle',
        parentLogicalId: 'Grandchild',
      });
      const { backend: stateBackend, deleted } = buildStateBackend({
        'Root|us-east-1': root,
        'Root~Middle|us-east-1': middle,
        'Root~Middle~Grandchild|us-east-1': grand,
      });
      const { manager: lockManager, acquired, released } = buildLockManager();
      const { client: cfnClient, calls } = buildCfnClient();

      const tree: CdkdStateStackTree = {
        stackName: 'Root',
        region: 'us-east-1',
        state: root,
        nestedChildren: new Map([
          [
            'Middle',
            {
              stackName: 'Root~Middle',
              region: 'us-east-1',
              state: middle,
              nestedChildren: new Map([
                [
                  'Grandchild',
                  {
                    stackName: 'Root~Middle~Grandchild',
                    region: 'us-east-1',
                    state: grand,
                    nestedChildren: new Map(),
                  },
                ],
              ]),
            },
          ],
        ]),
      };

      const result = await runPerStackImportLoop({
      lockRecovery: { stateBucket: 'bkt' },
        rootStackName: 'Root',
        rootRegion: 'us-east-1',
        rootStackInfoNestedTemplates: { Middle: middlePath },
        rootTemplateFormat: 'json',
        tree,
        rootTemplate,
        cfnStackNameOverrides: { childMap: new Map() },
        rootParameters: [],
        deps: {
          cfnClient,
          stateBackend,
          lockManager,
          uploadOpts: { stateBucket: STATE_BUCKET },
          exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
          lockOwner: 'tester@host:1234',
          publishAssets: async () => 0,
          ssmClient: UNUSED_SSM,
        },
        options: {
          dryRun: false,
          yes: true,
          includeNonImportable: false,
          recreateImportUnsupported: true,
        },
      });

      expect(result.outcome).toBe('success');
      expect(result.importedStacks.map((s) => s.cfnStackName)).toEqual([
        'Root-Middle-YF031P3KGQA6-Grandchild-ADEG3E5DKT2M', // leaf-first iter 1 (Phase 1A only)
        'Root-Middle-YF031P3KGQA6', // iter 2 (Phase 1A + Phase 1B, with flips before AND after)
        'Root', // iter 3 (Phase 1A + Phase 1B, root flip suppressed)
      ]);

      // 5 IMPORT changesets total:
      //   - Grandchild Phase 1A (leaf)
      //   - Middle Phase 1A (leaves) + Phase 1B (nested adoption)
      //   - Root Phase 1A (leaves) + Phase 1B (nested adoption)
      const createCalls = calls.filter((c) => c.name === 'CreateChangeSet');
      expect(createCalls.map((c) => c.input['StackName'])).toEqual([
        'Root-Middle-YF031P3KGQA6-Grandchild-ADEG3E5DKT2M',
        'Root-Middle-YF031P3KGQA6',
        'Root-Middle-YF031P3KGQA6',
        'Root',
        'Root',
      ]);

      // 3 UpdateStack flips: grandchild (post-1A), middle (post-1A AND
      // post-1B — the critical post-1B non-root path that's unreachable
      // in 2-level trees). Root never flips (always suppressed).
      const updateStackCalls = calls.filter((c) => c.name === 'UpdateStack');
      expect(updateStackCalls.map((c) => c.input['StackName'])).toEqual([
        'Root-Middle-YF031P3KGQA6-Grandchild-ADEG3E5DKT2M', // post-Phase-1A flip
        'Root-Middle-YF031P3KGQA6', // post-Phase-1A flip
        'Root-Middle-YF031P3KGQA6', // post-Phase-1B flip (the previously-untested branch)
      ]);

      // Both non-root non-leaf parent (Middle) AND leaf grandchild get
      // child locks pre-acquired; root's lock is held by the outer
      // exportCommand scope (not by the orchestrator).
      expect(acquired.map((l) => l.stackName).sort()).toEqual([
        'Root~Middle',
        'Root~Middle~Grandchild',
      ]);
      expect(released).toHaveLength(2);

      // State deletion: leaf-first across the full tree.
      expect(deleted).toEqual([
        { stackName: 'Root~Middle~Grandchild', region: 'us-east-1' },
        { stackName: 'Root~Middle', region: 'us-east-1' },
        { stackName: 'Root', region: 'us-east-1' },
      ]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('go-to-k/cdkd#6887: BOTH of the middle stack\'s flips carry its tags, and the root\'s tag update re-supplies its Parameters', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cdkd-export-loop-3level-tags-'));
    try {
      // CDK synth shape: root template has nested-stack row 'Middle'
      // pointing at middle.nested.template.json; middle template has
      // nested-stack row 'Grandchild' pointing at grand.nested.template.json
      // (sibling of middle template).
      const grandTemplate = {
        Resources: {
          GrandBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'grand-bucket' } },
        },
      };
      const grandPath = join(tmp, 'Grandchild.nested.template.json');
      writeFileSync(grandPath, JSON.stringify(grandTemplate), 'utf-8');
      const middleTemplate = {
        Resources: {
          MiddleBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'middle-bucket' } },
          Grandchild: {
            Type: 'AWS::CloudFormation::Stack',
            Properties: { TemplateURL: 'https://cdk-asset/.../Grandchild.template.json' },
            Metadata: { 'aws:asset:path': 'Grandchild.nested.template.json' },
          },
        },
      };
      const middlePath = join(tmp, 'Middle.nested.template.json');
      writeFileSync(middlePath, JSON.stringify(middleTemplate), 'utf-8');
      const rootTemplate = {
        Resources: {
          RootBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'root-bucket' } },
          Middle: {
            Type: 'AWS::CloudFormation::Stack',
            Properties: {
              TemplateURL: 'https://cdk-asset/.../Middle.template.json',
              Tags: [{ Key: 'tier', Value: 'mid' }],
            },
            Metadata: { 'aws:asset:path': 'Middle.nested.template.json' },
          },
        },
      };

      const root = makeState({
        stackName: 'Root',
        region: 'us-east-1',
        resources: {
          RootBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'root-bucket' },
          Middle: { resourceType: 'AWS::CloudFormation::Stack', physicalId: 'arn:cdkd-local:...' },
        },
      });
      const middle = makeState({
        stackName: 'Root~Middle',
        region: 'us-east-1',
        resources: {
          MiddleBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'middle-bucket' },
          Grandchild: {
            resourceType: 'AWS::CloudFormation::Stack',
            physicalId: 'arn:cdkd-local:...',
          },
        },
        parentStack: 'Root',
        parentLogicalId: 'Middle',
      });
      const grand = makeState({
        stackName: 'Root~Middle~Grandchild',
        region: 'us-east-1',
        resources: { GrandBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'grand-bucket' } },
        parentStack: 'Root~Middle',
        parentLogicalId: 'Grandchild',
      });
      const { backend: stateBackend, deleted } = buildStateBackend({
        'Root|us-east-1': root,
        'Root~Middle|us-east-1': middle,
        'Root~Middle~Grandchild|us-east-1': grand,
      });
      const { manager: lockManager, acquired, released } = buildLockManager();
      const { client: cfnClient, calls } = buildCfnClient();

      const tree: CdkdStateStackTree = {
        stackName: 'Root',
        region: 'us-east-1',
        state: root,
        nestedChildren: new Map([
          [
            'Middle',
            {
              stackName: 'Root~Middle',
              region: 'us-east-1',
              state: middle,
              nestedChildren: new Map([
                [
                  'Grandchild',
                  {
                    stackName: 'Root~Middle~Grandchild',
                    region: 'us-east-1',
                    state: grand,
                    nestedChildren: new Map(),
                  },
                ],
              ]),
            },
          ],
        ]),
      };

      const result = await runPerStackImportLoop({
      lockRecovery: { stateBucket: 'bkt' },
        rootStackName: 'Root',
        rootRegion: 'us-east-1',
        rootStackInfoNestedTemplates: { Middle: middlePath },
        rootTemplateFormat: 'json',
        tree,
        rootTemplate,
        cfnStackNameOverrides: { childMap: new Map() },
        rootParameters: [{ ParameterKey: 'Stage', ParameterValue: 'prod' }],
        rootStackTags: { team: 'core' },
        deps: {
          cfnClient,
          stateBackend,
          lockManager,
          uploadOpts: { stateBucket: STATE_BUCKET },
          exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
          lockOwner: 'tester@host:1234',
          publishAssets: async () => 0,
          ssmClient: UNUSED_SSM,
        },
        options: {
          dryRun: false,
          yes: true,
          includeNonImportable: false,
          recreateImportUnsupported: true,
        },
      });

      expect(result.outcome).toBe('success');
      const updates = calls.filter((c) => c.name === 'UpdateStack');
      expect(updates.map((c) => c.input['StackName'])).toEqual([
        'Root-Middle-YF031P3KGQA6-Grandchild-ADEG3E5DKT2M',
        'Root-Middle-YF031P3KGQA6',
        'Root-Middle-YF031P3KGQA6',
        'Root',
      ]);
      const tagsOf = (i: number) =>
        (updates[i]!.input['Tags'] as Array<{ Key: string; Value: string }>).filter(
          (t) => t.Key !== 'cdkd:nested-export-flip'
        );
      // The grandchild inherits the middle stack's tags (its row declares none).
      expect(tagsOf(0)).toEqual([
        { Key: 'team', Value: 'core' },
        { Key: 'tier', Value: 'mid' },
      ]);
      // Each middle flip REPLACES its tag set, so the post-1B one carries it too.
      expect(tagsOf(1)).toEqual([
        { Key: 'team', Value: 'core' },
        { Key: 'tier', Value: 'mid' },
      ]);
      expect(tagsOf(2)).toEqual(tagsOf(1));
      expect(updates[3]!.input).toMatchObject({
        Tags: [{ Key: 'team', Value: 'core' }],
        Parameters: [{ ParameterKey: 'Stage', ParameterValue: 'prod' }],
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('runPerStackImportLoop (issue #464 PR B2) — Phase 2 UPDATE per stack', () => {
  beforeEach(() => {
    infoSpy.mockReset();
    warnSpy.mockReset();
    errorSpy.mockReset();
    uploadCfnTemplateMock.mockClear();
    waitChangeSetCreate.mockReset();
    waitChangeSetCreate.mockResolvedValue(undefined);
    waitStackImport.mockReset();
    waitStackImport.mockResolvedValue(undefined);
    waitStackUpdate.mockReset();
    waitStackUpdate.mockResolvedValue(undefined);
  });

  it('parent + leaf with --include-non-importable: per-stack Phase 2 UPDATE fires only for the stack with CR', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cdkd-export-loop-phase2-test-'));
    try {
      const childTemplate = {
        Resources: {
          ChildBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'child-bucket-cr' } },
        },
      };
      const childPath = join(tmp, 'Child.nested.template.json');
      writeFileSync(childPath, JSON.stringify(childTemplate), 'utf-8');

      // Parent has 1 leaf (S3) + 1 nested child + 1 Custom Resource.
      // The Custom Resource triggers per-stack Phase 2 UPDATE on the parent;
      // the leaf child has no CR so its Phase 2 is skipped.
      const root = makeState({
        stackName: 'Root',
        region: 'us-east-1',
        resources: {
          ParentBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'parent-bucket-cr' },
          Child: { resourceType: 'AWS::CloudFormation::Stack', physicalId: 'arn:cdkd-local:...' },
          MyCR: { resourceType: 'Custom::Provisioner', physicalId: 'phy-cr' },
        },
      });
      const child = makeState({
        stackName: 'Root~Child',
        region: 'us-east-1',
        resources: { ChildBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'child-bucket-cr' } },
        parentStack: 'Root',
        parentLogicalId: 'Child',
      });
      const { backend: stateBackend, deleted } = buildStateBackend({
        'Root|us-east-1': root,
        'Root~Child|us-east-1': child,
      });
      const { manager: lockManager } = buildLockManager();
      const { client: cfnClient, calls } = buildCfnClient();

      const rootTemplate = {
        Resources: {
          ParentBucket: {
            Type: 'AWS::S3::Bucket',
            DeletionPolicy: 'Retain',
            Properties: { BucketName: 'parent-bucket-cr' },
          },
          Child: {
            Type: 'AWS::CloudFormation::Stack',
            Properties: { TemplateURL: 'https://cdk-asset/.../Child.template.json' },
            Metadata: { 'aws:asset:path': 'Child.nested.template.json' },
          },
          MyCR: {
            Type: 'Custom::Provisioner',
            Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:cr' },
          },
        },
      };
      const tree: CdkdStateStackTree = {
        stackName: 'Root',
        region: 'us-east-1',
        state: root,
        nestedChildren: new Map([
          [
            'Child',
            {
              stackName: 'Root~Child',
              region: 'us-east-1',
              state: child,
              nestedChildren: new Map(),
            },
          ],
        ]),
      };

      const result = await runPerStackImportLoop({
      lockRecovery: { stateBucket: 'bkt' },
        rootStackName: 'Root',
        rootRegion: 'us-east-1',
        rootStackInfoNestedTemplates: { Child: childPath },
        rootTemplateFormat: 'json',
        tree,
        rootTemplate,
        cfnStackNameOverrides: { childMap: new Map() },
        rootParameters: [],
        deps: {
          cfnClient,
          stateBackend,
          lockManager,
          uploadOpts: { stateBucket: STATE_BUCKET },
          exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
          lockOwner: 'tester@host:1234',
          publishAssets: async () => 0,
          ssmClient: UNUSED_SSM,
        },
        options: {
          dryRun: false,
          yes: true,
          includeNonImportable: true, // opt into the 2-phase per-stack flow
          recreateImportUnsupported: true,
        },
      });

      expect(result.outcome).toBe('success');
      expect(result.importedStacks).toHaveLength(2);

      // Changeset accounting:
      //   - Child Phase 1A (1 leaf IMPORT)
      //   - Root Phase 1A (1 leaf IMPORT)
      //   - Root Phase 1B (1 nested adoption IMPORT)
      //   - Root Phase 2 UPDATE (1 CR CREATE) — NEW (the previously-untested path)
      // Child has no CR, so its Phase 2 UPDATE is correctly skipped.
      const createCalls = calls.filter((c) => c.name === 'CreateChangeSet');
      expect(createCalls).toHaveLength(4);
      expect(createCalls.map((c) => c.input['ChangeSetType'])).toEqual([
        'IMPORT', // child 1A
        'IMPORT', // parent 1A
        'IMPORT', // parent 1B (nested adoption)
        'UPDATE', // parent Phase 2 (CR CREATE)
      ]);
      // Phase 2 template must include the rewritten nested-stack row
      // (carried over from Phase 1B's rewritten row map) so CFn doesn't
      // try to remove the just-adopted child on the UPDATE.
      const phase2 = createCalls[3]!;
      const phase2Body = String(phase2.input['TemplateBody']);
      expect(phase2Body).toContain('"DeletionPolicy": "Retain"'); // Retain on nested row preserved
      expect(phase2Body).toContain('"Type": "Custom::Provisioner"');

      // State deletion only after every stack succeeds.
      expect(deleted).toEqual([
        { stackName: 'Root~Child', region: 'us-east-1' },
        { stackName: 'Root', region: 'us-east-1' },
      ]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('flipStackToUpdateComplete (issue #589 Minor 1) — tag-value uniqueness', () => {
  beforeEach(() => {
    waitStackUpdate.mockReset();
    waitStackUpdate.mockResolvedValue(undefined);
  });

  it('emits a distinct cdkd:nested-export-flip tag value on each call', async () => {
    const updateInputs: Record<string, unknown>[] = [];
    const cfnClient = {
      send: vi.fn(async (cmd: { _name: string; input: Record<string, unknown> }) => {
        if (cmd._name === 'UpdateStack') updateInputs.push(cmd.input);
        return {};
      }),
    } as unknown as AwsClients['cloudFormation'];

    // Two back-to-back flips on the same stack — the failure mode this guards
    // against is two flips landing within the same millisecond (e.g. an SDK
    // transient-error retry) emitting identical tag values, which AWS rejects
    // with "No updates are to be performed".
    await flipStackToUpdateComplete(cfnClient, 'My-Stack', []);
    await flipStackToUpdateComplete(cfnClient, 'My-Stack', []);

    expect(updateInputs).toHaveLength(2);
    const tag0 = (updateInputs[0]!['Tags'] as Array<{ Key: string; Value: string }>)[0]!;
    const tag1 = (updateInputs[1]!['Tags'] as Array<{ Key: string; Value: string }>)[0]!;
    expect(tag0.Key).toBe('cdkd:nested-export-flip');
    expect(tag1.Key).toBe('cdkd:nested-export-flip');
    // The UUID suffix guarantees uniqueness regardless of clock resolution.
    expect(tag0.Value).not.toBe(tag1.Value);
    // Shape: ISO-8601 timestamp + '-' + 8-hex UUID slice.
    expect(tag0.Value).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z-[0-9a-f]{8}$/);
    expect(tag1.Value).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z-[0-9a-f]{8}$/);
    // No Parameters passed → the UpdateStack omits the field entirely.
    expect(updateInputs[0]!['Parameters']).toBeUndefined();
  });

  it('re-supplies the stack Parameters on the no-op UpdateStack (#464 — no-Default param fix)', async () => {
    // Regression for the real-AWS bug the export-nested-stack integ surfaced:
    // once a child stack declares a no-`Default` Parameter (fed by a
    // parent-side Ref), a `UsePreviousTemplate: true` flip with NO Parameters
    // is rejected by CFn with `Parameters: [X] must have values`. The flip
    // must re-send the resolved Parameters as a no-op.
    const updateInputs: Record<string, unknown>[] = [];
    const cfnClient = {
      send: vi.fn(async (cmd: { _name: string; input: Record<string, unknown> }) => {
        if (cmd._name === 'UpdateStack') updateInputs.push(cmd.input);
        return {};
      }),
    } as unknown as AwsClients['cloudFormation'];

    await flipStackToUpdateComplete(cfnClient, 'My-Stack', [
      { ParameterKey: 'StageParam', ParameterValue: 'prod' },
    ]);

    expect(updateInputs).toHaveLength(1);
    expect(updateInputs[0]!['UsePreviousTemplate']).toBe(true);
    expect(updateInputs[0]!['Parameters']).toEqual([
      { ParameterKey: 'StageParam', ParameterValue: 'prod' },
    ]);
  });
});

describe('runPerStackImportLoop (issue #589) — review-residual coverage', () => {
  beforeEach(() => {
    infoSpy.mockReset();
    warnSpy.mockReset();
    errorSpy.mockReset();
    uploadCfnTemplateMock.mockClear();
    readlineQuestion.mockClear();
    waitChangeSetCreate.mockReset();
    waitChangeSetCreate.mockResolvedValue(undefined);
    waitStackImport.mockReset();
    waitStackImport.mockResolvedValue(undefined);
    waitStackUpdate.mockReset();
    waitStackUpdate.mockResolvedValue(undefined);
  });

  let tmpRoot: string;
  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'cdkd-export-loop-589-'));
  });
  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  // Minor 3 + Test gap 5: a parent whose nested-stack row passes an
  // intrinsic-valued Parameter (`{Ref: ...}`) to its child triggers BOTH the
  // per-iteration warn AND the post-loop aggregate summary warn.
  it('warns per-stack AND re-prints an aggregate summary for UNRESOLVABLE intrinsic Parameters', async () => {
    const childTemplate = {
      Resources: {
        ChildBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'child-589' } },
      },
    };
    const childPath = join(tmpRoot, 'Child.nested.template.json');
    writeFileSync(childPath, JSON.stringify(childTemplate), 'utf-8');

    const root = makeState({
      stackName: 'Root',
      region: 'us-east-1',
      resources: {
        ParentBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'parent-589' },
        Child: { resourceType: 'AWS::CloudFormation::Stack', physicalId: 'arn:cdkd-local:...' },
      },
    });
    const child = makeState({
      stackName: 'Root~Child',
      region: 'us-east-1',
      resources: { ChildBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'child-589' } },
      parentStack: 'Root',
      parentLogicalId: 'Child',
    });
    const { backend: stateBackend } = buildStateBackend({
      'Root|us-east-1': root,
      'Root~Child|us-east-1': child,
    });
    const { manager: lockManager } = buildLockManager();
    const { client: cfnClient } = buildCfnClient();

    const rootTemplate = {
      Resources: {
        ParentBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'parent-589' } },
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: {
            TemplateURL: 'https://cdk-asset/.../Child.template.json',
            // Mixed literal + intrinsic Parameters. RefValued points at a
            // parent Parameter that is NOT in rootParameters ([] below), so
            // the resolver cannot resolve it and it degrades to the
            // warn + aggregate-summary path (the intrinsic resolution added
            // in the #464 follow-up resolves Refs only when the target is
            // present; this exercises the unresolvable fallback).
            Parameters: { LiteralEnv: 'prod', RefValued: { Ref: 'SomeParentParam' } },
          },
          Metadata: { 'aws:asset:path': 'Child.nested.template.json' },
        },
      },
    };
    const tree: CdkdStateStackTree = {
      stackName: 'Root',
      region: 'us-east-1',
      state: root,
      nestedChildren: new Map([
        [
          'Child',
          { stackName: 'Root~Child', region: 'us-east-1', state: child, nestedChildren: new Map() },
        ],
      ]),
    };

    const result = await runPerStackImportLoop({
      lockRecovery: { stateBucket: 'bkt' },
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: { Child: childPath },
      rootTemplateFormat: 'json',
      tree,
      rootTemplate,
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: {
        cfnClient,
        stateBackend,
        lockManager,
        uploadOpts: { stateBucket: STATE_BUCKET },
        exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
        lockOwner: 'tester@host:1234',
        publishAssets: async () => 0,
        ssmClient: UNUSED_SSM,
      },
      options: {
        dryRun: false,
        yes: true,
        includeNonImportable: false,
        recreateImportUnsupported: true,
      },
    });

    expect(result.outcome).toBe('success');

    const warnText = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    // Per-stack warn names the unresolvable intrinsic param for the child.
    expect(warnText).toContain("Child 'Root~Child': could not resolve intrinsic-valued Parameter(s)");
    expect(warnText).toContain('RefValued');
    // Post-loop aggregate summary names the affected stack + its param.
    expect(warnText).toContain(
      '1 stack(s) had intrinsic-valued Parameter(s) that cdkd could not resolve at IMPORT'
    );
    expect(warnText).toContain("'Root~Child' ('RefValued')");
  });

  // The #464 follow-up: a parent-side {Ref: <rootParam>} child Parameter now
  // RESOLVES against the resolved root Parameters and reaches the child's
  // IMPORT changeset (instead of being skipped). End-to-end proof that the
  // root-first pre-pass is wired into runPerStackImportLoop.
  it('resolves a parent-side {Ref: rootParam} child Parameter into the child IMPORT changeset', async () => {
    const childTemplate = {
      Resources: {
        ChildBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'child-resolve' } },
      },
    };
    const childPath = join(tmpRoot, 'Child.nested.template.json');
    writeFileSync(childPath, JSON.stringify(childTemplate), 'utf-8');

    const root = makeState({
      stackName: 'Root',
      region: 'us-east-1',
      resources: {
        Child: { resourceType: 'AWS::CloudFormation::Stack', physicalId: 'arn:cdkd-local:...' },
      },
    });
    const child = makeState({
      stackName: 'Root~Child',
      region: 'us-east-1',
      resources: { ChildBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'child-resolve' } },
      parentStack: 'Root',
      parentLogicalId: 'Child',
    });
    const { backend: stateBackend } = buildStateBackend({
      'Root|us-east-1': root,
      'Root~Child|us-east-1': child,
    });
    const { manager: lockManager } = buildLockManager();
    const { client: cfnClient, calls } = buildCfnClient();

    const rootTemplate = {
      Resources: {
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: {
            TemplateURL: 'https://cdk-asset/.../Child.template.json',
            // The child Parameter `Stage` is fed by a parent-side Ref to the
            // root Parameter `StageParam` (no Default needed on the child).
            Parameters: { Stage: { Ref: 'StageParam' } },
          },
          Metadata: { 'aws:asset:path': 'Child.nested.template.json' },
        },
      },
    };
    const tree: CdkdStateStackTree = {
      stackName: 'Root',
      region: 'us-east-1',
      state: root,
      nestedChildren: new Map([
        [
          'Child',
          { stackName: 'Root~Child', region: 'us-east-1', state: child, nestedChildren: new Map() },
        ],
      ]),
    };

    const result = await runPerStackImportLoop({
      lockRecovery: { stateBucket: 'bkt' },
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: { Child: childPath },
      rootTemplateFormat: 'json',
      tree,
      rootTemplate,
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [{ ParameterKey: 'StageParam', ParameterValue: 'production' }],
      deps: {
        cfnClient,
        stateBackend,
        lockManager,
        uploadOpts: { stateBucket: STATE_BUCKET },
        exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
        lockOwner: 'tester@host:1234',
        publishAssets: async () => 0,
        ssmClient: UNUSED_SSM,
      },
      options: {
        dryRun: false,
        yes: true,
        includeNonImportable: false,
        recreateImportUnsupported: true,
      },
    });

    expect(result.outcome).toBe('success');

    // No "could not resolve" warning fired — the Ref resolved cleanly.
    const warnText = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warnText).not.toContain('could not resolve intrinsic-valued Parameter');

    // The child's Phase 1A IMPORT changeset carries the RESOLVED Parameter.
    const childCreate = calls.find(
      (c) => c.name === 'CreateChangeSet' && c.input['StackName'] === 'Root-Child-ZIGS2TSDI3K3'
    );
    expect(childCreate).toBeDefined();
    const childParams = childCreate!.input['Parameters'] as Array<{
      ParameterKey: string;
      ParameterValue: string;
    }>;
    expect(childParams).toEqual([{ ParameterKey: 'Stage', ParameterValue: 'production' }]);
  });

  // Test gap 1: cdkd-bug guard — DescribeStacks returns a stack with no
  // StackId immediately after a successful Phase 1A IMPORT. AWS would never
  // do this legitimately, but the guard must fire with the documented message.
  it('throws when post-IMPORT DescribeStacks returns no StackId', async () => {
    const root = makeState({
      stackName: 'Root',
      region: 'us-east-1',
      resources: { MyBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'b-no-id' } },
    });
    const { backend: stateBackend, deleted } = buildStateBackend({ 'Root|us-east-1': root });
    const { manager: lockManager } = buildLockManager();
    const { client: cfnClient } = buildCfnClient({
      describeStacksPostImport: async (stackName: string) => ({
        Stacks: [{ StackName: stackName, StackId: undefined }],
      }),
    });

    await expect(
      runPerStackImportLoop({
        lockRecovery: { stateBucket: 'bkt' },
        rootStackName: 'Root',
        rootRegion: 'us-east-1',
        rootStackInfoNestedTemplates: {},
        rootTemplateFormat: 'json',
        tree: { stackName: 'Root', region: 'us-east-1', state: root, nestedChildren: new Map() },
        rootTemplate: {
          Resources: { MyBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'b-no-id' } } },
        },
        cfnStackNameOverrides: { childMap: new Map() },
        rootParameters: [],
        deps: {
          cfnClient,
          stateBackend,
          lockManager,
          uploadOpts: { stateBucket: STATE_BUCKET },
          exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
          lockOwner: 'tester@host:1234',
          publishAssets: async () => 0,
          ssmClient: UNUSED_SSM,
        },
        options: {
          dryRun: false,
          yes: true,
          includeNonImportable: false,
          recreateImportUnsupported: true,
        },
      })
    ).rejects.toThrow(/Reading its CloudFormation stack failed for cdkd stack 'Root'[^\n]*DescribeStacks returned no StackId/);

    // The failure is post-IMPORT but pre-state-deletion — no state removed.
    expect(deleted).toEqual([]);
  });

  // Test gap 4: the interactive confirmation prompt cancellation path. All
  // other tests pass `yes: true`; this one passes `yes: false` and answers
  // 'n' to the mocked prompt, expecting a clean 'cancelled' outcome.
  it('cancels (no AWS write, no state deletion) when the user declines the prompt', async () => {
    readlineQuestion.mockResolvedValueOnce('n');
    const root = makeState({
      stackName: 'Root',
      region: 'us-east-1',
      resources: { MyBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'b-cancel' } },
    });
    const { backend: stateBackend, deleted } = buildStateBackend({ 'Root|us-east-1': root });
    const { manager: lockManager, acquired } = buildLockManager();
    const { client: cfnClient, calls } = buildCfnClient();

    const result = await runPerStackImportLoop({
      lockRecovery: { stateBucket: 'bkt' },
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: {},
      rootTemplateFormat: 'json',
      tree: { stackName: 'Root', region: 'us-east-1', state: root, nestedChildren: new Map() },
      rootTemplate: {
        Resources: { MyBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'b-cancel' } } },
      },
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: {
        cfnClient,
        stateBackend,
        lockManager,
        uploadOpts: { stateBucket: STATE_BUCKET },
        exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
        lockOwner: 'tester@host:1234',
        publishAssets: async () => 0,
        ssmClient: UNUSED_SSM,
      },
      options: {
        dryRun: false,
        yes: false,
        includeNonImportable: false,
        recreateImportUnsupported: true,
      },
    });

    expect(result.outcome).toBe('cancelled');
    expect(result.importedStacks).toEqual([]);
    // No changeset submitted, no state deleted, no child lock acquired.
    expect(calls.filter((c) => c.name === 'CreateChangeSet')).toEqual([]);
    expect(deleted).toEqual([]);
    expect(acquired).toEqual([]);
    expect(readlineQuestion).toHaveBeenCalledTimes(1);
  });

  /**
   * Issue [#2275](https://github.com/go-to-k/cdkd/issues/2275), the ROUTING
   * half. `tests/unit/cli/non-interactive-confirm-guards.test.ts` probes this
   * command's prompt HELPER directly (the `NON_INTERACTIVE_CONFIRM` code, the
   * refusal wording, the never-settling-question hang fence); what a
   * helper-level probe cannot see is whether the COMMAND's own call site
   * still reaches it, or has grown a second `readline.createInterface` of its
   * own. This case drives the real command path with no confirmation flag and
   * a non-TTY stdin, and asserts the refusal surfaces with nothing mutated.
   */
  it('REFUSES a non-interactive run, naming -y / --yes, before any AWS write', async () => {
    setStdinIsTty(undefined);
    const root = makeState({
      stackName: 'Root',
      region: 'us-east-1',
      resources: { MyBucket: { resourceType: 'AWS::S3::Bucket', physicalId: 'b-refuse' } },
    });
    const { backend: stateBackend, deleted } = buildStateBackend({ 'Root|us-east-1': root });
    const { manager: lockManager, acquired } = buildLockManager();
    const { client: cfnClient, calls } = buildCfnClient();

    // Called directly (no `withErrorHandling` in the way), so the raw error is
    // observable here as well as its message.
    const error = await runPerStackImportLoop({
      lockRecovery: { stateBucket: 'bkt' },
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: {},
      rootTemplateFormat: 'json',
      tree: { stackName: 'Root', region: 'us-east-1', state: root, nestedChildren: new Map() },
      rootTemplate: {
        Resources: { MyBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'b-refuse' } } },
      },
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: {
        cfnClient,
        stateBackend,
        lockManager,
        uploadOpts: { stateBucket: STATE_BUCKET },
        exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
        lockOwner: 'tester@host:1234',
        publishAssets: async () => 0,
        ssmClient: UNUSED_SSM,
      },
      options: {
        dryRun: false,
        yes: false,
        includeNonImportable: false,
        recreateImportUnsupported: true,
      },
    }).catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe('NON_INTERACTIVE_CONFIRM');
    expect((error as Error).message).toContain(
      'The cdkd export confirmation prompt cannot run'
    );
    expect((error as Error).message).toContain('-y / --yes');
    expect(readlineQuestion).not.toHaveBeenCalled();
    expect(calls.filter((c) => c.name === 'CreateChangeSet')).toEqual([]);
    expect(deleted).toEqual([]);
    expect(acquired).toEqual([]);
  });
});

/**
 * The `deps.ec2Client` hand-off (issue
 * [#1791](https://github.com/go-to-k/cdkd/issues/1791) review, T1).
 *
 * `runPerStackImportLoop` is the NESTED-tree export path, and it reaches
 * `buildImportPlan` through its own options object — so the live-read seam has
 * to be threaded explicitly. It was untested: deleting the spread that passes
 * it left the whole suite green, i.e. a nested export could silently lose the
 * backfill and every pre-#1761 ingress row in a child stack would go back to
 * aborting the run.
 *
 * Both polarities are pinned. The positive arm proves the client ARRIVES (the
 * plan carries the id only a live read could produce); the negative arm proves
 * the same row without it still takes the state-only refusal, so the positive
 * arm cannot pass for some reason other than the hand-off.
 */
describe('runPerStackImportLoop (issue #1791) — deps.ec2Client hand-off', () => {
  /** Measured live (us-east-1, 2026-08-14) as a standalone rule's CFn `PhysicalResourceId`. */
  const RULE_ID = 'sgr-02345615af6d2db0d';
  const GROUP_ID = 'sg-0abc0def0';

  const INGRESS_TEMPLATE = {
    Resources: { SshIn: { Type: 'AWS::EC2::SecurityGroupIngress', DeletionPolicy: 'Retain', Properties: {} } },
  };

  /** A root-only tree whose single ingress row carries NO recorded rule id. */
  function buildPreheal(): {
    tree: CdkdStateStackTree;
    stateBackend: S3StateBackend;
    cfnClient: AwsClients['cloudFormation'];
    calls: SendCall[];
    lockManager: LockManager;
  } {
    const root = makeState({
      stackName: 'Root',
      region: 'us-east-1',
      resources: {
        SshIn: {
          resourceType: 'AWS::EC2::SecurityGroupIngress',
          physicalId: `${GROUP_ID}|tcp|443|443`,
        },
      },
    });
    const { backend: stateBackend } = buildStateBackend({ 'Root|us-east-1': root });
    const { manager: lockManager } = buildLockManager();
    const { client: cfnClient, calls } = buildCfnClient();
    return {
      tree: { stackName: 'Root', region: 'us-east-1', state: root, nestedChildren: new Map() },
      stateBackend,
      cfnClient,
      calls,
      lockManager,
    };
  }

  /** Answers the backfill's `DescribeSecurityGroupRules` with one matching rule. */
  let ec2Calls: number;
  function ec2Client(): AwsClients['ec2'] {
    return {
      async send() {
        ec2Calls += 1;
        return {
          SecurityGroupRules: [
            { SecurityGroupRuleId: RULE_ID, IpProtocol: 'tcp', FromPort: 443, ToPort: 443 },
          ],
        };
      },
    } as unknown as AwsClients['ec2'];
  }

  beforeEach(() => {
    ec2Calls = 0;
    infoSpy.mockReset();
    warnSpy.mockReset();
    errorSpy.mockReset();
    uploadCfnTemplateMock.mockClear();
    waitChangeSetCreate.mockReset();
    waitChangeSetCreate.mockResolvedValue(undefined);
    waitStackImport.mockReset();
    waitStackImport.mockResolvedValue(undefined);
    waitStackUpdate.mockReset();
    waitStackUpdate.mockResolvedValue(undefined);
  });

  it('threads deps.ec2Client through, so a pre-#1761 ingress row heals', async () => {
    const { tree, stateBackend, cfnClient, calls, lockManager } = buildPreheal();

    const result = await runPerStackImportLoop({
      lockRecovery: { stateBucket: 'bkt' },
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: {},
      rootTemplateFormat: 'json',
      tree,
      rootTemplate: INGRESS_TEMPLATE,
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: {
        cfnClient,
        ec2Client: ec2Client(),
        stateBackend,
        lockManager,
        uploadOpts: { stateBucket: STATE_BUCKET },
        exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
        lockOwner: 'tester@host:1234',
        publishAssets: async () => 0,
        ssmClient: UNUSED_SSM,
      },
      options: {
        dryRun: false,
        yes: true,
        includeNonImportable: false,
        recreateImportUnsupported: true,
      },
    });

    expect(result.outcome).toBe('success');
    expect(ec2Calls).toBe(1);
    const createCalls = calls.filter((c) => c.name === 'CreateChangeSet');
    expect(createCalls).toHaveLength(1);
    // The id is in the submitted changeset, and it exists NOWHERE in cdkd
    // state — only the live read can have produced it.
    expect(createCalls[0]!.input['ResourcesToImport']).toEqual([
      {
        ResourceType: 'AWS::EC2::SecurityGroupIngress',
        LogicalResourceId: 'SshIn',
        ResourceIdentifier: { Id: RULE_ID },
      },
    ]);
  });

  it('without deps.ec2Client the same row BLOCKS the run — the state-only refusal', async () => {
    const { tree, stateBackend, cfnClient, calls, lockManager } = buildPreheal();

    await expect(
      runPerStackImportLoop({
        lockRecovery: { stateBucket: 'bkt' },
        rootStackName: 'Root',
        rootRegion: 'us-east-1',
        rootStackInfoNestedTemplates: {},
        rootTemplateFormat: 'json',
        tree,
        rootTemplate: INGRESS_TEMPLATE,
        cfnStackNameOverrides: { childMap: new Map() },
        rootParameters: [],
        deps: {
          cfnClient,
          stateBackend,
          lockManager,
          uploadOpts: { stateBucket: STATE_BUCKET },
          exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
          lockOwner: 'tester@host:1234',
          publishAssets: async () => 0,
          ssmClient: UNUSED_SSM,
        },
        options: {
          dryRun: false,
          yes: true,
          includeNonImportable: false,
          recreateImportUnsupported: true,
        },
      })
    ).rejects.toThrow(/SshIn.*attributes\.Id is missing or empty/s);

    expect(ec2Calls).toBe(0);
    expect(calls.filter((c) => c.name === 'CreateChangeSet')).toEqual([]);
  });
});

describe('buildCdkdStateStackTree refusals cannot forge a row (issue #3003)', () => {
  // Reached by `cdkd state show --show-nested`. Its untrusted input is a
  // resources KEY of the record body — an unchecked cast, and half of the
  // child stack name the walker derives. CloudFormation constrains a logical
  // id, but nothing enforces that on a record read back from S3, which is the
  // same argument that closed the rendered rows in issue #2772.
  const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
  const HOSTILE_ID = 'Child\n  PhysicalID: arn:forged';

  function stateWith(overrides: Partial<StackState>): StackState {
    return {
      version: 6,
      stackName: 'Parent',
      region: 'us-east-1',
      resources: {},
      outputs: {},
      lastModified: 0,
      ...overrides,
    } as StackState;
  }

  function nestedRow() {
    return {
      physicalId: 'arn:child',
      resourceType: 'AWS::CloudFormation::Stack',
      properties: {},
    };
  }

  it('keeps a forged row out of the ROOT-not-found refusal', async () => {
    // Two lines above the walker's own refusals, and left raw by the first cut
    // of issue #3003 -- the "guarded N of N+1 sites in one function" shape the
    // issue itself is about.
    const { backend } = buildStateBackend({});

    const caught = await buildCdkdStateStackTree(
      `Ghost\n  PhysicalID: arn:forged`,
      'us-east-1',
      backend
    ).catch((e: unknown) => e);
    const message = (caught as Error).message;

    expect(message).not.toMatch(CONTROL);
    expect(message.split('\n').some((l) => l.startsWith('  PhysicalID:'))).toBe(false);
    expect(message).toContain('No cdkd state found');
    // Described rather than quoted by hand since go-to-k/cdkd#3950: a name
    // that is not a plain identifier is not shown at all.
    expect(message).toContain(
      "No cdkd state found for stack (not shown: it is not a plain identifier) ('us-east-1')."
    );
  });

  it('keeps a forged row out of the missing-child refusal', async () => {
    const { backend } = buildStateBackend({
      'Parent|us-east-1': stateWith({ resources: { [HOSTILE_ID]: nestedRow() } }),
      // No child record, so the walker refuses.
    });

    const caught = await buildCdkdStateStackTree('Parent', 'us-east-1', backend).catch(
      (e: unknown) => e
    );
    const message = (caught as Error).message;

    // ONE newline is cdkd's own: the remedy's labelled command line
    // (go-to-k/cdkd#3436). Every other control character would be the value's.
    expect(message.split('\nDrop it with: ')).toHaveLength(2);
    expect(message.replace('\nDrop it with: ', ' Drop it with: ')).not.toMatch(CONTROL);
    expect(message.split('\n').some((l) => l.startsWith('  PhysicalID:'))).toBe(false);
    // Not vacuous: it is the missing-child refusal. Since go-to-k/cdkd#3950 a
    // child name that is not a plain identifier is described, in the head and
    // in the state-key path, rather than quoted by hand.
    expect(message).toContain('missing nested-child (not shown: it is not a plain identifier)');
    expect(message).toContain('no child state file exists at (not shown: it is not a plain identifier).');
  });

  it('keeps a forged row out of the region-mismatch refusal', async () => {
    const childName = `Parent~${HOSTILE_ID}`;
    const { backend } = buildStateBackend({
      'Parent|us-east-1': stateWith({ resources: { [HOSTILE_ID]: nestedRow() } }),
      [`${childName}|us-east-1`]: stateWith({
        stackName: childName,
        // The mismatch the walker refuses on, carried by the RECORD rather
        // than by the key — a second untrusted source on the same path.
        region: 'eu-west-1\n  PhysicalID: arn:forged',
      }),
    });

    const caught = await buildCdkdStateStackTree('Parent', 'us-east-1', backend).catch(
      (e: unknown) => e
    );
    const message = (caught as Error).message;

    expect(message).not.toMatch(CONTROL);
    expect(message.split('\n').some((l) => l.startsWith('  PhysicalID:'))).toBe(false);
    expect(message).toContain('region mismatch');
    // Not vacuous: the refusal still says the record's region is the problem.
    // Since go-to-k/cdkd#3950 a region that is not a plain identifier is
    // described there rather than quoted by hand, so it is not shown.
    expect(message).toContain('has state.region=(not shown: it is not a plain identifier) but');
  });
});
