/**
 * go-to-k/cdkd#9805: every writer of a secret's value either records the
 * version it wrote or forgets the one recorded, so a later read never pins an
 * older version than the secret serves.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  CreateSecretCommand,
  DeleteSecretCommand,
  UpdateSecretCommand,
} from '@aws-sdk/client-secrets-manager';

const mockSend = vi.fn();
const refuse = vi.fn(async () => {
  throw Object.assign(new Error('refused by the test'), { name: 'AccessDeniedException' });
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    secretsManager: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudControl: { send: refuse, config: { region: () => Promise.resolve('us-east-1') } },
    lambda: { send: refuse },
    sns: { send: refuse },
    s3: { send: refuse },
    sts: { send: refuse },
    configuredRegion: 'us-east-1',
  }),
}));

import { SecretsManagerSecretProvider } from '../../../src/provisioning/providers/secretsmanager-secret-provider.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { CustomResourceProvider } from '../../../src/provisioning/providers/custom-resource-provider.js';
import {
  beginUnknownSecretWriter,
  forgetAllWrittenSecretVersions,
  noteWrittenSecretVersion,
  readWrittenVersion,
  writtenSecretVersion,
  writtenVersionReadDelays,
} from '../../../src/provisioning/secret-written-versions.js';

const ARN = 'arn:aws:secretsmanager:us-east-1:000000000000:secret:my-secret-AbCdEf';
const TYPE = 'AWS::SecretsManager::Secret';
const OLD = 'a1b2c3d4-0000-1111-2222-00000000000a';
const NEW = 'a1b2c3d4-0000-1111-2222-00000000000b';

const generated = (length: number): Record<string, unknown> => ({
  Name: 'my-secret',
  GenerateSecretString: {
    SecretStringTemplate: '{"username":"admin"}',
    GenerateStringKey: 'password',
    PasswordLength: length,
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  forgetAllWrittenSecretVersions();
  mockSend.mockImplementation(async (cmd: unknown) => {
    if (cmd instanceof UpdateSecretCommand) return { ARN, VersionId: NEW };
    if (cmd instanceof CreateSecretCommand) return { ARN, VersionId: NEW };
    if (cmd instanceof DeleteSecretCommand) return {};
    return {};
  });
});
afterEach(() => {
  forgetAllWrittenSecretVersions();
  delete writtenVersionReadDelays.sleep;
});

describe('the secret provider records the version it writes', () => {
  it('an update that sends a new value records the version AWS returned', async () => {
    await new SecretsManagerSecretProvider().update('S', ARN, TYPE, generated(24), generated(20));
    expect(writtenSecretVersion(ARN)).toBe(NEW);
  });

  it('an update that sends no value keeps the recorded version', async () => {
    noteWrittenSecretVersion([ARN], OLD);
    await new SecretsManagerSecretProvider().update(
      'S',
      ARN,
      TYPE,
      { ...generated(20), Description: 'two' },
      { ...generated(20), Description: 'one' }
    );
    expect(mockSend.mock.calls.some(([c]) => c instanceof UpdateSecretCommand)).toBe(true);
    expect(writtenSecretVersion(ARN)).toBe(OLD);
  });

  it('a value sent with no version returned forgets the recorded one', async () => {
    noteWrittenSecretVersion([ARN], OLD);
    mockSend.mockResolvedValue({ ARN });
    await new SecretsManagerSecretProvider().update('S', ARN, TYPE, generated(24), generated(20));
    expect(writtenSecretVersion(ARN)).toBeUndefined();
  });

  it('an update that throws after AWS may have applied it forgets the recorded version', async () => {
    noteWrittenSecretVersion([ARN], OLD);
    mockSend.mockRejectedValue(Object.assign(new Error('socket hang up'), { name: 'TimeoutError' }));
    await new SecretsManagerSecretProvider()
      .update('S', ARN, TYPE, generated(24), generated(20))
      .catch(() => {});
    expect(writtenSecretVersion(ARN)).toBeUndefined();
  });

  it('a create records its first version', async () => {
    const result = await new SecretsManagerSecretProvider().create('S', TYPE, generated(20));
    expect(result.physicalId).toBe(ARN);
    expect(writtenSecretVersion(ARN)).toBe(NEW);
  });

  it('a delete forgets it', async () => {
    noteWrittenSecretVersion([ARN], OLD);
    await new SecretsManagerSecretProvider().delete('S', ARN, TYPE, generated(20)).catch(() => {});
    expect(writtenSecretVersion(ARN)).toBeUndefined();
  });
});

describe('writers that cannot learn the version forget it', () => {
  it.each(['create', 'update', 'delete'] as const)(
    'the Cloud Control route, on %s of a Secrets Manager type',
    async (op) => {
      noteWrittenSecretVersion([ARN], OLD);
      const cc = new CloudControlProvider();
      const run =
        op === 'create'
          ? cc.create('A', 'AWS::SecretsManager::SecretTargetAttachment', { SecretId: ARN })
          : op === 'update'
            ? cc.update('S', ARN, TYPE, generated(24), generated(20))
            : cc.delete('S', ARN, TYPE, generated(20));
      await Promise.resolve(run).catch(() => {});
      expect(writtenSecretVersion(ARN)).toBeUndefined();
    }
  );

  it('the Cloud Control route keeps it for any other type', async () => {
    noteWrittenSecretVersion([ARN], OLD);
    await new CloudControlProvider()
      .update('Q', 'q', 'AWS::SQS::Queue', { SecretId: ARN }, {})
      .catch(() => {});
    expect(writtenSecretVersion(ARN)).toBe(OLD);
  });

  it.each(['create', 'update', 'delete'] as const)('a custom resource %s', async (op) => {
    noteWrittenSecretVersion([ARN], OLD);
    const cr = new CustomResourceProvider({ responseBucket: 'b' });
    const run =
      op === 'create'
        ? cr.create('C', 'Custom::Thing', { ServiceToken: 'arn:aws:lambda:us-east-1:0:function:f', S: ARN })
        : op === 'update'
          ? cr.update('C', 'c', 'Custom::Thing', {}, { S: ARN })
          : cr.delete('C', 'c', 'Custom::Thing', { S: ARN });
    await Promise.resolve(run).catch(() => {});
    expect(writtenSecretVersion(ARN)).toBeUndefined();
  });
});

it('a custom resource given other secrets leaves this one pinned; given none readable, it holds every one', () => {
  noteWrittenSecretVersion([ARN], NEW);
  const other = beginUnknownSecretWriter({ SecretId: 'arn:aws:secretsmanager:us-east-1:0:secret:other-QwErTy' });
  expect(writtenSecretVersion(ARN)).toBe(NEW);
  other();
  expect(writtenSecretVersion(ARN)).toBe(NEW);
  const byName = beginUnknownSecretWriter({ Parameters: JSON.stringify({ SecretId: 'my-secret' }) });
  expect(writtenSecretVersion(ARN)).toBeUndefined();
  byName();
  noteWrittenSecretVersion([ARN], NEW);
  const unknown = beginUnknownSecretWriter(undefined);
  expect(writtenSecretVersion(ARN)).toBeUndefined();
  unknown();
  expect(writtenSecretVersion(ARN)).toBeUndefined();
});

it('no written version is read while a custom resource given the secret runs, nor kept after it', async () => {
  const end = beginUnknownSecretWriter({ SecretArn: ARN });
  noteWrittenSecretVersion([ARN], NEW);
  expect(writtenSecretVersion(ARN)).toBeUndefined();
  end();
  end();
  expect(writtenSecretVersion(ARN)).toBeUndefined();
  noteWrittenSecretVersion([ARN], NEW);
  expect(writtenSecretVersion(ARN)).toBe(NEW);
});

describe('readWrittenVersion', () => {
  const notFound = () => Object.assign(new Error('nope'), { name: 'ResourceNotFoundException' });

  it('retries a written version until it is readable, within a bound', async () => {
    const sleeps: number[] = [];
    writtenVersionReadDelays.sleep = async (ms) => {
      sleeps.push(ms);
    };
    let left = 2;
    const read = vi.fn(async () => {
      if (left-- > 0) throw notFound();
      return 'ok';
    });
    expect(await readWrittenVersion(read, true)).toBe('ok');
    expect(read).toHaveBeenCalledTimes(3);
    const always = vi.fn(async () => {
      throw notFound();
    });
    await expect(readWrittenVersion(always, true)).rejects.toThrow('nope');
    expect(always.mock.calls.length).toBeGreaterThan(3);
    expect(always.mock.calls.length).toBeLessThan(20);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThan(60_000);
  });

  it('fails at once for any other read or error', async () => {
    writtenVersionReadDelays.sleep = async () => {};
    const missing = vi.fn(async () => {
      throw notFound();
    });
    await expect(readWrittenVersion(missing, false)).rejects.toThrow('nope');
    expect(missing).toHaveBeenCalledTimes(1);
    const denied = vi.fn(async () => {
      throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
    });
    await expect(readWrittenVersion(denied, true)).rejects.toThrow('denied');
    expect(denied).toHaveBeenCalledTimes(1);
  });
});
