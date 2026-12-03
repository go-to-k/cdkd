import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { IAMClient, NoSuchEntityException } from '@aws-sdk/client-iam';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';

/**
 * go-to-k/cdkd#7632: each provider's `refuseCreateAfterReads` throws exactly
 * what its `create()` throws after a read (an inline policy name another owner
 * holds, a principal's recorded name a stranger holds, a GlobalTable shape the
 * client's region decides), sends no write, accepts the copy the replacement
 * is about to delete, and keeps `create()`'s state-replay downgrades. Clients
 * are the wire harness's: every request is captured, writes into `wire`.
 */

const { wrap } = vi.hoisted(() => ({
  wrap: async (orig: () => Promise<Record<string, unknown>>, className: string) =>
    (await import('./sdk-wire-harness.js')).wrapClientModule(await orig(), className),
}));
vi.mock('@aws-sdk/client-iam', (orig) => wrap(orig, 'IAMClient'));
vi.mock('@aws-sdk/client-dynamodb', (orig) => wrap(orig, 'DynamoDBClient'));
vi.mock('@aws-sdk/client-application-auto-scaling', (orig) =>
  wrap(orig, 'ApplicationAutoScalingClient')
);

const clients = { iam: new IAMClient({}), dynamoDB: new DynamoDBClient({}) };
vi.mock('../../../src/utils/aws-clients.js', () => ({ getAwsClients: () => clients }));

import { calls, record, setOutputOverrides, wire, REGION } from './sdk-wire-harness.js';
import { withStackRecords, type StackRecordsView } from '../../../src/deployment/stack-records-scope.js';
import { RECORDED_IDENTITY_REREAD_DELAY_MS } from '../../../src/provisioning/recorded-identity.js';
import { IAMPolicyProvider } from '../../../src/provisioning/providers/iam-policy-provider.js';
import { IAMInstanceProfileProvider } from '../../../src/provisioning/providers/iam-instance-profile-provider.js';
import { IAMUserGroupProvider } from '../../../src/provisioning/providers/iam-user-group-provider.js';
import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import type {
  RefuseCreateAfterReadsContext,
  ResourceProvider,
} from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const DOC = {
  Version: '2012-10-17',
  Statement: [{ Effect: 'Allow', Action: 's3:GetObject', Resource: '*' }],
};
const HELD = encodeURIComponent(JSON.stringify({ Version: '2012-10-17', Statement: [] }));

/** A role `r1` already holding an inline policy named `pol`. */
const roleHoldsPol = (): void =>
  setOutputOverrides({ GetRolePolicyCommand: () => ({ PolicyDocument: HELD }) });

/** Records whose ids the live reads (answering `...STRANGER`) do not match. */
function strangerView(): StackRecordsView {
  const records: Record<string, ResourceState> = {
    MyRole: {
      resourceType: 'AWS::IAM::Role',
      physicalId: 'r1',
      properties: {},
      attributes: { RoleId: 'AROARECORDED' },
    } as unknown as ResourceState,
    MyGroup: {
      resourceType: 'AWS::IAM::Group',
      physicalId: 'g1',
      properties: {},
      attributes: { GroupId: 'AGPARECORDED' },
    } as unknown as ResourceState,
  };
  return { live: () => Object.entries(records), survivors: () => Object.entries(records) };
}
const strangers = (): void =>
  setOutputOverrides({
    GetRoleCommand: () => ({ Role: { RoleId: 'AROASTRANGER' } }),
    GetGroupCommand: () => ({ Group: { GroupId: 'AGPASTRANGER' } }),
  });

/** Run `fn`, driving the identity compare's re-read wait on fake timers. */
async function driven<T>(fn: () => Promise<T>): Promise<T> {
  let settled = false;
  const run = fn().finally(() => {
    settled = true;
  });
  while (!settled) await vi.advanceTimersByTimeAsync(RECORDED_IDENTITY_REREAD_DELAY_MS);
  return run;
}

