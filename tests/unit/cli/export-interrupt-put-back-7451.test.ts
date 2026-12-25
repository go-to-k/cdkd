/**
 * An interrupt (Ctrl-C / SIGTERM) between `cdkd export`'s first pre-delete and
 * the end of phase 2 puts back the journaled policies, as a failure there does
 * (go-to-k/cdkd#7451): on the single-stack path and on the nested one.
 *
 * - Before phase 2 is executed: the pre-delete in flight finishes, the next one
 *   never starts, no UPDATE is executed, and the put-back runs at once.
 * - Once the UPDATE is executed: its wait stops, CloudFormation is NOT
 *   cancelled, and the put-back waits until the stack settles (none after
 *   UPDATE_COMPLETE).
 * - A second signal exits 130 at once, with the recovery and the lock line.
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
    GetTemplateCommand: make('GetTemplate'),
    UpdateStackCommand: make('UpdateStack'),
    CancelUpdateStackCommand: make('CancelUpdateStack'),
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
    GetUserPolicyCommand: named('GetUserPolicy'),
    GetGroupPolicyCommand: named('GetGroupPolicy'),
    PutRolePolicyCommand: named('PutRolePolicy'),
    PutUserPolicyCommand: named('PutUserPolicy'),
    PutGroupPolicyCommand: named('PutGroupPolicy'),
    DeleteRolePolicyCommand: named('DeleteRolePolicy'),
    DeleteUserPolicyCommand: named('DeleteUserPolicy'),
    DeleteGroupPolicyCommand: named('DeleteGroupPolicy'),
    NoSuchEntityException: class extends Error {
      override readonly name = 'NoSuchEntityException';
    },
  };
});

import { NoSuchEntityException } from '@aws-sdk/client-iam';
import { runSingleStackPreDeleteAndPhase2 } from '../../../src/cli/commands/export/single-stack-phase2.js';
import {
  ExportInterruptedError,
  watchPutBackInterrupt,
} from '../../../src/cli/commands/export/interrupt-put-back.js';
import { getLogger } from '../../../src/utils/logger.js';
import { runPerStackImportLoop, type CdkdStateStackTree } from '../../../src/cli/commands/export.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';
import type { StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';

type IamSent = { cmdName: string; input: Record<string, unknown> };
const iamCalls = (): string[] =>
  iamSend.mock.calls.map((c) => {
    const cmd = c[0] as IamSent;
    return `${cmd.cmdName}:${String(cmd.input['RoleName'])}`;
  });
const DOC = '{"Version":"2012-10-17","Statement":[]}';

/** A CloudFormation client recording each command; DescribeStacks answers `status`. */
function cfn(status: () => string, absentFirst = false) {
  const seen = new Map<string, number>();
  const send = vi.fn(async (cmd: { _name: string; input: Record<string, unknown> }) => {
    if (cmd._name === 'DescribeStacks') {
      const name = String(cmd.input['StackName']);
      const n = (seen.get(name) ?? 0) + 1;
      seen.set(name, n);
      if (absentFirst && n === 1) throw new Error('Stack does not exist');
      return {
        Stacks: [
          {
            StackId: `arn:aws:cloudformation:us-east-1:1:stack/${name}/u`,
            StackName: name,
            Tags: [],
            StackStatus: status(),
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
  return { send, names: () => send.mock.calls.map((c) => c[0]._name) };
}

const entry = (logicalId: string, roles: string[], policyName: string) => ({
  logicalId,
  resourceType: 'AWS::IAM::Policy',
  physicalId: policyName,
  properties: { PolicyName: policyName, Roles: roles },
});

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

/** IAM: reads answer DOC; `onDelete` runs inside each delete. */
function iam(onDelete: (role: string) => void = () => undefined): void {
  iamSend.mockImplementation(async (cmd) => {
    const c = cmd as IamSent;
    if (c.cmdName.startsWith('Get')) return { PolicyDocument: encodeURIComponent(DOC) };
    if (c.cmdName.startsWith('Delete')) onDelete(String(c.input['RoleName']));
    return {};
  });
}

function single(client: ReturnType<typeof cfn>, releaseLock = vi.fn(async () => undefined)) {
  return runSingleStackPreDeleteAndPhase2({
    cfnClient: client as unknown as AwsClients['cloudFormation'],
    cfnStackName: 'MyStack',
    recreate: [entry('PolA', ['RoleA'], 'PolicyA'), entry('PolB', ['RoleB'], 'PolicyB')],
    phase2Creates: 0,
    runsPhase2: true,
    phase2Template: () => ({ Resources: {} }),
    cfnParameters: [],
    templateFormat: 'json',
    uploadOpts: { stateBucket: 'b' },
    orphan: { note: '', command: 'cdkd state orphan MyStack --stack-region us-east-1' },
    lock: {
      manager: { releaseLock },
      stackName: 'MyStack',
      region: 'us-east-1',
      recovery: {},
    },
  });
}

const rejection = <T>(p: Promise<T>): Promise<Error> =>
  p.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: unknown) => e as Error
  );

/** Every `logger.info` line of the case. */
const infoLines = (): string[] =>
  (getLogger().info as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) =>
    String(c[0])
  );

const abortError = (): Error => {
  const e = new Error('Request was aborted');
  e.name = 'AbortError';
  return e;
};

/** A CloudFormation client whose ExecuteChangeSet throws `err`. */
function executeThrows(client: ReturnType<typeof cfn>, err: Error): void {
  const base = client.send.getMockImplementation()!;
  client.send.mockImplementation((async (cmd: { _name: string; input: Record<string, unknown> }) => {
    if (cmd._name === 'ExecuteChangeSet') throw err;
    return base(cmd);
  }) as never);
}

describe('watchPutBackInterrupt (go-to-k/cdkd#7451)', () => {
  it('still prints a recovery line when the recovery text cannot be built', () => {
    const watch = watchPutBackInterrupt({
      journal: [],
      forceQuit: () => {
        throw new Error('boom');
      },
      releaseLocks: vi.fn(),
    });
    try {
      process.emit('SIGINT', 'SIGINT');
      process.emit('SIGINT', 'SIGINT');
      expect(exitSpy).toHaveBeenCalledWith(130);
      expect(stderr).toContain('cdkd could not build the recovery steps.');
    } finally {
      watch.dispose();
    }
  });

  it('records the first SIGINT and aborts; the second exits 130 with the recovery', () => {
    const releaseLocks = vi.fn();
    const watch = watchPutBackInterrupt({
      journal: [],
      forceQuit: () => 'RECOVERY-TEXT\n',
      releaseLocks,
    });
    try {
      process.emit('SIGINT', 'SIGINT');
      expect(watch.interrupted()).toBe(true);
      expect(watch.signal.aborted).toBe(true);
      expect(exitSpy).not.toHaveBeenCalled();
      expect(stderr).toContain('press Ctrl-C again to quit at once');
      process.emit('SIGINT', 'SIGINT');
      expect(exitSpy).toHaveBeenCalledWith(130);
      expect(releaseLocks).toHaveBeenCalledTimes(1);
      expect(stderr).toContain('Force-quit: the 0 policy(ies)');
      expect(stderr).toContain('RECOVERY-TEXT');
    } finally {
      watch.dispose();
    }
  });

  it('counts SIGTERM as SIGINT', () => {
    const watch = watchPutBackInterrupt({ journal: [], forceQuit: () => '', releaseLocks: vi.fn() });
    try {
      process.emit('SIGTERM', 'SIGTERM');
      expect(watch.interrupted()).toBe(true);
      process.emit('SIGTERM', 'SIGTERM');
      expect(exitSpy).toHaveBeenCalledWith(130);
    } finally {
      watch.dispose();
    }
  });
});

describe('single-stack export: an interrupt puts the pre-deleted policies back (go-to-k/cdkd#7451)', () => {
  it('during a pre-delete: finishes that one, starts no other, executes no UPDATE, puts back at once', async () => {
    iam((role) => {
      if (role === 'RoleA') process.emit('SIGINT', 'SIGINT');
    });
    const client = cfn(() => 'IMPORT_COMPLETE');
    const err = await rejection(single(client));
    expect(err).toBeInstanceOf(ExportInterruptedError);
    expect((err as ExportInterruptedError).exitCode).toBe(130);
    // RoleB's policy was never touched; RoleA's went back.
    expect(iamCalls()).toEqual(['GetRolePolicy:RoleA', 'DeleteRolePolicy:RoleA', 'PutRolePolicy:RoleA']);
    // Nothing reached CloudFormation: no change set, no settle wait.
    expect(client.names()).toEqual([]);
    expect(err.message).toContain('interrupted before phase 2 (UPDATE) was executed');
    expect(err.message).toContain('cdkd put back the 1 inline policy attachment(s)');
    // Both are attached again, so both deletes precede the by-hand UPDATE.
    expect(err.message).toContain('right after deleting the inline policies cdkd put back');
    expect(err.message).toContain('aws iam delete-role-policy');
    expect(err.message).toContain('aws cloudformation create-change-set');
    expect(err.message).toContain('cdkd state orphan MyStack --stack-region us-east-1');
  });

  it('with nothing put back, still deletes the still-attached policies before the by-hand UPDATE', async () => {
    // RoleA does not hold PolicyA (nothing journaled; the delete finds none); the
    // signal lands there, so PolicyB is never touched and stays attached.
    iamSend.mockImplementation(async (cmd) => {
      const c = cmd as IamSent;
      if (c.cmdName === 'GetRolePolicy') {
        process.emit('SIGINT', 'SIGINT');
        throw new NoSuchEntityException({ message: 'x', $metadata: {} } as never);
      }
      return {};
    });
    const err = await rejection(single(cfn(() => 'IMPORT_COMPLETE')));
    expect(err).toBeInstanceOf(ExportInterruptedError);
    // RoleB untouched, nothing put back.
    expect(iamCalls()).toEqual(['GetRolePolicy:RoleA', 'DeleteRolePolicy:RoleA']);
    expect(err.message).toContain(
      'right after deleting the inline policies (a NoSuchEntity answer means one is already gone)'
    );
    expect(err.message).toContain('aws iam delete-role-policy');
  });

  it('while the change set is created: never executes it, deletes it, puts back at once', async () => {
    iam();
    waitChangeSetCreate.mockImplementation(async () => {
      process.emit('SIGINT', 'SIGINT');
      return { state: 'SUCCESS' };
    });
    const client = cfn(() => 'IMPORT_COMPLETE');
    const err = await rejection(single(client));
    expect(err).toBeInstanceOf(ExportInterruptedError);
    expect(client.names()).toEqual(['CreateChangeSet', 'DeleteChangeSet']);
    expect(err.message).not.toContain('also failed');
    expect(iamCalls().filter((c) => c.startsWith('Put'))).toEqual([
      'PutRolePolicy:RoleA',
      'PutRolePolicy:RoleB',
    ]);
    expect(err.message).toContain('interrupted before phase 2 (UPDATE) was executed');
  });

  it('during the UPDATE: stops waiting, does not cancel, puts back once CloudFormation rolled back', async () => {
    iam();
    let status = 'UPDATE_IN_PROGRESS';
    const seen: Array<AbortSignal | undefined> = [];
    waitStackUpdate.mockImplementation(async (cfg: { abortSignal?: AbortSignal }) => {
      seen.push(cfg.abortSignal);
      process.emit('SIGINT', 'SIGINT');
      // CloudFormation goes on, and its UPDATE fails and rolls back.
      status = 'UPDATE_ROLLBACK_COMPLETE';
      if (cfg.abortSignal?.aborted) {
        const e = new Error('Request was aborted');
        e.name = 'AbortError';
        throw e;
      }
      return { state: 'SUCCESS' };
    });
    const client = cfn(() => status);
    const err = await rejection(single(client));
    expect(seen[0]?.aborted).toBe(true);
    expect(err).toBeInstanceOf(ExportInterruptedError);
    const names = client.names();
    expect(names).not.toContain('CancelUpdateStack');
    // Settled first, then put back.
    expect(names).toContain('ExecuteChangeSet');
    expect(names[names.length - 1]).toBe('DescribeStacks');
    expect(iamCalls().filter((c) => c.startsWith('Put'))).toEqual([
      'PutRolePolicy:RoleA',
      'PutRolePolicy:RoleB',
    ]);
    expect(err.message).toContain('interrupted during phase 2 (UPDATE)');
    expect(err.message).toContain('cdkd put back the 2 inline policy attachment(s)');
    // The abort the interrupt itself caused is no failure of its own.
    expect(err.message).not.toContain('also failed');
  });

  it('during the UPDATE that then completes: puts nothing back and asks only for the clean-up', async () => {
    iam();
    waitStackUpdate.mockImplementation(async (cfg: { abortSignal?: AbortSignal }) => {
      process.emit('SIGINT', 'SIGINT');
      if (cfg.abortSignal?.aborted) {
        const e = new Error('Request was aborted');
        e.name = 'AbortError';
        throw e;
      }
      return { state: 'SUCCESS' };
    });
    const err = await rejection(single(cfn(() => 'UPDATE_COMPLETE')));
    expect(err).toBeInstanceOf(ExportInterruptedError);
    expect(iamCalls().filter((c) => c.startsWith('Put'))).toEqual([]);
    expect(err.message).toContain('UPDATE_COMPLETE: phase 2 completed');
    expect(err.message).toContain('cdkd state orphan MyStack --stack-region us-east-1');
  });

  it('a second signal exits 130 at once, releasing the lock and printing the recovery', async () => {
    const releaseLock = vi.fn(async () => undefined);
    iam((role) => {
      if (role === 'RoleA') {
        process.emit('SIGINT', 'SIGINT');
        process.emit('SIGINT', 'SIGINT');
      }
    });
    // `exit` is mocked, so the run goes on to its graceful end here.
    await rejection(single(cfn(() => 'IMPORT_COMPLETE'), releaseLock));
    expect(exitSpy).toHaveBeenCalledWith(130);
    expect(releaseLock).toHaveBeenCalledWith('MyStack', 'us-east-1');
    expect(stderr).toContain('Force-quit: the 1 policy(ies) the export removed or replaced so far may NOT be put back.');
    expect(stderr).toContain('Removed or replaced so far: PolicyA on role RoleA.');
    expect(stderr).toContain('Phase 2 was not started.');
    expect(stderr).toContain('Delete the inline policies right before it');
    expect(stderr).toContain('aws iam delete-role-policy');
    expect(stderr).toContain('aws cloudformation create-change-set');
    expect(stderr).toContain('cdkd state orphan MyStack --stack-region us-east-1');
    expect(stderr).toContain('cdkd force-unlock MyStack');
  });

  it('a second signal once the UPDATE was executed says to wait for the stack first', async () => {
    iam();
    waitStackUpdate.mockImplementation(async () => {
      process.emit('SIGINT', 'SIGINT');
      process.emit('SIGINT', 'SIGINT');
      const e = new Error('Request was aborted');
      e.name = 'AbortError';
      throw e;
    });
    await rejection(single(cfn(() => 'UPDATE_ROLLBACK_COMPLETE')));
    expect(stderr).toContain("Phase 2's UPDATE was submitted, and CloudFormation goes on with it.");
    expect(stderr).toContain("aws cloudformation describe-stacks --stack-name MyStack --query 'Stacks[0].StackStatus'");
  });

  it('an ExecuteChangeSet CloudFormation refuses (4xx) changed nothing: puts back at once', async () => {
    iam();
    const client = cfn(() => 'UPDATE_COMPLETE');
    executeThrows(
      client,
      Object.assign(new Error('Throttling'), { $metadata: { httpStatusCode: 400, attempts: 1 } })
    );
    const err = await rejection(single(client));
    expect(client.names()).not.toContain('DescribeStacks');
    expect(iamCalls().filter((c) => c.startsWith('Put'))).toEqual([
      'PutRolePolicy:RoleA',
      'PutRolePolicy:RoleB',
    ]);
    expect(err.message).toContain('phase 2 (UPDATE) failed');
  });

  it('a 4xx after an SDK retry may follow an attempt that ran: waits for the stack first', async () => {
    iam();
    const client = cfn(() => 'UPDATE_ROLLBACK_COMPLETE');
    // The first attempt executed the change set and lost its answer; the retry
    // is refused because it is already executing.
    executeThrows(
      client,
      Object.assign(new Error('InvalidChangeSetStatus'), {
        $metadata: { httpStatusCode: 400, attempts: 2 },
      })
    );
    await rejection(single(client));
    const names = client.names();
    expect(names[names.length - 1]).toBe('DescribeStacks');
  });

  /** ExecuteChangeSet fails after retries; DescribeChangeSet / DeleteChangeSet answer as given. */
  function ambiguousExecute(opts: { describe: () => unknown; deleteRefused?: boolean }) {
    // A non-root nested stack is UPDATE_COMPLETE already: a settle read would
    // call phase 2 completed.
    const client = cfn(() => 'UPDATE_COMPLETE');
    const base = client.send.getMockImplementation()!;
    client.send.mockImplementation((async (cmd: { _name: string; input: Record<string, unknown> }) => {
      if (cmd._name === 'ExecuteChangeSet') {
        throw Object.assign(new Error('Throttling'), {
          $metadata: { httpStatusCode: 400, attempts: 3 },
        });
      }
      if (cmd._name === 'DescribeChangeSet') return opts.describe();
      if (cmd._name === 'DeleteChangeSet' && opts.deleteRefused) {
        throw new Error('InvalidChangeSetStatus');
      }
      return base(cmd);
    }) as never);
    return client;
  }

  it('an ambiguous execute whose AVAILABLE change set is deleted did not run: puts back at once', async () => {
    iam();
    const client = ambiguousExecute({ describe: () => ({ ExecutionStatus: 'AVAILABLE' }) });
    await rejection(single(client));
    expect(client.names()).toContain('DeleteChangeSet');
    expect(client.names()).not.toContain('DescribeStacks');
    expect(iamCalls().filter((c) => c.startsWith('Put'))).toEqual([
      'PutRolePolicy:RoleA',
      'PutRolePolicy:RoleB',
    ]);
  });

  it('an AVAILABLE read whose delete is refused proves nothing: waits for the stack', async () => {
    iam();
    const client = ambiguousExecute({
      describe: () => ({ ExecutionStatus: 'AVAILABLE' }),
      deleteRefused: true,
    });
    await rejection(single(client));
    const names = client.names();
    expect(names[names.length - 1]).toBe('DescribeStacks');
    expect(iamCalls().filter((c) => c.startsWith('Put'))).toEqual([]);
  });

  it('an unreadable change set after an ambiguous execute proves nothing: waits for the stack', async () => {
    iam();
    const client = ambiguousExecute({
      describe: () => {
        throw new Error('Throttling');
      },
    });
    await rejection(single(client));
    const names = client.names();
    expect(names[names.length - 1]).toBe('DescribeStacks');
    expect(iamCalls().filter((c) => c.startsWith('Put'))).toEqual([]);
  });

  it('an ExecuteChangeSet failing without an answer may have run: waits for the stack first', async () => {
    iam();
    const client = cfn(() => 'UPDATE_ROLLBACK_COMPLETE');
    executeThrows(client, new Error('socket hang up'));
    await rejection(single(client));
    const names = client.names();
    expect(names[names.length - 1]).toBe('DescribeStacks');
    expect(iamCalls().filter((c) => c.startsWith('Put'))).toEqual([
      'PutRolePolicy:RoleA',
      'PutRolePolicy:RoleB',
    ]);
  });

  it('keeps a failure of the step in flight beside the interrupt', async () => {
    iam();
    waitChangeSetCreate.mockImplementation(async () => {
      process.emit('SIGINT', 'SIGINT');
      throw new Error('Waiter has failed');
    });
    const client = cfn(() => 'IMPORT_COMPLETE');
    const base = client.send.getMockImplementation()!;
    client.send.mockImplementation((async (cmd: { _name: string; input: Record<string, unknown> }) =>
      cmd._name === 'DescribeChangeSet' ? { StatusReason: 'Template error: bad' } : base(cmd)) as never);
    const err = await rejection(single(client));
    expect(err).toBeInstanceOf(ExportInterruptedError);
    expect(err.message).toContain(
      'The step in progress also failed: UPDATE changeset FAILED: Template error: bad'
    );
    expect(err.message).toContain('Fix the failure cause');
  });

  it('an UPDATE completing before the interrupt takes effect finishes the export', async () => {
    iam();
    waitStackUpdate.mockImplementation(async () => {
      process.emit('SIGINT', 'SIGINT');
      return { state: 'SUCCESS' };
    });
    await single(cfn(() => 'UPDATE_COMPLETE'));
    expect(iamCalls().filter((c) => c.startsWith('Put'))).toEqual([]);
    expect(infoLines()).toContain('Interrupted after phase 2 completed: finishing the export.');
  });

  it('arms nothing when nothing is pre-deleted', async () => {
    let during = -1;
    waitStackUpdate.mockImplementation(async () => {
      during = process.listenerCount('SIGINT');
      return { state: 'SUCCESS' };
    });
    await runSingleStackPreDeleteAndPhase2({
      cfnClient: cfn(() => 'IMPORT_COMPLETE') as unknown as AwsClients['cloudFormation'],
      cfnStackName: 'MyStack',
      recreate: [],
      phase2Creates: 0,
      runsPhase2: true,
      phase2Template: () => ({ Resources: {} }),
      cfnParameters: [],
      templateFormat: 'json',
      uploadOpts: { stateBucket: 'b' },
      orphan: { note: '', command: 'x' },
      lock: {
        manager: { releaseLock: vi.fn(async () => undefined) },
        stackName: 'MyStack',
        region: 'us-east-1',
        recovery: {},
      },
    });
    expect(during).toBe(listenersBefore.int);
  });

  it('a phase 2 failing before its UPDATE was executed puts back at once, without a settle wait', async () => {
    iam();
    const client = cfn(() => 'UPDATE_COMPLETE');
    client.send.mockImplementation((async (cmd: { _name: string }) => {
      if (cmd._name === 'CreateChangeSet') throw new Error('ValidationError');
      return {};
    }) as never);
    const err = await rejection(single(client));
    expect(err).not.toBeInstanceOf(ExportInterruptedError);
    // A stack already UPDATE_COMPLETE does not read as "phase 2 completed".
    expect(client.names()).not.toContain('DescribeStacks');
    expect(iamCalls().filter((c) => c.startsWith('Put'))).toEqual([
      'PutRolePolicy:RoleA',
      'PutRolePolicy:RoleB',
    ]);
    expect(err.message).toContain('phase 2 (UPDATE) failed');
  });
});

// ─── the nested path ───────────────────────────────────────────────────────

function state(stackName: string, resources: StackState['resources']): StackState {
  return {
    version: 9,
    stackName,
    region: 'us-east-1',
    resources,
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
}

type Tree = {
  tree: CdkdStateStackTree;
  rootTemplate: Record<string, unknown>;
  nestedTemplates?: Record<string, string>;
};

const bucketRecord = (physicalId: string) => ({
  physicalId,
  resourceType: 'AWS::S3::Bucket',
  properties: {},
  attributes: {},
  dependencies: [],
});
const policyRecord = (name: string, role: string) => ({
  physicalId: name,
  resourceType: 'AWS::IAM::Policy',
  properties: { Roles: [role] },
  attributes: {},
  dependencies: [],
});
const policyRow = (name: string, role: string) => ({
  Type: 'AWS::IAM::Policy',
  Properties: { PolicyName: name, Roles: [role] },
});

/** A root-only tree; each `[logicalId, policyName, role]` is one inline policy. */
function policyTree(
  policies: Array<[string, string, string]> = [['HandlerPolicy', 'HandlerPolicyName', 'RoleA']]
): Tree {
  const records: StackState['resources'] = { MyBucket: bucketRecord('b1') };
  const rows: Record<string, unknown> = {
    MyBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} },
  };
  for (const [id, name, role] of policies) {
    records[id] = policyRecord(name, role);
    rows[id] = policyRow(name, role);
  }
  return {
    tree: { stackName: 'Root', region: 'us-east-1', state: state('Root', records), nestedChildren: new Map() },
    rootTemplate: { Resources: rows },
  };
}

/** Root (one policy on RoleR) adopting child `Root~Child` (one policy on RoleC). */
function childTree(dir: string): Tree {
  const childPath = join(dir, 'Child.template.json');
  writeFileSync(
    childPath,
    JSON.stringify({
      Resources: {
        ChildBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} },
        ChildPolicy: policyRow('ChildPolicyName', 'RoleC'),
      },
    }),
    'utf-8'
  );
  const root = state('Root', {
    ParentBucket: bucketRecord('b1'),
    RootPolicy: policyRecord('RootPolicyName', 'RoleR'),
    Child: {
      physicalId: 'arn:x',
      resourceType: 'AWS::CloudFormation::Stack',
      properties: {},
      attributes: {},
      dependencies: [],
    },
  });
  const child = {
    ...state('Root~Child', {
      ChildBucket: bucketRecord('b2'),
      ChildPolicy: policyRecord('ChildPolicyName', 'RoleC'),
    }),
    parentStack: 'Root',
    parentLogicalId: 'Child',
    parentRegion: 'us-east-1',
  } as unknown as StackState;
  return {
    tree: {
      stackName: 'Root',
      region: 'us-east-1',
      state: root,
      nestedChildren: new Map([
        ['Child', { stackName: 'Root~Child', region: 'us-east-1', state: child, nestedChildren: new Map() }],
      ]),
    },
    rootTemplate: {
      Resources: {
        ParentBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} },
        RootPolicy: policyRow('RootPolicyName', 'RoleR'),
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: { TemplateURL: 'https://x/Child.template.json' },
          Metadata: { 'aws:asset:path': 'Child.template.json' },
        },
      },
    },
    nestedTemplates: { Child: childPath },
  };
}

