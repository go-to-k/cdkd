/**
 * go-to-k/cdkd#7491: before phase 2 CREATEs an unmanaged
 * `Custom::S3BucketNotifications`, the export takes the rules it wrote off
 * the bucket (their Id starts with the StackId cdkd sent), and a failure puts
 * back each one the bucket no longer holds. The module, driven directly.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const sink = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...sink, child: () => sink }) };
});

const s3Send = vi.hoisted(() => vi.fn<(cmd: unknown) => Promise<unknown>>());
const s3Regions = vi.hoisted(() => [] as unknown[]);
vi.mock('@aws-sdk/client-s3', async () => {
  const real = await vi.importActual<Record<string, unknown>>('@aws-sdk/client-s3');
  class Cmd {
    constructor(public input: Record<string, unknown>) {}
  }
  return {
    ...real,
    S3Client: class {
      constructor(cfg: { region?: unknown }) {
        s3Regions.push(cfg.region);
      }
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

const cfnCommands = vi.hoisted(() => ({
  DescribeStacksCommand: class {
    readonly _name = 'DescribeStacks';
    constructor(public readonly input: Record<string, unknown>) {}
  },
}));
vi.mock('@aws-sdk/client-cloudformation', async () => {
  const real = await vi.importActual<Record<string, unknown>>('@aws-sdk/client-cloudformation');
  return { ...real, ...cfnCommands };
});

import {
  bucketReleaseFailureError,
  bucketsHoldPrefix,
  planBucketNotificationReleases,
  releaseBucketNotificationRules,
  putBackBucketNotificationRules,
} from '../../../src/cli/commands/export/bucket-notification-release.js';
import {
  forceQuitPhase2Lines,
  preDeleteFailureError,
  putBackPreDeleted,
} from '../../../src/cli/commands/export/phase2-recovery.js';
import type {
  PreDeleteJournal,
  ReleasedBucketNotificationRules,
} from '../../../src/cli/commands/export/pre-delete-restore.js';
import type { ResourceState } from '../../../src/types/state.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';

type Sent = { cmdName: 'Get' | 'Put'; input: Record<string, unknown> };
const CDKD_ID = 'arn:aws:cloudformation:us-east-1:111111111111:stack/MyStack/cdkd-uuid';
const OWN = `${CDKD_ID}-12345`;
const lambdaRule = (id: string, prefix = 'in/') => ({
  Id: id,
  LambdaFunctionArn: 'arn:aws:lambda:us-east-1:111111111111:function:fn',
  Events: ['s3:ObjectCreated:*'],
  Filter: { Key: { FilterRules: [{ Name: 'Prefix', Value: prefix }] } },
});
const FOREIGN_LAMBDA = lambdaRule('other-stack-rule', 'other/');
const FOREIGN_QUEUE = {
  Id: 'queue-rule',
  QueueArn: 'arn:aws:sqs:us-east-1:111111111111:q',
  Events: ['s3:ObjectRemoved:*'],
};

/** S3 holding `config`; each Put replaces it. */
function bucket(config: Record<string, unknown>): { current: () => Record<string, unknown> } {
  let current = config;
  s3Send.mockImplementation(async (cmd) => {
    const c = cmd as Sent;
    if (c.cmdName === 'Get') return { ...current, $metadata: {} };
    current = c.input['NotificationConfiguration'] as Record<string, unknown>;
    return {};
  });
  return { current: () => current };
}
const puts = (): Sent[] =>
  s3Send.mock.calls.map((c) => c[0] as Sent).filter((c) => c.cmdName === 'Put');

const record = (properties: Record<string, unknown>, stackId?: string): ResourceState =>
  ({
    physicalId: 'Notif',
    resourceType: 'Custom::S3BucketNotifications',
    properties,
    attributes: {},
    dependencies: [],
    ...(stackId !== undefined && { customResourceStackId: stackId }),
  }) as unknown as ResourceState;

const create = [{ logicalId: 'Notif', resourceType: 'Custom::S3BucketNotifications' }];
const release = {
  logicalId: 'Notif',
  bucket: 'shared-bucket',
  region: 'us-east-1',
  idPrefix: `${CDKD_ID}-`,
};

beforeEach(() => {
  s3Regions.length = 0;
});

