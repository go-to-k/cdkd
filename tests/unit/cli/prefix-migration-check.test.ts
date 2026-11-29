import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import {
  createPrefixMigrationGate,
  findPendingPrefixRenames,
  prefixRenameIdsForPlan,
  promptMigrationConfirm,
  type PendingRename,
} from '../../../src/cli/commands/prefix-migration-check.js';
import { DeployCancelledError } from '../../../src/utils/error-handler.js';
import { withSkipPrefix } from '../../../src/provisioning/resource-name.js';
import { getLogger } from '../../../src/utils/logger.js';
import type { StackState, ResourceState } from '../../../src/types/state.js';

// Mock readline so promptMigrationConfirm doesn't actually open stdin.
vi.mock('node:readline/promises', () => {
  return {
    createInterface: vi.fn(),
  };
});

import * as readline from 'node:readline/promises';

/**
 * Per-Pattern-B-type CFn property that the user sets to supply a name.
 * Mirrors `PATTERN_B_NAME_PROPERTIES` in `src/provisioning/resource-name/generate.ts`.
 * Used by `makeResource` to populate state's `properties[<NameField>]`
 * when a test scenario wants to simulate a user-supplied name.
 */
const NAME_PROPS: Record<string, string> = {
  'AWS::IAM::Role': 'RoleName',
  'AWS::IAM::User': 'UserName',
  'AWS::IAM::Group': 'GroupName',
  'AWS::IAM::InstanceProfile': 'InstanceProfileName',
  'AWS::IAM::ManagedPolicy': 'ManagedPolicyName',
  'AWS::ElasticLoadBalancingV2::LoadBalancer': 'Name',
  'AWS::ElasticLoadBalancingV2::TargetGroup': 'Name',
};

function makeResource(
  physicalId: string,
  resourceType: string,
  options: {
    /**
     * The user-supplied physical name recorded in state's
     * `properties[<NameField>]`. Set this when the test scenario
     * simulates a Pattern B resource the user explicitly named via
     * `new iam.Role(this, 'X', { roleName: 'foo' })`. Leave undefined
     * (default) to simulate an auto-generated logical-id-fallback name
     * — `findPendingPrefixRenames` MUST skip those (no REPLACE pending
     * even when physicalId carries the legacy prefix, because the
     * deploy engine's `userSupplied: false` path keeps the prefix
     * regardless of the v0.94.0 default flip).
     */
    userSuppliedName?: string;
  } = {}
): ResourceState {
  const properties: Record<string, unknown> = {};
  if (options.userSuppliedName !== undefined) {
    const nameProp = NAME_PROPS[resourceType];
    if (nameProp) {
      properties[nameProp] = options.userSuppliedName;
    }
  }
  return {
    physicalId,
    resourceType,
    properties,
    attributes: {},
    dependencies: [],
  };
}

function makeState(resources: Record<string, ResourceState>): StackState {
  return {
    version: 3,
    stackName: 'MyStack',
    region: 'us-east-1',
    resources,
    outputs: {},
    lastModified: 0,
  };
}

