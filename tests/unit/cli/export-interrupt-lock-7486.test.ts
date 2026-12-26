/**
 * An interrupt (Ctrl-C / SIGTERM) anywhere in `cdkd export`'s locked run
 * releases the stack lock(s) and says what is left to do (go-to-k/cdkd#7486):
 * the command-wide guard, armed before the acquire and disposed after the
 * release, on the single-stack path and on the nested one.
 *
 * - First signal: the export stops at its next step boundary. A change set
 *   being created is deleted unexecuted (with the empty REVIEW_IN_PROGRESS
 *   stack it created); an executed IMPORT is waited for.
 * - Second signal: exit 130 at once, with the stage's recovery and a
 *   `cdkd force-unlock` line per held lock, each released best-effort.
 * - Inside go-to-k/cdkd#7451's put-back window the guard stands aside.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../../../src/utils/logger.js', () => {
  const sink = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...sink, child: () => sink }) };
});

const waitChangeSetCreate = vi.hoisted(() => vi.fn());
const waitStackImport = vi.hoisted(() => vi.fn());
const waitStackUpdate = vi.hoisted(() => vi.fn());
const waitStackDelete = vi.hoisted(() => vi.fn());

const cfnCommands = vi.hoisted(() => {
  class FakeCommand {
    constructor(
      public readonly _name: string,
      public readonly input: Record<string, unknown>
    ) {}
  }
  const make = (name: string) =>
    class extends FakeCommand {
      constructor(input: Record<string, unknown>) {
        super(name, input);
      }
    };
  return {
    CreateChangeSetCommand: make('CreateChangeSet'),
    ExecuteChangeSetCommand: make('ExecuteChangeSet'),
    DescribeChangeSetCommand: make('DescribeChangeSet'),
    DescribeStacksCommand: make('DescribeStacks'),
    DescribeTypeCommand: make('DescribeType'),
    DescribeStackEventsCommand: make('DescribeStackEvents'),
    DeleteChangeSetCommand: make('DeleteChangeSet'),
    DeleteStackCommand: make('DeleteStack'),
    GetTemplateCommand: make('GetTemplate'),
    UpdateStackCommand: make('UpdateStack'),
  };
});

vi.mock('@aws-sdk/client-cloudformation', async () => {
  const real = await vi.importActual<Record<string, unknown>>('@aws-sdk/client-cloudformation');
  return {
    ...real,
    ...cfnCommands,
    waitUntilChangeSetCreateComplete: waitChangeSetCreate,
    waitUntilStackImportComplete: waitStackImport,
    waitUntilStackUpdateComplete: waitStackUpdate,
    waitUntilStackDeleteComplete: waitStackDelete,
  };
});

vi.mock('../../../src/cli/upload-cfn-template.js', async () => {
  const real = await vi.importActual<Record<string, unknown>>(
    '../../../src/cli/upload-cfn-template.js'
  );
  return {
    ...real,
    uploadCfnTemplate: vi.fn(async (opts: { stackName: string }) => ({
      url: `https://bucket.s3.amazonaws.com/cdkd-migrate-tmp/${opts.stackName}/template.json`,
      cleanup: vi.fn(async () => undefined),
    })),
  };
});

// The pre-delete and the put-back build their OWN IAM client.
const iamSend = vi.hoisted(() => vi.fn<(cmd: unknown) => Promise<unknown>>());
vi.mock('@aws-sdk/client-iam', () => {
  class Cmd {
    constructor(public input: Record<string, unknown>) {}
  }
  const named = (name: string) =>
    class extends Cmd {
      readonly cmdName = name;
    };
  return {
    IAMClient: class {
      send = iamSend;
    },
    GetRolePolicyCommand: named('GetRolePolicy'),
    PutRolePolicyCommand: named('PutRolePolicy'),
    DeleteRolePolicyCommand: named('DeleteRolePolicy'),
    GetUserPolicyCommand: named('GetUserPolicy'),
    PutUserPolicyCommand: named('PutUserPolicy'),
    DeleteUserPolicyCommand: named('DeleteUserPolicy'),
    GetGroupPolicyCommand: named('GetGroupPolicy'),
    PutGroupPolicyCommand: named('PutGroupPolicy'),
    DeleteGroupPolicyCommand: named('DeleteGroupPolicy'),
    NoSuchEntityException: class extends Error {
      override readonly name = 'NoSuchEntityException';
    },
  };
});

// ---- `exportCommand` itself, driven through `createExportCommand` ----
const mockSynthesize = vi.hoisted(() => vi.fn());
vi.mock('../../../src/synthesis/synthesizer.js', () => ({
  Synthesizer: vi.fn(() => ({ synthesize: mockSynthesize })),
  synthesisStatusMessage: (_app: unknown, msg: string) => msg,
}));
vi.mock('../../../src/cli/config-loader.js', () => ({
  loadCdkJson: vi.fn(() => null),
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
  resolveApp: vi.fn(() => undefined),
  resolveUseCdkBootstrapAssets: vi.fn(() => false),
}));

const cmdCfnSend = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get cloudFormation() {
      return { send: cmdCfnSend };
    },
    get ec2() {
      return { send: vi.fn() };
    },
    get ssm() {
      return { send: vi.fn() };
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(() => ({ sts: { send: vi.fn() } })),
}));

const backend = vi.hoisted(() => ({
  getState: vi.fn<(name: string) => Promise<unknown>>(),
  deleteState: vi.fn<() => Promise<void>>(),
}));
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    verifyBucketExists: vi.fn(async () => undefined),
    listStacks: vi.fn(async () => [{ stackName: 'Exported', region: 'us-east-1' }]),
    getState: backend.getState,
    loadRollbackJournal: vi.fn(async () => null),
    deleteState: backend.deleteState,
    saveState: vi.fn(async () => 'etag-1'),
    releaseRegistryMarker: vi.fn(async () => undefined),
    loadRetainedRecord: vi.fn(async () => null),
    saveRetainedResources: vi.fn(async () => undefined),
    ensureRetainedTombstone: vi.fn(async () => undefined),
  })),
}));

const locks = vi.hoisted(() => ({
  acquireLock: vi.fn<() => Promise<boolean>>(),
  acquireLockWithRetry: vi.fn<() => Promise<void>>(),
  releaseLock: vi.fn<(name: string, region: string) => Promise<void>>(),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: locks.acquireLock,
    acquireLockWithRetry: locks.acquireLockWithRetry,
    getLockInfo: vi.fn(async () => null),
    releaseLock: locks.releaseLock,
  })),
}));

// readline: the single-stack confirm prompt, answered by each case.
const readlineQuestion = vi.hoisted(() => vi.fn<(p: string) => Promise<string>>());
vi.mock('node:readline/promises', () => ({
  createInterface: vi.fn(() => ({ question: readlineQuestion, close: vi.fn() })),
}));

import { setStdinIsTty } from '../../stdin-tty.js';
import { createExportCommand, runPerStackImportLoop } from '../../../src/cli/commands/export.js';
import { runSingleStackPreDeleteAndPhase2 } from '../../../src/cli/commands/export/single-stack-phase2.js';
import {
  armExportInterruptGuard,
  untilPhase2Sent,
  type ExportInterruptGuard,
} from '../../../src/cli/commands/export/interrupt-guard.js';
import {
  ImportChangeSetInterruptedError,
  submitImportChangeSet,
} from '../../../src/cli/commands/export/changeset.js';
import { ExportInterruptedError } from '../../../src/cli/commands/export/interrupt-put-back.js';
import { getLogger } from '../../../src/utils/logger.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';
import type { StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';

type Sent = { _name: string; input: Record<string, unknown> };

/**
 * A CloudFormation client recording each command. DescribeStacks answers "does
 * not exist" for a name until its first CreateChangeSet, REVIEW_IN_PROGRESS
 * until that change set is executed, then `status()`.
 */
