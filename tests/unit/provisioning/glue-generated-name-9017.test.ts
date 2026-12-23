import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

// go-to-k/cdkd#9017: CloudFormation generates the name of a Glue database or
// table that declares none (measured 2026-12-23, us-west-2).

const send = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-glue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-glue')>()),
  GlueClient: vi.fn(() => ({ send, config: { region: () => Promise.resolve('us-east-1') } })),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...logger, child: () => logger }) };
});

import { GlueProvider } from '../../../src/provisioning/providers/glue-provider.js';
import { withStackScope } from '../../../src/provisioning/resource-name.js';
import type { CreateContext, UpdateContext } from '../../../src/types/resource.js';

type Bag = Record<string, unknown>;
const DB = 'AWS::Glue::Database';
const TABLE = 'AWS::Glue::Table';
const inStack = <T>(fn: () => T): T =>
  withStackScope(
    {
      stackName: 'MyStack',
      stackInstanceId: '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f',
      nameGenerations: new Map(),
    },
    fn
  );
const inputs = (name: string): Bag[] =>
  send.mock.calls.filter((c) => c[0].constructor.name === name).map((c) => c[0].input as Bag);

beforeEach(() => {
  send.mockReset();
  send.mockImplementation(async (command: { constructor: { name: string } }) => {
    if (command.constructor.name === 'GetDatabaseCommand') return { Database: { Name: 'live' } };
    if (command.constructor.name === 'GetTableCommand') return { Table: { Name: 'live', VersionId: '1' } };
    return {};
  });
});

describe('create without a declared name', () => {
  const create = (type: string, props: Bag, context?: CreateContext) =>
    inStack(() => new GlueProvider().create('MyThing', type, props, context));

  it.each([undefined, { replayingState: true }])('names a database, context %o', async (context) => {
    const { physicalId } = await create(DB, { DatabaseInput: { Description: 'd' } }, context);
    expect(physicalId).toMatch(/^mystack-mything-[a-z0-9]+$/);
    expect(inputs('CreateDatabaseCommand')[0]!['DatabaseInput']).toEqual({
      Name: physicalId,
      Description: 'd',
    });
  });

  it.each([{}, { Description: 'd' }])('names a table whose TableInput is %o', async (input) => {
    const { physicalId } = await create(TABLE, { DatabaseName: 'db', TableInput: input });
    expect(physicalId).toMatch(/^db\|mystack-mything-[a-z0-9]+$/);
    expect(inputs('CreateTableCommand')[0]).toMatchObject({
      DatabaseName: 'db',
      TableInput: { ...input, Name: physicalId.slice('db|'.length) },
    });
  });

  it.each<[string, Bag, string]>([
    [DB, { DatabaseInput: {}, DatabaseName: 'top' }, 'top'],
    [DB, { DatabaseInput: { Name: 'mine' } }, 'mine'],
    [TABLE, { DatabaseName: 'db', TableInput: {}, Name: 'top' }, 'db|top'],
    [TABLE, { DatabaseName: 'db', TableInput: { Name: 'mine' } }, 'db|mine'],
  ])('keeps a declared name: %s %o', async (type, props, id) => {
    expect((await create(type, props)).physicalId).toBe(id);
  });

  it.each<[string, Bag]>([
    [DB, { DatabaseInput: { Name: '' } }],
    [TABLE, { DatabaseName: 'db', TableInput: { Name: '' } }],
  ])('refuses an empty name before any call: %s', async (type, props) => {
    await expect(create(type, props)).rejects.toThrow('must not be empty');
    expect(send).not.toHaveBeenCalled();
  });
});

describe('update addresses the recorded name', () => {
  const update = (type: string, id: string, next: Bag, prev: Bag, context?: UpdateContext) =>
    inStack(() => new GlueProvider().update('MyThing', id, type, next, prev, context));
  const db = (input: Bag): Bag => ({ DatabaseInput: input });

  it.each<[string, Bag, Bag, UpdateContext | undefined]>([
    ['a silent template', { Description: 'b' }, { Description: 'a' }, undefined],
    ['a removed name', { Description: 'b' }, { Name: 'gen-1', Description: 'a' }, undefined],
    ['a rollback', { Description: 'b' }, { Description: 'a' }, { replayingState: true }],
    [
      'a drift revert, whose bag carries the read name',
      { Name: 'gen-1', Description: 'b' },
      { Name: 'gen-1', Description: 'a' },
      { desiredFromAwsReadback: true },
    ],
  ])('database: %s', async (_label, next, prev, context) => {
    const result = await update(DB, 'gen-1', db(next), db(prev), context);
    expect(result).toMatchObject({ physicalId: 'gen-1', wasReplaced: false });
    expect(inputs('UpdateDatabaseCommand')).toEqual([
      { Name: 'gen-1', DatabaseInput: { Name: 'gen-1', Description: 'b' } },
    ]);
  });

  it('table: a silent template', async () => {
    const bag = (d: string): Bag => ({ DatabaseName: 'db', TableInput: { Description: d } });
    const result = await update(TABLE, 'db|gen-1', bag('b'), bag('a'));
    expect(result).toMatchObject({ physicalId: 'db|gen-1', wasReplaced: false });
    expect(inputs('UpdateTableCommand')[0]).toMatchObject({
      DatabaseName: 'db',
      TableInput: { Name: 'gen-1', Description: 'b' },
    });
  });

  it('database: another added name is refused, naming the replacement', async () => {
    await expect(update(DB, 'gen-1', db({ Name: 'mine' }), db({}))).rejects.toThrow('--replace');
    expect(inputs('UpdateDatabaseCommand')).toEqual([]);
  });
});

describe('import of a template without a name', () => {
  const imported = (type: string, properties: Bag, knownPhysicalId?: string) =>
    new GlueProvider().import({
      logicalId: 'MyThing',
      resourceType: type,
      stackName: 'MyStack',
      region: 'us-east-1',
      properties,
      ...(knownPhysicalId !== undefined && { knownPhysicalId }),
    });

  it('keeps the id it is given', async () => {
    expect(await imported(DB, { DatabaseInput: {} }, 'db-abc')).toMatchObject({ physicalId: 'db-abc' });
    expect(
      await imported(TABLE, { DatabaseName: 'db', TableInput: {} }, 'x-abc')
    ).toMatchObject({ physicalId: 'db|x-abc' });
  });

  it('never looks one up by a name cdkd would generate', async () => {
    expect(await imported(DB, { DatabaseInput: {} })).toBeNull();
    expect(await imported(TABLE, { DatabaseName: 'db', TableInput: {} })).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });
});
