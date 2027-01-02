/**
 * go-to-k/cdkd#9987: AWS folds the case of some names, so a record an earlier cdkd wrote as `MyDb`
 * and one written as `mydb` name one resource. Each check that keeps a resource another record
 * names must see that; an id only its own record can name still moves when its spelling does.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  withRetry: (fn: () => Promise<unknown>) => fn(),
}));

import { CASE_INSENSITIVE_NAME_TYPES } from '../../../src/deployment/replacement-name-holder/name-keys.js';
import { leavingSharedIds } from '../../../src/deployment/same-id-holder.js';
import { ID_NOT_WHOLE_TYPES } from '../../../src/deployment/shared-id-types.js';
import { withStackRecords, type StackRecordsView } from '../../../src/deployment/stack-records-scope.js';
import {
  addSuperseded,
  isSupersededHeld,
  supersededHolderOf,
} from '../../../src/deployment/superseded-resources.js';
import {
  makeSiblingClaimReader,
  planOrphanAdoption,
} from '../../../src/deployment/orphan-adoption.js';
import {
  forwardCopyLeft,
  settleReportedCreates,
} from '../../../src/deployment/deploy-engine/execute/helpers.js';
import { deleteReplacedAfterCreate } from '../../../src/deployment/deploy-engine/replacement/delete-replaced.js';
import { ReplacementRunState } from '../../../src/deployment/deploy-engine/replacement/run-state.js';
import { replayRollback, type CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import type { RollbackExecutorContext } from '../../../src/deployment/rollback-executor.js';
import {
  classifyRollbackOp,
  heldByAnother,
} from '../../../src/deployment/rollback-executor/plan/classify.js';
import { orphanedReplacements } from '../../../src/deployment/rollback-executor/unrestored-replacements.js';
import { markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { unchangedBehindSecretReference } from '../../../src/provisioning/secret-reference-immutable.js';
import { LOWER_CASE_NAME_TYPES } from '../../../src/provisioning/stored-name.js';
import { sharedSlot } from '../../../src/provisioning/surviving-holders.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState, StackOrphanRecord } from '../../../src/types/state.js';
import { awsSdkError } from '../_aws-sdk-error.js';
import { deployOnce, type Bag } from './_held-reference-harness.js';

const OLD = 'MyThing';
const NEW = 'mything';
const SPELLINGS = [
  [OLD, NEW],
  [NEW, OLD],
] as const;
const FOLDED = [...new Set([...CASE_INSENSITIVE_NAME_TYPES, ...LOWER_CASE_NAME_TYPES])].sort();
const INSTANCE = 'AWS::RDS::DBInstance';
const PROXY = 'AWS::RDS::DBProxy';
const GROUP = 'AWS::RDS::DBSubnetGroup';
const TABLE = 'AWS::DynamoDB::Table';

const record = (
  resourceType: string,
  physicalId: string,
  properties: Bag = {},
  extra: Partial<ResourceState> = {}
): ResourceState => ({
  physicalId,
  resourceType,
  properties,
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
  ...extra,
});

const among = <T>(survivors: Record<string, ResourceState>, run: () => T): T =>
  withStackRecords(
    {
      live: () => Object.entries(survivors),
      survivors: () => Object.entries(survivors),
      inFlight: () => [],
      waiting: new Map(),
    } as unknown as StackRecordsView,
    run
  );

async function deleteSent(type: string, physicalId: string, heldAs: string): Promise<boolean> {
  const send = vi.fn(async () => undefined);
  await among({ New: record(type, heldAs) }, () =>
    leavingSharedIds({ delete: send } as unknown as ResourceProvider, {}).delete(
      'Old',
      physicalId,
      type,
      {},
      {} as never
    )
  );
  return send.mock.calls.length > 0;
}

describe('a resource another record names in the other case is kept', () => {
  describe.each(SPELLINGS)('%s beside %s', (mine, others) => {
    it.each(FOLDED.filter((type) => !ID_NOT_WHOLE_TYPES.has(type)))('%s: no delete is sent', async (type) => {
      expect(await deleteSent(type, mine, others)).toBe(false);
    });

    it.each(FOLDED)('%s: a superseded copy is held, and listed once', (type) => {
      const entry = { logicalId: 'Other', supersededAt: 1, state: record(type, mine) };
      expect(isSupersededHeld(entry, { Cache: record(type, others) })).toBe(true);
      expect(supersededHolderOf(entry, { Cache: record(type, others) })?.physicalId).toBe(others);
      const host = { supersededResources: [entry] };
      addSuperseded(host, { logicalId: 'Other', supersededAt: 2, state: record(type, others) });
      expect(host.supersededResources).toHaveLength(1);
    });

    it.each(FOLDED)('%s: a shared slot and a rollback see the holder', (type) => {
      const holder = { New: record(type, others, { A: 1 }) };
      expect(among(holder, () => sharedSlot(type, 'Old', mine, { A: 1 })).kind).toBe('leave');
      expect(heldByAnother(holder, 'Old', record(type, mine))).toBe(true);
    });
  });

  it('control: a type that tells the two cases apart keeps them two', async () => {
    expect(await deleteSent(TABLE, OLD, NEW)).toBe(true);
    expect(heldByAnother({ New: record(TABLE, NEW) }, 'Old', record(TABLE, OLD))).toBe(false);
    expect(among({ New: record(TABLE, NEW) }, () => sharedSlot(TABLE, 'Old', OLD, {})).kind).toBe('delete');
    const entry = { logicalId: 'Other', supersededAt: 1, state: record(TABLE, OLD) };
    expect(isSupersededHeld(entry, { New: record(TABLE, NEW) })).toBe(false);
  });
});

const groupProps = (description: string): Bag => ({
  DBSubnetGroupName: OLD,
  DBSubnetGroupDescription: description,
  SubnetIds: ['subnet-1', 'subnet-2'],
});
const deletesOf = (sent: ReadonlyArray<{ op: string; id: string }>): string[] =>
  sent.filter(({ op }) => op === 'delete').map(({ id }) => id);

describe('a deploy', () => {
  it.each(SPELLINGS)('removing the row %s leaves what the row %s names', async (old, renamed) => {
    const { sent, thrown, after } = await deployOnce({
      template: { Resources: { New: { Type: GROUP, Properties: groupProps('d') } } },
      resources: {
        Old: record(GROUP, old, groupProps('d')),
        New: record(GROUP, renamed, groupProps('d')),
      },
    });
    expect(thrown).toBeUndefined();
    expect(deletesOf(sent)).toEqual([]);
    expect(Object.keys(after.resources)).toEqual(['New']);
  });

  it('whose state still lists the old copy as MyThing keeps the live mything', async () => {
    const { sent, thrown, after } = await deployOnce({
      template: {
        Resources: {
          Cache: { Type: GROUP, Properties: groupProps('d') },
          Added: { Type: TABLE, Properties: { TableName: 't' } },
        },
      },
      resources: { Cache: record(GROUP, NEW, groupProps('d')) },
      supersededResources: [
        { logicalId: 'Other', supersededAt: 1, state: record(GROUP, OLD, groupProps('d')) },
      ],
    });
    expect(thrown).toBeUndefined();
    expect(deletesOf(sent)).toEqual([]);
    expect(after.supersededResources ?? []).toEqual([]);
  });

  it('replacing a row whose old id another row names never deletes it inline', async () => {
    const run = new ReplacementRunState();
    run.supersededHost = {};
    run.deferredReplacedDeletes = new Map();
    const old = record(GROUP, OLD, groupProps('d'));
    const provider = { delete: vi.fn(async () => undefined) };
    await deleteReplacedAfterCreate(
      run,
      {
        options: {},
        providerRegistry: () => ({}),
        stackRegion: 'us-east-1',
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        deployStateResources: () => ({ Db: record(GROUP, 'another'), Holder: record(GROUP, NEW) }),
        interrupted: () => false,
      } as never,
      'Db',
      GROUP,
      old,
      provider as never,
      old.properties,
      undefined,
      undefined,
      new Map(),
      'sdk'
    );
    expect(provider.delete).not.toHaveBeenCalled();
    expect([...run.deferredReplacedDeletes.keys()]).toEqual(['Db']);
    expect(run.supersededHost).toEqual({});
  });
});

describe('a delete-first replacement whose create left its own copy under the name', () => {
  const db = (MasterUsername: string): Bag => ({
    DBInstanceIdentifier: OLD,
    DBInstanceClass: 'db.t4g.micro',
    Engine: 'postgres',
    AllocatedStorage: '20',
    MasterUsername,
  });

  it('is journaled as that one copy, not as another orphan', async () => {
    const provider = {
      create: vi
        .fn()
        .mockRejectedValueOnce(
          awsSdkError(`DB instance: ${OLD} already exists`, 'DBInstanceAlreadyExistsFault')
        )
        .mockImplementation(async () => {
          throw markCreatedBeforeFailure(new Error('the wait failed'), 'Db', INSTANCE, NEW, 'db-new');
        }),
      update: vi.fn(),
      delete: vi.fn(async () => undefined),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn(async () => undefined),
      resourceIdentity: vi.fn(async () => 'db-new'),
    };
    const { thrown, journal, after } = await deployOnce({
      template: { Resources: { Db: { Type: INSTANCE, Properties: db('second') } } },
      resources: {
        Db: record(INSTANCE, OLD, db('first'), { attributes: { DbiResourceId: 'db-old' } }),
      },
      options: { replace: true, forceStatefulRecreation: true, noRollback: true },
      provider,
    });
    expect(thrown).toBeInstanceOf(Error);
    expect(provider.delete).toHaveBeenCalledTimes(1);
    const segment = (journal as unknown[][]).flat().find(
      (arg): arg is { failedOperations: Bag[] } =>
        typeof arg === 'object' && arg !== null && 'failedOperations' in arg
    );
    expect(segment?.failedOperations).toHaveLength(1);
    expect(segment?.failedOperations[0]).toMatchObject({
      changeType: 'UPDATE',
      physicalId: OLD,
      oldDeletedBeforeCreate: true,
      forwardCopyLeft: true,
    });
    expect(after.resources['Db']?.attributes?.['DbiResourceId']).toBe('db-new');
  });

  it('whose copy is reported after its deadline is too', async () => {
    expect(forwardCopyLeft(new Error('x'), 'Db', PROXY, NEW, OLD)).toBe(true);
    expect(forwardCopyLeft(new Error('x'), 'Db', TABLE, NEW, OLD)).toBe(false);
    const failedOp = { logicalId: 'Db', changeType: 'UPDATE', resourceType: PROXY } as never;
    const failedOperations = [failedOp];
    await settleReportedCreates(
      { replacementRun: { oldDeletedBeforeCreate: new Set(['Db']) } } as never,
      { Resources: {} } as never,
      failedOperations,
      [
        {
          sink: { report: { physicalId: NEW } },
          failedOp,
          replaced: record(PROXY, OLD),
          refused: false,
        } as never,
      ]
    );
    expect(failedOperations).toEqual([expect.objectContaining({ forwardCopyLeft: true })]);
  });
});

describe('a rollback of a delete-first replacement recorded as MyThing, then mything', () => {
  const op: CompletedOperation = {
    logicalId: 'Group',
    changeType: 'UPDATE',
    resourceType: GROUP,
    provisionedBy: 'sdk',
    physicalId: NEW,
    properties: groupProps('new'),
    previousState: record(GROUP, OLD, groupProps('old')),
    oldResourceRetained: false,
    oldDeletedBeforeCreate: true,
  };
  let calls: string[];
  let ctx: RollbackExecutorContext;
  const provider = {
    create: async (_l: string, _t: string, props: Bag) => {
      calls.push(`create ${String(props['DBSubnetGroupDescription'])}`);
      return { physicalId: NEW, attributes: {} };
    },
    delete: async (_l: string, id: string) => void calls.push(`delete ${id}`),
  };
  const logger = { debug() {}, info() {}, warn: vi.fn(), error() {}, setLevel() {}, child: () => logger };
  beforeEach(() => {
    calls = [];
    ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
    } as unknown as RollbackExecutorContext;
  });

  it('puts the old one back once: a re-run sends nothing', async () => {
    const state = { Group: record(GROUP, NEW, groupProps('new')) };
    expect((await replayRollback([op], state, 'S', ctx)).failures).toBe(0);
    expect(calls).toEqual([`delete ${NEW}`, 'create old']);
    expect(classifyRollbackOp(op, state, new Set())).toBe('skip-already-done');
    expect((await replayRollback([op], state, 'S', ctx)).failures).toBe(0);
    expect(calls).toEqual([`delete ${NEW}`, 'create old']);
  });

  it('counts the restored copy as restored for what depends on it', () => {
    const left = (description: string): string[] => [
      ...orphanedReplacements(
        [op],
        { Group: record(GROUP, NEW, groupProps(description)) },
        new Set(['Group'])
      ).keys(),
    ];
    expect(left('old')).toEqual([]);
    expect(left('new')).toEqual(['Group']);
  });

  it('a re-create that answers the live new copy never deletes it', async () => {
    const createFirst = { ...op, physicalId: OLD, previousState: record(GROUP, 'before', groupProps('old')) };
    delete (createFirst as Partial<CompletedOperation>).oldDeletedBeforeCreate;
    const state = { Group: record(GROUP, OLD, groupProps('new')) };
    await replayRollback([createFirst], state, 'S', ctx);
    expect(calls).toEqual(['create old']);
    expect(logger.warn.mock.calls.flat().join('\n')).toContain('returned the LIVE new resource');
  });
});

describe('an orphan record', () => {
  it.each(SPELLINGS)('%s another stack records as %s is not adopted', async (mine, theirs) => {
    const state = record(INSTANCE, mine);
    const plan = await planOrphanAdoption({
      records: [{ logicalId: 'Db', orphanedAt: 1, state } as StackOrphanRecord],
      managedLogicalIds: new Set(),
      template: { Resources: { Db: { Type: state.resourceType, Properties: {} } } } as never,
      stackName: 'S',
      region: 'us-east-1',
      getProvider: () => ({ import: async () => ({ physicalId: mine }) }) as never,
      nameProperties: () => ['DBInstanceIdentifier'],
      readSiblingClaims: makeSiblingClaimReader({
        stateBackend: {
          listStacks: async () => [{ stackName: 'T', region: 'us-east-1' }],
          getState: async () => ({ state: { resources: { Db: { ...state, physicalId: theirs } } } }),
        },
        selfStackName: 'S',
        selfRegion: 'us-east-1',
        logger: { debug: vi.fn() },
      }),
      logger: { debug: vi.fn() },
    });
    expect(plan.adopted).toEqual({});
    expect(plan.refusals.join()).toContain('already recorded by another cdkd stack');
  });
});

describe('a name read from a secret', () => {
  const unchanged = (resourceType: string, desired: unknown): Promise<boolean> =>
    unchangedBehindSecretReference({
      resourceType,
      key: 'DBProxyName',
      desired,
      previous: '{{resolve:secretsmanager:app:SecretString:name::}}',
      physicalName: NEW,
    });
  it('is unchanged in any case AWS folds', async () => {
    expect(await unchanged(PROXY, OLD)).toBe(true);
    expect(await unchanged(PROXY, 'other')).toBe(false);
    expect(await unchanged(PROXY, { Ref: 'X' })).toBe(false);
    expect(await unchanged(TABLE, OLD)).toBe(false);
  });
});