describe('planBucketNotificationReleases (go-to-k/cdkd#7491)', () => {
  const account = vi.fn(async (region?: string) => ({
    accountId: '222222222222',
    region: region ?? 'x',
    partition: 'aws',
  }));

  it('takes the recorded StackId as the prefix, with no account lookup', async () => {
    const out = await planBucketNotificationReleases(
      create,
      { Notif: record({ BucketName: 'shared-bucket', Managed: false }, CDKD_ID) },
      'us-east-1',
      account
    );
    expect(out).toEqual([release]);
    expect(account).not.toHaveBeenCalled();
  });

  it('takes the legacy synthetic StackId a record without one was sent', async () => {
    const out = await planBucketNotificationReleases(
      create,
      { Notif: record({ BucketName: 'shared-bucket', Managed: 'false' }) },
      'eu-west-1',
      account
    );
    expect(out).toEqual([
      {
        logicalId: 'Notif',
        bucket: 'shared-bucket',
        region: 'eu-west-1',
        idPrefix: 'arn:aws:cloudformation:eu-west-1:222222222222:stack/cdkd-Notif/cdkd-',
        // No recorded configuration: no rule is known to be this stack's.
        contentKeys: [],
      },
    ]);
  });

  it("keeps a legacy record's content, so another stack's same-prefix rule is not taken", async () => {
    const [legacy] = await planBucketNotificationReleases(
      create,
      {
        Notif: record({
          BucketName: 'shared-bucket',
          Managed: false,
          NotificationConfiguration: {
            LambdaFunctionConfigurations: [
              {
                Events: ['s3:ObjectCreated:*'],
                LambdaFunctionArn: 'arn:aws:lambda:us-east-1:111111111111:function:fn',
                Filter: { Key: { FilterRules: [{ Name: 'prefix', Value: 'in/' }] } },
              },
            ],
          },
        }),
      },
      'us-east-1',
      account
    );
    const prefix = 'arn:aws:cloudformation:us-east-1:222222222222:stack/cdkd-Notif/cdkd-';
    expect(legacy!.idPrefix).toBe(prefix);
    // Two stacks with the logical id `Notif` share the legacy prefix.
    const mine = lambdaRule(`${prefix}1`);
    const theirs = {
      ...lambdaRule(`${prefix}2`),
      LambdaFunctionArn: 'arn:aws:lambda:us-east-1:111111111111:function:other-stack-fn',
    };
    const b = bucket({ LambdaFunctionConfigurations: [mine, theirs] });
    const journal: PreDeleteJournal = [];
    await releaseBucketNotificationRules({ releases: [legacy!], journal });
    expect(b.current()).toEqual({ LambdaFunctionConfigurations: [theirs] });
    expect(journal).toHaveLength(1);
  });

  it('leaves a managed notification, and every other type, alone', async () => {
    const out = await planBucketNotificationReleases(
      [...create, { logicalId: 'Other', resourceType: 'Custom::Foo' }],
      {
        Notif: record({ BucketName: 'b', Managed: true }, CDKD_ID),
        Other: record({ BucketName: 'b', Managed: false }, CDKD_ID),
      },
      'us-east-1',
      account
    );
    expect(out).toEqual([]);
    // `Managed` absent is managed, as the handler reads it.
    expect(
      await planBucketNotificationReleases(
        create,
        { Notif: record({ BucketName: 'b' }, CDKD_ID) },
        'us-east-1',
        account
      )
    ).toEqual([]);
  });

  it('refuses a record with no bucket name before anything changes', async () => {
    await expect(
      planBucketNotificationReleases(
        create,
        { Notif: record({ Managed: false }, CDKD_ID) },
        'us-east-1',
        account
      )
    ).rejects.toThrow(/records no bucket name/);
  });
});

