import { isMarkedNameTaken } from '../../../src/provisioning/name-taken.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

/** The delete of a GlobalTable compares the recorded TableId before anything it does by name. */

const { ddbSend, scalingSend, warnSpy } = vi.hoisted(() => ({
  ddbSend: vi.fn(),
  scalingSend: vi.fn(),
  warnSpy: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    dynamoDB: {
      send: (c: unknown) => ddbSend(c, 'us-east-1'),
      config: { region: () => Promise.resolve('us-east-1') },
    },
  }),
}));
vi.mock('@aws-sdk/client-dynamodb', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-dynamodb')>()),
  DynamoDBClient: vi.fn((cfg: { region?: string } | undefined) => ({
    send: (c: unknown) => ddbSend(c, cfg?.region ?? 'us-east-1'),
    config: { region: () => Promise.resolve(cfg?.region ?? 'us-east-1') },
  })),
}));
vi.mock('@aws-sdk/client-application-auto-scaling', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-application-auto-scaling')>()),
  ApplicationAutoScalingClient: vi.fn((cfg: { region?: string } | undefined) => ({
    send: (c: unknown) => scalingSend(c, cfg?.region ?? 'us-east-1'),
  })),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const child = { debug: vi.fn(), info: vi.fn(), warn: warnSpy, error: vi.fn(), child: () => child };
  return { getLogger: () => child };
});

import { ResourceNotFoundException } from '@aws-sdk/client-dynamodb';
import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import {
  isMarkedNonRetryable,
  isRetryableTransientError,
} from '../../../src/deployment/retryable-errors.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { isMarkedNotGone } from '../../../src/provisioning/not-gone.js';
import {
  RecordedIdentityError,
  RecordedIdentityMismatchError,
} from '../../../src/provisioning/recorded-identity.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction/pairs.js';
import type { DeleteContext } from '../../../src/provisioning/region-check.js';

type Command = { constructor: { name: string }; input: Record<string, unknown> };
const TYPE = 'AWS::DynamoDB::GlobalTable';
const NAME = 'orders';
const OURS = 'id-recorded';
const THEIRS = 'id-of-another';
const WEST = 'us-west-2';

let sent: string[];
/** The deploy region's table: its id per read (the last one repeats), its state. */
let ids: (string | undefined)[];
let refuse: (call: string) => Error | undefined;
let protection: boolean;
let replica: boolean;
let witness: boolean;
let deleted: boolean;
/** The status of the table's index, one per read of the table (the last one repeats). */
let indexStatus: string[];

const gone = (): Error =>
  new ResourceNotFoundException({ message: 'Requested resource not found', $metadata: {} });
const awsError = (name: string, message = name): Error =>
  Object.assign(new Error(message), { name, $metadata: { httpStatusCode: 400 } });

const writes = (): string[] => sent.filter((call) => !/^(Describe|List)/.test(call));
const describes = (): number =>
  sent.filter((call) => call === 'DescribeTable us-east-1').length;

beforeEach(() => {
  sent = [];
  ids = [OURS];
  refuse = () => undefined;
  protection = false;
  replica = true;
  witness = false;
  deleted = false;
  indexStatus = [];
  warnSpy.mockReset();
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  ddbSend.mockReset().mockImplementation(async (command: Command, region: string) => {
    const name = command.constructor.name.replace('Command', '');
    const call = `${name} ${region}`;
    sent.push(call);
    const refused = refuse(call);
    if (refused) throw refused;
    if (name === 'DeleteTable') deleted = true;
    if (name === 'UpdateTable') {
      const updates = command.input['ReplicaUpdates'] as { Delete?: unknown }[] | undefined;
      if (updates?.some((update) => update.Delete)) replica = false;
      if (command.input['DeletionProtectionEnabled'] === false) protection = false;
    }
    if (name !== 'DescribeTable') return {};
    if (region === WEST ? !replica : deleted) throw gone();
    const id = ids.length > 1 ? ids.shift() : ids[0];
    const status = indexStatus.length > 1 ? indexStatus.shift() : indexStatus[0];
    return {
      Table: {
        TableName: NAME,
        TableStatus: 'ACTIVE',
        TableArn: `arn:aws:dynamodb:${region}:0:table/${NAME}`,
        ...(region === WEST ? { TableId: 'id-of-the-replica' } : id !== undefined && { TableId: id }),
        DeletionProtectionEnabled: protection,
        ...(status && { GlobalSecondaryIndexes: [{ IndexName: 'gsi1', IndexStatus: status }] }),
        ...(witness && {
          MultiRegionConsistency: 'STRONG',
          GlobalTableWitnesses: [{ RegionName: WEST, WitnessStatus: 'DELETING' }],
        }),
        Replicas: replica ? [{ RegionName: WEST, ReplicaStatus: 'ACTIVE' }] : [],
      },
    };
  });
  scalingSend.mockReset().mockImplementation(async (command: Command, region: string) => {
    sent.push(`${command.constructor.name.replace('Command', '')} ${region}`);
    return {};
  });
});
afterEach(() => {
  vi.useRealTimers();
});