/** What `create()` throws, and what the hook throws, each with its writes. */
async function bothSides(
  p: ResourceProvider,
  resourceType: string,
  bag: Record<string, unknown>,
  arm: () => void,
  context: RefuseCreateAfterReadsContext | undefined,
  view?: StackRecordsView
): Promise<{ created: string | undefined; hooked: string | undefined; hookWrites: string[] }> {
  return withStackRecords(view, async () => {
    const created = await driven(() =>
      record(() => {
        arm();
        return p.create('L', resourceType, structuredClone(bag), context);
      })
    );
    const hookedOutcome = await driven(() =>
      record(() => {
        arm();
        return p.refuseCreateAfterReads!('L', resourceType, structuredClone(bag), context);
      })
    );
    return {
      created: created.threw ? created.message : undefined,
      hooked: hookedOutcome.threw ? hookedOutcome.message : undefined,
      hookWrites: hookedOutcome.threw ? [...wire] : hookedOutcome.wire.split('\n').filter(Boolean),
    };
  });
}

// Fake timers throughout: the identity compare re-reads after a wait.
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  setOutputOverrides(undefined);
  vi.useRealTimers();
});

describe('AWS::IAM::Policy refuseCreateAfterReads (#7632)', () => {
  const bag = { PolicyName: 'pol', PolicyDocument: DOC, Roles: ['r1'] };

  it("refuses another owner's inline policy name with create()'s message, sending no write", async () => {
    const sides = await bothSides(new IAMPolicyProvider(), 'AWS::IAM::Policy', bag, roleHoldsPol, undefined);
    expect(sides.created).toMatch(/The policy pol already exists on the role r1/);
    expect(sides.hooked).toBe(sides.created);
    expect(sides.hookWrites).toEqual([]);
    expect(calls).toEqual([expect.stringMatching(/^GetRolePolicyCommand /)]);
  });

  it('refuses it on a state replay too, as create() does', async () => {
    const sides = await bothSides(new IAMPolicyProvider(), 'AWS::IAM::Policy', bag, roleHoldsPol, {
      replayingState: true,
    });
    expect(sides.created).toMatch(/already exists on the role r1/);
    expect(sides.hooked).toBe(sides.created);
  });

  // The replay exemption: a replayed journal's write holding the name is this
  // stack's own on a state replay, for the hook as for create().
  it("accepts a name a replayed journal write holds on a state replay, as create() does", async () => {
    const view: StackRecordsView = {
      live: () => [],
      survivors: () => [],
      journaledWrites: () => [
        {
          resourceType: 'AWS::IAM::Policy',
          physicalId: 'pol',
          properties: { PolicyName: 'pol', PolicyDocument: DOC, Roles: ['r1'] },
        },
      ],
    };
    const sides = await bothSides(
      new IAMPolicyProvider(),
      'AWS::IAM::Policy',
      bag,
      roleHoldsPol,
      { replayingState: true },
      view
    );
    expect(sides.created).toBeUndefined();
    expect(sides.hooked).toBeUndefined();
    expect(sides.hookWrites).toEqual([]);
  });

  it('accepts the name when the copy the replacement deletes next holds it', async () => {
    const p = new IAMPolicyProvider();
    roleHoldsPol();
    const outcome = await record(() =>
      p.refuseCreateAfterReads!('L', 'AWS::IAM::Policy', structuredClone(bag), {
        replacedPhysicalId: 'pol',
        replacedProperties: { PolicyName: 'pol', PolicyDocument: DOC, Roles: ['R1'] },
      })
    );
    expect(outcome).toEqual({ threw: false, wire: '' });
  });

  // A Type change from the standalone inline policy kind (the M1 case of
  // #7659's review): the old AWS::IAM::RolePolicy holds the same name on the
  // same role, and the delete-first arm deletes it next, as CloudFormation's
  // replacement would.
  it('accepts the name an old AWS::IAM::RolePolicy of this logical id holds across a Type change', async () => {
    const p = new IAMPolicyProvider();
    roleHoldsPol();
    const outcome = await record(() =>
      p.refuseCreateAfterReads!('L', 'AWS::IAM::Policy', structuredClone(bag), {
        replacedPhysicalId: 'pol',
        replacedResourceType: 'AWS::IAM::RolePolicy',
        replacedProperties: { PolicyName: 'pol', PolicyDocument: DOC, RoleName: 'R1' },
      })
    );
    expect(outcome).toEqual({ threw: false, wire: '' });
  });

  it('still refuses across a Type change when the old copy held the name on another role', async () => {
    const p = new IAMPolicyProvider();
    roleHoldsPol();
    const outcome = await record(() =>
      p.refuseCreateAfterReads!('L', 'AWS::IAM::Policy', structuredClone(bag), {
        replacedPhysicalId: 'pol',
        replacedResourceType: 'AWS::IAM::RolePolicy',
        replacedProperties: { PolicyName: 'pol', PolicyDocument: DOC, RoleName: 'r2' },
      })
    );
    expect(outcome).toMatchObject({ threw: true });
    expect((outcome as { message: string }).message).toMatch(/already exists on the role r1/);
  });

  it('still refuses when the replaced copy held the name on another principal only', async () => {
    const p = new IAMPolicyProvider();
    roleHoldsPol();
    const outcome = await record(() =>
      p.refuseCreateAfterReads!('L', 'AWS::IAM::Policy', structuredClone(bag), {
        replacedPhysicalId: 'pol',
        replacedProperties: { PolicyName: 'pol', PolicyDocument: DOC, Roles: ['r2'] },
      })
    );
    expect(outcome).toMatchObject({ threw: true });
    expect((outcome as { message: string }).message).toMatch(/already exists on the role r1/);
  });

  it("refuses a stranger under a principal's recorded name with create()'s message", async () => {
    const sides = await bothSides(
      new IAMPolicyProvider(),
      'AWS::IAM::Policy',
      bag,
      strangers,
      undefined,
      strangerView()
    );
    expect(sides.created).toMatch(/Cannot attach .* to IAM role MyRole \(its RoleId differs\)/);
    expect(sides.hooked).toBe(sides.created);
    expect(sides.hookWrites).toEqual([]);
  });

  it('passes where create() reaches its first write', async () => {
    const absent = (): never => {
      throw new NoSuchEntityException({ message: 'none', $metadata: {} });
    };
    const p = new IAMPolicyProvider();
    setOutputOverrides({ GetRolePolicyCommand: absent });
    const outcome = await record(() =>
      p.refuseCreateAfterReads!('L', 'AWS::IAM::Policy', structuredClone(bag))
    );
    expect(outcome).toEqual({ threw: false, wire: '' });
  });
});

