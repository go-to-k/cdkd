import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockSend, mockRegion } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  mockRegion: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    dynamoDB: { send: mockSend, config: { region: mockRegion } },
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

import {
  DynamoDBGlobalTableProvider,
  localReplicaEntry,
} from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { STATEFUL_TYPES } from '../../../src/provisioning/stateful-types.js';
import { UNNAMEABLE_ID_CLAUSE } from '../../../src/provisioning/replacement-protection-advice.js';
import { PASTE_PAYLOADS, spansThatRun, withPasteDir } from '../utils/paste-harness.js';
import { buildProgram } from '../../../src/cli/program.js';
import {
  setPasteableRunFlags,
  setPasteableVerbFlags,
} from '../../../src/utils/pasteable-run-context.js';

const TYPE = 'AWS::DynamoDB::GlobalTable';
const TABLE = 'MyGlobalTable';

const KEY_SCHEMA = [{ AttributeName: 'pk', KeyType: 'HASH' }];

async function refusal(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  physicalId: string = TABLE
): Promise<string> {
  const provider = new DynamoDBGlobalTableProvider();
  try {
    await provider.update('Table', physicalId, TYPE, properties, previousProperties);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected update() to refuse, but it resolved');
}

const SITES: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
  ['TableName', { TableName: 'renamed' }, { TableName: TABLE }],
  [
    'KeySchema',
    { KeySchema: [{ AttributeName: 'other', KeyType: 'HASH' }] },
    { KeySchema: KEY_SCHEMA },
  ],
  [
    'LocalSecondaryIndexes',
    { KeySchema: KEY_SCHEMA, LocalSecondaryIndexes: [{ IndexName: 'lsi2' }] },
    { KeySchema: KEY_SCHEMA, LocalSecondaryIndexes: [{ IndexName: 'lsi1' }] },
  ],
];

