import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  GetGroupCommand,
  GetUserCommand,
  UpdateGroupCommand,
  UpdateUserCommand,
} from '@aws-sdk/client-iam';

// #3723: an IAM User's or Group's `Path` is mutable in place (the schema does
// not make it create-only, and CloudFormation applies it with UpdateUser /
// UpdateGroup `NewPath`), but update() never sent it, so a changed Path
// deployed green while the principal stayed where it was.

const mockSend = vi.fn();
const warn = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    iam: {
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => warn(...args),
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

import { IAMUserGroupProvider } from '../../../src/provisioning/providers/iam-user-group-provider.js';
import type { UpdateContext } from '../../../src/types/resource.js';

// IAM's ARN embeds the path: the moved one is answered only once the move was
// sent, so a read placed before the move records the stale ARN and fails.
const arnOf = (kind: 'user' | 'group', name: string, moved: boolean): string =>
  `arn:aws:iam::123456789012:${kind}/${moved ? 'b' : 'a'}/${name}`;
const USER_ARN = arnOf('user', 'alice', true);
const GROUP_ARN = arnOf('group', 'devs', true);

function moves(): Array<[string, unknown]> {
  return mockSend.mock.calls
    .map((c) => c[0] as object)
    .filter((c) => c instanceof UpdateUserCommand || c instanceof UpdateGroupCommand)
    .map((c) => [c.constructor.name, (c as UpdateUserCommand | UpdateGroupCommand).input]);
}

beforeEach(() => {
  mockSend.mockReset();
  warn.mockReset();
  let moved = false;
  mockSend.mockImplementation(async (command: unknown) => {
    if (command instanceof UpdateUserCommand || command instanceof UpdateGroupCommand) {
      moved = true;
    }
    if (command instanceof GetUserCommand) return { User: { Arn: arnOf('user', 'alice', moved) } };
    if (command instanceof GetGroupCommand) {
      return { Group: { Arn: arnOf('group', 'devs', moved) }, Users: [] };
    }
    return {};
  });
});

describe.each([
  {
    type: 'AWS::IAM::User',
    name: 'alice',
    nameKey: 'UserName',
    command: 'UpdateUserCommand',
    arn: USER_ARN,
  },
  {
    type: 'AWS::IAM::Group',
    name: 'devs',
    nameKey: 'GroupName',
    command: 'UpdateGroupCommand',
    arn: GROUP_ARN,
  },
])('$type Path on update', ({ type, name, nameKey, command, arn }) => {
  const update = (
    next: Record<string, unknown>,
    prev: Record<string, unknown>,
    context?: UpdateContext
  ) =>
    new IAMUserGroupProvider().update(
      'Principal',
      name,
      type,
      { [nameKey]: name, ...next },
      { [nameKey]: name, ...prev },
      context
    );

  it('moves the principal to a changed Path, and returns the ARN read after the move', async () => {
    const result = await update({ Path: '/b/' }, { Path: '/a/' });
    expect(moves()).toEqual([[command, { [nameKey]: name, NewPath: '/b/' }]]);
    expect(result.attributes).toEqual({ Arn: arn });
  });

  // go-to-k/cdkd#7538: CloudFormation keeps the live path when the template
  // removes Path (real CloudFormation A/B: /a/ stayed /a/, same id).
  it('keeps the live path when the Path is removed, as CloudFormation does', async () => {
    const result = await update({}, { Path: '/a/' });
    expect(moves()).toEqual([]);
    // No move, so the identity read made before the writes answers the ARN.
    expect(result.attributes).toEqual({ Arn: arnOf(type === 'AWS::IAM::User' ? 'user' : 'group', name, false) });
  });

  it('moves it from the default / to a newly declared Path', async () => {
    await update({ Path: '/b/' }, {});
    expect(moves()).toEqual([[command, { [nameKey]: name, NewPath: '/b/' }]]);
  });

  // A record without Path may follow a kept removal, the principal still at
  // the old path, so a declared / is sent rather than assumed.
  it('moves it to an explicit / against a record that declares none', async () => {
    await update({ Path: '/' }, {});
    expect(moves()).toEqual([[command, { [nameKey]: name, NewPath: '/' }]]);
  });

  it.each([
    ['an unchanged Path', { Path: '/a/' }, { Path: '/a/' }],
    ['no Path on either side', {}, {}],
  ])('sends no move for %s', async (_label, next, prev) => {
    await update(next, prev);
    expect(moves()).toEqual([]);
  });

  describe('rollback revert (replayingState) to a record without Path', () => {
    const replay = (restoredObservedProperties?: Record<string, unknown>): UpdateContext => ({
      replayingState: true,
      ...(restoredObservedProperties && { restoredObservedProperties }),
    });

    it('puts back the path observed after the restored deploy', async () => {
      await update({}, { Path: '/b/' }, replay({ Path: '/a/' }));
      expect(moves()).toEqual([[command, { [nameKey]: name, NewPath: '/a/' }]]);
      expect(warn).not.toHaveBeenCalled();
    });

    it('puts back an observed / (the restored deploy left it at the default)', async () => {
      await update({}, { Path: '/b/' }, replay({ Path: '/' }));
      expect(moves()).toEqual([[command, { [nameKey]: name, NewPath: '/' }]]);
    });

    it('sends nothing when the failed deploy declared no Path either', async () => {
      await update({}, {}, replay({ Path: '/a/' }));
      expect(moves()).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
    });

    it.each([
      ['no snapshot', undefined],
      ['a snapshot without Path', {}],
      ['a redacted Path', { Path: '***' }],
      ['a resolve expression', { Path: '{{resolve:ssm:/p}}' }],
      ['a malformed Path', { Path: 'a/' }],
      ['a non-string Path', { Path: 7 }],
    ])('keeps the live path and warns on %s', async (_label, observed) => {
      await update({}, { Path: '/b/' }, replay(observed));
      expect(moves()).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toMatch(/declares no Path .* no usable pre-deploy/);
    });

    it('sends a declared restored Path as written, whatever the snapshot says', async () => {
      await update({ Path: '/a/' }, { Path: '/b/' }, replay({ Path: '/z/' }));
      expect(moves()).toEqual([[command, { [nameKey]: name, NewPath: '/a/' }]]);
    });
  });

  it('a template update never reads a snapshot for a removed Path', async () => {
    await update({}, { Path: '/b/' }, { restoredObservedProperties: { Path: '/a/' } });
    expect(moves()).toEqual([]);
  });
});