const recorded = (extra: Partial<DeleteContext> = {}): DeleteContext => ({
  recordedAttributes: { TableId: OURS },
  expectedRegion: 'us-east-1',
  ...extra,
});
/** The delete, with every wait of it skipped. */
const destroy = async (
  context?: DeleteContext,
  provider = new DynamoDBGlobalTableProvider()
): Promise<void> => {
  let done = false;
  const work = provider.delete('T', NAME, TYPE, undefined, context).finally(() => (done = true));
  work.catch(() => {});
  while (!done) await vi.advanceTimersByTimeAsync(1000);
  await work;
};
const failure = (context?: DeleteContext, provider?: DynamoDBGlobalTableProvider): Promise<Error> =>
  destroy(context, provider).then(
    () => {
      throw new Error('expected the delete to throw');
    },
    (error: Error) => error
  );
const flipWarnings = (): string[] =>
  warnSpy.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('deletion protection off'));

describe('a GlobalTable delete compares the recorded TableId', () => {
  it.each([{}, { removeProtection: true }])(
    'the recorded table is deleted with its replica, with no more reads than before (%o)',
    async (extra) => {
      protection = true;
      const run = async (context: DeleteContext): Promise<string[]> => {
        sent = [];
        deleted = false;
        replica = true;
        protection = extra.removeProtection === true;
        await destroy(context);
        expect(deleted).toBe(true);
        expect(replica).toBe(false);
        return sent;
      };
      const legacy = await run({ expectedRegion: 'us-east-1', ...extra });
      expect(await run(recorded(extra))).toEqual(legacy);
    }
  );

  it.each([{}, { removeProtection: true }])(
    'another table under the name is refused before any write (%o)',
    async (extra) => {
      ids = [THEIRS];
      protection = extra.removeProtection === true;
      const error = await failure(
        recorded({
          ...extra,
          owedItems: new Map([['Replicas.ScalableTargets.us-west-2.All', new Set(['-'])]]),
        })
      );
      expect(error).toBeInstanceOf(RecordedIdentityMismatchError);
      expect(isMarkedNonRetryable(error)).toBe(true);
      expect(error.message).toContain('its TableId differs');
      expect(error.message).toContain('DynamoDB GlobalTable');
      expect(error.message).toContain('--force');
      expect(error.message).not.toMatch(/id-recorded|id-of-another|not found|does not exist/i);
      expect(sent).toEqual(['DescribeTable us-east-1', 'DescribeTable us-east-1']);
      expect(flipWarnings()).toEqual([]);
    }
  );

  it.each<[string, DeleteContext]>([
    ['a recorded id', recorded()],
    ['a record without an id', { expectedRegion: 'us-east-1' }],
    ['protection turned off', recorded({ removeProtection: true })],
  ])('a table that takes the name while a replica goes is not deleted (%s)', async (_l, context) => {
    protection = context.removeProtection === true;
    const answer = ddbSend.getMockImplementation()!;
    ddbSend.mockImplementation(async (command: Command, region: string) => {
      if (!replica) ids = [THEIRS];
      return answer(command, region);
    });
    const error = await failure(context);
    expect(error).toBeInstanceOf(RecordedIdentityError);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(isMarkedNotGone(error)).toBe(true);
    expect(error.message).toContain('Another DynamoDB table took the name');
    expect(error.message).not.toMatch(/id-recorded|id-of-another/);
    expect(isMarkedNameTaken(error)).toBe(true);
    expect(deleted).toBe(false);
    expect(sent.filter((call) => /Scal.* us-east-1/.test(call))).toEqual([]);
    expect(flipWarnings()).toHaveLength(context.removeProtection ? 1 : 0);
    expect(protection).toBe(false);
  });

  it.each([
    [recorded(), false],
    [{ expectedRegion: 'us-east-1' }, true],
  ])('a failed read after a replica went stops only a delete by id (%o)', async (context, goes) => {
    let dropped = false;
    refuse = (call) => {
      if (call.startsWith('DeleteTable')) return undefined;
      if (dropped && call === 'DescribeTable us-east-1' && !deleted)
        return awsError('InternalServerError');
      dropped ||= call === 'DescribeTable us-west-2' && !replica;
      return undefined;
    };
    await destroy(context).catch(() => {});
    expect(deleted).toBe(goes);
  });

  it('a table deleted by hand while a replica goes is not deleted by name', async () => {
    const answer = ddbSend.getMockImplementation()!;
    ddbSend.mockImplementation(async (command: Command, region: string) => {
      if (!replica) deleted = true;
      return answer(command, region);
    });
    await destroy(recorded());
    expect(sent).not.toContain('DeleteTable us-east-1');
  });

  it('a table that takes the name while a refused DeleteTable waits is not deleted', async () => {
    replica = false;
    indexStatus = ['ACTIVE'];
    refuse = (call) => {
      if (!call.startsWith('DeleteTable')) return undefined;
      ids = [THEIRS];
      refuse = () => undefined;
      return awsError(
        'ResourceInUseException',
        'Cannot delete table while indexes are being created, updated, or deleted.'
      );
    };
    const error = await failure(recorded());
    expect(error.message).toContain('Another DynamoDB table took the name');
    expect(deleted).toBe(false);
  });

  it('a deadline that passes during the read turns no protection off', async () => {
    protection = true;
    const answer = ddbSend.getMockImplementation()!;
    ddbSend.mockImplementation(async (command: Command, region: string) => {
      await new Promise((resolve) => setTimeout(resolve, 4_000));
      return answer(command, region);
    });
    let inner: Promise<Error> | undefined;
    const outer = withResourceDeadline(
      () => {
        inner = failure(recorded({ removeProtection: true }));
        return inner;
      },
      {
        warnAfterMs: 1_000,
        timeoutMs: 3_000,
        onTimeout: (elapsedMs: number) => new Error(`timed out after ${elapsedMs}`),
      }
    );
    await expect(outer).rejects.toThrow('timed out');
    await inner;
    expect(describes()).toBe(1);
    expect(writes()).toEqual([]);
  });

  it('a table that takes the name while only a witness goes is not deleted', async () => {
    replica = false;
    witness = true;
    ids = [OURS, THEIRS];
    const answer = ddbSend.getMockImplementation()!;
    ddbSend.mockImplementation(async (command: Command, region: string) => {
      const out = await answer(command, region);
      witness = false;
      return out;
    });
    const error = await failure(recorded());
    expect(error.message).toContain('Another DynamoDB table took the name');
    expect(sent.filter((call) => /Scal.* us-east-1/.test(call))).toEqual([]);
    expect(deleted).toBe(false);
  });

  it('a later answer without an id refuses the delete and names no other table', async () => {
    ids = [OURS, undefined];
    const error = await failure(recorded());
    expect(error.message).toContain('Cannot confirm the DynamoDB TableId');
    expect(isMarkedNameTaken(error)).toBe(false);
    expect(deleted).toBe(false);
  });

  it('a record without an id is still deleted when the later answer has none', async () => {
    ids = [OURS, undefined];
    await destroy({ expectedRegion: 'us-east-1' });
    expect(deleted).toBe(true);
  });

  it('a table that takes the name while an index settles is not deleted', async () => {
    replica = false;
    indexStatus = ['CREATING', 'ACTIVE'];
    ids = [OURS, THEIRS];
    const error = await failure(recorded());
    expect(error.message).toContain('Another DynamoDB table took the name');
    expect(deleted).toBe(false);
  });

  it('a table with no replica and no unsettled index is read no second time', async () => {
    replica = false;
    indexStatus = ['ACTIVE'];
    await destroy(recorded());
    expect(sent.slice(0, sent.indexOf('DeleteTable us-east-1')).filter((c) => c === 'DescribeTable us-east-1')).toHaveLength(1);
  });

  it('a stale first read is read again, and the table is deleted', async () => {
    ids = [THEIRS, OURS];
    await destroy(recorded());
    expect(deleted).toBe(true);
  });

  it('a table that took the name during the protection flip is refused', async () => {
    protection = true;
    ids = [OURS, THEIRS];
    const error = await failure(recorded({ removeProtection: true }));
    expect(error.message).toContain('Cannot confirm the GlobalTable');
    expect(writes()).toEqual(['UpdateTable us-east-1']);
    expect(replica).toBe(true);
  });

  it.each([THEIRS, undefined])(
    'an earlier attempt turned the protection off, then the name holds %s: said, not turned on',
    async (later) => {
      protection = true;
      replica = false;
      refuse = (call) =>
        call.startsWith('DeleteTable') ? awsError('ThrottlingException', 'Rate exceeded') : undefined;
      const provider = new DynamoDBGlobalTableProvider();
      const first = await failure(recorded({ removeProtection: true }), provider);
      expect(first).not.toBeInstanceOf(RecordedIdentityError);
      sent = [];
      ids = [later];
      const second = await failure(recorded({ removeProtection: true }), provider);
      expect(second).toBeInstanceOf(RecordedIdentityError);
      expect(flipWarnings()).toHaveLength(1);
      expect(writes()).toEqual([]);
    }
  );

  it.each<[string, Record<string, unknown> | undefined]>([
    ['no attributes', undefined],
    ['no TableId (an older record)', { Arn: 'arn' }],
    ['a masked TableId', { TableId: SECRET_MASK }],
  ])('%s: deleted by name, as before', async (_l, recordedAttributes) => {
    ids = [THEIRS];
    await destroy({ expectedRegion: 'us-east-1', recordedAttributes });
    expect(deleted).toBe(true);
  });

  it.each([{}, { removeProtection: true }])(
    'a table that is gone sends no write by name (%o)',
    async (extra) => {
      deleted = true;
      await destroy(recorded(extra));
      expect(sent).toEqual(['DescribeTable us-east-1']);
    }
  );

  it('a table that is gone still gives up the targets the record names', async () => {
    deleted = true;
    await destroy(
      recorded({ owedItems: new Map([['Replicas.ScalableTargets.us-east-1.Read', new Set(['-'])]]) })
    );
    expect(sent).toContain('DeregisterScalableTarget us-east-1');
    expect(sent).not.toContain('DeleteTable us-east-1');
  });

  it('a table absent from the wrong region is not taken for deleted', async () => {
    deleted = true;
    const error = await failure(recorded({ expectedRegion: 'eu-west-1' }));
    expect(error.message).toContain('eu-west-1');
    expect(sent).toEqual(['DescribeTable us-east-1']);
  });

  it.each([{}, { removeProtection: true }])('a denied read is refused (%o)', async (extra) => {
    refuse = () => awsError('AccessDeniedException', 'User: x is not authorized');
    const error = await failure(recorded(extra));
    expect(error).toBeInstanceOf(RecordedIdentityError);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(error.message).toContain('Allow dynamodb:DescribeTable');
    expect(sent).toEqual(['DescribeTable us-east-1']);
  });

  it('a throttled read stays retryable and deletes nothing', async () => {
    refuse = () => awsError('ThrottlingException', 'Rate exceeded');
    const error = await failure(recorded({ removeProtection: true }));
    expect(error).not.toBeInstanceOf(RecordedIdentityError);
    expect(isRetryableTransientError(error, error.message)).toBe(true);
    expect(sent).toEqual(['DescribeTable us-east-1']);
  });

  it('an answer without a TableId is no proof', async () => {
    ids = [undefined];
    const error = await failure(recorded());
    expect(error).toBeInstanceOf(RecordedIdentityError);
    expect(isMarkedNotGone(error)).toBe(true);
    expect(writes()).toEqual([]);
    expect(describes()).toBe(1);
  });
});
