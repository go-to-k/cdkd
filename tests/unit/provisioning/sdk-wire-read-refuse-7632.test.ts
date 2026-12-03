import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { IAMClient } from '@aws-sdk/client-iam';

/**
 * go-to-k/cdkd#7632: the wire harness's create probes answer every read from
 * its output schema, so no probe meets a read that TRIPS a refusal (another
 * owner holding an inline policy's name, or a principal's recorded name). This
 * arms those answers per provider, so `refuseCreateMismatch`'s read-then-refuse
 * branch sees the class: `create()` refuses after its reads and before any
 * write, and `refuseCreateAfterReads`, awaited with the same armed reads, must
 * throw the same message and send no write — on the template pass and on a
 * state replay alike. A provider without the hook is reported, so the fence is
 * not vacuous.
 */

const { wrap } = vi.hoisted(() => ({
  wrap: async (orig: () => Promise<Record<string, unknown>>, className: string) =>
    (await import('./sdk-wire-harness.js')).wrapClientModule(await orig(), className),
}));
vi.mock('@aws-sdk/client-iam', (orig) => wrap(orig, 'IAMClient'));

const clients = { iam: new IAMClient({}) };
vi.mock('../../../src/utils/aws-clients.js', () => ({ getAwsClients: () => clients }));

import {
  record,
  refuseCreateMismatch,
  setOutputOverrides,
  type Bag,
  type Outcome,
} from './sdk-wire-harness.js';
import { withStackRecords, type StackRecordsView } from '../../../src/deployment/stack-records-scope.js';
import { RECORDED_IDENTITY_REREAD_DELAY_MS } from '../../../src/provisioning/recorded-identity.js';
import { IAMPolicyProvider } from '../../../src/provisioning/providers/iam-policy-provider.js';
import { IAMManagedPolicyProvider } from '../../../src/provisioning/providers/iam-managed-policy-provider.js';
import { IAMInstanceProfileProvider } from '../../../src/provisioning/providers/iam-instance-profile-provider.js';
import { IAMUserGroupProvider } from '../../../src/provisioning/providers/iam-user-group-provider.js';
import type { CreateContext, ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const DOC = {
  Version: '2012-10-17',
  Statement: [{ Effect: 'Allow', Action: 's3:GetObject', Resource: '*' }],
};

/** A stack whose in-stack principals carry recorded ids the live reads do not answer. */
function strangerHeldView(): StackRecordsView {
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
    MyUser: {
      resourceType: 'AWS::IAM::User',
      physicalId: 'u1',
      properties: {},
      attributes: { UserId: 'AIDARECORDED' },
    } as unknown as ResourceState,
  };
  return { live: () => Object.entries(records), survivors: () => Object.entries(records) };
}

interface ArmCase {
  name: string;
  resourceType: string;
  provider: () => ResourceProvider;
  bag: Bag;
  /** Answers the reads with what trips the refusal. */
  arm: () => void;
  /** The stack records the compare reads, when the refusal needs them. */
  view?: () => StackRecordsView;
  says: RegExp;
}

const CASES: ArmCase[] = [
  {
    name: 'a role holds the inline policy name from another owner (#7432)',
    resourceType: 'AWS::IAM::Policy',
    provider: () => new IAMPolicyProvider(),
    bag: { PolicyName: 'pol', PolicyDocument: DOC, Roles: ['r1'] },
    arm: () =>
      setOutputOverrides({
        GetRolePolicyCommand: () => ({
          PolicyDocument: encodeURIComponent(JSON.stringify({ Version: '2012-10-17' })),
        }),
      }),
    says: /The policy pol already exists on the role r1/,
  },
  {
    name: "a stranger holds a principal's recorded name (#6722)",
    resourceType: 'AWS::IAM::Policy',
    provider: () => new IAMPolicyProvider(),
    bag: { PolicyName: 'pol', PolicyDocument: DOC, Roles: ['r1'] },
    arm: () => setOutputOverrides({ GetRoleCommand: () => ({ Role: { RoleId: 'AROASTRANGER' } }) }),
    view: strangerHeldView,
    says: /Cannot attach .* to IAM role MyRole \(its RoleId differs\)/,
  },
  {
    name: "a stranger holds a principal's recorded name (#6722)",
    resourceType: 'AWS::IAM::ManagedPolicy',
    provider: () => new IAMManagedPolicyProvider(),
    bag: { ManagedPolicyName: 'mp', PolicyDocument: DOC, Users: ['u1'] },
    arm: () => setOutputOverrides({ GetUserCommand: () => ({ User: { UserId: 'AIDASTRANGER' } }) }),
    view: strangerHeldView,
    says: /Cannot attach .* to IAM user MyUser \(its UserId differs\)/,
  },
  {
    name: "a stranger holds a role's recorded name (#6722)",
    resourceType: 'AWS::IAM::InstanceProfile',
    provider: () => new IAMInstanceProfileProvider(),
    bag: { InstanceProfileName: 'ip', Roles: ['r1'] },
    arm: () => setOutputOverrides({ GetRoleCommand: () => ({ Role: { RoleId: 'AROASTRANGER' } }) }),
    view: strangerHeldView,
    says: /Cannot attach .* to IAM role MyRole \(its RoleId differs\)/,
  },
  {
    name: "a stranger holds a group's recorded name (#6722)",
    resourceType: 'AWS::IAM::User',
    provider: () => new IAMUserGroupProvider(),
    bag: { UserName: 'u', Groups: ['g1'] },
    arm: () =>
      setOutputOverrides({ GetGroupCommand: () => ({ Group: { GroupId: 'AGPASTRANGER' } }) }),
    view: strangerHeldView,
    says: /Cannot attach .* to IAM group MyGroup \(its GroupId differs\)/,
  },
  {
    name: "a stranger holds a group's recorded name (#6722)",
    resourceType: 'AWS::IAM::UserToGroupAddition',
    provider: () => new IAMUserGroupProvider(),
    bag: { GroupName: 'g1', Users: ['u2'] },
    arm: () =>
      setOutputOverrides({ GetGroupCommand: () => ({ Group: { GroupId: 'AGPASTRANGER' } }) }),
    view: strangerHeldView,
    says: /IAM group MyGroup \(its GroupId differs\)/,
  },
];

