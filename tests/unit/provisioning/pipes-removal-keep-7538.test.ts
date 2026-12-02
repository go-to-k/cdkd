/**
 * go-to-k/cdkd#7538: a template that removes an `AWS::Pipes::Pipe`'s
 * `KmsKeyIdentifier` or `LogConfiguration` keeps the live value, as
 * CloudFormation does (real CloudFormation A/B, us-east-1); a rollback revert
 * restores the pre-deploy reading; a kept key whose `AWS::KMS::Key` this
 * deploy deletes is detached.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { UpdateContext } from '../../../src/types/resource.js';

const { mockSend, warn } = vi.hoisted(() => ({ mockSend: vi.fn(), warn: vi.fn() }));
vi.mock('@aws-sdk/client-pipes', async () => {
  const actual =
    await vi.importActual<typeof import('@aws-sdk/client-pipes')>('@aws-sdk/client-pipes');
  return {
    ...actual,
    PipesClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});
vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error: vi.fn(),
    child: vi.fn((): unknown => child),
  };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

import { PipesPipeProvider } from '../../../src/provisioning/providers/pipes-provider.js';
import { prepareRemovalForUpdate } from '../../../src/provisioning/update-removal.js';

const TYPE = 'AWS::Pipes::Pipe';
const BASE = { Name: 'p', Source: 'arn:src', Target: 'arn:tgt', RoleArn: 'arn:role' };
const KEY_ID = '1234abcd-12ab-34cd-56ef-1234567890ab';
const KEY_ARN = `arn:aws:kms:us-east-1:123456789012:key/${KEY_ID}`;
const LOG = {
  Level: 'ERROR',
  CloudwatchLogsLogDestination: {
    LogGroupArn: 'arn:aws:logs:us-east-1:123456789012:log-group:lg:*',
  },
};
const KEPT = { KmsKeyIdentifier: KEY_ID, LogConfiguration: LOG };

beforeEach(() => {
  mockSend.mockReset();
  warn.mockReset();
  mockSend.mockImplementation(async (cmd: { constructor: { name: string } }) => {
    switch (cmd.constructor.name) {
      case 'DescribePipeCommand':
        return {
          Name: 'p',
          Arn: 'arn:aws:pipes:us-east-1:123456789012:pipe/p',
          CurrentState: 'RUNNING',
          LastModifiedTime: new Date(0),
        };
      case 'UpdatePipeCommand':
        return { LastModifiedTime: new Date(0) };
      default:
        throw new Error(`unexpected ${cmd.constructor.name}`);
    }
  });
});

/** Every UpdatePipe input sent. */
function updates(): Array<Record<string, unknown>> {
  return mockSend.mock.calls
    .map((c) => c[0] as { constructor: { name: string }; input: Record<string, unknown> })
    .filter((c) => c.constructor.name === 'UpdatePipeCommand')
    .map((c) => c.input);
}

/** `update()` as the deploy's in-place UPDATE calls it: removals prepared first. */
async function deployUpdate(
  next: Record<string, unknown>,
  prev: Record<string, unknown>,
  context: UpdateContext = {}
): Promise<{ marked: string[] }> {
  const provider = new PipesPipeProvider({ sleep: async () => undefined });
  const prep = prepareRemovalForUpdate(provider, TYPE, next, prev);
  expect(prep.unhandled).toEqual([]);
  const marked: string[] = [];
  await provider.update('Pipe', 'p', TYPE, prep.properties, prev, {
    ...prep.context,
    markUnsettled: (key: string) => marked.push(key),
    ...context,
  });
  return { marked };
}