function cfn(status: () => string = () => 'IMPORT_COMPLETE') {
  const created = new Set<string>();
  const executed = new Set<string>();
  const send = vi.fn(async (cmd: Sent) => {
    const name = String(cmd.input['StackName']);
    if (cmd._name === 'CreateChangeSet') created.add(name);
    if (cmd._name === 'ExecuteChangeSet') executed.add(name);
    if (cmd._name === 'DescribeStacks') {
      if (!created.has(name)) throw new Error(`Stack with id ${name} does not exist`);
      return {
        Stacks: [
          {
            StackId: `arn:aws:cloudformation:us-east-1:1:stack/${name}/u`,
            StackName: name,
            Tags: [],
            StackStatus: executed.has(name) ? status() : 'REVIEW_IN_PROGRESS',
          },
        ],
      };
    }
    if (cmd._name === 'DescribeType') {
      return { Schema: '{"primaryIdentifier": ["/properties/BucketName"]}' };
    }
    if (cmd._name === 'GetTemplate') return { TemplateBody: JSON.stringify({ Resources: {} }) };
    if (cmd._name === 'DescribeStackEvents') return { StackEvents: [] };
    return {};
  });
  return { send, names: () => send.mock.calls.map((c) => (c[0] as Sent)._name) };
}

/** Run `fn` when the client is sent `name` (once). */
function onCommand(client: ReturnType<typeof cfn>, name: string, fn: () => void): void {
  const base = client.send.getMockImplementation()!;
  let fired = false;
  client.send.mockImplementation((async (cmd: Sent) => {
    if (cmd._name === name && !fired) {
      fired = true;
      fn();
    }
    return base(cmd);
  }) as never);
}

const sigint = (): void => {
  process.emit('SIGINT', 'SIGINT');
};

let exitSpy: ReturnType<typeof vi.spyOn>;
let stderr: string;
let listenersBefore: { int: number; term: number };

beforeEach(() => {
  iamSend.mockReset();
  waitChangeSetCreate.mockReset();
  waitChangeSetCreate.mockResolvedValue({ state: 'SUCCESS' });
  waitStackImport.mockReset();
  waitStackImport.mockResolvedValue({ state: 'SUCCESS' });
  waitStackUpdate.mockReset();
  waitStackUpdate.mockResolvedValue({ state: 'SUCCESS' });
  waitStackDelete.mockReset();
  waitStackDelete.mockResolvedValue({ state: 'SUCCESS' });
  locks.acquireLock.mockResolvedValue(true);
  locks.acquireLockWithRetry.mockResolvedValue(undefined);
  locks.releaseLock.mockResolvedValue(undefined);
  backend.deleteState.mockResolvedValue(undefined);
  stderr = '';
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
    stderr += String(chunk);
    return true;
  }) as never);
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  listenersBefore = {
    int: process.listenerCount('SIGINT'),
    term: process.listenerCount('SIGTERM'),
  };
});

afterEach(() => {
  // Every path removes its listeners.
  expect(process.listenerCount('SIGINT')).toBe(listenersBefore.int);
  expect(process.listenerCount('SIGTERM')).toBe(listenersBefore.term);
  vi.restoreAllMocks();
});

const rejection = <T>(p: Promise<T>): Promise<Error> =>
  p.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: unknown) => e as Error
  );

const logged = (level: 'info' | 'error'): string[] =>
  (getLogger()[level] as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) =>
    String(c[0])
  );