describe('AWS::IAM::InstanceProfile refuseCreateAfterReads (#7632)', () => {
  it("refuses a stranger under a role's recorded name with create()'s message", async () => {
    const sides = await bothSides(
      new IAMInstanceProfileProvider(),
      'AWS::IAM::InstanceProfile',
      { InstanceProfileName: 'ip', Roles: ['r1'] },
      strangers,
      { replacedPhysicalId: 'ip', replacedProperties: { InstanceProfileName: 'ip', Roles: ['r1'] } },
      strangerView()
    );
    expect(sides.created).toMatch(/to IAM role MyRole \(its RoleId differs\)/);
    expect(sides.hooked).toBe(sides.created);
    expect(sides.hookWrites).toEqual([]);
  });

  it('passes where the role is the recorded one', async () => {
    const p = new IAMInstanceProfileProvider();
    setOutputOverrides({ GetRoleCommand: () => ({ Role: { RoleId: 'AROARECORDED' } }) });
    const outcome = await withStackRecords(strangerView(), () =>
      record(() =>
        p.refuseCreateAfterReads!('L', 'AWS::IAM::InstanceProfile', {
          InstanceProfileName: 'ip',
          Roles: ['r1'],
        })
      )
    );
    expect(outcome).toEqual({ threw: false, wire: '' });
  });
});

describe('AWS::IAM::User refuseCreateAfterReads (#7632)', () => {
  it("refuses a stranger under a group's recorded name with create()'s message", async () => {
    const sides = await bothSides(
      new IAMUserGroupProvider(),
      'AWS::IAM::User',
      { UserName: 'u', Groups: ['g1'] },
      strangers,
      undefined,
      strangerView()
    );
    expect(sides.created).toMatch(/to IAM group MyGroup \(its GroupId differs\)/);
    expect(sides.hooked).toBe(sides.created);
    expect(sides.hookWrites).toEqual([]);
  });

  it('reads nothing for an AWS::IAM::Group, whose create reads nothing first', async () => {
    const p = new IAMUserGroupProvider();
    const outcome = await withStackRecords(strangerView(), () =>
      record(() => p.refuseCreateAfterReads!('L', 'AWS::IAM::Group', { GroupName: 'g1' }))
    );
    expect(outcome).toEqual({ threw: false, wire: '' });
    expect(calls).toEqual([]);
  });
});

