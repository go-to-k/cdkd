/**
 * go-to-k/cdkd#7491: both export paths take an unmanaged bucket
 * notification's rules off the bucket right before the phase-2 UPDATE, and
 * put them back on a failed phase 2 (once the stack settled), on an
 * interrupt, and never after UPDATE_COMPLETE. The single-stack path is driven
 * through `runSingleStackPreDeleteAndPhase2`, the nested one through
 * `runPerStackImportLoop`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const sink = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...sink, child: () => sink }) };
});

const waitChangeSetCreate = vi.hoisted(() => vi.fn());
const waitStackImport = vi.hoisted(() => vi.fn());
const waitStackUpdate = vi.hoisted(() => vi.fn());
/** Every CloudFormation and S3 call, in order. */
const events = vi.hoisted(() => [] as string[]);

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

const s3Send = vi.hoisted(() => vi.fn<(cmd: unknown) => Promise<unknown>>());
vi.mock('@aws-sdk/client-s3', async () => {
  const real = await vi.importActual<Record<string, unknown>>('@aws-sdk/client-s3');
  class Cmd {
    constructor(public input: Record<string, unknown>) {}
  }
  return {
    ...real,
    S3Client: class {
      send = s3Send;
    },
    GetBucketNotificationConfigurationCommand: class extends Cmd {
      readonly cmdName = 'Get';
    },
    PutBucketNotificationConfigurationCommand: class extends Cmd {
      readonly cmdName = 'Put';
    },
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

import { runSingleStackPreDeleteAndPhase2 } from '../../../src/cli/commands/export/single-stack-phase2.js';
import {
  ExportInterruptedError,
  watchPutBackInterrupt,
} from '../../../src/cli/commands/export/interrupt-put-back.js';
import { runPerStackImportLoop } from '../../../src/cli/commands/export.js';
import {
  armExportInterruptGuard,
  type ExportInterruptGuard,
} from '../../../src/cli/commands/export/interrupt-guard.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';
import type { StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';

const CDKD_ID = 'arn:aws:cloudformation:us-east-1:111111111111:stack/MyStack/cdkd-uuid';
const OWN = {
  Id: `${CDKD_ID}-1`,
  LambdaFunctionArn: 'arn:aws:lambda:us-east-1:111111111111:function:fn',
  Events: ['s3:ObjectCreated:*'],
};
const FOREIGN = { ...OWN, Id: 'foreign', Filter: { Key: { FilterRules: [{ Name: 'Prefix', Value: 'x/' }] } } };
const RELEASE = {
  logicalId: 'Notif',
  bucket: 'shared-bucket',
  region: 'us-east-1',
  idPrefix: `${CDKD_ID}-`,
};

let bucketConfig: Record<string, unknown>;

/** S3 holding `bucketConfig`; each Put replaces it. */
function s3(): void {
  s3Send.mockImplementation(async (cmd) => {
    const c = cmd as { cmdName: string; input: Record<string, unknown> };
    events.push(`S3:${c.cmdName}`);
    if (c.cmdName === 'Get') return { ...bucketConfig };
    bucketConfig = c.input['NotificationConfiguration'] as Record<string, unknown>;
    return {};
  });
}

function cfn(status: () => string, absentFirst = false) {
  const seen = new Map<string, number>();
  const send = vi.fn(async (cmd: { _name: string; input: Record<string, unknown> }) => {
    events.push(`CFN:${cmd._name}`);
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
  return { send };
}

let listenersBefore: { int: number; term: number };
let stderr: string;
let exitSpy: ReturnType<typeof vi.spyOn>;
let onIamDelete: () => void = () => undefined;

beforeEach(() => {
  events.length = 0;
  onIamDelete = () => undefined;
  bucketConfig = { LambdaFunctionConfigurations: [OWN, FOREIGN], EventBridgeConfiguration: {} };
  s3();
  waitChangeSetCreate.mockResolvedValue({ state: 'SUCCESS' });
  waitStackImport.mockResolvedValue({ state: 'SUCCESS' });
  waitStackUpdate.mockResolvedValue({ state: 'SUCCESS' });
  stderr = '';
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
    stderr += String(chunk);
    return true;
  }) as never);
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  iamSend.mockImplementation(async (cmd) => {
    const c = cmd as { cmdName: string };
    events.push(`IAM:${c.cmdName}`);
    if (c.cmdName.startsWith('Get')) {
      return { PolicyDocument: encodeURIComponent('{"Version":"2012-10-17","Statement":[]}') };
    }
    if (c.cmdName.startsWith('Delete')) onIamDelete();
    return {};
  });
  listenersBefore = {
    int: process.listenerCount('SIGINT'),
    term: process.listenerCount('SIGTERM'),
  };
});

afterEach(() => {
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

/** The first `S3:Put` comes before the UPDATE change set. */
function releasedBeforeUpdate(): void {
  const put = events.indexOf('S3:Put');
  const update = events.lastIndexOf('CFN:CreateChangeSet');
  expect(put).toBeGreaterThanOrEqual(0);
  expect(put).toBeLessThan(update);
}

const ruleIds = (): string[] =>
  ((bucketConfig['LambdaFunctionConfigurations'] as Array<{ Id: string }> | undefined) ?? []).map(
    (r) => r.Id
  );

const POLICY = {
  logicalId: 'Pol',
  resourceType: 'AWS::IAM::Policy',
  physicalId: 'PolicyA',
  properties: { PolicyName: 'PolicyA', Roles: ['RoleA'] },
};

function single(client: ReturnType<typeof cfn>, releases = [RELEASE], recreate: Array<typeof POLICY> = []) {
  return runSingleStackPreDeleteAndPhase2({
    cfnClient: client as unknown as AwsClients['cloudFormation'],
    cfnStackName: 'MyStack',
    recreate,
    releases,
    phase2Creates: 1,
    runsPhase2: true,
    phase2Template: () => ({ Resources: {} }),
    cfnParameters: [],
    templateFormat: 'json',
    uploadOpts: { stateBucket: 'b' },
    orphan: { note: '', command: 'cdkd state orphan MyStack --stack-region us-east-1' },
    lock: {
      manager: { releaseLock: vi.fn(async () => undefined) },
      stackName: 'MyStack',
      region: 'us-east-1',
      recovery: {},
    },
  });
}

describe('single-stack export: bucket notification rules (go-to-k/cdkd#7491)', () => {
  it('takes the own rules off right before the UPDATE, and leaves them off once it completes', async () => {
    await single(cfn(() => 'UPDATE_COMPLETE'));
    releasedBeforeUpdate();
    // Phase 2's handler writes them again; nothing of cdkd's goes back.
    expect(ruleIds()).toEqual(['foreign']);
    expect(bucketConfig['EventBridgeConfiguration']).toEqual({});
    expect(events.filter((e) => e === 'S3:Put')).toHaveLength(1);
  });

  it('puts them back after a failed phase 2, once the stack settled, and says to take them off first', async () => {
    waitStackUpdate.mockRejectedValue(new Error('Resource handler returned FAILED'));
    const err = await rejection(single(cfn(() => 'UPDATE_ROLLBACK_COMPLETE')));
    expect(ruleIds().sort()).toEqual([OWN.Id, 'foreign'].sort());
    const lastPut = events.lastIndexOf('S3:Put');
    expect(events.lastIndexOf('CFN:DescribeStacks')).toBeLessThan(lastPut);
    expect(err.message).toContain('phase 2 (UPDATE) failed');
    expect(err.message).toContain('cdkd put back the notification rules of Notif');
    expect(err.message).toContain(`take every notification rule whose Id starts with ${CDKD_ID}-`);
  });

  it('puts nothing back when the stack turns out UPDATE_COMPLETE and phase 2 wrote its rule', async () => {
    waitStackUpdate.mockImplementation(async () => {
      // Phase 2's handler wrote its rule under the CloudFormation StackId.
      const rules = bucketConfig['LambdaFunctionConfigurations'] as unknown[];
      bucketConfig = {
        ...bucketConfig,
        LambdaFunctionConfigurations: [
          ...rules,
          { ...OWN, Id: 'arn:aws:cloudformation:us-east-1:1:stack/MyStack/u-7' },
        ],
      };
      throw new Error('waiter gave up');
    });
    const err = await rejection(single(cfn(() => 'UPDATE_COMPLETE')));
    expect(events.filter((e) => e === 'S3:Put')).toHaveLength(1);
    expect(err.message).toContain('UPDATE_COMPLETE');
    expect(err.message).not.toContain('take every notification rule');
  });

  it('arms the put-back watch with nothing pre-deleted, and puts back on an interrupt', async () => {
    let status = 'UPDATE_IN_PROGRESS';
    waitStackUpdate.mockImplementation(async (cfg: { abortSignal?: AbortSignal }) => {
      process.emit('SIGINT', 'SIGINT');
      status = 'UPDATE_ROLLBACK_COMPLETE';
      if (cfg.abortSignal?.aborted) {
        const e = new Error('Request was aborted');
        e.name = 'AbortError';
        throw e;
      }
      return { state: 'SUCCESS' };
    });
    const err = await rejection(single(cfn(() => status)));
    expect(err).toBeInstanceOf(ExportInterruptedError);
    expect(ruleIds().sort()).toEqual([OWN.Id, 'foreign'].sort());
    expect(err.message).toContain('cdkd put back the notification rules of Notif');
  });

  it('puts back what it took off and stops before phase 2 when taking them off fails', async () => {
    const second = { ...RELEASE, logicalId: 'Notif2', bucket: 'other-bucket' };
    let puts = 0;
    s3Send.mockImplementation(async (cmd) => {
      const c = cmd as { cmdName: string; input: Record<string, unknown> };
      events.push(`S3:${c.cmdName}:${String(c.input['Bucket'])}`);
      if (c.input['Bucket'] === 'other-bucket') throw new Error('AccessDenied');
      if (c.cmdName === 'Get') return { ...bucketConfig };
      puts += 1;
      bucketConfig = c.input['NotificationConfiguration'] as Record<string, unknown>;
      return {};
    });
    const client = cfn(() => 'IMPORT_COMPLETE');
    const err = await rejection(single(client, [RELEASE, second]));
    expect(client.send.mock.calls.map((c) => c[0]._name)).not.toContain('CreateChangeSet');
    expect(puts).toBe(2);
    expect(ruleIds().sort()).toEqual([OWN.Id, 'foreign'].sort());
    expect(err.message).toContain('taking the notification rules of Notif2 off bucket other-bucket before phase 2 failed');
    expect(err.message).toContain('cdkd put back the notification rules of Notif on bucket shared-bucket');
    expect(err.message).toContain('aws cloudformation create-change-set');
  });

  it('puts them back on UPDATE_COMPLETE when phase 2 wrote no rule under the StackId', async () => {
    waitStackUpdate.mockRejectedValue(new Error('waiter gave up'));
    const err = await rejection(single(cfn(() => 'UPDATE_COMPLETE')));
    expect(ruleIds().sort()).toEqual([OWN.Id, 'foreign'].sort());
    expect(err.message).toContain('cdkd put back the notification rules of Notif');
  });

  it('acts on an interrupt landing before the release: no bucket touched, the policy put back', async () => {
    onIamDelete = () => process.emit('SIGINT', 'SIGINT');
    const err = await rejection(single(cfn(() => 'IMPORT_COMPLETE'), [RELEASE], [POLICY]));
    expect(err).toBeInstanceOf(ExportInterruptedError);
    expect(s3Send).not.toHaveBeenCalled();
    expect(events).toContain('IAM:PutRolePolicy');
    // The rules are still on the bucket, so a by-hand phase 2 needs them off.
    expect(err.message).toContain(`take every notification rule whose Id starts with ${CDKD_ID}-`);
  });

  it('stops between two buckets on an interrupt, and puts the first one back', async () => {
    const second = { ...RELEASE, logicalId: 'Notif2', bucket: 'other-bucket' };
    const touched: string[] = [];
    s3Send.mockImplementation(async (cmd) => {
      const c = cmd as { cmdName: string; input: Record<string, unknown> };
      touched.push(`${c.cmdName}:${String(c.input['Bucket'])}`);
      if (c.cmdName === 'Get') return { ...bucketConfig };
      bucketConfig = c.input['NotificationConfiguration'] as Record<string, unknown>;
      if (touched.filter((t) => t.startsWith('Put')).length === 1) process.emit('SIGINT', 'SIGINT');
      return {};
    });
    const client = cfn(() => 'IMPORT_COMPLETE');
    const err = await rejection(single(client, [RELEASE, second]));
    expect(err).toBeInstanceOf(ExportInterruptedError);
    expect(touched.some((t) => t.endsWith(':other-bucket'))).toBe(false);
    expect(client.send.mock.calls.map((c) => c[0]._name)).not.toContain('ExecuteChangeSet');
    expect(ruleIds().sort()).toEqual([OWN.Id, 'foreign'].sort());
  });

  it('names the bucket rules in a force-quit', async () => {
    s3Send.mockImplementation(async () => {
      process.emit('SIGINT', 'SIGINT');
      process.emit('SIGINT', 'SIGINT');
      return { ...bucketConfig };
    });
    await single(cfn(() => 'IMPORT_COMPLETE')).catch(() => undefined);
    expect(exitSpy).toHaveBeenCalledWith(130);
    expect(stderr).toContain(`take every notification rule whose Id starts with ${CDKD_ID}-`);
  });

  it('names the bucket rules in a pre-delete failure', async () => {
    onIamDelete = () => {
      throw new Error('AccessDenied');
    };
    const err = await rejection(single(cfn(() => 'IMPORT_COMPLETE'), [RELEASE], [POLICY]));
    expect(err.message).toContain('pre-delete of Pol');
    expect(s3Send).not.toHaveBeenCalled();
    expect(err.message).toContain(`take every notification rule whose Id starts with ${CDKD_ID}-`);
  });

  it('takes nothing off with no release planned', async () => {
    await single(cfn(() => 'UPDATE_COMPLETE'), []);
    expect(s3Send).not.toHaveBeenCalled();
  });
});

// ─── the nested path ───────────────────────────────────────────────────────

function nested(
  client: ReturnType<typeof cfn>,
  opts: { second?: boolean; policy?: boolean; guard?: ExportInterruptGuard } = {}
) {
  const second = opts.second === true;
  const policyRecord = {
    Pol: {
      physicalId: 'PolicyA',
      resourceType: 'AWS::IAM::Policy',
      properties: { PolicyName: 'PolicyA', Roles: ['RoleA'] },
      attributes: {},
      dependencies: [],
    },
  };
  const policyRow = {
    Pol: { Type: 'AWS::IAM::Policy', Properties: { PolicyName: 'PolicyA', Roles: ['RoleA'] } },
  };
  const extraRecord = {
    Notif2: {
      physicalId: 'Notif2',
      resourceType: 'Custom::S3BucketNotifications',
      properties: { BucketName: 'other-bucket', Managed: false },
      attributes: {},
      dependencies: [],
      customResourceStackId: CDKD_ID,
    },
  };
  const extraRow = {
    Notif2: {
      Type: 'Custom::S3BucketNotifications',
      Properties: {
        ServiceToken: 'arn:aws:lambda:us-east-1:111111111111:function:handler',
        BucketName: 'other-bucket',
        Managed: false,
        NotificationConfiguration: {},
      },
    },
  };
  const records = {
    MyBucket: {
      physicalId: 'b1',
      resourceType: 'AWS::S3::Bucket',
      properties: {},
      attributes: {},
      dependencies: [],
    },
    Notif: {
      physicalId: 'Notif',
      resourceType: 'Custom::S3BucketNotifications',
      properties: { BucketName: 'shared-bucket', Managed: false },
      attributes: {},
      dependencies: [],
      customResourceStackId: CDKD_ID,
    },
    ...(second ? extraRecord : {}),
    ...(opts.policy ? policyRecord : {}),
  };
  const state = {
    version: 9,
    stackName: 'Root',
    region: 'us-east-1',
    resources: records,
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
  return runPerStackImportLoop({
    lockRecovery: {},
    rootStackName: 'Root',
    rootRegion: 'us-east-1',
    rootStackInfoNestedTemplates: {},
    rootTemplateFormat: 'json',
    tree: { stackName: 'Root', region: 'us-east-1', state, nestedChildren: new Map() },
    rootTemplate: {
      Resources: {
        MyBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} },
        Notif: {
          Type: 'Custom::S3BucketNotifications',
          Properties: {
            ServiceToken: 'arn:aws:lambda:us-east-1:111111111111:function:handler',
            BucketName: 'shared-bucket',
            Managed: false,
            NotificationConfiguration: {},
          },
        },
        ...(second ? extraRow : {}),
        ...(opts.policy ? policyRow : {}),
      },
    },
    cfnStackNameOverrides: { childMap: new Map() },
    rootParameters: [],
    ...(opts.guard && { interruptGuard: opts.guard }),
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
        releaseLock: vi.fn(async () => undefined),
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
      includeNonImportable: true,
      recreateImportUnsupported: true,
      skipImportSupportPreflight: true,
    },
  });
}

describe('nested export: bucket notification rules (go-to-k/cdkd#7491)', () => {
  it('takes the own rules off right before the UPDATE', async () => {
    await nested(cfn(() => 'UPDATE_COMPLETE', true));
    releasedBeforeUpdate();
    expect(ruleIds()).toEqual(['foreign']);
  });

  it('puts them back after a failed phase 2, and says to take them off first', async () => {
    waitStackUpdate.mockRejectedValue(new Error('Resource handler returned FAILED'));
    const err = await rejection(nested(cfn(() => 'UPDATE_ROLLBACK_COMPLETE', true)));
    expect(ruleIds().sort()).toEqual([OWN.Id, 'foreign'].sort());
    expect(err.message).toContain('Phase 2 (UPDATE) failed for cdkd stack');
    expect(err.message).toContain(`take every notification rule whose Id starts with ${CDKD_ID}-`);
  });

  it('puts them back on an interrupt during the UPDATE', async () => {
    let status = 'IMPORT_COMPLETE';
    waitStackUpdate.mockImplementation(async (cfg: { abortSignal?: AbortSignal }) => {
      process.emit('SIGINT', 'SIGINT');
      status = 'UPDATE_ROLLBACK_COMPLETE';
      if (cfg.abortSignal?.aborted) {
        const e = new Error('Request was aborted');
        e.name = 'AbortError';
        throw e;
      }
      return { state: 'SUCCESS' };
    });
    const err = await rejection(nested(cfn(() => status, true)));
    expect(err).toBeInstanceOf(ExportInterruptedError);
    expect(ruleIds().sort()).toEqual([OWN.Id, 'foreign'].sort());
    expect(err.message).toContain(`take every notification rule whose Id starts with ${CDKD_ID}-`);
  });

  it('puts back what it took off and stops before phase 2 when taking them off fails', async () => {
    let puts = 0;
    s3Send.mockImplementation(async (cmd) => {
      const c = cmd as { cmdName: string; input: Record<string, unknown> };
      if (c.input['Bucket'] === 'other-bucket') throw new Error('AccessDenied');
      if (c.cmdName === 'Get') return { ...bucketConfig };
      puts += 1;
      bucketConfig = c.input['NotificationConfiguration'] as Record<string, unknown>;
      return {};
    });
    const client = cfn(() => 'IMPORT_COMPLETE', true);
    const err = await rejection(nested(client, { second: true }));
    const updates = client.send.mock.calls.filter(
      (c) => c[0]._name === 'CreateChangeSet' && c[0].input['ChangeSetType'] === 'UPDATE'
    );
    expect(updates).toEqual([]);
    expect(puts).toBe(2);
    expect(ruleIds().sort()).toEqual([OWN.Id, 'foreign'].sort());
    expect(err.message).toContain('taking the notification rules of Notif2 off bucket other-bucket before phase 2 failed');
    expect(err.message).toContain('cdkd put back the notification rules of Notif on bucket shared-bucket');
    // The nested resume tail, as the last step.
    expect(err.message).toContain('cdkd state orphan');
  });
});

describe('nested export: the bucket rules in every recovery (go-to-k/cdkd#7491)', () => {
  it('stops between two buckets on an interrupt, and puts the first one back', async () => {
    const touched: string[] = [];
    s3Send.mockImplementation(async (cmd) => {
      const c = cmd as { cmdName: string; input: Record<string, unknown> };
      touched.push(`${c.cmdName}:${String(c.input['Bucket'])}`);
      if (c.cmdName === 'Get') return { ...bucketConfig };
      bucketConfig = c.input['NotificationConfiguration'] as Record<string, unknown>;
      if (touched.filter((t) => t.startsWith('Put')).length === 1) process.emit('SIGINT', 'SIGINT');
      return {};
    });
    const err = await rejection(nested(cfn(() => 'IMPORT_COMPLETE', true), { second: true }));
    expect(err).toBeInstanceOf(ExportInterruptedError);
    expect(touched.some((t) => t.endsWith(':other-bucket'))).toBe(false);
    expect(ruleIds().sort()).toEqual([OWN.Id, 'foreign'].sort());
  });

  it('names them in a force-quit', async () => {
    s3Send.mockImplementation(async () => {
      process.emit('SIGINT', 'SIGINT');
      process.emit('SIGINT', 'SIGINT');
      return { ...bucketConfig };
    });
    await nested(cfn(() => 'IMPORT_COMPLETE', true)).catch(() => undefined);
    expect(exitSpy).toHaveBeenCalledWith(130);
    expect(stderr).toContain(`take every notification rule whose Id starts with ${CDKD_ID}-`);
  });

  it('names them in a pre-delete failure', async () => {
    onIamDelete = () => {
      throw new Error('AccessDenied');
    };
    const err = await rejection(nested(cfn(() => 'IMPORT_COMPLETE', true), { policy: true }));
    expect(err.message).toContain('pre-delete of Pol');
    expect(s3Send).not.toHaveBeenCalled();
    expect(err.message).toContain(`take every notification rule whose Id starts with ${CDKD_ID}-`);
  });

  it('names them in the resume steps of an export stopped after its IMPORT', async () => {
    const guard = armExportInterruptGuard({
      lockManager: { releaseLock: vi.fn(async () => undefined) },
      recovery: {},
      stage: { forceQuit: () => '' },
    });
    try {
      waitStackImport.mockImplementation(async () => {
        process.emit('SIGINT', 'SIGINT');
        return { state: 'SUCCESS' };
      });
      const err = await rejection(nested(cfn(() => 'IMPORT_COMPLETE', true), { guard }));
      expect(s3Send).not.toHaveBeenCalled();
      expect(err.message).toContain(`take every notification rule whose Id starts with ${CDKD_ID}-`);
    } finally {
      guard.dispose();
    }
  });
});

describe('force-quit counts bucket rules apart (go-to-k/cdkd#7491)', () => {
  const bucketEntry = {
    logicalId: 'Notif',
    kind: 'bucket-notification' as const,
    bucket: 'shared-bucket',
    region: 'us-east-1',
    idPrefix: `${CDKD_ID}-`,
    rules: { LambdaFunctionConfigurations: [OWN] },
  };
  const policyEntry = {
    logicalId: 'Pol',
    kind: 'role' as const,
    principal: 'RoleA',
    policyName: 'PolicyA',
    document: '{}',
  };
  it.each([
    [[bucketEntry], 'Force-quit: the notification rules of 1 bucket(s) the export removed'],
    [
      [policyEntry, bucketEntry],
      'Force-quit: the 1 policy(ies) and the notification rules of 1 bucket(s) the export removed',
    ],
  ])('%#', (journal, expected) => {
    const watch = watchPutBackInterrupt({ journal, forceQuit: () => '', releaseLocks: vi.fn() });
    try {
      process.emit('SIGINT', 'SIGINT');
      process.emit('SIGINT', 'SIGINT');
      expect(exitSpy).toHaveBeenCalledWith(130);
      expect(stderr).toContain(expected);
    } finally {
      watch.dispose();
    }
  });
});
