import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockSend, mockStsSend, warn } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  mockStsSend: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('@aws-sdk/client-appconfig', async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    AppConfigClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ sts: { send: mockStsSend } }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return { getLogger: () => ({ child: () => childLogger }) };
});

import {
  GetEnvironmentCommand,
  ListTagsForResourceCommand,
  UpdateEnvironmentCommand,
} from '@aws-sdk/client-appconfig';
import { AppConfigEnvironmentProvider } from '../../../src/provisioning/providers/appconfig-environment-provider.js';
import { RESOURCE_NOT_FOUND, type UpdateContext } from '../../../src/types/resource.js';

/**
 * go-to-k/cdkd#7538: CloudFormation keeps an `AWS::AppConfig::Environment`'s
 * `Description` when the template removes it (real CloudFormation A/B: "desc
 * A" stayed), so a template removal sends none; a rollback revert puts back
 * the pre-deploy reading from the restored record's `observedProperties`.
 */
const TYPE = 'AWS::AppConfig::Environment';
const ID = 'app123|env456';

const updateInput = (): Record<string, unknown> => {
  const call = mockSend.mock.calls.find((c) => c[0] instanceof UpdateEnvironmentCommand);
  return (call![0] as { input: Record<string, unknown> }).input;
};

const revert = (observed: Record<string, unknown> | undefined): UpdateContext =>
  ({ replayingState: true, restoredObservedProperties: observed }) as UpdateContext;

describe('AppConfig Environment Description on removal (go-to-k/cdkd#7538)', () => {
  let provider: AppConfigEnvironmentProvider;

  beforeEach(() => {
    mockSend.mockReset();
    mockSend.mockResolvedValue({});
    mockStsSend.mockReset();
    warn.mockReset();
    provider = new AppConfigEnvironmentProvider();
  });

  it('sends no Description when the template removes it', async () => {
    await provider.update('Env', ID, TYPE, { Name: 'e1' }, { Name: 'e1', Description: 'desc A' });
    expect(updateInput()).not.toHaveProperty('Description');
    expect(warn).not.toHaveBeenCalled();
  });

  it('still sends a declared Description, the empty string included', async () => {
    await provider.update('Env', ID, TYPE, { Name: 'e1', Description: '' }, { Name: 'e1', Description: 'x' });
    expect(updateInput()).toHaveProperty('Description', '');
  });

  it('a rollback revert puts back the observed pre-deploy Description', async () => {
    await provider.update(
      'Env',
      ID,
      TYPE,
      { Name: 'e1' },
      { Name: 'e1', Description: 'failed' },
      revert({ Name: 'e1', Description: 'kept' })
    );
    expect(updateInput()).toHaveProperty('Description', 'kept');
  });

  it('a rollback revert sends "" when the snapshot shows AWS held no Description', async () => {
    await provider.update(
      'Env',
      ID,
      TYPE,
      { Name: 'e1' },
      { Name: 'e1', Description: 'failed' },
      revert({ Name: 'e1', Tags: [] })
    );
    expect(updateInput()).toHaveProperty('Description', '');
  });

  it('a rollback revert sends nothing when the snapshot lacks it and the failed deploy declared ""', async () => {
    await provider.update(
      'Env',
      ID,
      TYPE,
      { Name: 'e1' },
      { Name: 'e1', Description: '' },
      revert({ Name: 'e1', Tags: [] })
    );
    expect(updateInput()).not.toHaveProperty('Description');
  });

  it('a rollback revert sends nothing when the snapshot equals the failed declared value', async () => {
    await provider.update(
      'Env',
      ID,
      TYPE,
      { Name: 'e1' },
      { Name: 'e1', Description: 'same' },
      revert({ Description: 'same' })
    );
    expect(updateInput()).not.toHaveProperty('Description');
  });

  it('a rollback revert of a failed deploy that declared none sends nothing', async () => {
    await provider.update('Env', ID, TYPE, { Name: 'e1' }, { Name: 'e1' }, revert({ Description: 'x' }));
    expect(updateInput()).not.toHaveProperty('Description');
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['no snapshot', undefined],
    ['a redacted reading', { Description: '***' }],
    ['a non-string reading', { Description: 7 }],
  ])('a rollback revert with %s sends nothing and warns', async (_label, observed) => {
    await provider.update(
      'Env',
      ID,
      TYPE,
      { Name: 'e1' },
      { Name: 'e1', Description: 'failed' },
      revert(observed as Record<string, unknown> | undefined)
    );
    expect(updateInput()).not.toHaveProperty('Description');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no usable pre-deploy reading'));
  });

  it('a non-revert caller passing a snapshot does not restore from it', async () => {
    await provider.update(
      'Env',
      ID,
      TYPE,
      { Name: 'e1' },
      { Name: 'e1', Description: 'failed' },
      { restoredObservedProperties: { Description: 'kept' } } as UpdateContext
    );
    expect(updateInput()).not.toHaveProperty('Description');
  });
});