describe('findPendingPrefixRenames', () => {
  it('returns an empty list when state is undefined (first-time deploy)', () => {
    expect(findPendingPrefixRenames('MyStack', undefined)).toEqual([]);
  });

  it('skips a Pattern B resource whose physicalId equals exactly `${stackName}-` (empty suffix)', () => {
    // Edge case: `physicalId.slice('MyStack-'.length) === ''`. Reporting
    // a `→ ""` rename would surface a non-actionable line.
    const state = makeState({
      Role: makeResource('MyStack-', 'AWS::IAM::Role'),
    });
    expect(findPendingPrefixRenames('MyStack', state)).toEqual([]);
  });

  it('returns an empty list when state has no Pattern B resources', () => {
    const state = makeState({
      Bucket: makeResource('MyStack-my-bucket', 'AWS::S3::Bucket'),
      Queue: makeResource('MyStack-my-queue', 'AWS::SQS::Queue'),
      Fn: makeResource('MyStack-my-fn', 'AWS::Lambda::Function'),
    });
    expect(findPendingPrefixRenames('MyStack', state)).toEqual([]);
  });

  it('returns an empty list when all Pattern B resources are already unprefixed', () => {
    const state = makeState({
      Role: makeResource('my-role', 'AWS::IAM::Role'),
      Lb: makeResource('my-lb', 'AWS::ElasticLoadBalancingV2::LoadBalancer'),
    });
    expect(findPendingPrefixRenames('MyStack', state)).toEqual([]);
  });

  it('flags only the prefixed Pattern B resources when mixed with Pattern A and unprefixed Pattern B', () => {
    const state = makeState({
      // Pattern B, prefixed, user-supplied — should flag
      RoleA: makeResource('MyStack-role-a', 'AWS::IAM::Role', {
        userSuppliedName: 'role-a',
      }),
      // Pattern B, unprefixed — should pass through
      RoleB: makeResource('role-b', 'AWS::IAM::Role', { userSuppliedName: 'role-b' }),
      // Pattern A, prefixed (the prefix is real but the flag doesn't affect Pattern A) — must NOT flag
      Bucket: makeResource('MyStack-bucket', 'AWS::S3::Bucket'),
      // Pattern A, unprefixed
      Queue: makeResource('my-queue', 'AWS::SQS::Queue'),
    });
    const pending = findPendingPrefixRenames('MyStack', state);
    expect(pending).toEqual([
      {
        logicalId: 'RoleA',
        resourceType: 'AWS::IAM::Role',
        oldPhysicalId: 'MyStack-role-a',
        newPhysicalId: 'role-a',
      },
    ]);
  });

  it('still flags a prefixed role when called INSIDE deploy\'s withSkipPrefix(true) scope', () => {
    // `cdkd deploy` runs the gate from DeployEngine inside
    // `withSkipPrefix(skipPrefix, …)`; the legacy name must not inherit
    // that `true`, or it equals the bare name and nothing is ever flagged.
    const state = makeState({
      Role: makeResource('MyStack-my-role', 'AWS::IAM::Role', { userSuppliedName: 'my-role' }),
    });
    const pending = withSkipPrefix(true, () => findPendingPrefixRenames('MyStack', state));
    expect(pending).toEqual([
      {
        logicalId: 'Role',
        resourceType: 'AWS::IAM::Role',
        oldPhysicalId: 'MyStack-my-role',
        newPhysicalId: 'my-role',
      },
    ]);
    // ...and under the other scope value too.
    expect(withSkipPrefix(false, () => findPendingPrefixRenames('MyStack', state))).toEqual(
      pending
    );
  });

  // go-to-k/cdkd#7316: each Pattern B type in the physical-id shape its
  // provider records. Only a role and a managed policy are renamed by their
  // `update()`; the other providers keep the recorded name on update, so the
  // migration replaces none of them.
  it('flags the role and the managed policy (by the name in its ARN), and no type its update never renames', () => {
    const arn = (kind: string, rest: string): string =>
      `arn:aws:elasticloadbalancing:us-east-1:123456789012:${kind}/${rest}`;
    const state = makeState({
      Role: makeResource('MyStack-r', 'AWS::IAM::Role', { userSuppliedName: 'r' }),
      User: makeResource('MyStack-u', 'AWS::IAM::User', { userSuppliedName: 'u' }),
      Group: makeResource('MyStack-g', 'AWS::IAM::Group', { userSuppliedName: 'g' }),
      Profile: makeResource('MyStack-p', 'AWS::IAM::InstanceProfile', {
        userSuppliedName: 'p',
      }),
      ManagedPolicy: makeResource(
        'arn:aws:iam::123456789012:policy/MyStack-mp',
        'AWS::IAM::ManagedPolicy',
        { userSuppliedName: 'mp' }
      ),
      PathPolicy: makeResource(
        'arn:aws:iam::123456789012:policy/team/a/MyStack-pp',
        'AWS::IAM::ManagedPolicy',
        { userSuppliedName: 'pp' }
      ),
      Lb: makeResource(
        arn('loadbalancer', 'app/MyStack-lb/50dc6c495c0c9188'),
        'AWS::ElasticLoadBalancingV2::LoadBalancer',
        { userSuppliedName: 'lb' }
      ),
      Tg: makeResource(
        arn('targetgroup', 'MyStack-tg/73e2d6bc24d8a067'),
        'AWS::ElasticLoadBalancingV2::TargetGroup',
        { userSuppliedName: 'tg' }
      ),
    });
    const pending = findPendingPrefixRenames('MyStack', state);
    expect(pending).toEqual([
      {
        logicalId: 'Role',
        resourceType: 'AWS::IAM::Role',
        oldPhysicalId: 'MyStack-r',
        newPhysicalId: 'r',
      },
      {
        logicalId: 'ManagedPolicy',
        resourceType: 'AWS::IAM::ManagedPolicy',
        oldPhysicalId: 'arn:aws:iam::123456789012:policy/MyStack-mp',
        newPhysicalId: 'arn:aws:iam::123456789012:policy/mp',
      },
      {
        logicalId: 'PathPolicy',
        resourceType: 'AWS::IAM::ManagedPolicy',
        oldPhysicalId: 'arn:aws:iam::123456789012:policy/team/a/MyStack-pp',
        newPhysicalId: 'arn:aws:iam::123456789012:policy/team/a/pp',
      },
    ]);
  });

  // go-to-k/cdkd#7316 review: a nested child's scope name `Parent~Child` is
  // sanitized in the name it generated, so no raw `${stackName}-` test applies.
  it("flags a nested child's prefixed role, whose generated prefix sanitizes the `~`", () => {
    const state = makeState({
      Role: makeResource('Parent-Child-my-role', 'AWS::IAM::Role', { userSuppliedName: 'my-role' }),
    });
    expect(findPendingPrefixRenames('Parent~Child', state)).toEqual([
      {
        logicalId: 'Role',
        resourceType: 'AWS::IAM::Role',
        oldPhysicalId: 'Parent-Child-my-role',
        newPhysicalId: 'my-role',
      },
    ]);
  });

  it('does NOT flag a managed policy whose ARN already carries the unprefixed name, or one recorded as a bare name', () => {
    const state = makeState({
      Migrated: makeResource('arn:aws:iam::123456789012:policy/mp', 'AWS::IAM::ManagedPolicy', {
        userSuppliedName: 'mp',
      }),
      // Not an ARN: a policy id is always one, so nothing is read out of it.
      Bare: makeResource('MyStack-bare', 'AWS::IAM::ManagedPolicy', { userSuppliedName: 'bare' }),
      // The name starts with the stack name verbatim (post-v0.94 deploy).
      Verbatim: makeResource(
        'arn:aws:iam::123456789012:policy/MyStack-own',
        'AWS::IAM::ManagedPolicy',
        { userSuppliedName: 'MyStack-own' }
      ),
    });
    expect(findPendingPrefixRenames('MyStack', state)).toEqual([]);
  });

  it('uses the supplied stackName as the prefix, not state.stackName', () => {
    // A defensive case: callers always pass the deploy-time stackName,
    // which should always match state.stackName, but the helper relies
    // on the argument so a mismatch is caught at the source.
    const state = makeState({
      Role: makeResource('OtherStack-role-a', 'AWS::IAM::Role', {
        userSuppliedName: 'role-a',
      }),
    });
    expect(findPendingPrefixRenames('MyStack', state)).toEqual([]);
    expect(findPendingPrefixRenames('OtherStack', state)).toEqual([
      {
        logicalId: 'Role',
        resourceType: 'AWS::IAM::Role',
        oldPhysicalId: 'OtherStack-role-a',
        newPhysicalId: 'role-a',
      },
    ]);
  });

  it('does NOT flag a user-supplied name that itself starts with `${stackName}-` (false-positive regression)', () => {
    // A very common convention is to name resources `${id}-role`, where `id`
    // is the stack name — e.g. `new iam.Role(this, 'X', { roleName:
    // `${this.stackName}-role` })`. Deployed fresh post-v0.94, cdkd takes the
    // name VERBATIM, so the physicalId already equals the user name
    // (`MyStack-role`). There is NO rename and NO replacement. The old code
    // blindly stripped the prefix and mis-predicted `MyStack-role` -> `role`,
    // forcing a spurious REPLACEMENT prompt that blocked routine in-place
    // updates (e.g. swapping a permissions boundary).
    const state = makeState({
      Role: makeResource('MyStack-role', 'AWS::IAM::Role', {
        userSuppliedName: 'MyStack-role',
      }),
    });
    expect(findPendingPrefixRenames('MyStack', state)).toEqual([]);
  });

  it('flags a genuine legacy auto-prefixed name even when the user name starts with the stack name', () => {
    // Discriminator both ways: the legacy auto-prefix produces physicalId
    // EXACTLY `${stackName}-${userName}`. If a pre-v0.94 stack had
    // `roleName: 'MyStack-role'`, the recorded physicalId is the doubly-
    // prefixed `MyStack-MyStack-role`. That IS a real pending rename back to
    // the verbatim `MyStack-role`, so it must still be flagged.
    const state = makeState({
      Role: makeResource('MyStack-MyStack-role', 'AWS::IAM::Role', {
        userSuppliedName: 'MyStack-role',
      }),
    });
    expect(findPendingPrefixRenames('MyStack', state)).toEqual([
      {
        logicalId: 'Role',
        resourceType: 'AWS::IAM::Role',
        oldPhysicalId: 'MyStack-MyStack-role',
        newPhysicalId: 'MyStack-role',
      },
    ]);
  });

  it('flags a genuine legacy rename whose user name needed sanitization (underscore)', () => {
    // Pre-v0.94 `roleName: 'my_role'` -> physicalId `MyStack-my-role` (the `_`
    // is sanitized to `-` by generateResourceName). The recorded
    // `Properties.RoleName` is the RAW `my_role`. A naive `prefix + userName`
    // comparison (`MyStack-my_role`) would NOT match the sanitized physicalId
    // and would silently MISS this genuine rename — the generator-based
    // comparison matches it and predicts the sanitized unprefixed `my-role`.
    const state = makeState({
      Role: makeResource('MyStack-my-role', 'AWS::IAM::Role', {
        userSuppliedName: 'my_role',
      }),
    });
    expect(findPendingPrefixRenames('MyStack', state)).toEqual([
      {
        logicalId: 'Role',
        resourceType: 'AWS::IAM::Role',
        oldPhysicalId: 'MyStack-my-role',
        newPhysicalId: 'my-role',
      },
    ]);
  });

  it('does NOT flag a verbatim user name that starts with the stack name AND needed sanitization', () => {
    // `roleName: 'MyStack-my_role'` deployed fresh post-v0.94 -> physicalId is
    // the sanitized verbatim form `MyStack-my-role`. There is no rename. A
    // `prefix + userName` exact-concat would compute `MyStack-MyStack-my_role`
    // (no match → correctly skipped) but a `prefix + sanitize(userName)` would
    // still differ; the generator-based `physicalId === newName` guard is what
    // reliably skips it (newName = sanitize('MyStack-my_role') = the same
    // `MyStack-my-role`).
    const state = makeState({
      Role: makeResource('MyStack-my-role', 'AWS::IAM::Role', {
        userSuppliedName: 'MyStack-my_role',
      }),
    });
    expect(findPendingPrefixRenames('MyStack', state)).toEqual([]);
  });

  it('does NOT flag auto-generated names (false-positive regression for #310-class bug)', () => {
    // Pre-v0.94 the prefix was applied to BOTH user-supplied AND
    // auto-generated names (`new iam.Role(this, 'X')` without `roleName`
    // → state physicalId `MyStack-MyConstructRoleF44D44CF`). Post-v0.94
    // the prefix is applied ONLY to the auto-generated path; user-
    // supplied names are taken verbatim. So an auto-generated name
    // STILL has the same prefix under the new default — no REPLACE
    // pending. Surfacing a WARNING for these is a false positive that
    // bit real users on every pre-v0.94 stack.
    //
    // The discriminator is `state.properties[<NameField>]`: present →
    // user-supplied → flag; absent → auto-generated → skip.
    const state = makeState({
      // Auto-generated (no RoleName in properties). MUST NOT flag.
      AutoRole: makeResource(
        'MyStack-MyConstructRoleF44D44CF',
        'AWS::IAM::Role'
        // no userSuppliedName option → properties.RoleName stays unset
      ),
      // User-supplied. MUST flag.
      UserRole: makeResource('MyStack-my-role', 'AWS::IAM::Role', {
        userSuppliedName: 'my-role',
      }),
      // Auto-generated LB. MUST NOT flag.
      AutoLb: makeResource('MyStack-AutoLb', 'AWS::ElasticLoadBalancingV2::LoadBalancer'),
    });
    const pending = findPendingPrefixRenames('MyStack', state);
    expect(pending).toEqual([
      {
        logicalId: 'UserRole',
        resourceType: 'AWS::IAM::Role',
        oldPhysicalId: 'MyStack-my-role',
        newPhysicalId: 'my-role',
      },
    ]);
  });

  it('does NOT flag a Pattern B resource whose name property is the empty string', () => {
    // Defensive: an empty-string name is functionally equivalent to
    // unset — the deploy engine's `generateResourceNameWithFallback`
    // treats `''` as "no user-supplied value" and falls through to
    // the logical-id path. The migration check must match.
    const state = makeState({
      Role: makeResource('MyStack-MyConstructRoleX', 'AWS::IAM::Role', {
        userSuppliedName: '',
      }),
    });
    expect(findPendingPrefixRenames('MyStack', state)).toEqual([]);
  });
});

