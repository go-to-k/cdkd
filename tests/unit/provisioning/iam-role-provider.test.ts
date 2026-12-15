import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreateRoleCommand,
  DeleteRoleCommand,
  GetRoleCommand,
  NoSuchEntityException,
  UpdateRoleCommand,
} from '@aws-sdk/client-iam';

// Mock AWS clients before importing the provider
const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    iam: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { IAMRoleProvider } from '../../../src/provisioning/providers/iam-role-provider.js';
import { getLogger } from '../../../src/utils/logger.js';
import { withStackScope } from '../../../src/provisioning/resource-name.js';
import {
  destroyStackRecordsView,
  withStackRecords,
} from '../../../src/deployment/stack-records-scope.js';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../src/utils/error-handler.js';

// The delete cases below drive the full cleanup sequence, instance-profile
// removal included, which only a same-name re-create's delete-first runs
// (go-to-k/cdkd#6770); every other delete's refusal is
// iam-role-refuse-out-of-stack-profile-6750.test.ts's.
const DELETE_FIRST = { stackHoldersStillAttached: true } as const;
// go-to-k/cdkd#6808: and from the stack's own profiles only, which its
// records name: every profile these cases list is one.
const OWN_PROFILES = destroyStackRecordsView(
  Object.fromEntries(
    ['profile-1', 'profile-2', 'my-instance-profile', 'already-removed'].map((name) => [
      name,
      {
        resourceType: 'AWS::IAM::InstanceProfile',
        physicalId: name,
        properties: { Roles: ['my-role'] },
        attributes: {},
        dependencies: [],
      },
    ])
  )
);
const deleteFirst = (provider: IAMRoleProvider) =>
  withStackRecords(OWN_PROFILES, () =>
    provider.delete('MyRole', 'my-role', 'AWS::IAM::Role', undefined, DELETE_FIRST)
  );

