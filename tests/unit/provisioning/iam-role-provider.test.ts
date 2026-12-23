import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreateRoleCommand,
  DeleteRoleCommand,
  GetRoleCommand,
  NoSuchEntityException,
  UpdateRoleCommand,
} from '@aws-sdk/client-iam';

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

// Instance-profile removal runs only on a same-name re-create's delete-first, so these delete
// cases use it.
const DELETE_FIRST = { stackHoldersStillAttached: true } as const;
// Cleanup removes only profiles the stack's records name, so every profile these cases list must
// be here.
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
      mockSend.mockResolvedValueOnce({ Role: { RoleName: 'my-role' } });
      mockSend.mockResolvedValueOnce({ InstanceProfiles: [] });
      mockSend.mockResolvedValueOnce({
        AttachedPolicies: [
          { PolicyArn: 'arn:aws:iam::123456789012:policy/Policy1' },
          { PolicyArn: 'arn:aws:iam::123456789012:policy/Policy2' },
        ],
      });
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({ PolicyNames: [] });
      mockSend.mockResolvedValueOnce({});

      await deleteFirst(provider);

      expect(mockSend).toHaveBeenCalledTimes(7);

      const detachCalls = mockSend.mock.calls.filter(
        (call) => call[0].constructor.name === 'DetachRolePolicyCommand'
      );
      expect(detachCalls).toHaveLength(2);
    });

    it('should delete inline policies before deleting role', async () => {
      mockSend.mockResolvedValueOnce({ Role: { RoleName: 'my-role' } });
      mockSend.mockResolvedValueOnce({ InstanceProfiles: [] });
      mockSend.mockResolvedValueOnce({ AttachedPolicies: [] });
      mockSend.mockResolvedValueOnce({
        PolicyNames: ['InlinePolicy1', 'InlinePolicy2'],
      });
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({});

      await deleteFirst(provider);

      expect(mockSend).toHaveBeenCalledTimes(7);

      const deleteInlineCalls = mockSend.mock.calls.filter(
        (call) => call[0].constructor.name === 'DeleteRolePolicyCommand'
      );
      expect(deleteInlineCalls).toHaveLength(2);
    });

    it('should remove role from instance profiles before deleting role', async () => {
      mockSend.mockResolvedValueOnce({ Role: { RoleName: 'my-role' } });
      mockSend.mockResolvedValueOnce({
        InstanceProfiles: [
          { InstanceProfileName: 'profile-1' },
          { InstanceProfileName: 'profile-2' },
        ],
      });
      mockSend.mockResolvedValueOnce({ AttachedPolicies: [] });
      mockSend.mockResolvedValueOnce({ PolicyNames: [] });
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({});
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
      mockSend.mockResolvedValueOnce({ Role: { RoleName: 'my-role' } });
      mockSend.mockResolvedValueOnce({
        InstanceProfiles: [{ InstanceProfileName: 'my-instance-profile' }],
      });
      mockSend.mockResolvedValueOnce({
        AttachedPolicies: [
          { PolicyArn: 'arn:aws:iam::123456789012:policy/ManagedPolicy' },
        ],
      });
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({ PolicyNames: ['InlinePolicy'] });
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({});

      await deleteFirst(provider);

      expect(mockSend).toHaveBeenCalledTimes(8);

      const lastCall = mockSend.mock.calls[mockSend.mock.calls.length - 1];
      expect(lastCall[0].constructor.name).toBe('DeleteRoleCommand');
    });

    it('should handle NoSuchEntityException gracefully when detaching already-detached policy', async () => {
      mockSend.mockResolvedValueOnce({ Role: { RoleName: 'my-role' } });
      mockSend.mockResolvedValueOnce({ InstanceProfiles: [] });
      mockSend.mockResolvedValueOnce({
        AttachedPolicies: [
          { PolicyArn: 'arn:aws:iam::123456789012:policy/AlreadyDetached' },
        ],
      });
      mockSend.mockRejectedValueOnce(
        new NoSuchEntityException({ $metadata: {}, message: 'not found' })
      );
      mockSend.mockResolvedValueOnce({ PolicyNames: [] });
      mockSend.mockResolvedValueOnce({});

      await deleteFirst(provider);

      expect(mockSend).toHaveBeenCalledTimes(6);
    });

    it('should handle NoSuchEntityException gracefully when deleting already-deleted inline policy', async () => {
      mockSend.mockResolvedValueOnce({ Role: { RoleName: 'my-role' } });
      mockSend.mockResolvedValueOnce({ InstanceProfiles: [] });
      mockSend.mockResolvedValueOnce({ AttachedPolicies: [] });
      mockSend.mockResolvedValueOnce({ PolicyNames: ['AlreadyDeleted'] });
      mockSend.mockRejectedValueOnce(
        new NoSuchEntityException({ $metadata: {}, message: 'not found' })
      );
      mockSend.mockResolvedValueOnce({});

      await deleteFirst(provider);

      expect(mockSend).toHaveBeenCalledTimes(6);
    });

    it('should handle NoSuchEntityException gracefully when removing role from already-removed instance profile', async () => {
      mockSend.mockResolvedValueOnce({ Role: { RoleName: 'my-role' } });
      mockSend.mockResolvedValueOnce({
        InstanceProfiles: [{ InstanceProfileName: 'already-removed' }],
      });
      mockSend.mockResolvedValueOnce({ AttachedPolicies: [] });
      mockSend.mockResolvedValueOnce({ PolicyNames: [] });
      mockSend.mockRejectedValueOnce(
        new NoSuchEntityException({ $metadata: {}, message: 'not found' })
      );
      mockSend.mockResolvedValueOnce({});

      await deleteFirst(provider);

      expect(mockSend).toHaveBeenCalledTimes(6);
    });

    it('should throw ProvisioningError when a non-NoSuchEntity error occurs during detach', async () => {
      mockSend.mockResolvedValueOnce({ Role: { RoleName: 'my-role' } });
      mockSend.mockResolvedValueOnce({
        AttachedPolicies: [
          { PolicyArn: 'arn:aws:iam::123456789012:policy/Policy1' },
        ],
      });
      mockSend.mockRejectedValueOnce(new Error('Access Denied'));

      await expect(
        deleteFirst(provider)
      ).rejects.toThrow('Failed to delete IAM role MyRole');
    });

    it('should throw ProvisioningError when DeleteRole fails', async () => {
      mockSend.mockResolvedValueOnce({ Role: { RoleName: 'my-role' } });
      mockSend.mockResolvedValueOnce({ InstanceProfiles: [] });
      mockSend.mockResolvedValueOnce({ AttachedPolicies: [] });
      mockSend.mockResolvedValueOnce({ PolicyNames: [] });
      mockSend.mockRejectedValueOnce(new Error('DeleteConflict'));

      await expect(
        deleteFirst(provider)
      ).rejects.toThrow('Failed to delete IAM role MyRole');
    });

    it('should handle role with no attached policies, no inline policies, and no instance profiles', async () => {
      mockSend.mockResolvedValueOnce({ Role: { RoleName: 'my-role' } });
      mockSend.mockResolvedValueOnce({ InstanceProfiles: [] });
      mockSend.mockResolvedValueOnce({ AttachedPolicies: [] });
      mockSend.mockResolvedValueOnce({ PolicyNames: [] });
      mockSend.mockResolvedValueOnce({});

      await deleteFirst(provider);

      expect(mockSend).toHaveBeenCalledTimes(5);
    });

    it('should handle NoSuchEntityException during ListInstanceProfilesForRole (role deleted between steps)', async () => {
      mockSend.mockResolvedValueOnce({ Role: { RoleName: 'my-role' } });
      mockSend.mockRejectedValueOnce(
        new NoSuchEntityException({ $metadata: {}, message: 'not found' })
      );
      mockSend.mockResolvedValueOnce({ AttachedPolicies: [] });
      mockSend.mockResolvedValueOnce({ PolicyNames: [] });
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
    it('refuses a Path-only change as not updatable in place, sending nothing', async () => {
      const doc = { Version: '2012-10-17', Statement: [] };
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

      it('keeps the role in place with one warning when the secret rotated', async () => {
        mockSend.mockImplementation((cmd: unknown) =>
          Promise.resolve(cmd instanceof GetRoleCommand ? { Role: { Path: '/old/' } } : {})
        );

        expect(await updateWith()).toBeUndefined();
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

    it('reports partial when the old role cannot be deleted during a replacement', async () => {
      mockSend.mockResolvedValueOnce({
        Role: { RoleName: 'new-role', Arn: 'arn:aws:iam::0:role/new-role', RoleId: 'r2' },
      });
      mockSend.mockRejectedValueOnce(new Error('DeleteConflict: role has attached entities'));

      const result = await provider.update(
        'L',
        'old-role',
        'AWS::IAM::Role',
        { RoleName: 'new-role', AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] } },
        { RoleName: 'old-role', AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] } }
      );

      expect(result.wasReplaced).toBe(true);
      expect(result.outcome).toBe('partial');
      expect(result.reason).toContain('old-role');
      expect(result.reason).toContain('DeleteConflict');
      expect(result.outcome === 'partial' && result.oldResourceSurvivor).toBeUndefined();
    });

    it("deletes the old role as one the stack's profile still holds (go-to-k/cdkd#6770)", async () => {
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
      expect(del.mock.calls[0]![4]).toHaveProperty('supersededCopy', true);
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
      // Assert the whole persisted reason: `toContain` on the message alone passes with the
      // error-name prefix missing.
      expect(result.reason).toBe(
        'old role old-role could not be deleted: DeleteConflict: Cannot delete ' +
          'entity, must detach all policies first.'
      );
    });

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
      expect(result.outcome === 'partial' && result.oldResourceSurvivor).toBeUndefined();
    });

    it('reports no outcome when the old role is deleted cleanly', async () => {
      mockSend.mockResolvedValueOnce({
        Role: { RoleName: 'new-role', Arn: 'arn:aws:iam::0:role/new-role', RoleId: 'r2' },
      });
      mockSend.mockResolvedValue({});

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

    describe('drift revert keeps the recorded name (issue #4023)', () => {
      const DOC = { Version: '2012-10-17', Statement: [] };
      const sent = (klass: { new (...args: never[]): unknown }): unknown[] =>
        mockSend.mock.calls.filter((c) => c[0] instanceof klass).map((c) => c[0]);

      it('updates in place and warns instead of replacing', async () => {
        const warn = vi.mocked(getLogger().child('IAMRoleProvider').warn);
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({
          Role: { RoleName: 'MyStack-my-role', Arn: 'arn:aws:iam::0:role/MyStack-my-role' },
        });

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
        });
        mockSend.mockResolvedValue({});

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

      it('a rename that also removes Description creates the role without the reset', async () => {
        mockSend.mockResolvedValueOnce({
          Role: { RoleName: 'my-role', Arn: 'arn:aws:iam::0:role/my-role', RoleId: 'r2' },
        });
        mockSend.mockResolvedValue({});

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
        });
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
          /Path cannot be reverted to \/other\/ .*never replaces the role MyStack-my-role\. Nothing was changed; re-create it by deploying the stack without it and then with it again \(anything that references it has to come out with it\), or by destroying and re-deploying the stack \(which deletes every resource in the stack, with its data\)\.$/
        );
        expect(mockSend).not.toHaveBeenCalled();
      });

      // Long on purpose: the recorded name is truncated with a hash, so only the desired-side pair
      // can mask it.
      it('masks a secret-derived recorded name in the warning', async () => {
        const warn = vi.mocked(getLogger().child('IAMRoleProvider').warn);
        const secret = `Secret_Value_${'x'.repeat(60)}`;
        const recorded = `MyStack-Secret-Value-${'x'.repeat(34)}-deadbeef`;
        mockSend.mockResolvedValueOnce({});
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
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({
          Role: { RoleName: 'MyStack-my-role', Arn: 'arn:aws:iam::0:role/MyStack-my-role' },
        });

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
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({
        Role: {
          RoleName: 'my-role',
          Arn: 'arn:aws:iam::0:role/my-role',
          Path: '/',
          RoleId: 'role-id',
        },
      });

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

      expect(mockSend).toHaveBeenCalledTimes(2);
      const updateCall = mockSend.mock.calls.find((c) => c[0] instanceof UpdateRoleCommand);
      expect(updateCall).toBeDefined();
      const input = updateCall![0].input as {
        RoleName: string;
        Description?: string;
        MaxSessionDuration?: number;
      };
      expect(input.RoleName).toBe('my-role');
      expect(input.Description).toBe('');
      expect(input.MaxSessionDuration).toBe(3600);
      expect(mockSend.mock.calls.some((c) => c[0] instanceof GetRoleCommand)).toBe(true);
    });

    describe('clear-on-removal (issue #1160)', () => {
      const mockUpdateFlow = () => {
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({
          Role: {
            RoleName: 'my-role',
            Arn: 'arn:aws:iam::0:role/my-role',
            Path: '/',
            RoleId: 'role-id',
          },
        });
      };
      const baseProps = {
        RoleName: 'my-role',
        AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] },
      };
      const findUpdateInput = () => {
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
        // CloudFormation resets a removed Description but keeps a removed MaxSessionDuration.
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

      // CloudFormation resets a removed MaxSigninSessionDuration, unlike MaxSessionDuration.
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

      it('unchanged: a declared MaxSigninSessionDuration equal to the record is still sent', async () => {
        mockUpdateFlow();

        await provider.update(
          'L',
          'my-role',
          'AWS::IAM::Role',
          { ...baseProps, MaxSigninSessionDuration: 7200 },
          { ...baseProps, MaxSigninSessionDuration: 7200 }
        );

        const input = findUpdateInput() as Record<string, unknown>;
        expect(input['MaxSigninSessionDuration']).toBe(7200);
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
      const observed = {
        RoleName: 'my-role',
        Path: '/',
        AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] },
        Description: '',
        MaxSessionDuration: 3600,
        ManagedPolicyArns: [] as string[],
        Tags: [] as Array<{ Key: string; Value: string }>,
      };

      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({
        Role: {
          RoleName: 'my-role',
          Arn: 'arn:aws:iam::0:role/my-role',
          Path: '/',
          RoleId: 'role-id',
        },
      });

      await provider.update('L', 'my-role', 'AWS::IAM::Role', observed, observed);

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
    const importInput = (overrides: Record<string, unknown> = {}) => ({
      logicalId: 'MyRole',
      resourceType: 'AWS::IAM::Role',
      stackName: 'MyStack',
      region: 'us-east-1',
      properties: {},
      ...overrides,
    });

    it('explicit override: verifies via GetRole and returns the physicalId', async () => {
      // Non-`/` Path on purpose: an Arn rebuilt from the role name (`role/my-role`) would lose it.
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

    it('returns null without any AWS call when no explicit id is given', async () => {
      const result = await provider.import(importInput());

      expect(result).toBeNull();
      expect(mockSend).not.toHaveBeenCalled();
    });
  });
});