describe('DynamoDB GlobalTable immutable-property refusals (sites 5-7)', () => {
  beforeEach(() => {
    mockSend.mockReset();
    mockRegion.mockReset();
    mockRegion.mockResolvedValue('us-east-1');
    mockSend.mockRejectedValue(
      new Error('the refusal must fire before any AWS call on this path')
    );
  });

  it('is a stateful type, so every refusal must name --force-stateful-recreation', () => {
    expect(STATEFUL_TYPES.has(TYPE)).toBe(true);
  });

  for (const [label, next, prev] of SITES) {
    it(`${label}: names the deletion-protection dead end when the LOCAL replica records it`, async () => {
      const message = await refusal(next, {
        ...prev,
        Replicas: [
          { Region: 'us-east-1', DeletionProtectionEnabled: true },
          { Region: 'eu-west-1', DeletionProtectionEnabled: false },
        ],
      });
      expect(message).toContain('DeletionProtectionEnabled: true for the deploy region');
      expect(message).toContain('cdkd deploy --replace --force-stateful-recreation');
      expect(message).toContain(`--table-name ${TABLE} --no-deletion-protection-enabled`);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it(`${label}: routes a planted table name through the gate (go-to-k/cdkd#4205)`, async () => {
      const messages: Array<[string, string]> = [];
      for (const { label: payload, value } of PASTE_PAYLOADS) {
        const message = await refusal(
          next,
          { ...prev, Replicas: [{ Region: 'us-east-1', DeletionProtectionEnabled: true }] },
          `${TABLE}${value}`
        );
        expect(message, payload).toContain(UNNAMEABLE_ID_CLAUSE);
        expect(message, payload).not.toContain('update-table');
        messages.push([payload, message]);
      }
      withPasteDir((dir) => {
        for (const [payload, message] of messages) {
          expect(spansThatRun(message, dir), payload).toEqual([]);
        }
      });
    }, 120_000);

    it(`${label}: keeps the short advice when no replica is protected`, async () => {
      const message = await refusal(next, {
        ...prev,
        Replicas: [
          { Region: 'us-east-1', DeletionProtectionEnabled: false },
          { Region: 'eu-west-1', DeletionProtectionEnabled: false },
        ],
      });
      expect(message).toContain(
        'replacement required (deploy with cdkd deploy --replace --force-stateful-recreation'
      );
      expect(message).not.toContain('--remove-protection');
      expect(message).not.toContain('update-table');
    });

    it(`${label}: the remedy carries the run's --aws-emulator, so a paste stays off real AWS (go-to-k/cdkd#6245)`, async () => {
      buildProgram();
      setPasteableRunFlags({ awsEmulator: 'https://127.0.0.1:9493' });
      try {
        const message = await refusal(next, prev);
        expect(message).toContain(
          '(deploy with cdkd deploy --replace --force-stateful-recreation --aws-emulator=https://127.0.0.1:9493, or destroy + redeploy)'
        );
      } finally {
        setPasteableRunFlags({});
        setPasteableVerbFlags(undefined);
      }
    });

    it(`${label}: names a protected cross-region replica (go-to-k/cdkd#5355)`, async () => {
      const message = await refusal(next, {
        ...prev,
        Replicas: [
          { Region: 'us-east-1', DeletionProtectionEnabled: false },
          { Region: 'eu-west-1', DeletionProtectionEnabled: true },
        ],
      });
      expect(message).toContain('DeletionProtectionEnabled: true for the eu-west-1 replica');
      expect(message).toContain('update-table');
    });
  }

  it('falls back to the TOP-LEVEL flag when the local replica declares none', async () => {
    const [, next, prev] = SITES[0]!;
    const message = await refusal(next, { ...prev, DeletionProtectionEnabled: true });
    expect(message).toContain('DeletionProtectionEnabled: true for the deploy region');
  });

  it('keeps the short advice when nothing records protection at all', async () => {
    const [, next, prev] = SITES[0]!;
    const message = await refusal(next, prev);
    expect(message).not.toContain('--remove-protection');
  });

  it('reads the RECORDED bag, not the desired one', async () => {
    const [, next, prev] = SITES[0]!;
    const message = await refusal(
      { ...next, Replicas: [{ Region: 'us-east-1', DeletionProtectionEnabled: true }] },
      { ...prev, Replicas: [{ Region: 'us-east-1', DeletionProtectionEnabled: false }] }
    );
    expect(message).not.toContain('--remove-protection');
  });
});

describe('the region read is lazy, fail-closed for the method, and defensive in the thunk', () => {
  beforeEach(() => {
    mockSend.mockReset();
    mockRegion.mockReset();
    // Default region: an unprimed mock silently takes the degraded `guardRegion = ''` path.
    mockRegion.mockResolvedValue('us-east-1');
    mockSend.mockRejectedValue(
      new Error('the refusal must fire before any AWS call on this path')
    );
  });

  it('resolves NO region at all before a guard refuses', async () => {
    const provider = new DynamoDBGlobalTableProvider();
    await expect(
      provider.update('Table', TABLE, TYPE, { TableName: 'renamed' }, { TableName: TABLE })
    ).rejects.toThrow(/TableName is immutable/);
    // Exactly one call is the remedy thunk's lazy read; a region read hoisted into the method
    // would break this.
    expect(mockRegion).toHaveBeenCalledTimes(1);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('still refuses with its OWN message when the region resolver REJECTS', async () => {
    mockRegion.mockRejectedValue(new Error('no region configured'));
    const provider = new DynamoDBGlobalTableProvider();
    const error = await provider
      .update('Table', TABLE, TYPE, { TableName: 'renamed' }, { TableName: TABLE })
      .then(() => null)
      .catch((e: unknown) => e as Error);
    expect(error).not.toBeNull();
    expect(error!.message).toContain('TableName is immutable on AWS::DynamoDB::GlobalTable');
    expect(error!.message).not.toContain('no region configured');
  });

  it('degrades to the SHORT advice when the region cannot be resolved', async () => {
    mockRegion.mockRejectedValue(new Error('no region configured'));
    const message = await refusal(
      { TableName: 'renamed' },
      {
        TableName: TABLE,
        Replicas: [{ Region: 'us-east-1', DeletionProtectionEnabled: true }],
      }
    );
    expect(message).toContain('replacement required (deploy with cdkd deploy --replace');
    expect(message).not.toContain('--remove-protection');
  });

  it('still reads the TOP-LEVEL flag when the region is unresolvable', async () => {
    mockRegion.mockRejectedValue(new Error('no region configured'));
    const message = await refusal(
      { TableName: 'renamed' },
      { TableName: TABLE, DeletionProtectionEnabled: true }
    );
    expect(message).toContain('DeletionProtectionEnabled: true for the deploy region');
  });

  it('does not let a non-array Replicas turn the refusal into a TypeError', async () => {
    for (const replicas of [{ Ref: 'SomeParam' }, 'us-east-1', 42, null]) {
      const message = await refusal(
        { TableName: 'renamed' },
        { TableName: TABLE, Replicas: replicas }
      );
      expect(message, String(replicas)).toContain('TableName is immutable');
      expect(message, String(replicas)).not.toContain('TypeError');
    }
  });
});

describe('localReplicaEntry', () => {
  it('returns undefined rather than throwing for a non-array Replicas', () => {
    for (const raw of [{ Ref: 'SomeParam' }, 'us-east-1', 42, null, undefined, true]) {
      expect(() => localReplicaEntry({ Replicas: raw }, 'us-east-1')).not.toThrow();
      expect(localReplicaEntry({ Replicas: raw }, 'us-east-1')).toBeUndefined();
    }
    expect(localReplicaEntry({}, 'us-east-1')).toBeUndefined();
  });

  it('tolerates a null ENTRY inside an otherwise valid array', () => {
    const entry = { Region: 'us-east-1', DeletionProtectionEnabled: true };
    expect(localReplicaEntry({ Replicas: [null, entry] }, 'us-east-1')).toBe(entry);
  });

  it('still FINDS the local replica, and only the local one (negative control)', () => {
    const local = { Region: 'us-east-1', Tags: [{ Key: 'a', Value: 'b' }] };
    const remote = { Region: 'eu-west-1' };
    expect(localReplicaEntry({ Replicas: [remote, local] }, 'us-east-1')).toBe(local);
    expect(localReplicaEntry({ Replicas: [remote] }, 'us-east-1')).toBeUndefined();
    expect(localReplicaEntry({ Replicas: [remote, local] }, '')).toBeUndefined();
  });
});

describe('the tag path routes through the shared predicate (routing fence)', () => {
  beforeEach(() => {
    mockSend.mockReset();
    mockRegion.mockReset();
    mockRegion.mockResolvedValue('us-east-1');
    mockSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      switch (cmd.constructor.name) {
        case 'DescribeTableCommand':
          return Promise.resolve({
            Table: {
              TableStatus: 'ACTIVE',
              TableArn: `arn:aws:dynamodb:us-east-1:123456789012:table/${TABLE}`,
              KeySchema: KEY_SCHEMA,
            },
          });
        default:
          return Promise.resolve({});
      }
    });
  });

  const updateWith = async (replicas: unknown): Promise<Error | null> => {
    const provider = new DynamoDBGlobalTableProvider();
    return provider
      .update(
        'Table',
        TABLE,
        TYPE,
        { KeySchema: KEY_SCHEMA, Replicas: replicas },
        { KeySchema: KEY_SCHEMA, Replicas: replicas }
      )
      .then(() => null)
      .catch((e: unknown) => e as Error);
  };

  it('does not throw a TypeError on a malformed Replicas', async () => {
    for (const replicas of [{ Ref: 'SomeParam' }, 'us-east-1', 42, true]) {
      const error = await updateWith(replicas);
      expect(error?.name, String(replicas)).not.toBe('TypeError');
      expect(error?.message ?? '', String(replicas)).not.toMatch(/is not a function/);
    }
  });

  it('premise: the tag path really was reached (a DescribeTable was issued)', async () => {
    await updateWith({ Ref: 'SomeParam' });
    const sent = mockSend.mock.calls.map(
      (c) => (c[0] as { constructor: { name: string } }).constructor.name
    );
    expect(sent).toContain('DescribeTableCommand');
  });

  it('and a well-formed Replicas still reaches the tag diff (negative control)', async () => {
    const error = await updateWith([{ Region: 'us-east-1', Tags: [{ Key: 'a', Value: 'b' }] }]);
    expect(error?.name).not.toBe('TypeError');
  });
});