describe('releaseBucketNotificationRules (go-to-k/cdkd#7491)', () => {
  it("takes off only the stack's own rules, keeping foreign rules and EventBridge", async () => {
    const b = bucket({
      LambdaFunctionConfigurations: [lambdaRule(OWN), FOREIGN_LAMBDA],
      QueueConfigurations: [FOREIGN_QUEUE],
      EventBridgeConfiguration: {},
    });
    const journal: PreDeleteJournal = [];
    await releaseBucketNotificationRules({ releases: [release], journal });
    expect(b.current()).toEqual({
      LambdaFunctionConfigurations: [FOREIGN_LAMBDA],
      QueueConfigurations: [FOREIGN_QUEUE],
      EventBridgeConfiguration: {},
    });
    expect(puts()[0]!.input).toMatchObject({
      Bucket: 'shared-bucket',
      SkipDestinationValidation: true,
    });
    expect(journal).toEqual([
      {
        logicalId: 'Notif',
        kind: 'bucket-notification',
        bucket: 'shared-bucket',
        region: 'us-east-1',
        idPrefix: `${CDKD_ID}-`,
        rules: { LambdaFunctionConfigurations: [lambdaRule(OWN)] },
      },
    ]);
    expect(s3Regions).toEqual(['us-east-1']);
  });

  it('drops a list left empty', async () => {
    const b = bucket({ LambdaFunctionConfigurations: [lambdaRule(OWN)] });
    await releaseBucketNotificationRules({ releases: [release], journal: [] });
    expect(b.current()).toEqual({});
  });

  it('leaves a bucket holding none of its rules alone, journaling nothing', async () => {
    bucket({ LambdaFunctionConfigurations: [FOREIGN_LAMBDA] });
    const journal: PreDeleteJournal = [];
    await releaseBucketNotificationRules({ releases: [release], journal });
    expect(puts()).toEqual([]);
    expect(journal).toEqual([]);
  });

  it('journals before the write, so a write that fails is still put back', async () => {
    s3Send.mockImplementation(async (cmd) => {
      if ((cmd as Sent).cmdName === 'Get') return { LambdaFunctionConfigurations: [lambdaRule(OWN)] };
      throw new Error('boom');
    });
    const journal: PreDeleteJournal = [];
    await expect(
      releaseBucketNotificationRules({ releases: [release], journal })
    ).rejects.toThrow('boom');
    expect(journal).toHaveLength(1);
  });

  it('stops before the next bucket once asked', async () => {
    bucket({ LambdaFunctionConfigurations: [lambdaRule(OWN)] });
    await releaseBucketNotificationRules({
      releases: [release],
      journal: [],
      stop: () => true,
    });
    expect(s3Send).not.toHaveBeenCalled();
  });
});

const journaled: ReleasedBucketNotificationRules = {
  logicalId: 'Notif',
  kind: 'bucket-notification',
  bucket: 'shared-bucket',
  region: 'us-east-1',
  idPrefix: `${CDKD_ID}-`,
  rules: { LambdaFunctionConfigurations: [lambdaRule(OWN)] },
};

describe('putBackBucketNotificationRules (go-to-k/cdkd#7491)', () => {
  it('adds back an absent rule over the CURRENT configuration', async () => {
    const added = lambdaRule('added-since', 'later/');
    const b = bucket({ LambdaFunctionConfigurations: [FOREIGN_LAMBDA, added], EventBridgeConfiguration: {} });
    const out = await putBackBucketNotificationRules([journaled]);
    expect(out.failed).toEqual([]);
    expect(b.current()).toEqual({
      LambdaFunctionConfigurations: [FOREIGN_LAMBDA, added, lambdaRule(OWN)],
      EventBridgeConfiguration: {},
    });
    expect(puts()[0]!.input['SkipDestinationValidation']).toBe(true);
  });

  it('adds nothing a rule with the same content already covers (phase 2 left its own)', async () => {
    bucket({ LambdaFunctionConfigurations: [lambdaRule(`${CFN_ID}-9`)] });
    const out = await putBackBucketNotificationRules([journaled]);
    expect(out.unchanged).toEqual([journaled]);
    expect(puts()).toEqual([]);
  });

  it('bucketsHoldPrefix: true only when every bucket holds a rule under the prefix', async () => {
    bucket({ LambdaFunctionConfigurations: [lambdaRule(`${CFN_ID}-9`, 'changed/')] });
    expect(await bucketsHoldPrefix([journaled], `${CFN_ID}-`)).toBe(true);
    bucket({ LambdaFunctionConfigurations: [FOREIGN_LAMBDA] });
    expect(await bucketsHoldPrefix([journaled], `${CFN_ID}-`)).toBe(false);
    s3Send.mockImplementation(async () => {
      throw new Error('denied');
    });
    expect(await bucketsHoldPrefix([journaled], `${CFN_ID}-`)).toBeUndefined();
  });

  it("reads and writes in the entry's region", async () => {
    bucket({});
    await putBackBucketNotificationRules([{ ...journaled, region: 'eu-west-1' }]);
    expect(s3Regions).toEqual(['eu-west-1']);
  });

  it('writes nothing when every rule is already there', async () => {
    bucket({ LambdaFunctionConfigurations: [lambdaRule(OWN)] });
    const out = await putBackBucketNotificationRules([journaled]);
    expect(out.unchanged).toEqual([journaled]);
    expect(puts()).toEqual([]);
  });

  it('returns a failure by its error class', async () => {
    s3Send.mockImplementation(async () => {
      const e = new Error('nope');
      e.name = 'AccessDenied';
      throw e;
    });
    const out = await putBackBucketNotificationRules([journaled]);
    expect(out.restored).toEqual([]);
    expect(out.failed).toHaveLength(1);
  });
});