describe('AWS::DynamoDB::GlobalTable refuseCreateAfterReads (#7632)', () => {
  // A cross-region replica carrying a ResourcePolicy: refused on a template
  // create, decided by the client's region.
  const bag = {
    TableName: 't',
    BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
    StreamSpecification: { StreamViewType: 'NEW_AND_OLD_IMAGES' },
    Replicas: [
      { Region: REGION },
      {
        Region: 'eu-west-1',
        ResourcePolicy: { PolicyDocument: { Version: '2012-10-17', Statement: [] } },
      },
    ],
  };

  it("refuses the region-decided shape with create()'s message, sending nothing", async () => {
    const sides = await bothSides(
      new DynamoDBGlobalTableProvider(),
      'AWS::DynamoDB::GlobalTable',
      bag,
      () => setOutputOverrides(undefined),
      undefined
    );
    expect(sides.created).toMatch(/Replicas\[\]\.ResourcePolicy cannot be set in the deploy that creates/);
    expect(sides.hooked).toBe(sides.created);
    expect(sides.hookWrites).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('lets a state replay through, as create() tries the policy then', async () => {
    const p = new DynamoDBGlobalTableProvider();
    const outcome = await record(() =>
      p.refuseCreateAfterReads!('L', 'AWS::DynamoDB::GlobalTable', structuredClone(bag), {
        replayingState: true,
      })
    );
    expect(outcome).toEqual({ threw: false, wire: '' });
  });

  it("decides a state replay as create() does: both accept, with the same warnings", async () => {
    // A replayed record whose GlobalSecondaryIndexes is not an array, and a
    // cross-region replica overriding an index: on a state replay the region-
    // decided plan omits the block and withdraws the override, warning for
    // each. The hook must say exactly what create() says, nothing more.
    const replayBag = {
      ...structuredClone(bag),
      GlobalSecondaryIndexes: 'not-an-array',
      Replicas: [
        { Region: REGION },
        {
          Region: 'eu-west-1',
          GlobalSecondaryIndexes: [
            { IndexName: 'gsi', ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 10 } },
          ],
        },
      ],
    };
    const p = new DynamoDBGlobalTableProvider();
    const warn = vi.spyOn((p as unknown as { logger: { warn: () => void } }).logger, 'warn');
    let createWarnings: string[] = [];
    const sides = await bothSides(
      p,
      'AWS::DynamoDB::GlobalTable',
      replayBag,
      () => {
        // Collected between the two calls: create()'s, then the hook's.
        createWarnings = warn.mock.calls.map((c) => String((c as unknown[])[0]));
        warn.mockClear();
        // The table and its replicas settle at once.
        setOutputOverrides({
          DescribeTableCommand: () => ({
            Table: {
              TableName: 't',
              TableStatus: 'ACTIVE',
              TableArn: `arn:aws:dynamodb:${REGION}:123456789012:table/t`,
              Replicas: [
                { RegionName: REGION, ReplicaStatus: 'ACTIVE' },
                { RegionName: 'eu-west-1', ReplicaStatus: 'ACTIVE' },
              ],
            },
          }),
        });
      },
      { replayingState: true }
    );
    const hookWarnings = warn.mock.calls.map((c) => String((c as unknown[])[0]));
    expect(sides.created).toBeUndefined();
    expect(sides.hooked).toBeUndefined();
    expect(sides.hookWrites).toEqual([]);
    expect(hookWarnings).toEqual([
      expect.stringMatching(/Omitting the malformed block, so this create carries NO indexes/),
      expect.stringMatching(/omitting the GlobalSecondaryIndexes overrides of replica\(s\) eu-west-1/),
    ]);
    // create() says the same two lines, in the same order, before its writes.
    expect(createWarnings.slice(0, hookWarnings.length)).toEqual(hookWarnings);
  });

  it('passes a replica set the region allows', async () => {
    const p = new DynamoDBGlobalTableProvider();
    const outcome = await record(() =>
      p.refuseCreateAfterReads!('L', 'AWS::DynamoDB::GlobalTable', {
        ...structuredClone(bag),
        Replicas: [{ Region: REGION }, { Region: 'eu-west-1' }],
      })
    );
    expect(outcome).toEqual({ threw: false, wire: '' });
  });
});