function nested(
  client: ReturnType<typeof cfn>,
  releaseLock = vi.fn(async () => undefined),
  shape: Tree = policyTree()
) {
  const { tree, rootTemplate } = shape;
  return runPerStackImportLoop({
    lockRecovery: {},
    rootStackName: 'Root',
    rootRegion: 'us-east-1',
    rootStackInfoNestedTemplates: shape.nestedTemplates ?? {},
    rootTemplateFormat: 'json',
    tree,
    rootTemplate,
    cfnStackNameOverrides: { childMap: new Map() },
    rootParameters: [],
    deps: {
      cfnClient: client as unknown as AwsClients['cloudFormation'],
      stateBackend: {
        async getState() {
          return null;
        },
        async deleteState() {},
      } as unknown as S3StateBackend,
      lockManager: {
        async acquireLockWithRetry() {},
        async listRetiringExports() {},
        releaseLock,
      } as unknown as LockManager,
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

describe('nested export: an interrupt puts the pre-deleted policies back (go-to-k/cdkd#7451)', () => {
  it('during the pre-delete: no phase-2 change set, the policy goes back at once', async () => {
    iam(() => process.emit('SIGINT', 'SIGINT'));
    // UPDATE_COMPLETE, as a non-root stack reads after its closing flip: a
    // settle read here would take it for a completed phase 2 and put nothing back.
    const client = cfn(() => 'UPDATE_COMPLETE', true);
    const err = await rejection(nested(client));
    expect(err).toBeInstanceOf(ExportInterruptedError);
    expect(iamCalls()).toEqual([
      'GetRolePolicy:RoleA',
      'DeleteRolePolicy:RoleA',
      'PutRolePolicy:RoleA',
    ]);
    const updates = client.send.mock.calls.filter(
      (c) => c[0]._name === 'CreateChangeSet' && c[0].input['ChangeSetType'] === 'UPDATE'
    );
    expect(updates).toEqual([]);
    expect(err.message).toContain("Interrupted before phase 2 (UPDATE) was executed for cdkd stack 'Root'");
    expect(err.message).toContain('cdkd put back the 1 inline policy attachment(s)');
    expect(err.message).toContain('Delete them again right before that UPDATE');
    expect(err.message).toContain('cdkd state orphan Root --stack-region us-east-1');
  });

  it('with nothing put back, still lists the deletes before the by-hand UPDATE', async () => {
    iamSend.mockImplementation(async (cmd) => {
      const c = cmd as IamSent;
      if (c.cmdName === 'GetRolePolicy') {
        process.emit('SIGINT', 'SIGINT');
        throw new NoSuchEntityException({ message: 'x', $metadata: {} } as never);
      }
      return {};
    });
    const err = await rejection(nested(cfn(() => 'IMPORT_COMPLETE', true)));
    expect(err).toBeInstanceOf(ExportInterruptedError);
    expect(err.message).toContain(
      'Delete the inline policies right before that UPDATE (a NoSuchEntity answer means one is already gone):\n  aws iam delete-role-policy'
    );
  });

  it('during the UPDATE: the wait stops, and the put-back follows the settled rollback', async () => {
    iam();
    let status = 'IMPORT_COMPLETE';
    const seen: Array<AbortSignal | undefined> = [];
    waitStackUpdate.mockImplementation(async (cfg: { abortSignal?: AbortSignal }) => {
      seen.push(cfg.abortSignal);
      process.emit('SIGINT', 'SIGINT');
      status = 'UPDATE_ROLLBACK_COMPLETE';
      if (cfg.abortSignal?.aborted) {
        const e = new Error('Request was aborted');
        e.name = 'AbortError';
        throw e;
      }
      return { state: 'SUCCESS' };
    });
    const client = cfn(() => status, true);
    const err = await rejection(nested(client));
    expect(seen[0]?.aborted).toBe(true);
    expect(err).toBeInstanceOf(ExportInterruptedError);
    expect(client.send.mock.calls.map((c) => c[0]._name)).not.toContain('CancelUpdateStack');
    expect(iamCalls().filter((c) => c.startsWith('Put'))).toEqual(['PutRolePolicy:RoleA']);
    expect(err.message).toContain("Interrupted during phase 2 (UPDATE) for cdkd stack 'Root'");
    expect(err.message).not.toContain('also failed');
  });

  it('a phase 2 failing before its UPDATE was executed puts back, whatever the stack status reads', async () => {
    iam();
    const client = cfn(() => 'UPDATE_COMPLETE', true);
    const base = client.send.getMockImplementation()!;
    client.send.mockImplementation((async (cmd: { _name: string; input: Record<string, unknown> }) => {
      if (cmd._name === 'CreateChangeSet' && cmd.input['ChangeSetType'] === 'UPDATE') {
        throw new Error('ValidationError');
      }
      return base(cmd);
    }) as never);
    const err = await rejection(nested(client));
    expect(err).not.toBeInstanceOf(ExportInterruptedError);
    expect(iamCalls().filter((c) => c.startsWith('Put'))).toEqual(['PutRolePolicy:RoleA']);
    expect(err.message).not.toContain('Its phase 2 completed after all');
  });

  it('stops between two pre-deletes of one stack', async () => {
    iam((role) => {
      if (role === 'RoleA') process.emit('SIGINT', 'SIGINT');
    });
    const err = await rejection(
      nested(
        cfn(() => 'IMPORT_COMPLETE', true),
        undefined,
        policyTree([
          ['PolA', 'PolicyA', 'RoleA'],
          ['PolB', 'PolicyB', 'RoleB'],
        ])
      )
    );
    expect(err).toBeInstanceOf(ExportInterruptedError);
    expect(iamCalls()).toEqual(['GetRolePolicy:RoleA', 'DeleteRolePolicy:RoleA', 'PutRolePolicy:RoleA']);
  });

  it('arms nothing for a stack with nothing to pre-delete', async () => {
    let during = -1;
    waitStackUpdate.mockImplementation(async () => {
      during = process.listenerCount('SIGINT');
      return { state: 'SUCCESS' };
    });
    const shape = policyTree([]);
    // An Output gives the stack a phase 2 to run without a pre-delete.
    shape.rootTemplate['Outputs'] = { Out: { Value: 'x' } };
    await nested(cfn(() => 'UPDATE_COMPLETE', true), undefined, shape);
    expect(during).toBe(listenersBefore.int);
  });

  it('during the UPDATE that then completes: puts nothing back and says phase 2 completed', async () => {
    iam();
    waitStackUpdate.mockImplementation(async (cfg: { abortSignal?: AbortSignal }) => {
      process.emit('SIGINT', 'SIGINT');
      if (cfg.abortSignal?.aborted) throw abortError();
      return { state: 'SUCCESS' };
    });
    const err = await rejection(nested(cfn(() => 'UPDATE_COMPLETE', true)));
    expect(err).toBeInstanceOf(ExportInterruptedError);
    expect(iamCalls().filter((c) => c.startsWith('Put'))).toEqual([]);
    expect(err.message).toContain('Its phase 2 completed after all');
  });

  it('keeps a failure of the step in flight beside the interrupt', async () => {
    iam();
    waitChangeSetCreate.mockImplementation(
      async (_cfg: unknown, input: { ChangeSetName?: string }) => {
        if (String(input.ChangeSetName).startsWith('cdkd-phase2-')) {
          process.emit('SIGINT', 'SIGINT');
          throw new Error('Waiter has failed');
        }
        return { state: 'SUCCESS' };
      }
    );
    const err = await rejection(nested(cfn(() => 'IMPORT_COMPLETE', true)));
    expect(err).toBeInstanceOf(ExportInterruptedError);
    expect(err.message).toContain('The step in progress also failed: UPDATE changeset FAILED');
  });

  it('an UPDATE of the last stack completing before the interrupt takes effect finishes the export', async () => {
    iam();
    waitStackUpdate.mockImplementation(async () => {
      process.emit('SIGINT', 'SIGINT');
      return { state: 'SUCCESS' };
    });
    await nested(cfn(() => 'UPDATE_COMPLETE', true));
    expect(iamCalls().filter((c) => c.startsWith('Put'))).toEqual([]);
    expect(infoLines()).toContain('Interrupted after the last phase 2 completed: finishing the export.');
  });

  describe('in a tree with a child', () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'cdkd-export-7451-'));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("a child's force-quit releases every lock of the tree", async () => {
      const releaseLock = vi.fn(async () => undefined);
      // What the force-quit itself released: a real exit runs no `finally`
      // after it, so the loop's own release of the child lock must not count.
      let atExit: unknown[][] = [];
      iam((role) => {
        if (role === 'RoleC') {
          process.emit('SIGINT', 'SIGINT');
          process.emit('SIGINT', 'SIGINT');
          atExit = releaseLock.mock.calls.map((c) => [...c]);
        }
      });
      await rejection(nested(cfn(() => 'IMPORT_COMPLETE', true), releaseLock, childTree(dir)));
      expect(exitSpy).toHaveBeenCalledWith(130);
      expect(atExit).toEqual(
        expect.arrayContaining([
          ['Root~Child', 'us-east-1'],
          ['Root', 'us-east-1'],
        ])
      );
      expect(stderr).toContain('Removed or replaced so far: ChildPolicyName on role RoleC.');
    });

    it("an interrupt landing once the child's phase 2 completed stops before the root", async () => {
      iam();
      waitStackUpdate.mockImplementation(async () => {
        process.emit('SIGINT', 'SIGINT');
        return { state: 'SUCCESS' };
      });
      const err = await rejection(nested(cfn(() => 'UPDATE_COMPLETE', true), undefined, childTree(dir)));
      expect(err).toBeInstanceOf(ExportInterruptedError);
      expect(err.message).toContain(
        "Interrupted after phase 2 of cdkd stack 'Root~Child' (CFn name"
      );
      // The root's pre-delete never ran.
      expect(iamCalls().some((c) => c.endsWith(':RoleR'))).toBe(false);
      // The root was never started, so no failed IMPORT is in question.
      expect(err.message).toContain('exist for every stack IMPORTed before this one. ');
      expect(err.message).not.toContain('a failed IMPORT can leave it behind');
      // The root still needs its IMPORT (adopting the child) before phase 2.
      expect(err.message).toContain("Once this stack's IMPORT and phase 2");
      expect(err.message).toContain('its IMPORT must also adopt its already-imported nested children');
    });
  });

  it('a second signal exits 130, releasing the tree locks and printing the recovery', async () => {
    const releaseLock = vi.fn(async () => undefined);
    iam(() => {
      process.emit('SIGINT', 'SIGINT');
      process.emit('SIGINT', 'SIGINT');
    });
    await rejection(nested(cfn(() => 'IMPORT_COMPLETE', true), releaseLock));
    expect(exitSpy).toHaveBeenCalledWith(130);
    expect(releaseLock).toHaveBeenCalledWith('Root', 'us-east-1');
    expect(stderr).toContain('Force-quit: the 1 policy(ies)');
    expect(stderr).toContain('aws iam delete-role-policy');
    expect(stderr).toContain('Re-running cdkd export is refused for the whole tree');
    expect(stderr).toContain('cdkd state orphan Root --stack-region us-east-1');
    expect(stderr).toContain('cdkd force-unlock Root');
  });
});
