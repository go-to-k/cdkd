/**
 * go-to-k/cdkd#8841: a kept rotated access key registered from any state this process loads is
 * never deleted, directly or with its IAM user, by any delete route; only an explicit destroy of
 * the owning stack (nested children included) may delete it.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { ListAccessKeysCommand, NoSuchEntityException } from '@aws-sdk/client-iam';

const sends = vi.hoisted(() => ({ iam: vi.fn(), cc: vi.fn() }));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    iam: { send: sends.iam, config: { region: () => Promise.resolve('us-east-1') } },
    cloudControl: { send: sends.cc, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

import {
  heldKeyRefusal,
  registerHeldCredentials,
  resetHeldCredentialsForTests,
} from '../../../src/deployment/held-credential-registry.js';
import { HELD_KEY_SKIP_REASON } from '../../../src/provisioning/held-key-delete-guard.js';
import { withHeldKeyDestroyScope } from '../../../src/cli/commands/destroy-runner/run.js';
import { IAMUserGroupProvider } from '../../../src/provisioning/providers/iam-user-group-provider.js';
import { IAMAccessKeyProvider } from '../../../src/provisioning/providers/iam-access-key-provider.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import type { SupersededResourceRecord } from '../../../src/types/state.js';

const row = (id: string, user: string, mark = true): SupersededResourceRecord => ({
  logicalId: 'Key',
  supersededAt: 1,
  state: {
    physicalId: id,
    resourceType: 'AWS::IAM::AccessKey',
    provisionedBy: 'sdk',
    properties: { UserName: user },
  } as SupersededResourceRecord['state'],
  ...(mark && { heldForCredentialReaders: { holders: [{ logicalId: 'Param' }] } }),
});
const SKIPPED = { outcome: 'skipped', reason: HELD_KEY_SKIP_REASON };

beforeEach(() => {
  resetHeldCredentialsForTests();
  sends.iam.mockImplementation((command: unknown) =>
    command instanceof ListAccessKeysCommand
      ? Promise.resolve({ AccessKeyMetadata: [{ AccessKeyId: 'AKIAHELDEXAMPLE' }] })
      : Promise.reject(new Error('no delete expected'))
  );
  sends.cc.mockRejectedValue(new Error('no Cloud Control call expected'));
});

describe('the registry', () => {
  it('knows only marked access keys, and names the IAM delete command', () => {
    registerHeldCredentials('S', 'us-east-1', [row('AKIAHELDEXAMPLE', 'Owner'), row('AKIAPLAINEXAMPLE', 'Owner', false)]);
    expect(heldKeyRefusal('AKIAHELDEXAMPLE')).toContain(
      'aws iam delete-access-key --user-name Owner --access-key-id AKIAHELDEXAMPLE'
    );
    expect(heldKeyRefusal('AKIAPLAINEXAMPLE')).toBeUndefined();
  });

  it("an explicit destroy of the owning stack (or a child it destroys) bypasses; another stack's or a deploy's does not", () => {
    registerHeldCredentials('Child', 'us-east-1', [row('AKIAHELDEXAMPLE', 'Owner')]);
    const refusedIn = (stack: string, stackDestroy: boolean): boolean =>
      withHeldKeyDestroyScope(stack, { region: 'us-east-1' }, { stackDestroy, baseRegion: 'us-east-1' }, () =>
        heldKeyRefusal('AKIAHELDEXAMPLE') !== undefined
      );
    expect(refusedIn('Child', true)).toBe(false);
    expect(refusedIn('Child', false)).toBe(true);
    expect(refusedIn('Other', true)).toBe(true);
    const nested = withHeldKeyDestroyScope('Parent', { region: 'us-east-1' }, { stackDestroy: true, baseRegion: 'us-east-1' }, () =>
      withHeldKeyDestroyScope('Child', { region: 'us-east-1' }, { stackDestroy: true, baseRegion: 'us-east-1' }, () =>
        heldKeyRefusal('AKIAHELDEXAMPLE')
      )
    );
    expect(nested).toBeUndefined();
  });

  it("a destroy registers the stack's own kept keys", () => {
    withHeldKeyDestroyScope('S', { region: 'us-east-1', supersededResources: [row('AKIAHELDEXAMPLE', 'Owner')] }, { baseRegion: 'us-east-1' }, () => undefined);
    expect(heldKeyRefusal('AKIAHELDEXAMPLE')).toBeDefined();
  });
});

describe('every delete route skips a kept key and its owner, matched by key id', () => {
  beforeEach(() => registerHeldCredentials('S', 'us-east-1', [row('AKIAHELDEXAMPLE', 'Owner')]));

  it('the SDK IAM user delete: listed by IAM, whatever the name says', async () => {
    expect(await new IAMUserGroupProvider().delete('User', 'someone-else', 'AWS::IAM::User')).toEqual(SKIPPED);
    expect(sends.iam.mock.calls.map(([c]) => c.constructor.name)).toEqual(['ListAccessKeysCommand']);
  });

  it('an unlistable user is kept; a gone one is not guarded', async () => {
    sends.iam.mockRejectedValueOnce(new Error('AccessDenied'));
    expect(await new IAMUserGroupProvider().delete('User', 'Owner', 'AWS::IAM::User')).toEqual(SKIPPED);
    sends.iam.mockImplementation(() =>
      Promise.reject(new NoSuchEntityException({ message: 'gone', $metadata: {} }))
    );
    expect(await new IAMUserGroupProvider().delete('User', 'Owner', 'AWS::IAM::User')).not.toEqual(SKIPPED);
  });

  it('the SDK access key delete', async () => {
    expect(
      await new IAMAccessKeyProvider().delete('Key', 'AKIAHELDEXAMPLE', 'AWS::IAM::AccessKey', { UserName: 'Owner' })
    ).toEqual(SKIPPED);
    expect(sends.iam).not.toHaveBeenCalled();
  });

  it.each([
    ['AWS::IAM::User', 'Owner'],
    ['AWS::IAM::AccessKey', 'AKIAHELDEXAMPLE'],
  ])('the Cloud Control delete of %s', async (type, id) => {
    expect(await new CloudControlProvider().delete('X', id, type)).toEqual(SKIPPED);
    expect(sends.cc).not.toHaveBeenCalled();
  });

  it('nothing is listed while no kept key is known', async () => {
    resetHeldCredentialsForTests();
    sends.iam.mockImplementation(() =>
      Promise.reject(new NoSuchEntityException({ message: 'gone', $metadata: {} }))
    );
    await new IAMUserGroupProvider().delete('User', 'Owner', 'AWS::IAM::User').catch(() => undefined);
    expect(sends.iam.mock.calls.some(([c]) => c instanceof ListAccessKeysCommand)).toBe(false);
  });
});