describe('IAMRoleProvider', () => {
  let provider: IAMRoleProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new IAMRoleProvider();
  });

  describe('delete', () => {
    it('should skip deletion when role does not exist', async () => {
      mockSend.mockRejectedValueOnce(
        new NoSuchEntityException({ $metadata: {}, message: 'not found' })
      );

      await deleteFirst(provider);

      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('should detach managed policies before deleting role', async () => {
      // GetRole - exists
      mockSend.mockResolvedValueOnce({ Role: { RoleName: 'my-role' } });
      // ListInstanceProfilesForRole
      mockSend.mockResolvedValueOnce({ InstanceProfiles: [] });
      // ListAttachedRolePolicies
      mockSend.mockResolvedValueOnce({
        AttachedPolicies: [
          { PolicyArn: 'arn:aws:iam::123456789012:policy/Policy1' },
          { PolicyArn: 'arn:aws:iam::123456789012:policy/Policy2' },
        ],
      });
      // DetachRolePolicy x2
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({});
      // ListRolePolicies
      mockSend.mockResolvedValueOnce({ PolicyNames: [] });
      // DeleteRole
      mockSend.mockResolvedValueOnce({});

      await deleteFirst(provider);

      expect(mockSend).toHaveBeenCalledTimes(7);

      // Verify DetachRolePolicy was called with correct args
      const detachCalls = mockSend.mock.calls.filter(
        (call) => call[0].constructor.name === 'DetachRolePolicyCommand'
      );
      expect(detachCalls).toHaveLength(2);
    });

    it('should delete inline policies before deleting role', async () => {
      // GetRole
      mockSend.mockResolvedValueOnce({ Role: { RoleName: 'my-role' } });
      // ListInstanceProfilesForRole
      mockSend.mockResolvedValueOnce({ InstanceProfiles: [] });
      // ListAttachedRolePolicies
      mockSend.mockResolvedValueOnce({ AttachedPolicies: [] });
      // ListRolePolicies
      mockSend.mockResolvedValueOnce({
        PolicyNames: ['InlinePolicy1', 'InlinePolicy2'],
      });
      // DeleteRolePolicy x2
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({});
      // DeleteRole
      mockSend.mockResolvedValueOnce({});

      await deleteFirst(provider);

      expect(mockSend).toHaveBeenCalledTimes(7);

      const deleteInlineCalls = mockSend.mock.calls.filter(
        (call) => call[0].constructor.name === 'DeleteRolePolicyCommand'
      );
      expect(deleteInlineCalls).toHaveLength(2);
    });

    it('should remove role from instance profiles before deleting role', async () => {
      // GetRole
      mockSend.mockResolvedValueOnce({ Role: { RoleName: 'my-role' } });
      // ListInstanceProfilesForRole
      mockSend.mockResolvedValueOnce({
        InstanceProfiles: [
          { InstanceProfileName: 'profile-1' },
          { InstanceProfileName: 'profile-2' },
        ],
      });
      // ListAttachedRolePolicies
      mockSend.mockResolvedValueOnce({ AttachedPolicies: [] });
      // ListRolePolicies
      mockSend.mockResolvedValueOnce({ PolicyNames: [] });
      // RemoveRoleFromInstanceProfile x2
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({});
      // DeleteRole
      mockSend.mockResolvedValueOnce({});

      await deleteFirst(provider);

      expect(mockSend).toHaveBeenCalledTimes(7);

      const removeFromProfileCalls = mockSend.mock.calls.filter(
        (call) =>
          call[0].constructor.name === 'RemoveRoleFromInstanceProfileCommand'
      );
      expect(removeFromProfileCalls).toHaveLength(2);
    });

    it('should perform full cleanup: managed policies, inline policies, instance profiles, then delete', async () => {
      // GetRole
      mockSend.mockResolvedValueOnce({ Role: { RoleName: 'my-role' } });
      // ListInstanceProfilesForRole
      mockSend.mockResolvedValueOnce({
        InstanceProfiles: [{ InstanceProfileName: 'my-instance-profile' }],
      });
      // ListAttachedRolePolicies
      mockSend.mockResolvedValueOnce({
        AttachedPolicies: [
          { PolicyArn: 'arn:aws:iam::123456789012:policy/ManagedPolicy' },
        ],
      });
      // DetachRolePolicy
      mockSend.mockResolvedValueOnce({});
      // ListRolePolicies
      mockSend.mockResolvedValueOnce({ PolicyNames: ['InlinePolicy'] });
      // DeleteRolePolicy
      mockSend.mockResolvedValueOnce({});
      // RemoveRoleFromInstanceProfile
      mockSend.mockResolvedValueOnce({});
      // DeleteRole
      mockSend.mockResolvedValueOnce({});

      await deleteFirst(provider);

      // Total: GetRole + ListAttached + Detach + ListInline + DeleteInline + ListProfiles + RemoveFromProfile + DeleteRole = 8
      expect(mockSend).toHaveBeenCalledTimes(8);

      // Verify order: last call should be DeleteRole
      const lastCall = mockSend.mock.calls[mockSend.mock.calls.length - 1];
      expect(lastCall[0].constructor.name).toBe('DeleteRoleCommand');
    });

    it('should handle NoSuchEntityException gracefully when detaching already-detached policy', async () => {
      // GetRole
      mockSend.mockResolvedValueOnce({ Role: { RoleName: 'my-role' } });
      // ListInstanceProfilesForRole
      mockSend.mockResolvedValueOnce({ InstanceProfiles: [] });
      // ListAttachedRolePolicies
      mockSend.mockResolvedValueOnce({
        AttachedPolicies: [
          { PolicyArn: 'arn:aws:iam::123456789012:policy/AlreadyDetached' },
        ],
      });
      // DetachRolePolicy - already detached
      mockSend.mockRejectedValueOnce(
        new NoSuchEntityException({ $metadata: {}, message: 'not found' })
      );
      // ListRolePolicies
      mockSend.mockResolvedValueOnce({ PolicyNames: [] });
      // DeleteRole
      mockSend.mockResolvedValueOnce({});

      // Should not throw
      await deleteFirst(provider);

      expect(mockSend).toHaveBeenCalledTimes(6);
    });

    it('should handle NoSuchEntityException gracefully when deleting already-deleted inline policy', async () => {
      // GetRole
      mockSend.mockResolvedValueOnce({ Role: { RoleName: 'my-role' } });
      // ListInstanceProfilesForRole
      mockSend.mockResolvedValueOnce({ InstanceProfiles: [] });
      // ListAttachedRolePolicies
      mockSend.mockResolvedValueOnce({ AttachedPolicies: [] });
      // ListRolePolicies
      mockSend.mockResolvedValueOnce({ PolicyNames: ['AlreadyDeleted'] });
      // DeleteRolePolicy - already deleted
      mockSend.mockRejectedValueOnce(
        new NoSuchEntityException({ $metadata: {}, message: 'not found' })
      );
      // DeleteRole
      mockSend.mockResolvedValueOnce({});

      await deleteFirst(provider);

      expect(mockSend).toHaveBeenCalledTimes(6);
    });

    it('should handle NoSuchEntityException gracefully when removing role from already-removed instance profile', async () => {
      // GetRole
      mockSend.mockResolvedValueOnce({ Role: { RoleName: 'my-role' } });
      // ListInstanceProfilesForRole
      mockSend.mockResolvedValueOnce({
        InstanceProfiles: [{ InstanceProfileName: 'already-removed' }],
      });
      // ListAttachedRolePolicies
      mockSend.mockResolvedValueOnce({ AttachedPolicies: [] });
      // ListRolePolicies
      mockSend.mockResolvedValueOnce({ PolicyNames: [] });
      // RemoveRoleFromInstanceProfile - already removed
      mockSend.mockRejectedValueOnce(
        new NoSuchEntityException({ $metadata: {}, message: 'not found' })
      );
      // DeleteRole
      mockSend.mockResolvedValueOnce({});

      await deleteFirst(provider);

      expect(mockSend).toHaveBeenCalledTimes(6);
    });

    it('should throw ProvisioningError when a non-NoSuchEntity error occurs during detach', async () => {
      // GetRole
      mockSend.mockResolvedValueOnce({ Role: { RoleName: 'my-role' } });
      // ListAttachedRolePolicies
      mockSend.mockResolvedValueOnce({
        AttachedPolicies: [
          { PolicyArn: 'arn:aws:iam::123456789012:policy/Policy1' },
        ],
      });
      // DetachRolePolicy - access denied
      mockSend.mockRejectedValueOnce(new Error('Access Denied'));

      await expect(
        deleteFirst(provider)
      ).rejects.toThrow('Failed to delete IAM role MyRole');
    });

    it('should throw ProvisioningError when DeleteRole fails', async () => {
      // GetRole
      mockSend.mockResolvedValueOnce({ Role: { RoleName: 'my-role' } });
      // ListInstanceProfilesForRole
      mockSend.mockResolvedValueOnce({ InstanceProfiles: [] });
      // ListAttachedRolePolicies
      mockSend.mockResolvedValueOnce({ AttachedPolicies: [] });
      // ListRolePolicies
      mockSend.mockResolvedValueOnce({ PolicyNames: [] });
      // DeleteRole - fails
      mockSend.mockRejectedValueOnce(new Error('DeleteConflict'));

      await expect(
        deleteFirst(provider)
      ).rejects.toThrow('Failed to delete IAM role MyRole');
    });

    it('should handle role with no attached policies, no inline policies, and no instance profiles', async () => {
      // GetRole
      mockSend.mockResolvedValueOnce({ Role: { RoleName: 'my-role' } });
      // ListInstanceProfilesForRole - empty
      mockSend.mockResolvedValueOnce({ InstanceProfiles: [] });
      // ListAttachedRolePolicies - empty
      mockSend.mockResolvedValueOnce({ AttachedPolicies: [] });
      // ListRolePolicies - empty
      mockSend.mockResolvedValueOnce({ PolicyNames: [] });
      // DeleteRole
      mockSend.mockResolvedValueOnce({});

      await deleteFirst(provider);

      // GetRole + 3 list calls + DeleteRole = 5
      expect(mockSend).toHaveBeenCalledTimes(5);
    });

    it('should handle NoSuchEntityException during ListInstanceProfilesForRole (role deleted between steps)', async () => {
      // GetRole
      mockSend.mockResolvedValueOnce({ Role: { RoleName: 'my-role' } });
      // ListInstanceProfilesForRole - role was deleted between steps
      mockSend.mockRejectedValueOnce(
        new NoSuchEntityException({ $metadata: {}, message: 'not found' })
      );
      // ListAttachedRolePolicies
      mockSend.mockResolvedValueOnce({ AttachedPolicies: [] });
      // ListRolePolicies
      mockSend.mockResolvedValueOnce({ PolicyNames: [] });
      // DeleteRole
      mockSend.mockResolvedValueOnce({});

      await deleteFirst(provider);

      expect(mockSend).toHaveBeenCalledTimes(5);
    });
  });

  describe('getAttribute', () => {
    it('returns Arn from GetRole', async () => {
      mockSend.mockResolvedValueOnce({
        Role: {
          RoleName: 'my-role',
          Arn: 'arn:aws:iam::123456789012:role/my-role',
          RoleId: 'AROAEXAMPLE',
        },
      });

      const result = await provider.getAttribute('my-role', 'AWS::IAM::Role', 'Arn');
      expect(result).toBe('arn:aws:iam::123456789012:role/my-role');
    });

    it('returns RoleId from GetRole', async () => {
      mockSend.mockResolvedValueOnce({
        Role: {
          RoleName: 'my-role',
          Arn: 'arn:aws:iam::123456789012:role/my-role',
          RoleId: 'AROAEXAMPLE',
        },
      });

      const result = await provider.getAttribute('my-role', 'AWS::IAM::Role', 'RoleId');
      expect(result).toBe('AROAEXAMPLE');
    });

    it('returns undefined for unknown attribute', async () => {
      mockSend.mockResolvedValueOnce({
        Role: { RoleName: 'my-role', Arn: 'arn', RoleId: 'AROA' },
      });

      const result = await provider.getAttribute('my-role', 'AWS::IAM::Role', 'Unknown');
      expect(result).toBeUndefined();
    });

    it('returns undefined when role not found', async () => {
      mockSend.mockRejectedValueOnce(
        new NoSuchEntityException({ $metadata: {}, message: 'not found' })
      );

      const result = await provider.getAttribute('missing-role', 'AWS::IAM::Role', 'Arn');
      expect(result).toBeUndefined();
    });
  });

  describe('update', () => {
    // Issue #4739: a Path-only change keeps the role's name, which IAM holds
    // whatever the path, so a re-create could only collide. It is refused as
    // not updatable in place -- the engine's fallback replaces it under
    // `--replace` -- before any call.
    it('refuses a Path-only change as not updatable in place, sending nothing', async () => {
      const doc = { Version: '2012-10-17', Statement: [] };
      // In a stack scope the derived name IS the recorded one: only the Path moves.
      const error = await withStackScope({ stackName: 'MyStack', stackInstanceId: undefined, nameGenerations: new Map() }, () =>
        provider.update(
          'L',
          'MyStack-L',
          'AWS::IAM::Role',
          { AssumeRolePolicyDocument: doc, Path: '/b/' },
          { AssumeRolePolicyDocument: doc, Path: '/a/' }
        )
      ).then(
          () => undefined,
          (e: unknown) => e
        );

      expect(error).toBeInstanceOf(ResourceUpdateNotSupportedError);
      expect((error as Error).message).toMatch(/Path changed from \/a\/ to \/b\/.*--replace/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    // A secret-derived Path is recorded as its reference and handed here
    // resolved (go-to-k/cdkd#4275). The template did not change it, so it is
    // never a Path change: refusing it as update-not-supported would let
    // `--replace` delete and re-create the role on an unrelated update.
    describe('a secret-derived Path (recorded as its reference)', () => {
      const doc = { Version: '2012-10-17', Statement: [] };
      const REF = '{{resolve:secretsmanager:role-path}}';
      const updateWith = (desired: Record<string, unknown> = {}): Promise<unknown> =>
        withStackScope({ stackName: 'MyStack', stackInstanceId: undefined, nameGenerations: new Map() }, () =>
          provider.update(
            'L',
            'MyStack-L',
            'AWS::IAM::Role',
            { AssumeRolePolicyDocument: doc, Path: '/svc/', Description: 'v2', ...desired },
            { AssumeRolePolicyDocument: doc, Path: REF, Description: 'v1' }
          )
        ).then(
          () => undefined,
          (e: unknown) => e
        );
      const sentOf = (klass: { new (...args: never[]): unknown }): unknown[] =>
        mockSend.mock.calls.filter((c) => c[0] instanceof klass);
      const warned = (): string[] =>
        vi.mocked(getLogger().child('IAMRoleProvider').warn).mock.calls.map((c) => String(c[0]));

      it('updates in place, silently, when the live role is on the resolved path', async () => {
        mockSend.mockImplementation((cmd: unknown) =>
          Promise.resolve(cmd instanceof GetRoleCommand ? { Role: { Path: '/svc/' } } : {})
        );

        expect(await updateWith()).toBeUndefined();
        expect(sentOf(UpdateRoleCommand)).toHaveLength(1);
        expect(sentOf(CreateRoleCommand)).toHaveLength(0);
        expect(sentOf(DeleteRoleCommand)).toHaveLength(0);
        expect(warned()).toEqual([]);
      });

      // A secret ROTATED under the unchanged reference: CloudFormation keeps
      // the live create-only value, and so does cdkd -- with one warning that
      // names neither path (both are secret values).
      it('keeps the role in place with one warning when the secret rotated', async () => {
        mockSend.mockImplementation((cmd: unknown) =>
          Promise.resolve(cmd instanceof GetRoleCommand ? { Role: { Path: '/old/' } } : {})
        );

        expect(await updateWith()).toBeUndefined();
        // The live-path read comes first (the in-place arm reads the role again at its end).
        expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(GetRoleCommand);
        expect(sentOf(UpdateRoleCommand)).toHaveLength(1);
        expect(sentOf(CreateRoleCommand)).toHaveLength(0);
        expect(sentOf(DeleteRoleCommand)).toHaveLength(0);
        const lines = warned().filter((l) => l.includes('secret its Path comes from'));
        expect(lines).toHaveLength(1);
        expect(lines[0]).not.toContain('/svc/');
        expect(lines[0]).not.toContain('/old/');
      });

      it('fails closed, and not as update-not-supported, when the live role reports no path', async () => {
        mockSend.mockImplementation((cmd: unknown) =>
          Promise.resolve(cmd instanceof GetRoleCommand ? { Role: {} } : {})
        );

        const error = await updateWith();
        expect(error).toBeInstanceOf(ProvisioningError);
        // `--replace` turns update-not-supported into a delete-first replacement.
        expect(error).not.toBeInstanceOf(ResourceUpdateNotSupportedError);
        expect((error as Error).message).toMatch(/returned no path .*Nothing was changed/);
        expect(sentOf(UpdateRoleCommand)).toHaveLength(0);
      });

      it('fails as a provisioning error, sending nothing else, when the live path cannot be read', async () => {
        mockSend.mockImplementation((cmd: unknown) =>
          cmd instanceof GetRoleCommand
            ? Promise.reject(new Error('AccessDenied: not authorized to perform iam:GetRole'))
            : Promise.resolve({})
        );

        const error = await updateWith();
        expect(error).toBeInstanceOf(ProvisioningError);
        expect(error).not.toBeInstanceOf(ResourceUpdateNotSupportedError);
        expect((error as Error).message).toMatch(/Failed to read the path of IAM role L: .*AccessDenied/);
        expect(mockSend).toHaveBeenCalledTimes(1);
      });

      // A rename replaces the role whatever its path: no live-path read, so a
      // GetRole failure cannot fail it.
      it('reads no live path for a rename', async () => {
        mockSend.mockImplementation((cmd: unknown) =>
          cmd instanceof GetRoleCommand
            ? Promise.reject(new Error('AccessDenied: not authorized to perform iam:GetRole'))
            : Promise.resolve(
                cmd instanceof CreateRoleCommand
                  ? { Role: { Arn: 'arn:aws:iam::0:role/svc/MyStack-new', RoleId: 'r2' } }
                  : {}
              )
        );

        await updateWith({ RoleName: 'new' });
        const first = mockSend.mock.calls[0]?.[0] as { input: { RoleName?: string } };
        expect(first).toBeInstanceOf(CreateRoleCommand);
        expect(first.input.RoleName).toBe('MyStack-new');
      });
    });

    // Issue #1819: a RoleName change is immutable, so the provider replaces --
    // create the new role, then delete the old. When that delete fails the old
    // role survives untracked, and before the outcome channel that was a bare
    // logger.warn with the deploy exiting 0.
    it('reports partial when the old role cannot be deleted during a replacement', async () => {
      mockSend.mockResolvedValueOnce({
        Role: { RoleName: 'new-role', Arn: 'arn:aws:iam::0:role/new-role', RoleId: 'r2' },
      }); // create()
      mockSend.mockRejectedValueOnce(new Error('DeleteConflict: role has attached entities'));

      const result = await provider.update(
        'L',
        'old-role',
        'AWS::IAM::Role',
        { RoleName: 'new-role', AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] } },
        { RoleName: 'old-role', AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] } }
      );

      // The row succeeded: the new role exists and is what state points at.
      expect(result.wasReplaced).toBe(true);
      expect(result.outcome).toBe('partial');
      // Names the OLD physical id -- the only place it still exists once state
      // has been re-pointed.
      expect(result.reason).toContain('old-role');
      expect(result.reason).toContain('DeleteConflict');
      // go-to-k/cdkd#4911: never kept, since `delete()` strips the role first.
      expect(result.outcome === 'partial' && result.oldResourceSurvivor).toBeUndefined();
    });

    it("deletes the old role as one the stack's profile still holds (go-to-k/cdkd#6770)", async () => {
      // The profile's own update, which points it at the new role, runs only
      // after this row: the old role's delete must still remove it from it.
      mockSend.mockResolvedValueOnce({
        Role: { RoleName: 'new-role', Arn: 'arn:aws:iam::0:role/new-role', RoleId: 'r2' },
      });
      const del = vi.spyOn(provider, 'delete').mockResolvedValue(undefined);

      await provider.update(
        'L',
        'old-role',
        'AWS::IAM::Role',
        { RoleName: 'new-role', AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] } },
        { RoleName: 'old-role', AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] } }
      );

      expect(del).toHaveBeenCalledTimes(1);
      expect(del.mock.calls[0]![1]).toBe('old-role');
      expect(del.mock.calls[0]![4]).toHaveProperty('stackHoldersStillAttached', true);
    });

    it("forwards the deploy's stack-wide printing masker to the old role's delete (go-to-k/cdkd#6772)", async () => {
      mockSend.mockResolvedValueOnce({
        Role: { RoleName: 'new-role', Arn: 'arn:aws:iam::0:role/new-role', RoleId: 'r2' },
      });
      const del = vi.spyOn(provider, 'delete').mockResolvedValue(undefined);
      const maskStackSecretNames = (text: string) => text.split('SECRET').join('***');

      await provider.update(
        'L',
        'old-role',
        'AWS::IAM::Role',
        { RoleName: 'new-role', AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] } },
        { RoleName: 'old-role', AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] } },
        { maskStackSecretNames }
      );

      expect(del.mock.calls[0]![4]).toHaveProperty('maskStackSecretNames', maskStackSecretNames);
    });

    // `reason` here is PERSISTED as the row's `outcome: 'partial'` text, so the
    // rule for this site is that its wording does not move. The case above
    // cannot enforce that: it drives the failure through `this.delete`, which
    // wraps into a `ProvisioningError` whose `name` is that class -- so
    // `String(err)` and `err.message` differ only by a redundant class prefix
    // and the two spellings look interchangeable.
    //
    // They are not, on the path where `delete` throws WITHOUT wrapping. There
    // `String(err)` carries the thrown value's own `name` and `err.message`
    // does not, so a sweep converting this site to
    // `describeAwsFailure(err).detail` -- which IS `err.message` -- silently
    // shortens a persisted reason. That sweep happened; nothing was red. This
    // is the case that would have caught it.
    //
    // The spy is what reaches that path: `IAMRoleProvider.delete` wraps every
    // failure into a `ProvisioningError`, so in production the dropped prefix
    // is `ProvisioningError: ` rather than AWS's own code. The PROPERTY is the
    // same either way -- a persisted reason does not change wording -- and the
    // spy states it in the form where the two spellings visibly differ.
    it('persists the unwrapped failure verbatim, name included', async () => {
      mockSend.mockResolvedValueOnce({
        Role: { RoleName: 'new-role', Arn: 'arn:aws:iam::0:role/new-role', RoleId: 'r2' },
      });
      const awsShaped = Object.assign(
        new Error('Cannot delete entity, must detach all policies first.'),
        { name: 'DeleteConflict', $metadata: { httpStatusCode: 409 } }
      );
      vi.spyOn(provider, 'delete').mockRejectedValue(awsShaped);

      const result = await provider.update(
        'L',
        'old-role',
        'AWS::IAM::Role',
        { RoleName: 'new-role', AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] } },
        { RoleName: 'old-role', AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] } }
      );

      expect(result.outcome).toBe('partial');
      // Byte-for-byte what `String(error)` produced before this sweep. Asserted
      // whole rather than by fragments: the defect was a MISSING prefix, and a
      // `toContain` on the message alone passes with it missing.
      expect(result.reason).toBe(
        'old role old-role could not be deleted: DeleteConflict: Cannot delete ' +
          'entity, must detach all policies first.'
      );
    });

    // The #1778 SKIP class: non-throwing, so it sails past the catch that would
    // otherwise have reported it.
    it('reports partial when the inner delete SKIPS rather than throws', async () => {
      mockSend.mockResolvedValueOnce({
        Role: { RoleName: 'new-role', Arn: 'arn:aws:iam::0:role/new-role', RoleId: 'r2' },
      });
      vi.spyOn(provider, 'delete').mockResolvedValue({
        outcome: 'skipped',
        reason: 'malformed physicalId in state — no delete issued',
      });

      const result = await provider.update(
        'L',
        'old-role',
        'AWS::IAM::Role',
        { RoleName: 'new-role', AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] } },
        { RoleName: 'old-role', AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] } }
      );

      expect(result.outcome).toBe('partial');
      expect(result.reason).toContain('old-role');
      expect(result.reason).toContain('no delete issued');
      expect(result.outcome === 'partial' && result.oldResourceSurvivor).toBeUndefined();
    });

    it('never reports the old role kept, even when AWS refused its delete by name (#4911)', async () => {
      mockSend.mockResolvedValueOnce({
        Role: { RoleName: 'new-role', Arn: 'arn:aws:iam::0:role/new-role', RoleId: 'r2' },
      });
      const conflict = Object.assign(new Error('role has attached entities'), {
        name: 'DeleteConflict',
      });
      vi.spyOn(provider, 'delete').mockRejectedValue(
        new Error('Failed to delete IAM role L', { cause: conflict })
      );

      const result = await provider.update(
        'L',
        'old-role',
        'AWS::IAM::Role',
        { RoleName: 'new-role', AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] } },
        { RoleName: 'old-role', AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] } }
      );

      expect(result.outcome).toBe('partial');
      // `delete()` detaches its policies and leaves its instance profiles
      // before `DeleteRole`, so a refused role is not whole: never re-adopted.
      expect(result.outcome === 'partial' && result.oldResourceSurvivor).toBeUndefined();
    });

    // The clean control: a replacement whose delete SUCCEEDS must carry no
    // outcome, or every replacement would render and count as a partial.
    it('reports no outcome when the old role is deleted cleanly', async () => {
      mockSend.mockResolvedValueOnce({
        Role: { RoleName: 'new-role', Arn: 'arn:aws:iam::0:role/new-role', RoleId: 'r2' },
      }); // create()
      mockSend.mockResolvedValue({}); // the delete()'s cleanup calls all succeed

      const result = await provider.update(
        'L',
        'old-role',
        'AWS::IAM::Role',
        { RoleName: 'new-role', AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] } },
        { RoleName: 'old-role', AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] } }
      );

      expect(result.wasReplaced).toBe(true);
      expect(result.outcome).toBeUndefined();
      expect(result.reason).toBeUndefined();
    });

    // Issue #4023: `cdkd drift --revert` (`desiredFromAwsReadback`) derives the
    // name outside the deploy's stack-name / prefix scope, so its bag can name
    // the template's pre-prefix `RoleName` while the live role carries the
    // prefixed one. The same input WITHOUT the flag replaces (control below),
    // so the flag is what keeps the live role.
    describe('drift revert keeps the recorded name (issue #4023)', () => {
      const DOC = { Version: '2012-10-17', Statement: [] };
      const sent = (klass: { new (...args: never[]): unknown }): unknown[] =>
        mockSend.mock.calls.filter((c) => c[0] instanceof klass).map((c) => c[0]);

      it('updates in place and warns instead of replacing', async () => {
        const warn = vi.mocked(getLogger().child('IAMRoleProvider').warn);
        mockSend.mockResolvedValueOnce({}); // UpdateRoleCommand
        mockSend.mockResolvedValueOnce({
          Role: { RoleName: 'MyStack-my-role', Arn: 'arn:aws:iam::0:role/MyStack-my-role' },
        }); // GetRoleCommand

        const result = await provider.update(
          'L',
          'MyStack-my-role',
          'AWS::IAM::Role',
          { RoleName: 'my-role', AssumeRolePolicyDocument: DOC },
          { RoleName: 'MyStack-my-role', AssumeRolePolicyDocument: DOC },
          { desiredFromAwsReadback: true }
        );

        expect(mockSend).toHaveBeenCalledTimes(2);
        expect(result.wasReplaced).toBe(false);
        expect(result.physicalId).toBe('MyStack-my-role');
        expect(sent(CreateRoleCommand)).toHaveLength(0);
        expect(sent(DeleteRoleCommand)).toHaveLength(0);
        const update = sent(UpdateRoleCommand)[0] as UpdateRoleCommand;
        expect(update.input.RoleName).toBe('MyStack-my-role');
        const lines = warn.mock.calls.map((c) => String(c[0]));
        expect(
          lines.some(
            (l) =>
              l.includes('RoleName is not reverted') &&
              l.includes('MyStack-my-role') &&
              l.includes('derive my-role')
          )
        ).toBe(true);
      });

      it('still replaces on the template path (control)', async () => {
        mockSend.mockResolvedValueOnce({
          Role: { RoleName: 'my-role', Arn: 'arn:aws:iam::0:role/my-role', RoleId: 'r2' },
        }); // create()
        mockSend.mockResolvedValue({}); // the delete()'s cleanup calls all succeed

        const result = await provider.update(
          'L',
          'MyStack-my-role',
          'AWS::IAM::Role',
          { RoleName: 'my-role', AssumeRolePolicyDocument: DOC },
          { RoleName: 'MyStack-my-role', AssumeRolePolicyDocument: DOC }
        );

        expect(result.wasReplaced).toBe(true);
        expect(sent(CreateRoleCommand)).toHaveLength(1);
        expect(sent(DeleteRoleCommand)).toHaveLength(1);
      });

      // Issue #1160: a removal reset is an UPDATE value. A rename that also
      // drops Description creates the new role from the TEMPLATE bag, not one
      // carrying the injected reset. Since #5004 Description ('') is the only
      // reset this provider injects and create() already skips a falsy
      // Description, so these two tests pin the outcome but would stay green
      // without the strip in update(); it is defensive, not observable.
      it('a rename that also removes Description creates the role without the reset', async () => {
        mockSend.mockResolvedValueOnce({
          Role: { RoleName: 'my-role', Arn: 'arn:aws:iam::0:role/my-role', RoleId: 'r2' },
        }); // create()
        mockSend.mockResolvedValue({}); // the delete()'s cleanup calls all succeed

        await provider.update(
          'L',
          'MyStack-my-role',
          'AWS::IAM::Role',
          { RoleName: 'my-role', AssumeRolePolicyDocument: DOC },
          { RoleName: 'MyStack-my-role', AssumeRolePolicyDocument: DOC, Description: 'old' }
        );

        const create = sent(CreateRoleCommand);
        expect(create).toHaveLength(1);
        expect((create[0] as { input: Record<string, unknown> }).input).not.toHaveProperty(
          'Description'
        );
      });

      it('the same on the engine path, where the caller already injected the reset', async () => {
        mockSend.mockResolvedValueOnce({
          Role: { RoleName: 'my-role', Arn: 'arn:aws:iam::0:role/my-role', RoleId: 'r2' },
        }); // create()
        mockSend.mockResolvedValue({});

        await provider.update(
          'L',
          'MyStack-my-role',
          'AWS::IAM::Role',
          { RoleName: 'my-role', AssumeRolePolicyDocument: DOC, Description: '' },
          { RoleName: 'MyStack-my-role', AssumeRolePolicyDocument: DOC, Description: 'old' },
          { removedProperties: new Set(['Description']) }
        );

        const create = sent(CreateRoleCommand);
        expect(create).toHaveLength(1);
        expect((create[0] as { input: Record<string, unknown> }).input).not.toHaveProperty(
          'Description'
        );
      });

      // The replacement arm re-derives the name inside `create()`, so a Path
      // mismatch on a revert must refuse rather than replace under the bare name.
      it('refuses a Path revert instead of replacing the role', async () => {
        await expect(
          provider.update(
            'L',
            'MyStack-my-role',
            'AWS::IAM::Role',
            { RoleName: 'my-role', Path: '/other/', AssumeRolePolicyDocument: DOC },
            { RoleName: 'MyStack-my-role', Path: '/', AssumeRolePolicyDocument: DOC },
            { desiredFromAwsReadback: true }
          )
        ).rejects.toThrow(
          // go-to-k/cdkd#7360: a deploy leaves the role NO_CHANGE, so the
          // remedy re-creates it.
          /Path cannot be reverted to \/other\/ .*never replaces the role MyStack-my-role\. Nothing was changed; re-create it by deploying the stack without it and then with it again \(anything that references it has to come out with it\), or by destroying and re-deploying the stack \(which deletes every resource in the stack, with its data\)\.$/
        );
        expect(mockSend).not.toHaveBeenCalled();
      });

      // The recorded name of a secret-derived RoleName is truncated with a hash,
      // so it holds no copy of the derived needle: it is masked through the
      // desired-side pair.
      it('masks a secret-derived recorded name in the warning', async () => {
        const warn = vi.mocked(getLogger().child('IAMRoleProvider').warn);
        const secret = `Secret_Value_${'x'.repeat(60)}`;
        const recorded = `MyStack-Secret-Value-${'x'.repeat(34)}-deadbeef`;
        mockSend.mockResolvedValueOnce({}); // UpdateRoleCommand
        mockSend.mockResolvedValueOnce({ Role: { RoleName: recorded, Arn: 'arn:aws:iam::0:role/r' } });

        await provider.update(
          'L',
          recorded,
          'AWS::IAM::Role',
          { RoleName: secret, AssumeRolePolicyDocument: DOC },
          { RoleName: recorded, AssumeRolePolicyDocument: DOC },
          {
            desiredFromAwsReadback: true,
            maskSecrets: (t: string) => t.split(secret).join('***'),
          }
        );

        const line = warn.mock.calls.map((c) => String(c[0])).find((l) => l.includes('is not reverted'));
        expect(line).toBeDefined();
        expect(line).not.toContain('Secret-Value');
        expect(line).not.toContain('Secret_Value');
      });

      it('does not warn when the reverted name matches the recorded one', async () => {
        const warn = vi.mocked(getLogger().child('IAMRoleProvider').warn);
        mockSend.mockResolvedValueOnce({}); // UpdateRoleCommand
        mockSend.mockResolvedValueOnce({
          Role: { RoleName: 'MyStack-my-role', Arn: 'arn:aws:iam::0:role/MyStack-my-role' },
        }); // GetRoleCommand

        const result = await provider.update(
          'L',
          'MyStack-my-role',
          'AWS::IAM::Role',
          { RoleName: 'MyStack-my-role', AssumeRolePolicyDocument: DOC },
          { RoleName: 'MyStack-my-role', AssumeRolePolicyDocument: DOC },
          { desiredFromAwsReadback: true }
        );

        expect(mockSend).toHaveBeenCalledTimes(2);
        expect(result.wasReplaced).toBe(false);
        expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain(
          'is not reverted'
        );
      });
    });

    it('sends UpdateRoleCommand with Description="" so AWS clears the existing description (not silently dropped by truthy gate)', async () => {
      // Regression for the `cdkd drift --revert` "✓ reverted but next
      // drift re-detects the same drift" symptom on IAM Role
      // Description: AWS's `UpdateRole` accepts empty-string as the
      // documented way to clear the description, but the previous
      // truthy gate (`if (properties['Description'])`) silently
      // dropped empty strings and never sent them to AWS. The fix
      // gates on `!== undefined` so the empty string reaches AWS.
      //
      // Only TWO sends actually fire: the props carry no policies/tags, so
      // the policy/tag helpers issue none. Priming the three no-op
      // responses this test used to declare leaked them into the next
      // tests in this file (issue #1655).
      mockSend.mockResolvedValueOnce({}); // UpdateRoleCommand
      mockSend.mockResolvedValueOnce({
        Role: {
          RoleName: 'my-role',
          Arn: 'arn:aws:iam::0:role/my-role',
          Path: '/',
          RoleId: 'role-id',
        },
      }); // GetRoleCommand

      await provider.update(
        'L',
        'my-role',
        'AWS::IAM::Role',
        {
          RoleName: 'my-role',
          AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] },
          Description: '',
          MaxSessionDuration: 3600,
        },
        {
          RoleName: 'my-role',
          AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] },
          Description: 'old-description',
          MaxSessionDuration: 7200,
        }
      );

      // Every primed response must be consumed HERE — a leftover shifts
      // every later test in this file (issue #1655).
      expect(mockSend).toHaveBeenCalledTimes(2);
      const updateCall = mockSend.mock.calls.find((c) => c[0] instanceof UpdateRoleCommand);
      expect(updateCall).toBeDefined();
      const input = updateCall![0].input as {
        RoleName: string;
        Description?: string;
        MaxSessionDuration?: number;
      };
      expect(input.RoleName).toBe('my-role');
      // Empty string MUST reach the API (was dropped by the previous
      // truthy gate); MaxSessionDuration also flows through.
      expect(input.Description).toBe('');
      expect(input.MaxSessionDuration).toBe(3600);
      expect(mockSend.mock.calls.some((c) => c[0] instanceof GetRoleCommand)).toBe(true);
    });

    // Issue #1160 clear-on-removal trio (docs/provider-rules.md#update-removal-semantics-clear-on-removal):
    // IAM UpdateRole has merge semantics (absent field = "no change",
    // live-verified 2026-07-27), while CFn resets a template-removed
    // property to its default. update() must therefore send an explicit
    // reset when a field was present before and is absent now — and ONLY
    // then.
    describe('clear-on-removal (issue #1160)', () => {
      const mockUpdateFlow = () => {
        // With no policies/tags in the props, the policy/tag helpers issue
        // zero sends — the actual consumption is UpdateRoleCommand then
        // GetRoleCommand. (The trio tests only inspect the
        // UpdateRoleCommand input.)
        mockSend.mockResolvedValueOnce({}); // UpdateRoleCommand
        mockSend.mockResolvedValueOnce({
          Role: {
            RoleName: 'my-role',
            Arn: 'arn:aws:iam::0:role/my-role',
            Path: '/',
            RoleId: 'role-id',
          },
        }); // GetRoleCommand
      };
      const baseProps = {
        RoleName: 'my-role',
        AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] },
      };
      const findUpdateInput = () => {
        // Pins that mockUpdateFlow() primed exactly what the flow consumes
        // — an over-priming means the test misreads the path (issue #1655).
        expect(mockSend).toHaveBeenCalledTimes(2);
        const updateCall = mockSend.mock.calls.find((c) => c[0] instanceof UpdateRoleCommand);
        expect(updateCall).toBeDefined();
        return updateCall![0].input as {
          RoleName: string;
          Description?: string;
          MaxSessionDuration?: number;
        };
      };

      it('removal: Description is reset to "" but MaxSessionDuration is KEPT (no member sent; issue #5004)', async () => {
        mockUpdateFlow();

        await provider.update('L', 'my-role', 'AWS::IAM::Role', baseProps, {
          ...baseProps,
          Description: 'old-description',
          MaxSessionDuration: 7200,
        });

        const input = findUpdateInput();
        // CloudFormation resets a removed Description but KEEPS a removed
        // MaxSessionDuration (real A/B, go-to-k/cdkd#5004); an omitted
        // UpdateRole member means "unchanged".
        expect(input.Description).toBe('');
        expect(input).not.toHaveProperty('MaxSessionDuration');
      });

      it('never present: fields absent from both sides stay absent from the input (no spurious reset)', async () => {
        mockUpdateFlow();

        await provider.update('L', 'my-role', 'AWS::IAM::Role', baseProps, baseProps);

        const input = findUpdateInput();
        expect(input).not.toHaveProperty('Description');
        expect(input).not.toHaveProperty('MaxSessionDuration');
      });

      it('mixed: kept Description passes through unchanged while removed MaxSessionDuration is not sent', async () => {
        mockUpdateFlow();

        await provider.update(
          'L',
          'my-role',
          'AWS::IAM::Role',
          { ...baseProps, Description: 'kept-description' },
          { ...baseProps, Description: 'kept-description', MaxSessionDuration: 7200 }
        );

        const input = findUpdateInput();
        expect(input.Description).toBe('kept-description');
        expect(input).not.toHaveProperty('MaxSessionDuration');
      });

      // go-to-k/cdkd#8318: CloudFormation RESETS a removed
      // MaxSigninSessionDuration (A/B: 14400 back to unset, which follows MaxSessionDuration),
      // unlike MaxSessionDuration above.
      it('removal: MaxSigninSessionDuration sends the documented reset flag, not a value', async () => {
        mockUpdateFlow();

        await provider.update('L', 'my-role', 'AWS::IAM::Role', baseProps, {
          ...baseProps,
          MaxSigninSessionDuration: 14400,
        });

        const input = findUpdateInput() as Record<string, unknown>;
        expect(input['ResetMaxSigninSessionDuration']).toBe(true);
        expect(input).not.toHaveProperty('MaxSigninSessionDuration');
      });

      it('declared: MaxSigninSessionDuration is sent and no reset accompanies it', async () => {
        mockUpdateFlow();

        await provider.update(
          'L',
          'my-role',
          'AWS::IAM::Role',
          { ...baseProps, MaxSigninSessionDuration: 7200 },
          { ...baseProps, MaxSigninSessionDuration: 14400 }
        );

        const input = findUpdateInput() as Record<string, unknown>;
        expect(input['MaxSigninSessionDuration']).toBe(7200);
        expect(input).not.toHaveProperty('ResetMaxSigninSessionDuration');
      });

      // An unset value follows MaxSessionDuration and GetRole reports it, so a
      // `drift --revert` desired bag (built from the read-back) carries the
      // live number; re-sending it would pin an unset role to that value.
      it('unchanged: an equal MaxSigninSessionDuration on both sides is not re-sent', async () => {
        mockUpdateFlow();

        await provider.update(
          'L',
          'my-role',
          'AWS::IAM::Role',
          { ...baseProps, MaxSigninSessionDuration: 3600 },
          { ...baseProps, MaxSigninSessionDuration: 3600 }
        );

        const input = findUpdateInput() as Record<string, unknown>;
        expect(input).not.toHaveProperty('MaxSigninSessionDuration');
        expect(input).not.toHaveProperty('ResetMaxSigninSessionDuration');
      });

      it('never present: MaxSigninSessionDuration absent from both sides sends neither member', async () => {
        mockUpdateFlow();

        await provider.update('L', 'my-role', 'AWS::IAM::Role', baseProps, baseProps);

        const input = findUpdateInput() as Record<string, unknown>;
        expect(input).not.toHaveProperty('MaxSigninSessionDuration');
        expect(input).not.toHaveProperty('ResetMaxSigninSessionDuration');
      });
    });

    it('round-trip: empty-string Description placeholder reaches UpdateRoleCommand (truthy-gate guard)', async () => {
      // Mechanical guard for the truthy-gate regression. See
      // docs/provider-rules.md#readcurrentstate-for-drift-detection.
      //
      // The IAM Role bug class:
      //   - readCurrentState emits Description: '' as the always-emit
      //     placeholder when AWS has no description.
      //   - update() must propagate '' to UpdateRoleCommand so AWS clears
      //     the description on revert. A truthy gate (`if (props['X'])`)
      //     would silently drop '' and `cdkd drift --revert` would
      //     report "reverted" but the next drift re-detects the same
      //     drift (the original silent fail mode).

      // Build observed snapshot directly (matches what readCurrentState
      // would produce for a role with no description) — readCurrentState
      // is exercised by its own dedicated test file.
      const observed = {
        RoleName: 'my-role',
        Path: '/',
        AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] },
        Description: '',
        MaxSessionDuration: 3600,
        ManagedPolicyArns: [] as string[],
        Tags: [] as Array<{ Key: string; Value: string }>,
      };

      // Round-trip: pass observed as both new (desired) and old.
      // Two sends only — the empty ManagedPolicyArns / Tags produce no
      // delta, so the policy/tag helpers issue none (issue #1655).
      mockSend.mockResolvedValueOnce({}); // UpdateRoleCommand
      mockSend.mockResolvedValueOnce({
        Role: {
          RoleName: 'my-role',
          Arn: 'arn:aws:iam::0:role/my-role',
          Path: '/',
          RoleId: 'role-id',
        },
      });

      await provider.update('L', 'my-role', 'AWS::IAM::Role', observed, observed);

      // Truthy-gate assertion: UpdateRole MUST receive the empty
      // Description so AWS clears it. The previous truthy gate would
      // have dropped this and the test would fail.
      expect(mockSend).toHaveBeenCalledTimes(2);
      const updateCall = mockSend.mock.calls.find((c) => c[0] instanceof UpdateRoleCommand);
      expect(updateCall).toBeDefined();
      const input = updateCall![0].input as {
        RoleName: string;
        Description?: string;
        MaxSessionDuration?: number;
      };
      expect(input.Description).toBe('');
      expect(input.MaxSessionDuration).toBe(3600);
    });
  });

  describe('import', () => {
    // No `mockSend.mockReset()` drain of its own: `mockReset: true` in
    // `vite.config.ts` resets every mock before each test (issue #6928), so
    // nothing the update tests above primed can reach this block.

    const importInput = (overrides: Record<string, unknown> = {}) => ({
      logicalId: 'MyRole',
      resourceType: 'AWS::IAM::Role',
      stackName: 'MyStack',
      region: 'us-east-1',
      properties: {},
      ...overrides,
    });

    it('explicit override: verifies via GetRole and returns the physicalId', async () => {
      // A non-`/` Path: the resolver's `Arn` arm would build `role/my-role`
      // and lose it, and its `RoleId` arm refuses (issues #3627, #4077).
      const arn = 'arn:aws:iam::123456789012:role/service/my-role';
      mockSend.mockResolvedValueOnce({
        Role: { RoleName: 'my-role', Path: '/service/', Arn: arn, RoleId: 'AROAEXAMPLE' },
      });

      const result = await provider.import(importInput({ knownPhysicalId: 'my-role' }));

      expect(result).toStrictEqual({
        physicalId: 'my-role',
        attributes: { Arn: arn, RoleId: 'AROAEXAMPLE' },
      });
      expect(mockSend.mock.calls[0][0]).toBeInstanceOf(GetRoleCommand);
    });

    // The `aws:cdk:path` tag walk was removed (issue #1134): AWS rejects
    // `aws:`-prefixed tag writes, so the tag never exists on a real role.
    // With no explicit id, import returns null without issuing any AWS call.
    it('returns null without any AWS call when no explicit id is given', async () => {
      const result = await provider.import(importInput());

      expect(result).toBeNull();
      expect(mockSend).not.toHaveBeenCalled();
    });
  });
});