describe('AppConfigEnvironmentProvider.readCurrentState (go-to-k/cdkd#7538)', () => {
  let provider: AppConfigEnvironmentProvider;

  beforeEach(() => {
    mockSend.mockReset();
    mockStsSend.mockReset();
    mockStsSend.mockResolvedValue({ Account: '111122223333' });
    provider = new AppConfigEnvironmentProvider();
  });

  it('reads the environment in template shape, omitting what AWS does not report', async () => {
    mockSend.mockImplementation((cmd: unknown) => {
      if (cmd instanceof GetEnvironmentCommand) {
        return Promise.resolve({
          ApplicationId: 'app123',
          Id: 'env456',
          Name: 'e1',
          State: 'ReadyForDeployment',
        });
      }
      if (cmd instanceof ListTagsForResourceCommand) return Promise.resolve({ Tags: {} });
      return Promise.resolve({});
    });
    await expect(provider.readCurrentState(ID, 'Env', TYPE)).resolves.toEqual({
      ApplicationId: 'app123',
      Name: 'e1',
      Tags: [],
    });
  });

  it('reads Description, Monitors and Tags when present', async () => {
    mockSend.mockImplementation((cmd: unknown) => {
      if (cmd instanceof GetEnvironmentCommand) {
        return Promise.resolve({
          ApplicationId: 'app123',
          Name: 'e2',
          Description: '',
          Monitors: [{ AlarmArn: 'arn:alarm', AlarmRoleArn: 'arn:role' }],
        });
      }
      if (cmd instanceof ListTagsForResourceCommand) {
        expect((cmd as { input: { ResourceArn: string } }).input.ResourceArn).toBe(
          'arn:aws:appconfig:us-east-1:111122223333:application/app123/environment/env456'
        );
        return Promise.resolve({ Tags: { k: 'v', 'aws:cdk:path': 'x' } });
      }
      return Promise.resolve({});
    });
    await expect(provider.readCurrentState(ID, 'Env', TYPE)).resolves.toEqual({
      ApplicationId: 'app123',
      Name: 'e2',
      Description: '',
      Monitors: [{ AlarmArn: 'arn:alarm', AlarmRoleArn: 'arn:role' }],
      Tags: [{ Key: 'k', Value: 'v' }],
    });
  });

  it('reports a missing environment as not found', async () => {
    mockSend.mockRejectedValue(Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' }));
    await expect(provider.readCurrentState(ID, 'Env', TYPE)).resolves.toBe(RESOURCE_NOT_FOUND);
  });

  it('throws a failed tag read rather than reading it as no tags', async () => {
    mockSend.mockImplementation((cmd: unknown) =>
      cmd instanceof ListTagsForResourceCommand
        ? Promise.reject(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }))
        : Promise.resolve({ ApplicationId: 'app123', Name: 'e1' })
    );
    await expect(provider.readCurrentState(ID, 'Env', TYPE)).rejects.toThrow('denied');
  });
});

describe('AppConfigEnvironmentProvider drift of a declared empty Monitors', () => {
  const provider = new AppConfigEnvironmentProvider();
  beforeEach(() => {
    mockSend.mockReset();
    mockStsSend.mockReset();
    mockStsSend.mockResolvedValue({ Account: '111122223333' });
  });
  const answer = (monitors: unknown[] | undefined): void => {
    mockSend.mockImplementation((cmd: unknown) =>
      cmd instanceof ListTagsForResourceCommand
        ? Promise.resolve({ Tags: {} })
        : Promise.resolve({ ApplicationId: 'app123', Name: 'e1', Monitors: monitors })
    );
  };

  it('reads back [] for a record declaring Monitors: [] when AWS reports none', async () => {
    answer(undefined);
    const read = await provider.readCurrentState(ID, 'Env', TYPE, { Monitors: [] });
    expect(read).toMatchObject({ Monitors: [] });
  });

  it('still reads a monitor added out of band beside a declared []', async () => {
    answer([{ AlarmArn: 'arn:alarm' }]);
    const read = await provider.readCurrentState(ID, 'Env', TYPE, { Monitors: [] });
    expect(read).toMatchObject({ Monitors: [{ AlarmArn: 'arn:alarm' }] });
  });

  it('declares only the write-only DeletionProtectionCheck unread', () => {
    expect(provider.getDriftUnknownPaths()).toEqual(['DeletionProtectionCheck']);
  });
});