describe('armExportInterruptGuard (go-to-k/cdkd#7486)', () => {
  const arm = (forceQuit: () => string = () => 'STAGE-TEXT\n') =>
    armExportInterruptGuard({
      lockManager: { releaseLock: locks.releaseLock },
      recovery: {},
      stage: { forceQuit },
    });

  it('records the first signal; the second releases every held lock and exits 130', () => {
    const guard = arm();
    try {
      guard.lockHeld('Root', 'us-east-1');
      guard.lockHeld('Root~Child', 'us-east-1');
      guard.lockHeld('Gone', 'us-east-1');
      guard.lockReleased('Gone', 'us-east-1');
      sigint();
      expect(guard.interrupted()).toBe(true);
      expect(guard.signal.aborted).toBe(true);
      expect(exitSpy).not.toHaveBeenCalled();
      expect(stderr).toContain('cdkd export stops after the step in progress');
      expect(() => guard.stopIfInterrupted(() => 'STOPPED')).toThrow(ExportInterruptedError);
      sigint();
      expect(exitSpy).toHaveBeenCalledWith(130);
      expect(locks.releaseLock.mock.calls).toEqual([
        ['Root', 'us-east-1'],
        ['Root~Child', 'us-east-1'],
      ]);
      expect(stderr).toContain('its stack lock(s) may not be released');
      expect(stderr).toContain('STAGE-TEXT');
      expect(stderr).toContain('cdkd force-unlock Root --stack-region us-east-1');
      expect(stderr).toContain("cdkd force-unlock 'Root~Child' --stack-region us-east-1");
      expect(stderr).not.toContain('force-unlock Gone');
    } finally {
      guard.dispose();
    }
  });

  it('prints the stage in force at the second signal, and its own notice', () => {
    const guard = arm();
    try {
      guard.stage({ notice: 'NOTICE-B\n', forceQuit: () => 'STAGE-B\n' });
      sigint();
      expect(stderr).toBe('NOTICE-B\n');
      sigint();
      expect(stderr).toContain('STAGE-B');
      expect(stderr).not.toContain('STAGE-TEXT');
    } finally {
      guard.dispose();
    }
  });

  it('still prints a recovery line when the stage text cannot be built', () => {
    const guard = arm(() => {
      throw new Error('boom');
    });
    try {
      sigint();
      sigint();
      expect(exitSpy).toHaveBeenCalledWith(130);
      expect(stderr).toContain('cdkd could not build the recovery steps.');
    } finally {
      guard.dispose();
    }
  });

  it('counts SIGTERM as SIGINT', () => {
    const guard = arm();
    try {
      process.emit('SIGTERM', 'SIGTERM');
      expect(guard.interrupted()).toBe(true);
      process.emit('SIGTERM', 'SIGTERM');
      expect(exitSpy).toHaveBeenCalledWith(130);
    } finally {
      guard.dispose();
    }
  });

  it('untilPhase2Sent: aborts before the UPDATE is executed, never after', () => {
    const before = new AbortController();
    before.abort();
    expect(untilPhase2Sent(before.signal, { phase2Sent: false }).aborted).toBe(true);
    const progress = { phase2Sent: false };
    const live = new AbortController();
    const derived = untilPhase2Sent(live.signal, progress);
    progress.phase2Sent = true;
    live.abort();
    expect(derived.aborted).toBe(false);
  });

  it('an interrupt before the IMPORT change set exists creates none', async () => {
    const client = cfn();
    const err = await rejection(
      submitImportChangeSet(
        client as unknown as AwsClients['cloudFormation'],
        'S',
        { Resources: {} },
        [],
        [],
        'json',
        undefined,
        { interrupted: () => true }
      )
    );
    expect(err).toBeInstanceOf(ImportChangeSetInterruptedError);
    expect((err as ImportChangeSetInterruptedError).retire).toEqual({ outcome: 'not-created' });
    expect(client.names()).toEqual([]);
  });

  it('standing aside, records the signals silently; afterwards the next one force-quits', () => {
    const guard = arm();
    try {
      const end = guard.standAside();
      sigint();
      sigint();
      expect(guard.interrupted()).toBe(true);
      expect(stderr).toBe('');
      expect(exitSpy).not.toHaveBeenCalled();
      end();
      end();
      sigint();
      expect(exitSpy).toHaveBeenCalledWith(130);
    } finally {
      guard.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// The single-stack command
// ---------------------------------------------------------------------------

const STACK = 'Exported';
const REGION = 'us-east-1';

function stateRecord(): { state: Record<string, unknown>; etag: string } {
  return {
    state: {
      version: 9,
      stackName: STACK,
      region: REGION,
      resources: {
        MyBucket: {
          physicalId: 'my-bucket-phys',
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
  };
}

describe('single-stack cdkd export: an interrupt releases the lock and says what is left (go-to-k/cdkd#7486)', () => {
  let tmp: string;
  let client: ReturnType<typeof cfn>;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'cdkd-export-7486-'));
    backend.getState.mockResolvedValue(stateRecord());
    client = cfn();
    cmdCfnSend.mockImplementation(client.send);
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  /** Write the template; `outputs`: give it an Output, so phase 2 runs. */
  function writeTemplate(outputs: boolean): string {
    const templatePath = join(tmp, 'template.json');
    writeFileSync(
      templatePath,
      JSON.stringify({
        // Its own DeletionPolicy: phase 1 injects none, so no phase 2 is left.
        Resources: {
          MyBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Delete', Properties: {} },
        },
        ...(outputs && { Outputs: { Out: { Value: 'x' } } }),
      }),
      'utf-8'
    );
    return templatePath;
  }
  /** Run the command with `--yes`. */
  async function runExport(outputs = false): Promise<void> {
    const templatePath = writeTemplate(outputs);
    const cmd = createExportCommand();
    cmd.exitOverride();
    await cmd.parseAsync(
      [
        STACK,
        '--template',
        templatePath,
        '--state-bucket',
        'test-bucket',
        '--stack-region',
        REGION,
        '--skip-import-support-preflight',
        '--yes',
      ],
      { from: 'user' }
    );
  }
  /** As {@link runExport} without `--yes`: the confirm prompt is asked. */
  async function runExportPrompted(): Promise<void> {
    const templatePath = writeTemplate(false);
    const cmd = createExportCommand();
    cmd.exitOverride();
    await cmd.parseAsync(
      [
        STACK,
        '--template',
        templatePath,
        '--state-bucket',
        'test-bucket',
        '--stack-region',
        REGION,
        '--skip-import-support-preflight',
      ],
      { from: 'user' }
    );
  }
  const error = (): string => logged('error').join('\n');
  const changeSets = (type: string): number =>
    client.send.mock.calls.filter(
      (c) =>
        (c[0] as Sent)._name === 'CreateChangeSet' &&
        (c[0] as Sent).input['ChangeSetType'] === type
    ).length;

  it('during the lock acquire: stops before phase 1 and releases the lock', async () => {
    locks.acquireLock.mockImplementation(async () => {
      sigint();
      return true;
    });
    await runExport();
    expect(exitSpy).toHaveBeenCalledWith(130);
    expect(changeSets('IMPORT')).toBe(0);
    expect(locks.releaseLock).toHaveBeenCalledWith(STACK, REGION);
    expect(error()).toContain('Interrupted before phase 1 (IMPORT).');
    expect(error()).toContain(
      'No IMPORT change set was created; CloudFormation and cdkd state are unchanged.'
    );
    expect(error()).toContain(`Re-run with: cdkd export ${STACK}`);
    expect(backend.deleteState).not.toHaveBeenCalled();
  });

  describe('with the confirm prompt', () => {
    let tty: boolean | undefined;
    beforeEach(() => {
      tty = process.stdin.isTTY;
      setStdinIsTty(true);
    });
    afterEach(() => setStdinIsTty(tty));

    it('a signal during the acquire stops before the prompt is asked', async () => {
      locks.acquireLock.mockImplementation(async () => {
        sigint();
        return true;
      });
      readlineQuestion.mockResolvedValue('y');
      await runExportPrompted();
      expect(readlineQuestion).not.toHaveBeenCalled();
      expect(exitSpy).toHaveBeenCalledWith(130);
      expect(error()).toContain('Interrupted before phase 1 (IMPORT).');
    });

    it('a SIGTERM while the prompt waits stops before any CloudFormation change', async () => {
      readlineQuestion.mockImplementation(async () => {
        process.emit('SIGTERM', 'SIGTERM');
        return 'y';
      });
      await runExportPrompted();
      expect(readlineQuestion).toHaveBeenCalledTimes(1);
      expect(exitSpy).toHaveBeenCalledWith(130);
      expect(changeSets('IMPORT')).toBe(0);
      expect(error()).toContain('Interrupted before phase 1 (IMPORT).');
    });

    it('Ctrl-C at the prompt (readline takes it, no SIGINT) exits 130, nothing changed', async () => {
      const aborted = new Error('Aborted with Ctrl+C');
      aborted.name = 'AbortError';
      readlineQuestion.mockRejectedValue(aborted);
      await runExportPrompted();
      expect(exitSpy).toHaveBeenCalledWith(130);
      expect(changeSets('IMPORT')).toBe(0);
      expect(locks.releaseLock).toHaveBeenCalledWith(STACK, REGION);
      expect(error()).toContain('Interrupted at the confirmation prompt');
    });
  });

  it('a change set failing while it is created also deletes the empty stack it made', async () => {
    waitChangeSetCreate.mockRejectedValueOnce(new Error('Waiter has failed'));
    const base = client.send.getMockImplementation()!;
    client.send.mockImplementation((async (cmd: Sent) => {
      if (cmd._name === 'DescribeChangeSet') return { StatusReason: 'BAD-TEMPLATE' };
      return base(cmd);
    }) as never);
    await runExport();
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(error()).toContain('IMPORT changeset FAILED: BAD-TEMPLATE');
    const names = client.names();
    expect(names.slice(names.indexOf('DeleteChangeSet'))).toEqual([
      'DeleteChangeSet',
      'DescribeStacks',
      'DeleteStack',
    ]);
  });

  it('a second signal during the acquire exits without releasing a lock it may not own', async () => {
    locks.acquireLock.mockImplementation(async () => {
      sigint();
      sigint();
      return true;
    });
    await runExport();
    expect(exitSpy).toHaveBeenCalledWith(130);
    // The force-quit released nothing; only the run's own `finally` did.
    expect(stderr).toContain('Force-quit: the export stopped mid-step.\n');
    expect(stderr).not.toContain('cdkd force-unlock');
  });

  it('while the IMPORT change set is created: deletes it and its empty stack, never executes it', async () => {
    onCommand(client, 'CreateChangeSet', sigint);
    await runExport();
    expect(exitSpy).toHaveBeenCalledWith(130);
    const names = client.names();
    expect(names).not.toContain('ExecuteChangeSet');
    expect(names).toContain('DeleteChangeSet');
    expect(names.slice(names.indexOf('DeleteChangeSet'))).toEqual([
      'DeleteChangeSet',
      'DescribeStacks',
      'DeleteStack',
    ]);
    expect(locks.releaseLock).toHaveBeenCalledWith(STACK, REGION);
    expect(error()).toContain('Interrupted before the phase-1 IMPORT change set was executed');
    expect(error()).toContain('cdkd deleted the unexecuted change set');
    expect(backend.deleteState).not.toHaveBeenCalled();
  });

  it('says how to delete the REVIEW_IN_PROGRESS stack when its delete fails', async () => {
    onCommand(client, 'CreateChangeSet', sigint);
    const base = client.send.getMockImplementation()!;
    client.send.mockImplementation((async (cmd: Sent) => {
      if (cmd._name === 'DeleteStack') throw new Error('AccessDenied');
      return base(cmd);
    }) as never);
    await runExport();
    expect(error()).toContain(
      `cdkd deleted the unexecuted change set, but not the empty REVIEW_IN_PROGRESS stack '${STACK}' it created: AccessDenied`
    );
    expect(error()).toContain(`aws cloudformation delete-stack --stack-name ${STACK}`);
  });

  it('says the change set and its stack are left when the change set delete fails', async () => {
    onCommand(client, 'CreateChangeSet', sigint);
    const base = client.send.getMockImplementation()!;
    client.send.mockImplementation((async (cmd: Sent) => {
      if (cmd._name === 'DeleteChangeSet') throw new Error('Throttling');
      return base(cmd);
    }) as never);
    await runExport();
    expect(client.names()).not.toContain('DeleteStack');
    expect(error()).toContain('cdkd could not delete the unexecuted change set: Throttling');
    expect(error()).toContain(`its stack '${STACK}' stays in REVIEW_IN_PROGRESS`);
    expect(error()).toContain(`aws cloudformation delete-stack --stack-name ${STACK}`);
  });

  it('waits briefly for the empty stack to go, so a re-run is not refused on it', async () => {
    onCommand(client, 'CreateChangeSet', sigint);
    await runExport();
    expect(waitStackDelete).toHaveBeenCalledTimes(1);
    expect(waitStackDelete.mock.calls[0]?.[1]).toEqual({ StackName: STACK });
  });

  it('a signal during the release is still answered with the lock line', async () => {
    // Once: the force-quit's own release calls back in here.
    locks.releaseLock.mockImplementationOnce(async () => {
      sigint();
      sigint();
    });
    await runExport();
    expect(exitSpy).toHaveBeenCalledWith(130);
    expect(stderr).toContain(`cdkd force-unlock ${STACK} --stack-region ${REGION}`);
  });

  it('a force-quit while the change set is created names the REVIEW_IN_PROGRESS stack and the lock', async () => {
    onCommand(client, 'CreateChangeSet', () => {
      sigint();
      sigint();
    });
    await runExport();
    expect(exitSpy).toHaveBeenCalledWith(130);
    expect(stderr).toContain(`If CloudFormation stack '${STACK}' exists in REVIEW_IN_PROGRESS`);
    expect(stderr).toContain(`aws cloudformation delete-stack --stack-name ${STACK}`);
    expect(stderr).toContain(`cdkd force-unlock ${STACK} --stack-region ${REGION}`);
  });

  it('while the IMPORT runs: waits for it; with no phase 2 left, finishes the export', async () => {
    waitStackImport.mockImplementation(async () => {
      sigint();
      return { state: 'SUCCESS' };
    });
    await runExport();
    expect(client.names()).toContain('ExecuteChangeSet');
    expect(backend.deleteState).toHaveBeenCalledWith(STACK, REGION);
    expect(logged('info')).toContain(
      'Interrupted after phase 1 completed, with no phase 2: finishing the export.'
    );
    expect(exitSpy).not.toHaveBeenCalled();
    expect(locks.releaseLock).toHaveBeenCalledWith(STACK, REGION);
  });

  it('while the IMPORT runs, with a phase 2: stops before it, the record kept', async () => {
    waitStackImport.mockImplementation(async () => {
      sigint();
      return { state: 'SUCCESS' };
    });
    await runExport(true);
    expect(exitSpy).toHaveBeenCalledWith(130);
    expect(changeSets('UPDATE')).toBe(0);
    expect(backend.deleteState).not.toHaveBeenCalled();
    expect(locks.releaseLock).toHaveBeenCalledWith(STACK, REGION);
    expect(error()).toContain('Phase 1 (IMPORT) succeeded; interrupted before phase 2 (UPDATE) was executed.');
    expect(error()).toContain(`cdkd state orphan ${STACK} --stack-region ${REGION}`);
  });

  it('a force-quit while the IMPORT runs gives both outcomes and the lock line', async () => {
    waitStackImport.mockImplementation(async () => {
      sigint();
      sigint();
      return { state: 'SUCCESS' };
    });
    await runExport(true);
    expect(stderr).toContain(`The phase-1 IMPORT change set of '${STACK}' was executed`);
    expect(stderr).toContain('If the IMPORT completed (IMPORT_COMPLETE):');
    expect(stderr).toContain('Phase 2 was not started.');
    expect(stderr).toContain(`cdkd state orphan ${STACK} --stack-region ${REGION}`);
    expect(stderr).toContain('If it failed:');
    expect(stderr).toContain(`aws cloudformation list-stack-resources --stack-name ${STACK}`);
    expect(stderr).toContain(`cdkd force-unlock ${STACK} --stack-region ${REGION}`);
  });

  it('while the phase-2 change set is created: never executes it', async () => {
    waitChangeSetCreate.mockImplementation(
      async (_cfg: unknown, input: { ChangeSetName?: string }) => {
        if (String(input.ChangeSetName).startsWith('cdkd-phase2-')) sigint();
        return { state: 'SUCCESS' };
      }
    );
    await runExport(true);
    expect(exitSpy).toHaveBeenCalledWith(130);
    expect(client.names().filter((n) => n === 'ExecuteChangeSet')).toHaveLength(1);
    expect(error()).toContain('interrupted before phase 2 (UPDATE) was executed');
    expect(backend.deleteState).not.toHaveBeenCalled();
  });

  it('once phase 2 was executed: waits for it, then finishes the export', async () => {
    const seen: Array<AbortSignal | undefined> = [];
    waitStackUpdate.mockImplementation(async (cfg: { abortSignal?: AbortSignal }) => {
      sigint();
      seen.push(cfg.abortSignal);
      return { state: 'SUCCESS' };
    });
    await runExport(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.aborted).toBe(false);
    expect(logged('info')).toContain('Interrupted after phase 2 completed: finishing the export.');
    expect(backend.deleteState).toHaveBeenCalledWith(STACK, REGION);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('a force-quit during phase 2 prints the by-hand UPDATE', async () => {
    waitStackUpdate.mockImplementation(async () => {
      sigint();
      sigint();
      return { state: 'SUCCESS' };
    });
    await runExport(true);
    expect(stderr).toContain("Phase 2's UPDATE was submitted, and CloudFormation goes on with it.");
    expect(stderr).toContain('aws cloudformation create-change-set');
    expect(stderr).toContain(`cdkd force-unlock ${STACK} --stack-region ${REGION}`);
  });

  it('once only the record removal is left: says so, and finishes', async () => {
    backend.deleteState.mockImplementation(async () => {
      sigint();
    });
    await runExport();
    expect(stderr).toContain("the export's last change set is complete");
    expect(exitSpy).not.toHaveBeenCalled();
    expect(locks.releaseLock).toHaveBeenCalledWith(STACK, REGION);
  });

  it('a force-quit during the record removal prints the record clean-up', async () => {
    backend.deleteState.mockImplementation(async () => {
      sigint();
      sigint();
    });
    await runExport();
    expect(exitSpy).toHaveBeenCalledWith(130);
    expect(stderr).toContain('Every exported stack is CloudFormation-managed');
    expect(stderr).toContain(`cdkd state orphan ${STACK} --stack-region ${REGION}`);
  });

  it('a lock held elsewhere arms nothing past the refusal', async () => {
    locks.acquireLock.mockResolvedValue(false);
    await runExport();
    expect(error()).toContain('lock');
    expect(changeSets('IMPORT')).toBe(0);
  });

  describe('a nested tree: the command hands its guard to the per-stack loop', () => {
    /** Root adopting `Exported~Child`, from a `--template` beside the child's. */
    async function runNestedExport(): Promise<void> {
      writeFileSync(
        join(tmp, 'Child.template.json'),
        JSON.stringify({
          Resources: {
            ChildBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} },
          },
        }),
        'utf-8'
      );
      // Synthesized: a `--template` run indexes no nested template.
      mockSynthesize.mockResolvedValue({
        stacks: [
          {
            stackName: STACK,
            region: REGION,
            template: {
              Resources: {
                MyBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Delete', Properties: {} },
                Child: {
                  Type: 'AWS::CloudFormation::Stack',
                  Properties: { TemplateURL: 'https://x/Child.template.json' },
                  Metadata: { 'aws:asset:path': 'Child.template.json' },
                },
              },
            },
            nestedTemplates: { Child: join(tmp, 'Child.template.json') },
          },
        ],
      });
      const root = stateRecord();
      (root.state['resources'] as Record<string, unknown>)['Child'] = {
        physicalId: `arn:aws:cloudformation:${REGION}:123456789012:stack/${STACK}-Child/x`,
        resourceType: 'AWS::CloudFormation::Stack',
        properties: {},
        attributes: {},
        dependencies: [],
      };
      const child = {
        state: {
          version: 9,
          stackName: `${STACK}~Child`,
          region: REGION,
          parentStack: STACK,
          parentLogicalId: 'Child',
          parentRegion: REGION,
          resources: { ChildBucket: { ...bucketRecord('b2') } },
          outputs: {},
          lastModified: 1,
        },
        etag: 'c0',
      };
      backend.getState.mockImplementation(async (name: string) =>
        name === STACK ? root : child
      );
      const cmd = createExportCommand();
      cmd.exitOverride();
      await cmd.parseAsync(
        [
          STACK,
          '--app',
          'synthesized',
          '--state-bucket',
          'test-bucket',
          '--stack-region',
          REGION,
          '--skip-import-support-preflight',
          '--yes',
        ],
        { from: 'user' }
      );
    }

    it('reaches the IMPORT of the child when nothing interrupts (control)', async () => {
      await runNestedExport();
      expect(changeSets('IMPORT')).toBeGreaterThan(0);
    });

    it('during the child lock acquire: stops before any IMPORT, every lock released', async () => {
      locks.acquireLockWithRetry.mockImplementation(async () => {
        sigint();
      });
      await runNestedExport();
      expect(exitSpy).toHaveBeenCalledWith(130);
      expect(changeSets('IMPORT')).toBe(0);
      expect(locks.releaseLock).toHaveBeenCalledWith(`${STACK}~Child`, REGION);
      expect(locks.releaseLock).toHaveBeenCalledWith(STACK, REGION);
      expect(error()).toContain(`Interrupted before the IMPORT of cdkd stack '${STACK}~Child'`);
    });
  });
});

describe("single-stack phase 2, given the command's guard (go-to-k/cdkd#7486)", () => {
  it("inside go-to-k/cdkd#7451's put-back window, leaves the force-quit to the put-back watch", async () => {
    const guard = armExportInterruptGuard({
      lockManager: { releaseLock: locks.releaseLock },
      recovery: {},
      stage: { forceQuit: () => 'GUARD-STAGE\n' },
    });
    try {
      guard.lockHeld('MyStack', 'us-east-1');
      iamSend.mockImplementation(async (cmd) => {
        const c = cmd as { cmdName: string };
        if (c.cmdName === 'GetRolePolicy') return { PolicyDocument: encodeURIComponent('{}') };
        if (c.cmdName === 'DeleteRolePolicy') {
          sigint();
          sigint();
        }
        return {};
      });
      await runSingleStackPreDeleteAndPhase2({
        cfnClient: cfn() as unknown as AwsClients['cloudFormation'],
        cfnStackName: 'MyStack',
        recreate: [
          {
            logicalId: 'PolA',
            resourceType: 'AWS::IAM::Policy',
            physicalId: 'PolicyA',
            properties: { PolicyName: 'PolicyA', Roles: ['RoleA'] },
          },
        ] as never,
        phase2Creates: 0,
        runsPhase2: true,
        phase2Template: () => ({ Resources: {} }),
        cfnParameters: [],
        templateFormat: 'json',
        uploadOpts: { stateBucket: 'b' },
        orphan: { note: '', command: 'cdkd state orphan MyStack --stack-region us-east-1' },
        interruptGuard: guard,
        lock: {
          manager: { releaseLock: locks.releaseLock },
          stackName: 'MyStack',
          region: 'us-east-1',
          recovery: {},
        },
      }).catch(() => undefined);
      expect(exitSpy).toHaveBeenCalledTimes(1);
      expect(stderr).toContain('Force-quit: the 1 policy(ies)');
      expect(stderr).not.toContain('Force-quit: the export stopped mid-step');
    } finally {
      guard.dispose();
    }
  });

  it('interrupted during phase 1, deletes no policy and executes no UPDATE', async () => {
    const guard = armExportInterruptGuard({
      lockManager: { releaseLock: locks.releaseLock },
      recovery: {},
      stage: { forceQuit: () => '' },
    });
    try {
      sigint();
      iamSend.mockResolvedValue({ PolicyDocument: encodeURIComponent('{}') });
      const client = cfn();
      const err = await rejection(
        runSingleStackPreDeleteAndPhase2({
          cfnClient: client as unknown as AwsClients['cloudFormation'],
          cfnStackName: 'MyStack',
          recreate: [
            {
              logicalId: 'PolA',
              resourceType: 'AWS::IAM::Policy',
              physicalId: 'PolicyA',
              properties: { PolicyName: 'PolicyA', Roles: ['RoleA'] },
            },
          ] as never,
          phase2Creates: 0,
          runsPhase2: true,
          phase2Template: () => ({ Resources: {} }),
          cfnParameters: [],
          templateFormat: 'json',
          uploadOpts: { stateBucket: 'b' },
          orphan: { note: '', command: 'cdkd state orphan MyStack --stack-region us-east-1' },
          interruptGuard: guard,
          lock: {
            manager: { releaseLock: locks.releaseLock },
            stackName: 'MyStack',
            region: 'us-east-1',
            recovery: {},
          },
        })
      );
      expect(err).toBeInstanceOf(ExportInterruptedError);
      expect(err.message).toContain('interrupted before phase 2 (UPDATE) was executed');
      expect(iamSend).not.toHaveBeenCalled();
      expect(client.names()).toEqual([]);
    } finally {
      guard.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// The nested loop, given the command's guard
// ---------------------------------------------------------------------------

const bucketRecord = (name: string) => ({
  physicalId: name,
  resourceType: 'AWS::S3::Bucket',
  properties: { BucketName: name },
  attributes: {},
  dependencies: [],
});
const state = (stackName: string, resources: StackState['resources']): StackState =>
  ({
    version: 9,
    stackName,
    region: 'us-east-1',
    resources,
    outputs: {},
    lastModified: 1,
  }) as unknown as StackState;

/** Root adopting child `Root~Child`, both one bucket; `policy`: the root also holds an inline policy. */
function childTree(dir: string, policy = false, outputs = false, childOutputs = false) {
  const childPath = join(dir, 'Child.template.json');
  writeFileSync(
    childPath,
    JSON.stringify({
      Resources: { ChildBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} } },
      ...(childOutputs && { Outputs: { ChildOut: { Value: 'y' } } }),
    }),
    'utf-8'
  );
  const rootRecords: StackState['resources'] = {
    ParentBucket: bucketRecord('b1'),
    Child: {
      physicalId: 'arn:x',
      resourceType: 'AWS::CloudFormation::Stack',
      properties: {},
      attributes: {},
      dependencies: [],
    },
  };
  const rootRows: Record<string, unknown> = {
    ParentBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} },
    Child: {
      Type: 'AWS::CloudFormation::Stack',
      Properties: { TemplateURL: 'https://x/Child.template.json' },
      Metadata: { 'aws:asset:path': 'Child.template.json' },
    },
  };
  if (policy) {
    rootRecords['RootPolicy'] = {
      physicalId: 'RootPolicyName',
      resourceType: 'AWS::IAM::Policy',
      properties: { PolicyName: 'RootPolicyName', Roles: ['RoleR'], PolicyDocument: {} },
      attributes: {},
      dependencies: [],
    };
    rootRows['RootPolicy'] = {
      Type: 'AWS::IAM::Policy',
      Properties: { PolicyName: 'RootPolicyName', Roles: ['RoleR'], PolicyDocument: {} },
    };
  }
  const child = {
    ...state('Root~Child', { ChildBucket: bucketRecord('b2') }),
    parentStack: 'Root',
    parentLogicalId: 'Child',
    parentRegion: 'us-east-1',
  } as unknown as StackState;
  return {
    tree: {
      stackName: 'Root',
      region: 'us-east-1',
      state: state('Root', rootRecords),
      nestedChildren: new Map([
        ['Child', { stackName: 'Root~Child', region: 'us-east-1', state: child, nestedChildren: new Map() }],
      ]),
    },
    rootTemplate: {
      Resources: rootRows,
      ...(outputs && { Outputs: { Out: { Value: 'x' } } }),
    },
    nestedTemplates: { Child: childPath },
  };
}

describe('nested cdkd export: an interrupt releases every lock and says what is left (go-to-k/cdkd#7486)', () => {
  let dir: string;
  let guard: ExportInterruptGuard;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cdkd-export-7486-nested-'));
    // As the command arms it: before the root's acquire, holding the root's lock.
    guard = armExportInterruptGuard({
      lockManager: { releaseLock: locks.releaseLock },
      recovery: {},
      stage: { forceQuit: () => 'ROOT-STAGE\n' },
    });
    guard.lockHeld('Root', 'us-east-1');
  });
  afterEach(() => {
    guard.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  function loop(
    client: ReturnType<typeof cfn>,
    policy = false,
    outputs = false,
    childOutputs = false
  ) {
    const shape = childTree(dir, policy, outputs, childOutputs);
    return runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: shape.nestedTemplates,
      rootTemplateFormat: 'json',
      tree: shape.tree,
      rootTemplate: shape.rootTemplate,
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      interruptGuard: guard,
      deps: {
        cfnClient: client as unknown as AwsClients['cloudFormation'],
        stateBackend: {
          async getState() {
            return null;
          },
          deleteState: backend.deleteState,
        } as unknown as S3StateBackend,
        lockManager: locks as unknown as LockManager,
        uploadOpts: { stateBucket: 'b' },
        exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
        lockOwner: 'test',
        publishAssets: async () => 0,
        ssmClient: {
          send: () => Promise.reject(new Error('unexpected SSM read')),
        } as unknown as AwsClients['ssm'],
      },
      options: {
        dryRun: false,
        yes: true,
        includeNonImportable: false,
        recreateImportUnsupported: true,
        skipImportSupportPreflight: true,
      },
    });
  }
  const imports = (client: ReturnType<typeof cfn>): string[] =>
    client.send.mock.calls
      .filter((c) => (c[0] as Sent)._name === 'CreateChangeSet')
      .map((c) => String((c[0] as Sent).input['StackName']));

  it('during the child lock acquire: no IMPORT, and the child lock is released', async () => {
    locks.acquireLockWithRetry.mockImplementation(async () => {
      sigint();
    });
    const client = cfn();
    const err = await rejection(loop(client));
    expect(err).toBeInstanceOf(ExportInterruptedError);
    expect(imports(client)).toEqual([]);
    expect(locks.releaseLock).toHaveBeenCalledWith('Root~Child', 'us-east-1');
    expect(err.message).toContain("Interrupted before the IMPORT of cdkd stack 'Root~Child'");
    expect(err.message).toContain('No IMPORT change set was created');
    expect(err.message).toContain('Re-run with: cdkd export Root');
  });

  it("while the child's IMPORT runs: the child, with nothing left, completes; stops before the root", async () => {
    waitStackImport.mockImplementationOnce(async () => {
      sigint();
      return { state: 'SUCCESS' };
    });
    const client = cfn(() => 'UPDATE_COMPLETE');
    const err = await rejection(loop(client));
    expect(err).toBeInstanceOf(ExportInterruptedError);
    // The child's own IMPORT ran; the root's never started.
    expect(imports(client)).toEqual(['Root-Child-ZIGS2TSDI3K3']);
    expect(client.names()).toContain('ExecuteChangeSet');
    expect(err.message).toContain(
      "Interrupted after cdkd stack 'Root~Child' (CFn name 'Root-Child-ZIGS2TSDI3K3') completed"
    );
    expect(err.message).toContain('These stacks finished phase 2 but still have cdkd state');
    expect(err.message).toContain("cdkd state orphan 'Root~Child'");
    expect(locks.releaseLock).toHaveBeenCalledWith('Root~Child', 'us-east-1');
  });

  it("while the child's IMPORT runs, with a phase 2: stops before that phase 2", async () => {
    waitStackImport.mockImplementationOnce(async () => {
      sigint();
      return { state: 'SUCCESS' };
    });
    const client = cfn(() => 'UPDATE_COMPLETE');
    const err = await rejection(loop(client, false, false, true));
    expect(err).toBeInstanceOf(ExportInterruptedError);
    expect(imports(client)).toEqual(['Root-Child-ZIGS2TSDI3K3']);
    expect(err.message).toContain("Interrupted after the Phase 1A IMPORT of cdkd stack 'Root~Child'");
    expect(err.message).toContain("Once this stack's phase 2");
  });

  it("once the child's phase 2 was executed: waits for it, then stops before the root", async () => {
    waitStackUpdate.mockImplementation(async (cfg: { abortSignal?: AbortSignal }) => {
      if (cfg.abortSignal) sigint();
      return { state: 'SUCCESS' };
    });
    const client = cfn(() => 'UPDATE_COMPLETE');
    const err = await rejection(loop(client, false, false, true));
    expect(err).toBeInstanceOf(ExportInterruptedError);
    expect(imports(client)).toEqual(['Root-Child-ZIGS2TSDI3K3', 'Root-Child-ZIGS2TSDI3K3']);
    expect(err.message).toContain("Interrupted after phase 2 of cdkd stack 'Root~Child'");
  });

  it('a force-quit during a phase 2 with nothing to put back prints the by-hand UPDATE', async () => {
    waitStackUpdate.mockImplementation(async (cfg: { abortSignal?: AbortSignal }) => {
      if (cfg.abortSignal) {
        sigint();
        sigint();
      }
      return { state: 'SUCCESS' };
    });
    await loop(cfn(() => 'UPDATE_COMPLETE'), false, true).catch(() => undefined);
    expect(exitSpy).toHaveBeenCalledWith(130);
    expect(stderr).toContain("Phase 2's UPDATE was submitted, and CloudFormation goes on with it.");
    expect(stderr).toContain('cdkd state orphan Root --stack-region us-east-1');
  });

  it("a force-quit during the child's closing flip prints its resume steps, not both IMPORT outcomes", async () => {
    const client = cfn(() => 'UPDATE_COMPLETE');
    onCommand(client, 'UpdateStack', () => {
      sigint();
      sigint();
    });
    await loop(client).catch(() => undefined);
    expect(exitSpy).toHaveBeenCalledWith(130);
    expect(stderr).not.toContain('If the IMPORT completed');
    expect(stderr).toContain('closing no-op tag update');
  });

  it("a force-quit while the root's adoption change set is created says it changes nothing", async () => {
    const client = cfn(() => 'UPDATE_COMPLETE');
    let creates = 0;
    const base = client.send.getMockImplementation()!;
    client.send.mockImplementation((async (cmd: Sent) => {
      if (cmd._name === 'CreateChangeSet' && ++creates === 3) {
        sigint();
        sigint();
      }
      return base(cmd);
    }) as never);
    await loop(client).catch(() => undefined);
    expect(exitSpy).toHaveBeenCalledWith(130);
    expect(stderr).toContain('was not executed; an unexecuted change set changes nothing.');
    expect(stderr).not.toContain('REVIEW_IN_PROGRESS');
  });

  it("a failed stack read after deleting the root's adoption change set never offers its delete", async () => {
    const client = cfn(() => 'UPDATE_COMPLETE');
    let creates = 0;
    let deleted = false;
    const base = client.send.getMockImplementation()!;
    client.send.mockImplementation((async (cmd: Sent) => {
      if (cmd._name === 'CreateChangeSet' && ++creates === 3) sigint();
      if (cmd._name === 'DeleteChangeSet') deleted = true;
      if (cmd._name === 'DescribeStacks' && deleted) throw new Error('Throttling');
      return base(cmd);
    }) as never);
    const err = await rejection(loop(client));
    expect(err).toBeInstanceOf(ExportInterruptedError);
    expect(client.names()).not.toContain('DeleteStack');
    expect(err.message).toContain('cdkd deleted the unexecuted change set.');
    expect(err.message).not.toContain('delete-stack');
    expect(err.message).not.toContain('REVIEW_IN_PROGRESS');
  });

  it("while the root's adoption runs, with nothing after it: finishes the export", async () => {
    waitStackImport
      .mockResolvedValueOnce({ state: 'SUCCESS' })
      .mockResolvedValueOnce({ state: 'SUCCESS' })
      .mockImplementationOnce(async () => {
        sigint();
        return { state: 'SUCCESS' };
      });
    const result = await loop(cfn(() => 'UPDATE_COMPLETE'));
    expect(result.outcome).toBe('success');
    expect(logged('info')).toContain(
      'Interrupted after the last stack was imported: finishing the export.'
    );
    expect(backend.deleteState).toHaveBeenCalledWith('Root', 'us-east-1');
    expect(backend.deleteState).toHaveBeenCalledWith('Root~Child', 'us-east-1');
  });

  it("while the root's change set is created: deletes it, and names the child stack to clean up", async () => {
    const client = cfn(() => 'UPDATE_COMPLETE');
    let creates = 0;
    onCommand(client, 'UpdateStack', () => undefined);
    const base = client.send.getMockImplementation()!;
    client.send.mockImplementation((async (cmd: Sent) => {
      if (cmd._name === 'CreateChangeSet' && ++creates === 2) sigint();
      return base(cmd);
    }) as never);
    const err = await rejection(loop(client));
    expect(err).toBeInstanceOf(ExportInterruptedError);
    expect(client.names().filter((n) => n === 'ExecuteChangeSet')).toHaveLength(1);
    expect(err.message).toContain("Interrupted before the Phase 1A IMPORT change set of cdkd stack 'Root'");
    expect(err.message).toContain('cdkd deleted the unexecuted change set');
    expect(err.message).toContain('Re-running cdkd export is refused for the whole tree');
    expect(err.message).toContain("'Root~Child'");
  });

  it("while the root's Phase 1A IMPORT runs: stops before its nested-child adoption", async () => {
    waitStackImport.mockResolvedValueOnce({ state: 'SUCCESS' }).mockImplementationOnce(async () => {
      sigint();
      return { state: 'SUCCESS' };
    });
    const client = cfn(() => 'UPDATE_COMPLETE');
    const err = await rejection(loop(client));
    expect(err).toBeInstanceOf(ExportInterruptedError);
    expect(imports(client)).toEqual(['Root-Child-ZIGS2TSDI3K3', 'Root']);
    expect(err.message).toContain("Interrupted after the Phase 1A IMPORT of cdkd stack 'Root'");
    expect(err.message).toContain('nested-child adoption');
  });

  it("while the root's adoption change set is created: deletes it unexecuted", async () => {
    const client = cfn(() => 'UPDATE_COMPLETE');
    let creates = 0;
    const base = client.send.getMockImplementation()!;
    client.send.mockImplementation((async (cmd: Sent) => {
      if (cmd._name === 'CreateChangeSet' && ++creates === 3) sigint();
      return base(cmd);
    }) as never);
    const err = await rejection(loop(client));
    expect(err).toBeInstanceOf(ExportInterruptedError);
    expect(client.names().filter((n) => n === 'ExecuteChangeSet')).toHaveLength(2);
    expect(client.names()).not.toContain('DeleteStack');
    expect(err.message).toContain(
      "Interrupted before the Phase 1B change set adopting the nested children of cdkd stack 'Root'"
    );
    expect(err.message).toContain('cdkd deleted the unexecuted change set');
  });

  it("once the last stack's phase 2 was executed: waits for it, then finishes", async () => {
    const seen: Array<AbortSignal | undefined> = [];
    // Phase 2's wait is the one given a signal (the closing flips' are not).
    waitStackUpdate.mockImplementation(async (cfg: { abortSignal?: AbortSignal }) => {
      if (cfg.abortSignal) {
        sigint();
        seen.push(cfg.abortSignal);
      }
      return { state: 'SUCCESS' };
    });
    const result = await loop(cfn(() => 'UPDATE_COMPLETE'), false, true);
    expect(result.outcome).toBe('success');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.aborted).toBe(false);
    expect(logged('info')).toContain(
      'Interrupted after the last phase 2 completed: finishing the export.'
    );
  });

  it('a force-quit releases the child lock beside the root one and prints both lock lines', async () => {
    let atExit: unknown[][] = [];
    waitStackImport.mockImplementationOnce(async () => {
      sigint();
      sigint();
      atExit = locks.releaseLock.mock.calls.map((c) => [...c]);
      return { state: 'SUCCESS' };
    });
    await loop(cfn(() => 'UPDATE_COMPLETE')).catch(() => undefined);
    expect(exitSpy).toHaveBeenCalledWith(130);
    expect(atExit).toEqual(
      expect.arrayContaining([
        ['Root', 'us-east-1'],
        ['Root~Child', 'us-east-1'],
      ])
    );
    expect(stderr).toContain('If the IMPORT completed (IMPORT_COMPLETE):');
    expect(stderr).toContain('cdkd force-unlock Root --stack-region us-east-1');
    expect(stderr).toContain("cdkd force-unlock 'Root~Child' --stack-region us-east-1");
  });

  it("inside go-to-k/cdkd#7451's put-back window, leaves the force-quit to the put-back watch", async () => {
    iamSend.mockImplementation(async (cmd) => {
      const c = cmd as { cmdName: string };
      if (c.cmdName === 'GetRolePolicy') return { PolicyDocument: encodeURIComponent('{}') };
      if (c.cmdName === 'DeleteRolePolicy') {
        sigint();
        sigint();
      }
      return {};
    });
    await loop(cfn(() => 'UPDATE_COMPLETE'), true).catch(() => undefined);
    expect(exitSpy).toHaveBeenCalledTimes(1);
    expect(stderr).toContain('Force-quit: the 1 policy(ies)');
    expect(stderr).not.toContain('Force-quit: the export stopped mid-step');
  });

  it('a clean run leaves the guard holding only the root lock', async () => {
    await loop(cfn(() => 'UPDATE_COMPLETE'));
    expect(guard.interrupted()).toBe(false);
    sigint();
    sigint();
    expect(stderr).toContain('cdkd force-unlock Root --stack-region us-east-1');
    expect(stderr).not.toContain("cdkd force-unlock 'Root~Child'");
    // The last stage: only the records are left.
    expect(stderr).toContain("the export's last change set is complete");
    expect(stderr).toContain('Every exported stack is CloudFormation-managed');
  });
});