describe('a template removal keeps the live key and logging', () => {
  it('removing only the key and logging sends no UpdatePipe and marks nothing', async () => {
    const { marked } = await deployUpdate({ ...BASE }, { ...BASE, ...KEPT });
    expect(updates()).toEqual([]);
    expect(marked).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('with another change, UpdatePipe omits both and marks only the change', async () => {
    const { marked } = await deployUpdate(
      { ...BASE, Description: 'v2' },
      { ...BASE, ...KEPT, Description: 'v1' }
    );
    expect(updates()).toHaveLength(1);
    expect(updates()[0]).not.toHaveProperty('KmsKeyIdentifier');
    expect(updates()[0]).not.toHaveProperty('LogConfiguration');
    expect(updates()[0]).toMatchObject({ Description: 'v2' });
    expect(marked).toEqual(['Description']);
  });

  it('a direct call (no prepared removals) keeps them too', async () => {
    const provider = new PipesPipeProvider({ sleep: async () => undefined });
    await provider.update('Pipe', 'p', TYPE, { ...BASE, Description: 'v2' }, { ...BASE, ...KEPT });
    expect(updates()[0]).not.toHaveProperty('KmsKeyIdentifier');
    expect(updates()[0]).not.toHaveProperty('LogConfiguration');
  });

  it('a declared change is still sent', async () => {
    await deployUpdate(
      { ...BASE, KmsKeyIdentifier: 'k2', LogConfiguration: { Level: 'INFO' } },
      { ...BASE, ...KEPT }
    );
    expect(updates()[0]).toMatchObject({
      KmsKeyIdentifier: 'k2',
      LogConfiguration: { Level: 'INFO' },
    });
  });
});

describe('a kept key whose AWS::KMS::Key this deploy deletes is detached', () => {
  const removing =
    (type: string, id: string): UpdateContext['removedInThisDeploy'] =>
    (resourceType, physicalId) =>
      resourceType === type && physicalId === id ? {} : undefined;

  it.each([
    ['a key id', KEY_ID],
    ['a key ARN', KEY_ARN],
  ])('the template removes it (%s): sends the AWS owned key', async (_label, identifier) => {
    const { marked } = await deployUpdate(
      { ...BASE },
      { ...BASE, ...KEPT, KmsKeyIdentifier: identifier },
      { removedInThisDeploy: removing('AWS::KMS::Key', KEY_ID) }
    );
    expect(updates()).toHaveLength(1);
    expect(updates()[0]!['KmsKeyIdentifier']).toBe('');
    // The log group referent is kept, as CloudFormation does.
    expect(updates()[0]).not.toHaveProperty('LogConfiguration');
    expect(marked).toEqual(['KmsKeyIdentifier']);
  });

  it('an earlier deploy removed it (only the observed reading holds it)', async () => {
    await deployUpdate(
      { ...BASE, Description: 'v2' },
      { ...BASE, Description: 'v1' },
      {
        removedInThisDeploy: removing('AWS::KMS::Key', KEY_ID),
        recordObservedProperties: { KmsKeyIdentifier: KEY_ARN },
      }
    );
    expect(updates()[0]!['KmsKeyIdentifier']).toBe('');
  });

  it('an unsettled detach (live key already the AWS owned one) is never re-attached to the leaving key', async () => {
    await deployUpdate(
      { ...BASE, Description: 'v2' },
      { ...BASE, Description: 'v1', KmsKeyIdentifier: '' },
      {
        removedInThisDeploy: removing('AWS::KMS::Key', KEY_ID),
        unsettledProperties: new Set(['KmsKeyIdentifier']),
        currentRecordObservedProperties: { KmsKeyIdentifier: KEY_ID },
      }
    );
    expect(updates()[0]!['KmsKeyIdentifier']).toBe('');
  });

  it.each([
    ['another key', removing('AWS::KMS::Key', 'other-key')],
    ['an alias record', removing('AWS::KMS::Alias', KEY_ID)],
  ])('%s leaving the stack keeps it', async (_label, removedInThisDeploy) => {
    await deployUpdate({ ...BASE }, { ...BASE, ...KEPT }, { removedInThisDeploy });
    expect(updates()).toEqual([]);
  });

  it('an alias identifier is never matched to a key record', async () => {
    await deployUpdate(
      { ...BASE },
      { ...BASE, KmsKeyIdentifier: 'alias/k' },
      { removedInThisDeploy: () => ({}) }
    );
    expect(updates()).toEqual([]);
  });
});

describe('a rollback revert restores the pre-deploy reading', () => {
  const replay = (snapshot: Record<string, unknown> | undefined): UpdateContext => ({
    replayingState: true,
    restoredObservedProperties: snapshot,
  });

  it('sends the restored snapshot values', async () => {
    await deployUpdate({ ...BASE }, { ...BASE, ...KEPT }, replay({ KmsKeyIdentifier: 'old', LogConfiguration: { Level: 'INFO' } }));
    expect(updates()[0]).toMatchObject({
      KmsKeyIdentifier: 'old',
      LogConfiguration: { Level: 'INFO' },
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("the read-back's none placeholders restore the AWS owned key and logging OFF", async () => {
    await deployUpdate({ ...BASE }, { ...BASE, ...KEPT }, replay({ KmsKeyIdentifier: '', LogConfiguration: {} }));
    expect(updates()[0]).toMatchObject({
      KmsKeyIdentifier: '',
      LogConfiguration: { Level: 'OFF' },
    });
  });

  it.each([
    ['no snapshot', undefined],
    ['a snapshot without them', {}],
    ['redacted values', { KmsKeyIdentifier: '***', LogConfiguration: '***' }],
    ['malformed values', { KmsKeyIdentifier: 7, LogConfiguration: { Level: 'LOUD' } }],
  ])('%s: sends nothing and warns', async (_label, snapshot) => {
    await deployUpdate({ ...BASE }, { ...BASE, ...KEPT }, replay(snapshot));
    expect(updates()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[0]![0])).toContain('declares no KmsKeyIdentifier');
  });

  it('a failed record that declared neither changed nothing: sends nothing', async () => {
    await deployUpdate(
      { ...BASE, Description: 'v1' },
      { ...BASE, Description: 'v2' },
      replay({ KmsKeyIdentifier: 'old', LogConfiguration: { Level: 'INFO' } })
    );
    expect(updates()[0]).not.toHaveProperty('KmsKeyIdentifier');
    expect(updates()[0]).not.toHaveProperty('LogConfiguration');
    expect(warn).not.toHaveBeenCalled();
  });

  it('a failed record that left one unsettled converges it', async () => {
    await deployUpdate(
      { ...BASE },
      { ...BASE },
      {
        ...replay({ KmsKeyIdentifier: 'old' }),
        unsettledProperties: new Set(['KmsKeyIdentifier']),
      }
    );
    expect(updates()[0]!['KmsKeyIdentifier']).toBe('old');
  });
});

describe('an unsettled key the template omits converges to the current record reading', () => {
  it('sends the reading', async () => {
    await deployUpdate(
      { ...BASE },
      { ...BASE },
      {
        unsettledProperties: new Set(['LogConfiguration']),
        currentRecordObservedProperties: { LogConfiguration: LOG },
      }
    );
    expect(updates()[0]!['LogConfiguration']).toEqual(LOG);
  });

  it('no reading: sends nothing and warns', async () => {
    await deployUpdate({ ...BASE }, { ...BASE }, { unsettledProperties: new Set(['LogConfiguration']) });
    expect(updates()).toEqual([]);
    expect(String(warn.mock.calls[0]![0])).toContain('declares no LogConfiguration');
  });
});

it('drift --revert sends its read-back values as declared', async () => {
  const provider = new PipesPipeProvider({ sleep: async () => undefined });
  await provider.update(
    'Pipe',
    'p',
    TYPE,
    { ...BASE, KmsKeyIdentifier: '', LogConfiguration: {} },
    { ...BASE, ...KEPT },
    { desiredFromAwsReadback: true, removedProperties: new Set() }
  );
  expect(updates()[0]).toMatchObject({ KmsKeyIdentifier: '', LogConfiguration: { Level: 'OFF' } });
});

describe('a restored key AWS refuses as disabled or pending deletion (go-to-k/cdkd#7603)', () => {
  const refuseKey = (message: string): void => {
    const base = mockSend.getMockImplementation()!;
    mockSend.mockImplementation(async (cmd: { constructor: { name: string }; input: any }) => {
      if (cmd.constructor.name === 'UpdatePipeCommand' && cmd.input.KmsKeyIdentifier !== undefined) {
        throw Object.assign(new Error(message), { name: 'ValidationException' });
      }
      return base(cmd);
    });
  };

  it.each(['is disabled.', 'is pending deletion.'])(
    'a key that %s is dropped from the revert, with a warning',
    async (tail) => {
      refuseKey(`arn:aws:kms:us-east-1:123456789012:key/${KEY_ID} ${tail}`);
      await deployUpdate(
        { ...BASE },
        { ...BASE, ...KEPT },
        { replayingState: true, restoredObservedProperties: { KmsKeyIdentifier: KEY_ID, LogConfiguration: { Level: 'INFO' } } }
      );
      expect(updates()).toHaveLength(2);
      expect(updates()[1]).not.toHaveProperty('KmsKeyIdentifier');
      expect(updates()[1]).toMatchObject({ LogConfiguration: { Level: 'INFO' } });
      expect(String(warn.mock.calls[0]![0])).toContain('AWS refused the recorded KmsKeyIdentifier');
    }
  );

  it('a DECLARED key refused the same way is the user error, rethrown', async () => {
    refuseKey(`arn:aws:kms:us-east-1:123456789012:key/${KEY_ID} is disabled.`);
    await expect(
      deployUpdate({ ...BASE, KmsKeyIdentifier: KEY_ID }, { ...BASE }, { replayingState: true })
    ).rejects.toThrow();
    expect(updates()).toHaveLength(1);
  });

  it.each([
    [
      "the AWS owned key ('') refused over the current key",
      '',
      `arn:aws:kms:us-east-1:123456789012:key/${KEY_ID} is disabled.`,
    ],
    ['a refusal naming another key', KEY_ID, 'arn:aws:kms:us-east-1:123456789012:key/other is disabled.'],
  ])('%s is rethrown', async (_label, restoredKey, message) => {
    refuseKey(message);
    await expect(
      deployUpdate({ ...BASE }, { ...BASE, ...KEPT }, {
        replayingState: true,
        restoredObservedProperties: { KmsKeyIdentifier: restoredKey, LogConfiguration: {} },
      })
    ).rejects.toThrow();
    expect(updates()).toHaveLength(1);
  });

  it('another ValidationException on a restored key is rethrown', async () => {
    refuseKey('Target is invalid');
    await expect(
      deployUpdate({ ...BASE }, { ...BASE, ...KEPT }, {
        replayingState: true,
        restoredObservedProperties: { KmsKeyIdentifier: KEY_ID, LogConfiguration: {} },
      })
    ).rejects.toThrow();
    expect(updates()).toHaveLength(1);
  });
});