/** A CloudFormation client whose DescribeStacks answers `status`. */
const CFN_ID = 'arn:aws:cloudformation:us-east-1:111111111111:stack/MyStack/cfn-uuid';
function cfn(status: string) {
  return {
    send: vi.fn(async () => ({ Stacks: [{ StackStatus: status, StackId: CFN_ID }] })),
  } as unknown as AwsClients['cloudFormation'];
}

describe('putBackPreDeleted with bucket rules (go-to-k/cdkd#7491)', () => {
  it('puts them back before phase 2 was submitted (no stack wait)', async () => {
    const b = bucket({});
    const out = await putBackPreDeleted({ journal: [journaled], recreate: [] });
    expect(b.current()).toEqual({ LambdaFunctionConfigurations: [lambdaRule(OWN)] });
    expect(out.text).toContain('cdkd put back the notification rules of Notif on bucket shared-bucket');
    expect(out.restored).toBe(0);
  });

  it('puts them back once the rollback settled', async () => {
    const b = bucket({});
    const out = await putBackPreDeleted({
      journal: [journaled],
      recreate: [],
      stack: { cfnClient: cfn('UPDATE_ROLLBACK_COMPLETE'), cfnStackName: 'MyStack' },
    });
    expect(b.current()).toEqual({ LambdaFunctionConfigurations: [lambdaRule(OWN)] });
    expect(out.text).toContain('take them off again right before re-running it by hand');
  });

  it('puts nothing back once phase 2 completed and wrote its rules', async () => {
    // Phase 2 wrote the template's rule, which no longer matches the old one.
    bucket({ LambdaFunctionConfigurations: [lambdaRule(`${CFN_ID}-9`, 'changed/')] });
    const out = await putBackPreDeleted({
      journal: [journaled],
      recreate: [],
      stack: { cfnClient: cfn('UPDATE_COMPLETE'), cfnStackName: 'MyStack' },
    });
    expect(puts()).toEqual([]);
    expect(out.phase2Completed).toBe(true);
    expect(out.text).toContain('the rules it wrote are on their buckets');
    expect(out.text).not.toContain('cdkd put back');
  });

  it('puts them back on UPDATE_COMPLETE when the bucket holds no rule under the StackId', async () => {
    // A nested stack reads UPDATE_COMPLETE from its closing flip, phase 2 or not.
    const b = bucket({});
    const out = await putBackPreDeleted({
      journal: [journaled],
      recreate: [],
      stack: { cfnClient: cfn('UPDATE_COMPLETE'), cfnStackName: 'MyStack' },
    });
    expect(b.current()).toEqual({ LambdaFunctionConfigurations: [lambdaRule(OWN)] });
    expect(out.text).toContain('cdkd put back the notification rules of Notif');
    // Phase 2 did not run after all: no "completed" claim.
    expect(out.phase2Completed).toBeUndefined();
    expect(out.text).not.toContain('UPDATE_COMPLETE');
  });

  it('says the rules were not put back when the StackId cannot be read on UPDATE_COMPLETE', async () => {
    bucket({});
    const client = {
      send: vi.fn(async (cmd: { input: Record<string, unknown> }) => {
        // The settle wait reads the status; the StackId read after it fails.
        if (client.send.mock.calls.length > 1) throw new Error('throttled');
        return { Stacks: [{ StackStatus: 'UPDATE_COMPLETE', StackId: CFN_ID }], cmd };
      }),
    };
    const out = await putBackPreDeleted({
      journal: [journaled],
      recreate: [],
      stack: { cfnClient: client as unknown as AwsClients['cloudFormation'], cfnStackName: 'MyStack' },
    });
    expect(puts()).toEqual([]);
    expect(out.phase2Completed).toBe(true);
    expect(out.text).toContain('cdkd did NOT put back the notification rules of Notif');
  });

  it('says the rules were not put back when the stack did not settle', async () => {
    bucket({});
    const out = await putBackPreDeleted({
      journal: [journaled],
      recreate: [],
      stack: {
        cfnClient: cfn('UPDATE_IN_PROGRESS'),
        cfnStackName: 'MyStack',
        settle: { maxWaitMs: 0, sleep: async () => undefined },
      },
    });
    expect(s3Send).not.toHaveBeenCalled();
    expect(out.text).toContain('cdkd did NOT put back the notification rules of Notif');
    // The rule itself, to put back by hand.
    expect(out.text).toContain(
      'arn:aws:lambda:us-east-1:111111111111:function:fn on s3:ObjectCreated:*, Prefix in/'
    );
  });

  it('reports a failed put-back', async () => {
    s3Send.mockImplementation(async () => {
      throw new Error('x');
    });
    const out = await putBackPreDeleted({ journal: [journaled], recreate: [] });
    expect(out.text).toContain('cdkd could NOT put back the notification rules of Notif');
    expect(out.text).toContain('arn:aws:lambda:us-east-1:111111111111:function:fn on s3:ObjectCreated:*');
  });
});