describe('promptMigrationConfirm', () => {
  const fakeRenames: PendingRename[] = [
    {
      logicalId: 'Role',
      resourceType: 'AWS::IAM::Role',
      oldPhysicalId: 'MyStack-role',
      newPhysicalId: 'role',
    },
  ];

  // Save + restore stdin.isTTY so the non-TTY guard tests don't bleed
  // into the interactive-path tests below (vitest runs in non-TTY by
  // default; the interactive tests need to pretend they're in a TTY).
  const originalIsTTY = process.stdin.isTTY;

  beforeEach(() => {
    vi.mocked(readline.createInterface).mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    // Restore the original TTY state so per-test overrides don't leak.
    Object.defineProperty(process.stdin, 'isTTY', {
      value: originalIsTTY,
      configurable: true,
    });
  });

  function pretendTTY(): void {
    Object.defineProperty(process.stdin, 'isTTY', {
      value: true,
      configurable: true,
    });
  }

  function pretendNonTTY(): void {
    Object.defineProperty(process.stdin, 'isTTY', {
      value: false,
      configurable: true,
    });
  }

  it('returns true and skips the prompt when there are no renames', async () => {
    const ci = vi.mocked(readline.createInterface);
    const proceed = await promptMigrationConfirm([], { yes: false });
    expect(proceed).toBe(true);
    expect(ci).not.toHaveBeenCalled();
  });

  it('returns true without prompting when opts.yes is true', async () => {
    const ci = vi.mocked(readline.createInterface);
    const proceed = await promptMigrationConfirm(fakeRenames, { yes: true });
    expect(proceed).toBe(true);
    expect(ci).not.toHaveBeenCalled();
  });

  it('returns true when the user types "y"', async () => {
    pretendTTY();
    vi.mocked(readline.createInterface).mockReturnValue({
      question: vi.fn().mockResolvedValue('y'),
      close: vi.fn(),
    } as unknown as ReturnType<typeof readline.createInterface>);
    const proceed = await promptMigrationConfirm(fakeRenames, { yes: false });
    expect(proceed).toBe(true);
  });

  it('returns true when the user types "yes" with mixed case', async () => {
    pretendTTY();
    vi.mocked(readline.createInterface).mockReturnValue({
      question: vi.fn().mockResolvedValue('YES'),
      close: vi.fn(),
    } as unknown as ReturnType<typeof readline.createInterface>);
    const proceed = await promptMigrationConfirm(fakeRenames, { yes: false });
    expect(proceed).toBe(true);
  });

  it('returns false when the user accepts the default (empty input → N)', async () => {
    pretendTTY();
    vi.mocked(readline.createInterface).mockReturnValue({
      question: vi.fn().mockResolvedValue(''),
      close: vi.fn(),
    } as unknown as ReturnType<typeof readline.createInterface>);
    const proceed = await promptMigrationConfirm(fakeRenames, { yes: false });
    expect(proceed).toBe(false);
  });

  it('returns false when the user types "n"', async () => {
    pretendTTY();
    vi.mocked(readline.createInterface).mockReturnValue({
      question: vi.fn().mockResolvedValue('n'),
      close: vi.fn(),
    } as unknown as ReturnType<typeof readline.createInterface>);
    const proceed = await promptMigrationConfirm(fakeRenames, { yes: false });
    expect(proceed).toBe(false);
  });

  it('closes the readline interface even when the user confirms', async () => {
    pretendTTY();
    const close = vi.fn();
    vi.mocked(readline.createInterface).mockReturnValue({
      question: vi.fn().mockResolvedValue('y'),
      close,
    } as unknown as ReturnType<typeof readline.createInterface>);
    await promptMigrationConfirm(fakeRenames, { yes: false });
    expect(close).toHaveBeenCalled();
  });

  it('rejects with an actionable error in a non-TTY environment when --yes is not set', async () => {
    pretendNonTTY();
    await expect(
      promptMigrationConfirm(fakeRenames, { yes: false })
    ).rejects.toThrow(/non-interactive environment.*Pass --yes/);
    // readline.createInterface must NOT be called — we error before
    // opening stdin.
    expect(vi.mocked(readline.createInterface)).not.toHaveBeenCalled();
  });

  it('non-TTY environment still passes through opts.yes (CI happy path)', async () => {
    pretendNonTTY();
    const proceed = await promptMigrationConfirm(fakeRenames, { yes: true });
    expect(proceed).toBe(true);
    expect(vi.mocked(readline.createInterface)).not.toHaveBeenCalled();
  });
});