/** Run `fn`, driving the compare's re-read wait on fake timers. */
async function driven<T>(fn: () => Promise<T>): Promise<T> {
  let settled = false;
  const run = fn().finally(() => {
    settled = true;
  });
  while (!settled) await vi.advanceTimersByTimeAsync(RECORDED_IDENTITY_REREAD_DELAY_MS);
  return run;
}

/** `create()` probed and then fenced, as the wire harness's create probes are. */
async function fenced(
  c: ArmCase,
  p: ResourceProvider,
  context: CreateContext | undefined
): Promise<{ outcome: Outcome; mismatch: string | undefined }> {
  return withStackRecords(c.view?.(), async () => {
    const outcome = await driven(() =>
      record(() => {
        c.arm();
        return p.create('L', c.resourceType, structuredClone(c.bag), context);
      })
    );
    const mismatch = await driven(() =>
      refuseCreateMismatch(p, c.resourceType, c.bag, outcome, false, context, c.arm)
    );
    return { outcome, mismatch };
  });
}

describe('the wire fence sees a refusal create() makes after a read (#7632)', () => {
  afterEach(() => {
    setOutputOverrides(undefined);
    vi.useRealTimers();
  });

  const rows = CASES.flatMap((c) =>
    [
      { pass: 'template', context: undefined },
      { pass: 'state replay', context: { replayingState: true } as CreateContext },
    ].map((pass) => ({ ...c, ...pass }))
  );

  it.each(rows)('$resourceType, $name ($pass): refused by the hook alike', async (c) => {
    vi.useFakeTimers();
    const { outcome, mismatch } = await fenced(c, c.provider(), c.context);
    // The premise: create() refused after its reads, with no write sent.
    expect(outcome).toMatchObject({ threw: true });
    expect((outcome as { message: string }).message).toMatch(c.says);
    expect(mismatch).toBeUndefined();
  });

  it.each(CASES)('$resourceType, $name: a provider without the hook is reported', async (c) => {
    vi.useFakeTimers();
    const real = c.provider();
    // The same provider with the read-side hook hidden.
    const without = Object.create(real, {
      refuseCreateAfterReads: { value: undefined },
    }) as ResourceProvider;
    const { mismatch } = await fenced(c, without, undefined);
    expect(mismatch).toMatch(/refused after \d+ read\(s\) and before any write/);
    expect(mismatch).toMatch(/refuseCreateAfterReads is not implemented$/);
  });

  it.each(CASES)('$resourceType, $name: a hook that writes is reported', async (c) => {
    vi.useFakeTimers();
    const real = c.provider();
    const writing = Object.create(real, {
      refuseCreateAfterReads: {
        value: async () => {
          await clients.iam.send(
            new (await import('@aws-sdk/client-iam')).TagRoleCommand({ RoleName: 'r1', Tags: [] })
          );
        },
      },
    }) as ResourceProvider;
    const { mismatch } = await fenced(c, writing, undefined);
    expect(mismatch).toMatch(/^refuseCreateAfterReads made a write call: TagRoleCommand/);
  });
});