describe('bucketReleaseFailureError (go-to-k/cdkd#7491)', () => {
  const policy = {
    logicalId: 'Pol',
    resourceType: 'AWS::IAM::Policy',
    physicalId: 'PolicyA',
    properties: { PolicyName: 'PolicyA', Roles: ['RoleA'] },
  };
  const make = (policiesPutBack: number) =>
    bucketReleaseFailureError({
      release,
      err: new Error('AccessDenied'),
      stackLabel: '',
      releases: [release],
      putBackText: '',
      recreate: [policy],
      policiesPutBack,
      phase2Step: 'Run the phase-2 UPDATE:\n       aws cloudformation create-change-set\n',
      finish: 'Clean up.',
    }).message;

  it('lists the inline-policy deletes when the put-back re-attached them', () => {
    const msg = make(1);
    expect(msg).toContain('taking the notification rules of Notif off bucket shared-bucket before phase 2 failed');
    expect(msg).toContain('2. Delete the inline IAM policies by hand:');
    expect(msg).toContain('aws iam delete-role-policy');
    expect(msg).toContain(`take every notification rule whose Id starts with ${CDKD_ID}-`);
    expect(msg).toContain('4. Clean up.');
  });

  it('lists none when nothing was re-attached', () => {
    const msg = make(0);
    expect(msg).not.toContain('aws iam delete-role-policy');
    expect(msg).toContain('3. Clean up.');
  });
});

describe('recovery text names the rules to take off (go-to-k/cdkd#7491)', () => {
  it('in the force-quit lines', () => {
    const text = forceQuitPhase2Lines({
      cfnStackName: 'MyStack',
      phase2Sent: false,
      recreate: [],
      journal: [journaled],
      releases: [release],
    });
    expect(text).toContain('Removed or replaced so far: the notification rules of Notif on bucket shared-bucket.');
    expect(text).toContain(`take every notification rule whose Id starts with ${CDKD_ID}- off bucket shared-bucket`);
  });

  it('in the pre-delete failure', () => {
    const msg = preDeleteFailureError({
      entry: {
        logicalId: 'Pol',
        resourceType: 'AWS::IAM::Policy',
        physicalId: 'PolicyA',
        properties: { PolicyName: 'PolicyA', Roles: ['RoleA'] },
      },
      err: new Error('denied'),
      cfnStackName: 'MyStack',
      recreate: [],
      putBack: { text: '', restored: 0 },
      orphan: { note: '', command: 'cdkd state orphan MyStack' },
      releases: [release],
    }).message;
    expect(msg).toContain(`take every notification rule whose Id starts with ${CDKD_ID}- off bucket shared-bucket`);
  });
});