describe('createPrefixMigrationGate', () => {
  const prefixedState = () =>
    makeState({
      Role: makeResource('MyStack-my-role', 'AWS::IAM::Role', { userSuppliedName: 'my-role' }),
    });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns undefined when prefix-skipping is not active (legacy prefixing opted back in)', () => {
    expect(createPrefixMigrationGate({ stackName: 'MyStack', skipPrefix: false })).toBeUndefined();
  });

  /** A plan replacing `logicalIds` of `stackName`. */
  const plan = (stackName: string, ...logicalIds: string[]) =>
    logicalIds.map((logicalId) => ({
      stackName,
      logicalId,
      resourceType: 'AWS::IAM::Role',
      impact: 'WILL_REPLACE' as 'WILL_REPLACE' | 'MAY_REPLACE',
    }));
  /** The engine's two calls: the state read, then the destructive plan. */
  const run = async (
    gate: NonNullable<ReturnType<typeof createPrefixMigrationGate>>,
    stackName: string,
    state: StackState | undefined,
    destructive: ReturnType<typeof plan>,
    stage?: 'late'
  ) => {
    await gate.stateLoaded(stackName, state);
    await gate.destructivePlan(stackName, destructive, stage);
  };
  const declining = () => {
    vi.mocked(readline.createInterface).mockReturnValue({
      question: vi.fn().mockResolvedValue('n'),
      close: vi.fn(),
    } as unknown as ReturnType<typeof readline.createInterface>);
  };
  const withTty = async (fn: () => Promise<void>) => {
    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    try {
      await fn();
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: originalIsTTY, configurable: true });
    }
  };

  it('is a no-op when the stack has no state at all (first deploy)', async () => {
    const gate = createPrefixMigrationGate({ stackName: 'MyStack', skipPrefix: true })!;
    await expect(run(gate, 'MyStack', undefined, plan('MyStack', 'Role'))).resolves.toBeUndefined();
  });

  it('is a no-op when no Pattern B resource is still prefixed', async () => {
    const gate = createPrefixMigrationGate({ stackName: 'MyStack', skipPrefix: true })!;
    const clean = makeState({ Role: makeResource('my-role', 'AWS::IAM::Role') });
    await expect(run(gate, 'MyStack', clean, plan('MyStack', 'Role'))).resolves.toBeUndefined();
  });

  it('ignores state belonging to a different stack (nested-stack children inherit the option object)', async () => {
    const gate = createPrefixMigrationGate({ stackName: 'MyStack', skipPrefix: true })!;
    // A pending-rename-shaped state for a DIFFERENT stack must not prompt.
    await expect(
      run(gate, 'MyStack~Child', prefixedState(), plan('MyStack~Child', 'Role'))
    ).resolves.toBeUndefined();
  });

  // go-to-k/cdkd#7316: only a rename this deploy makes is asked about.
  it('does not ask about a pending rename the plan does not replace (an unchanged role is not renamed)', async () => {
    const gate = createPrefixMigrationGate({ stackName: 'MyStack', skipPrefix: true })!;
    // Without a terminal and without --yes, asking would refuse the deploy.
    await expect(run(gate, 'MyStack', prefixedState(), [])).resolves.toBeUndefined();
    await expect(run(gate, 'MyStack', prefixedState(), plan('MyStack', 'Other'))).resolves.toBeUndefined();
    expect(vi.mocked(readline.createInterface)).not.toHaveBeenCalled();
  });

  it('asks about a pending rename the plan replaces, and refuses without a terminal or --yes', async () => {
    const gate = createPrefixMigrationGate({ stackName: 'MyStack', skipPrefix: true })!;
    await expect(run(gate, 'MyStack', prefixedState(), plan('MyStack', 'Role'))).rejects.toThrow(
      'migration confirm prompt cannot run in a non-interactive environment'
    );
  });

  it('lists a rename once: a later stage does not warn about it again', async () => {
    const warn = vi.spyOn(getLogger(), 'warn');
    try {
      const gate = createPrefixMigrationGate({ stackName: 'MyStack', skipPrefix: true, yes: true })!;
      await run(gate, 'MyStack', prefixedState(), plan('MyStack', 'Role'));
      await gate.destructivePlan('MyStack', plan('MyStack', 'Role'), 'late');
      const listed = warn.mock.calls.filter((c) => String(c[0]).includes('will REPLACE'));
      expect(listed).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('asks about a rename the plan MAY replace (a ceiling still hands the row to its provider)', async () => {
    const gate = createPrefixMigrationGate({ stackName: 'MyStack', skipPrefix: true })!;
    const ceiling = plan('MyStack', 'Role').map((c) => ({ ...c, impact: 'MAY_REPLACE' as const }));
    await expect(run(gate, 'MyStack', prefixedState(), ceiling)).rejects.toThrow(
      'migration confirm prompt cannot run in a non-interactive environment'
    );
  });

  it("ignores a destructive row of another stack (a nested child's), named like the pending rename", async () => {
    const gate = createPrefixMigrationGate({ stackName: 'MyStack', skipPrefix: true })!;
    await expect(
      run(gate, 'MyStack', prefixedState(), plan('MyStack~Child', 'Role'))
    ).resolves.toBeUndefined();
  });

  it('says whether it asked, so the engine reads its generated-name lookups again', async () => {
    const gate = createPrefixMigrationGate({ stackName: 'MyStack', skipPrefix: true })!;
    await run(gate, 'MyStack', prefixedState(), []);
    expect(gate.prompted('MyStack')).toBe(false);
    await expect(run(gate, 'MyStack', prefixedState(), plan('MyStack', 'Role'))).rejects.toThrow();
    expect(gate.prompted('MyStack')).toBe(true);
    expect(gate.prompted('Other')).toBe(false);
    const yes = createPrefixMigrationGate({ stackName: 'MyStack', skipPrefix: true, yes: true })!;
    await run(yes, 'MyStack', prefixedState(), plan('MyStack', 'Role'));
    expect(yes.prompted('MyStack')).toBe(false);
  });

  it('warns without asking at the late stage, about a rename the plan did not list', async () => {
    const warn = vi.spyOn(getLogger(), 'warn');
    const gate = createPrefixMigrationGate({ stackName: 'MyStack', skipPrefix: true })!;
    await expect(
      run(gate, 'MyStack', prefixedState(), plan('MyStack', 'Role'), 'late')
    ).resolves.toBeUndefined();
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain('will REPLACE 1 resource(s)');
    expect(vi.mocked(readline.createInterface)).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('passes through when the user confirms (--yes short-circuits the prompt)', async () => {
    const gate = createPrefixMigrationGate({ stackName: 'MyStack', skipPrefix: true, yes: true })!;
    await expect(run(gate, 'MyStack', prefixedState(), plan('MyStack', 'Role'))).resolves.toBeUndefined();
    expect(vi.mocked(readline.createInterface)).not.toHaveBeenCalled();
  });

  it('raises DeployCancelledError when the user declines', async () => {
    declining();
    await withTty(async () => {
      const gate = createPrefixMigrationGate({ stackName: 'MyStack', skipPrefix: true })!;
      await expect(run(gate, 'MyStack', prefixedState(), plan('MyStack', 'Role'))).rejects.toBeInstanceOf(
        DeployCancelledError
      );
    });
  });
});

// go-to-k/cdkd#7316: the ids the diff calculator marks as replacements.
describe('prefixRenameIdsForPlan', () => {
  const state = () =>
    makeState({
      Role: makeResource('MyStack-my-role', 'AWS::IAM::Role', { userSuppliedName: 'my-role' }),
      Policy: makeResource(
        'arn:aws:iam::123456789012:policy/MyStack-my-mp',
        'AWS::IAM::ManagedPolicy',
        { userSuppliedName: 'my-mp' }
      ),
      Clean: makeResource('clean-role', 'AWS::IAM::Role', { userSuppliedName: 'clean-role' }),
    });

  it('names every pending rename when the run drops the prefix (the default deploy)', () => {
    expect(withSkipPrefix(true, () => prefixRenameIdsForPlan('MyStack', state()))).toEqual(
      new Map([
        ['Role', 'drops-prefix'],
        ['Policy', 'drops-prefix'],
      ])
    );
  });

  // go-to-k/cdkd#7324: the provider derives `<stack>-<name>` for a name
  // recorded as written, so the run that keeps the prefix renames it.
  it('names the renames the other way when the run keeps the prefix (--prefix-user-supplied-names)', () => {
    expect(withSkipPrefix(false, () => prefixRenameIdsForPlan('MyStack', state()))).toEqual(
      new Map([['Clean', 'adds-prefix']])
    );
  });

  it('names none outside a naming scope: no deploy or diff chose one', () => {
    expect(prefixRenameIdsForPlan('MyStack', state())).toBeUndefined();
  });

  it('names none for a stack with nothing to rename', () => {
    const clean = makeState({ Role: makeResource('r', 'AWS::IAM::Role', { userSuppliedName: 'r' }) });
    expect(withSkipPrefix(true, () => prefixRenameIdsForPlan('MyStack', clean))).toBeUndefined();
    expect(withSkipPrefix(true, () => prefixRenameIdsForPlan('MyStack', undefined))).toBeUndefined();
  });
});

// go-to-k/cdkd#7316 review: the engine reads `asked` off its `onDestructivePlan`.
describe('composeDestructivePlanHooks', () => {
  it('runs the cross-prefix check, then the migration question, and carries `asked`', async () => {
    const { composeDestructivePlanHooks } = await import('../../../src/cli/commands/cross-prefix-gate.js');
    const order: string[] = [];
    const crossPrefix = vi.fn(async () => void order.push('cross-prefix'));
    const hook = composeDestructivePlanHooks(crossPrefix, {
      destructivePlan: async () => void order.push('migration'),
      prompted: (name) => name === 'MyStack',
    });
    await hook('MyStack', []);
    expect(order).toEqual(['cross-prefix', 'migration']);
    const asked = (hook as unknown as { asked: (n: string) => boolean }).asked;
    expect(asked('MyStack')).toBe(true);
    expect(asked('Other')).toBe(false);
    // No migration gate (legacy prefix kept): the cross-prefix hook itself.
    expect(composeDestructivePlanHooks(crossPrefix, undefined)).toBe(crossPrefix);
  });
});
