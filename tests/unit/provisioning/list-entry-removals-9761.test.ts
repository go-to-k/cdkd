import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { ram, pay, cfn, withClient } = vi.hoisted(() => ({
  ram: vi.fn(),
  pay: vi.fn(),
  cfn: vi.fn(),
  withClient:
    (name: string, send: (command: unknown) => unknown) =>
    async (importOriginal: () => Promise<unknown>) => ({
      ...((await importOriginal()) as Record<string, unknown>),
      [name]: vi.fn(() => ({ send, destroy: () => undefined })),
    }),
}));
vi.mock('@aws-sdk/client-ram', withClient('RAMClient', ram));
vi.mock('@aws-sdk/client-payment-cryptography', withClient('PaymentCryptographyClient', pay));
vi.mock('@aws-sdk/client-cloudformation', withClient('CloudFormationClient', cfn));
vi.mock('../../../src/provisioning/cloud-control/handler-settle.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  waitUnlessInterrupted: async () => true,
}));

import {
  droppedEntries,
  listsAt,
  removeDroppedListEntries,
} from '../../../src/provisioning/cloud-control/list-entry-removals.js';
import {
  deletionsOf,
  instancesLeftBehind,
  stackSetInstancesThenDelete,
} from '../../../src/provisioning/cloud-control/stack-set-instances.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';

type Bag = Record<string, unknown>;
type Command = { constructor: { name: string }; input: Record<string, unknown> };
const RAM = 'AWS::RAM::ResourceShare';
const KEY = 'AWS::PaymentCryptography::Key';
const SET = 'AWS::CloudFormation::StackSet';
const warn = vi.fn();
const marked = vi.fn();
const sent = (mock: typeof ram, name: string) =>
  mock.mock.calls.map(([c]) => c as Command).filter((c) => c.constructor.name === name);

const run = (type: string, previous: Bag, desired: Bag, context: Bag = {}) =>
  removeDroppedListEntries(type, previous, desired, {
    logicalId: 'R',
    physicalId: 'phys',
    context: { markUnsettled: marked, ...context } as never,
    result: { physicalId: 'phys', wasReplaced: false, sentNothing: true } as never,
    region: async () => 'us-east-1',
    cloudControl: { send: vi.fn() } as never,
    warn,
  });

const MEMBER_TYPES = { resourceArns: 'RESOURCE', principals: 'PRINCIPAL', sources: 'SOURCE' };
const typeOf = (id: string) =>
  id.startsWith('principal') ? 'PRINCIPAL' : id.startsWith('source') ? 'SOURCE' : 'RESOURCE';
let shared: Map<string, string>;
let replicas: Record<string, { Status: string }>;
let instances: { Account: string; Region: string; OrganizationalUnitId?: string }[];
let operationFailures: string[];

beforeEach(() => {
  vi.clearAllMocks();
  shared = new Map([
    ['a', 'ASSOCIATED'],
    ['b', 'ASSOCIATED'],
  ]);
  ram.mockImplementation(async (c: Command) => {
    if (c.constructor.name === 'DisassociateResourceShareCommand') {
      for (const [member, type] of Object.entries(MEMBER_TYPES))
        for (const id of (c.input[member] as string[] | undefined) ?? []) {
          if (typeOf(id) !== type) throw new Error(`${id} is no ${type}`);
          shared.set(id, 'DISASSOCIATING');
        }
      return {};
    }
    const answer = [...shared].filter(([id]) => typeOf(id) === c.input['associationType']).map(([associatedEntity, status]) => ({ associatedEntity, status }));
    for (const [id, status] of shared) if (typeOf(id) === c.input['associationType'] && status === 'DISASSOCIATING') shared.set(id, 'DISASSOCIATED');
    return { resourceShareAssociations: answer };
  });
  replicas = { 'us-west-2': { Status: 'SYNCHRONIZED' }, 'us-east-2': { Status: 'SYNCHRONIZED' } };
  pay.mockImplementation(async (c: Command) => {
    if (c.constructor.name === 'RemoveKeyReplicationRegionsCommand')
      for (const r of c.input['ReplicationRegions'] as string[]) delete replicas[r];
    return { Key: { ReplicationStatus: { ...replicas } } };
  });
  instances = [
    { Account: '1', Region: 'us-east-1' },
    { Account: '1', Region: 'us-west-2' },
  ];
  operationFailures = [];
  cfn.mockImplementation(async (c: Command) => {
    switch (c.constructor.name) {
      case 'ListStackInstancesCommand':
        return { Summaries: instances.map((i) => ({ OrganizationalUnitId: '', ...i })) };
      case 'DeleteStackInstancesCommand':
        return { OperationId: 'op' };
      case 'DescribeStackSetOperationCommand':
        return { StackSetOperation: { Status: operationFailures.length > 0 ? 'FAILED' : 'SUCCEEDED' } };
      case 'ListStackSetOperationResultsCommand':
        return { Summaries: [{ StatusReason: operationFailures.shift() }] };
      default:
        return {};
    }
  });
});

const groups = (regions: string[], targets: Bag = { Accounts: ['1'] }): Bag => ({
  StackInstancesGroup: [{ DeploymentTargets: targets, Regions: regions }],
});

/** From `after` on, the first `times` calls of `read` get no answer. */
const throttled = (mock: typeof ram, after: string, read: string, times: number) => {
  const answer = mock.getMockImplementation()!;
  let left = times;
  mock.mockImplementation(async (c: Command) => {
    if (c.constructor.name === read && sent(mock, after).length > 0 && left-- > 0) {
      throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
    }
    return answer(c);
  });
};

describe('a throttled read after an accepted removal (#9884)', () => {
  const removal = () => run(RAM, { ResourceArns: ['a', 'b'] }, { ResourceArns: ['a'] });
  const deletion = () =>
    stackSetInstancesThenDelete.run({
      region: 'us-east-1',
      physicalId: 'phys',
      properties: groups(['us-east-1', 'us-west-2']),
    } as never);

  it('is sent again until the removal shows', async () => {
    throttled(ram, 'DisassociateResourceShareCommand', 'GetResourceShareAssociationsCommand', 3);
    await removal();
    expect(sent(ram, 'DisassociateResourceShareCommand')).toHaveLength(1);
    expect(shared.get('b')).toBe('DISASSOCIATED');
  });

  it('is named when the removal never shows', async () => {
    throttled(ram, 'DisassociateResourceShareCommand', 'GetResourceShareAssociationsCommand', 1e9);
    const error = await removal().catch((e: unknown) => e as Error);
    expect((error as Error).message).toContain('(last status read failed: ThrottlingException)');
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(sent(ram, 'DisassociateResourceShareCommand')).toHaveLength(1);
  });

  it.each(['DescribeStackSetOperationCommand', 'ListStackSetOperationResultsCommand'])(
    'of a stack set operation is sent again: %s',
    async (read) => {
      operationFailures = ['a reason'];
      throttled(cfn, 'DeleteStackInstancesCommand', read, 3);
      await expect(deletion()).rejects.toThrow('a reason');
      expect(sent(cfn, 'DeleteStackInstancesCommand')).toHaveLength(1);
      expect(sent(cfn, read).length).toBeGreaterThanOrEqual(4);
    }
  );
});

describe('removeDroppedListEntries (#9761)', () => {
  it('ends the sharing of a resource the list lacks now, and waits for it', async () => {
    const result = await run(RAM, { ResourceArns: ['a', 'b'] }, { ResourceArns: ['a'] });
    expect(sent(ram, 'DisassociateResourceShareCommand').map((c) => c.input)).toEqual([
      { resourceShareArn: 'phys', resourceArns: ['b'] },
    ]);
    expect(shared.get('b')).toBe('DISASSOCIATED');
    expect(shared.get('a')).toBe('ASSOCIATED');
    expect(marked).toHaveBeenCalledWith('ResourceArns');
    expect(result.sentNothing).toBeUndefined();
  });

  it.each([
    ['Principals', 'principals', 'principal'],
    ['Sources', 'sources', 'source'],
  ])('ends the sharing with a dropped entry of %s', async (property, member, id) => {
    shared.set(`${id}1`, 'ASSOCIATED').set(`${id}2`, 'ASSOCIATED');
    await run(RAM, { [property]: [`${id}1`, `${id}2`] }, { [property]: [`${id}1`] });
    expect(sent(ram, 'DisassociateResourceShareCommand').map((c) => c.input)).toEqual([
      { resourceShareArn: 'phys', [member]: [`${id}2`] },
    ]);
    expect(shared.get(`${id}2`)).toBe('DISASSOCIATED');
  });

  it('finds a dropped entry on a later page', async () => {
    const answer = ram.getMockImplementation()!;
    ram.mockImplementation(async (c: Command) =>
      c.constructor.name === 'GetResourceShareAssociationsCommand' && c.input['nextToken'] === undefined
        ? { resourceShareAssociations: [], nextToken: 'n' }
        : answer(c)
    );
    await run(RAM, { ResourceArns: ['a', 'b'] }, { ResourceArns: ['a'] });
    expect(shared.get('b')).toBe('DISASSOCIATED');
  });

  it('takes every entry out when the whole list is removed', async () => {
    await run(RAM, { ResourceArns: ['a', 'b'] }, {});
    expect(sent(ram, 'DisassociateResourceShareCommand')[0]!.input['resourceArns']).toEqual(['a', 'b']);
  });

  it.each([
    ['unchanged', ['a', 'b'], ['a', 'b']],
    ['reordered', ['a', 'b'], ['b', 'a']],
    ['longer', ['a'], ['a', 'b']],
  ])('calls nothing for a list that is %s', async (_name, before, after) => {
    const result = await run(RAM, { ResourceArns: before }, { ResourceArns: after });
    expect(ram).not.toHaveBeenCalled();
    expect(result.sentNothing).toBe(true);
  });

  it('sends nothing for an entry AWS already let go', async () => {
    shared.set('b', 'DISASSOCIATED');
    await run(RAM, { ResourceArns: ['a', 'b'] }, { ResourceArns: ['a'] });
    expect(sent(ram, 'DisassociateResourceShareCommand')).toEqual([]);
  });

  it('after a failed update, removes what the record and the failed update sent', async () => {
    shared.set('c', 'ASSOCIATED').set('d', 'ASSOCIATED').set('e', 'ASSOCIATED');
    await run(RAM, {}, { ResourceArns: ['a'] }, {
      unsettledProperties: new Set(['ResourceArns']),
      unsettledRecordedValues: { ResourceArns: ['a', 'b'] },
      unsettledForwardValues: { ResourceArns: ['a', 'c'] },
      sentByFailedUpdates: [{ ResourceArns: ['a'] }, { ResourceArns: ['a', 'd'] }],
    });
    expect(sent(ram, 'DisassociateResourceShareCommand')[0]!.input['resourceArns']).toEqual(['b', 'c', 'd']);
  });

  it('a drift revert that never read the list removes nothing', async () => {
    await run(RAM, { ResourceArns: ['a', 'b'] }, {}, { desiredFromAwsReadback: true });
    expect(ram).not.toHaveBeenCalled();
  });

  it('names the permissions when AWS denies the call, and does not retry it', async () => {
    ram.mockRejectedValue(
      Object.assign(new Error('not authorized'), { name: 'AccessDeniedException', $metadata: {} })
    );
    const error = await run(RAM, { ResourceArns: ['a', 'b'] }, { ResourceArns: ['a'] }).catch((e) => e);
    expect(error.message).toContain('ram:DisassociateResourceShare');
    expect(isMarkedNonRetryable(error)).toBe(true);
  });

  it('removes a key replica', async () => {
    await run(KEY, { ReplicationRegions: ['us-west-2', 'us-east-2'] }, { ReplicationRegions: ['us-east-2'] });
    expect(sent(pay, 'RemoveKeyReplicationRegionsCommand').map((c) => c.input)).toEqual([
      { KeyIdentifier: 'phys', ReplicationRegions: ['us-west-2'] },
    ]);
  });

  it('waits for a replica an earlier attempt is removing, then removes the rest', async () => {
    replicas = { 'us-west-2': { Status: 'DELETE_IN_PROGRESS' }, 'us-east-2': { Status: 'SYNCHRONIZED' } };
    let reads = 0;
    const answer = pay.getMockImplementation()!;
    pay.mockImplementation(async (c: Command) => {
      if (c.constructor.name === 'GetKeyCommand' && ++reads === 2) delete replicas['us-west-2'];
      return answer(c);
    });
    await run(KEY, { ReplicationRegions: ['us-west-2', 'us-east-2'] }, { ReplicationRegions: ['eu-west-1'] });
    expect(sent(pay, 'RemoveKeyReplicationRegionsCommand').map((c) => c.input['ReplicationRegions'])).toEqual([
      ['us-east-2'],
    ]);
  });

  it.each([
    [RAM, 'ResourceArns', ['***', 'a'], ['a'], ram, 'DisassociateResourceShareCommand'],
    [KEY, 'ReplicationRegions', ['***', 'us-east-2'], ['us-east-2'], pay, 'RemoveKeyReplicationRegionsCommand'],
  ] as const)('says so when a redacted entry of %s may be the one still held', async (type, key, before, after, mock, call) => {
    await run(type, { [key]: before }, { [key]: after });
    expect(sent(mock, call)).toEqual([]);
    expect(warn.mock.calls[0]![0]).toContain(`1 entries of ${key}`);
  });

  it('says nothing for a redacted entry the template still names', async () => {
    await run(RAM, { ResourceArns: ['***', 'a'] }, { ResourceArns: ['a', 'b'] });
    expect(warn).not.toHaveBeenCalled();
  });

  it('marks every key the update changed, so a failed removal leaves no stale record', async () => {
    ram.mockRejectedValue(new Error('down'));
    await expect(
      run(
        RAM,
        { ResourceArns: ['a', 'b'], Principals: ['1'], Name: 'n' },
        { ResourceArns: ['a'], Principals: ['1', '2'], Name: 'n' }
      )
    ).rejects.toThrow('down');
    expect(new Set(marked.mock.calls.map(([k]) => k))).toEqual(new Set(['ResourceArns', 'Principals']));
  });

  it('warns for a list nobody measured, only when entries left it', async () => {
    const type = 'AWS::Kendra::FeaturedResultsSet';
    await run(type, { FeaturedDocuments: [{ Id: 'x' }] }, { FeaturedDocuments: [{ Id: 'x' }, { Id: 'y' }] });
    expect(warn).not.toHaveBeenCalled();
    await run(type, { FeaturedDocuments: [{ Id: 'x' }, { Id: 'y' }] }, { FeaturedDocuments: [{ Id: 'x' }] });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('FeaturedDocuments');
  });

  describe('a list inside an object nobody measured (#9774)', () => {
    const type = 'AWS::AuditManager::Assessment';
    const scope = (...services: unknown[]): Bag => ({ Scope: { AwsServices: services } });
    const other = { Scope: { AwsAccounts: ['1'] } };
    const secret = '{{resolve:secretsmanager:s:SecretString:a}}';
    it.each<[string, Bag, Bag, Bag, boolean]>([
      ['an entry added', scope('a'), scope('a', 'b'), {}, false],
      ['the order changed', scope('a', 'b'), scope('b', 'a'), {}, false],
      ['an entry taken out', scope('a', 'b'), scope('a'), {}, true],
      ['an entry swapped', scope('a'), scope('b'), {}, true],
      ['the list taken out of the object', scope('a'), other, {}, true],
      ['the object removed, which its own refusal reports', scope('a'), {}, {}, false],
      ['a revert that never read the list', scope('a'), other, { desiredFromAwsReadback: true }, false],
      ['a recorded secret beside its value', scope('***'), scope('s1'), {}, false],
      ['a recorded reference beside its value', scope('a', secret), scope('a', 's1'), {}, false],
      [
        'a recorded secret inside an entry that is still there',
        scope({ N: 'a', V: '***' }),
        scope({ N: 'a', V: 's1' }),
        {},
        false,
      ],
      [
        'an entry holding a secret swapped for another one',
        scope({ N: 'a', V: '***' }),
        scope({ N: 'b', V: 's1' }),
        {},
        true,
      ],
      [
        'a redacted entry beside a partly redacted one, both still there',
        scope({ N: '***', V: '***' }, { N: 'b', V: '***' }),
        scope({ N: 'b', V: '2' }, { N: 'a', V: '1' }),
        {},
        false,
      ],
      ['one of two equal entries taken out', scope('a', 'a'), scope('a'), {}, true],
      ['one of two recorded secrets taken out', scope('***', '***'), scope('s1'), {}, true],
      [
        'an entry only a failed update sent',
        { Scope: {} },
        scope('a'),
        { unsettledProperties: new Set(['Scope']), sentByFailedUpdates: [scope('a', 'b')] },
        true,
      ],
      [
        'the same secret on the record and in a failed update',
        scope('***'),
        scope('s1'),
        { unsettledProperties: new Set(['Scope']), unsettledRecordedValues: scope('***') },
        false,
      ],
    ])('%s', async (_, previous, desired, context, warns) => {
      await run(type, previous, desired, context);
      expect(warn).toHaveBeenCalledTimes(warns ? 1 : 0);
      if (warns) expect(warn.mock.calls[0]![0]).toContain('out of Scope.AwsServices,');
    });
  });

  it('warns when one element loses an entry another element still holds (#9774)', async () => {
    const zones = (...lists: string[][]): Bag => ({
      NodeGroupConfiguration: lists.map((ReplicaAvailabilityZones) => ({ ReplicaAvailabilityZones })),
    });
    const type = 'AWS::ElastiCache::ReplicationGroup';
    await run(type, zones(['a', 'b'], ['a']), zones(['a'], ['a', 'b']));
    expect(warn).not.toHaveBeenCalled();
    await run(type, zones(['a', 'b'], ['a', 'b']), zones(['a'], ['a', 'b']));
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('warns when an entry moves to another holder of the list (#9774)', async () => {
    const users = (User: string[], Group: string[]): Bag => ({ Identities: { User, Group } });
    await run('AWS::QuickSight::Assignment', users(['a', 'b'], ['t']), users(['b'], ['t', 'a']));
    expect(warn).toHaveBeenCalledTimes(1);
    const nodes = (...zones: string[][]): Bag => ({
      NodeGroupConfiguration: zones.map((ReplicaAvailabilityZones, i) => ({
        NodeGroupId: String(i),
        ReplicaAvailabilityZones,
      })),
    });
    const type = 'AWS::ElastiCache::ReplicationGroup';
    await run(type, nodes(['a'], ['b']), nodes(['b'], ['a']));
    expect(warn).toHaveBeenCalledTimes(2);
    await run(type, nodes(['a'], ['b']), {
      NodeGroupConfiguration: [...(nodes(['a'], ['b'])['NodeGroupConfiguration'] as Bag[])].reverse(),
    });
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('reads the lists a path steps through, and none a value is not', () => {
    const lists = (of: unknown, path: string) => [...listsAt(of, path).values()];
    const bag = { A: [{ B: ['x'] }, { B: ['y'] }, { Id: '1', B: ['z'] }, { B: 'text' }, null, {}] };
    expect(lists(bag, 'A.*.B')).toEqual([['x', 'y'], ['z']]);
    expect(lists({ A: { k: ['x'], l: ['y'] } }, 'A.{}')).toEqual([['x'], ['y']]);
    expect(lists(bag, 'A.B')).toEqual([]);
    expect(lists(undefined, 'A')).toEqual([]);
    expect(lists({ A: {} }, 'A.constructor')).toEqual([]);
  });

  it('compares entries by value', () => {
    expect(droppedEntries([{ a: 1 }, { a: 2 }, null], [{ a: 2 }])).toEqual([{ a: 1 }]);
  });
});

describe('stack set instances (#9761, #9762)', () => {
  it('deletes the stacks of a Region the group lacks now', async () => {
    await run(SET, groups(['us-east-1', 'us-west-2']), groups(['us-east-1']));
    expect(sent(cfn, 'DeleteStackInstancesCommand').map((c) => c.input)).toEqual([
      {
        StackSetName: 'phys',
        DeploymentTargets: { Accounts: ['1'] },
        Regions: ['us-west-2'],
        RetainStacks: false,
      },
    ]);
  });

  it('keeps an instance the template never declared', () => {
    const live = [...instances, { Account: '9', Region: 'us-west-2' }];
    const { remove, undecided } = instancesLeftBehind(groups(['us-east-1', 'us-west-2']), {}, live);
    expect(remove).toEqual(instances);
    expect(undecided).toEqual([]);
  });

  it('keeps an instance another group still declares', () => {
    const desired = {
      StackInstancesGroup: [
        { DeploymentTargets: { Accounts: ['2'] }, Regions: ['us-east-1'] },
        { DeploymentTargets: { Accounts: ['1'] }, Regions: ['us-west-2'] },
      ],
    };
    const { remove } = instancesLeftBehind(groups(['us-east-1', 'us-west-2']), desired, instances);
    expect(remove).toEqual([instances[0]]);
  });

  it('leaves what an account filter decides, and says so', async () => {
    const filter = { OrganizationalUnitIds: ['ou-1'], Accounts: ['1'], AccountFilterType: 'DIFFERENCE' };
    instances = [{ Account: '2', Region: 'us-east-1', OrganizationalUnitId: 'ou-1' }];
    await run(SET, groups(['us-east-1'], { OrganizationalUnitIds: ['ou-1'] }), groups(['us-east-1'], filter));
    expect(sent(cfn, 'DeleteStackInstancesCommand')).toEqual([]);
    expect(warn.mock.calls[0]![0]).toContain('2/us-east-1');
  });

  const unit = (id: string, Region: string) => ({ Account: '2', Region, OrganizationalUnitId: id });

  it('leaves a unit the template swaps for another one, which may be its child', async () => {
    instances = [unit('ou-parent', 'us-east-1')];
    const units = (...ids: string[]) => groups(['us-east-1'], { OrganizationalUnitIds: ids });
    await run(SET, units('ou-parent'), units('ou-child'));
    expect(sent(cfn, 'DeleteStackInstancesCommand')).toEqual([]);
    expect(warn.mock.calls[0]![0]).toContain('2/us-east-1');
  });

  it('deletes a unit from a Region no unit is targeted in any more', async () => {
    instances = [unit('ou-1', 'us-east-1'), unit('ou-1', 'us-west-2')];
    const targets = { OrganizationalUnitIds: ['ou-1'] };
    await run(SET, groups(['us-east-1', 'us-west-2'], targets), groups(['us-east-1'], targets));
    expect(sent(cfn, 'DeleteStackInstancesCommand').map((c) => c.input['Regions'])).toEqual([['us-west-2']]);
  });

  it('counts, and does not name, what a redacted target may be', async () => {
    await run(SET, groups(['us-east-1'], { Accounts: ['***'] }), groups(['eu-west-1']));
    expect(sent(cfn, 'DeleteStackInstancesCommand')).toEqual([]);
    expect(warn.mock.calls[0]![0]).toContain('1 stack instance(s)');
    expect(warn.mock.calls[0]![0]).not.toContain('1/us-east-1');
  });

  it('lets AWS evaluate the filter of a group an update takes away whole', async () => {
    const targets = { AccountsUrl: 'https://b.s3.amazonaws.com/a.csv' };
    await run(SET, groups(['us-east-1'], targets), {});
    expect(sent(cfn, 'DeleteStackInstancesCommand').map((c) => c.input['DeploymentTargets'])).toEqual([targets]);
  });

  it('never pairs a target with a Region that is to stay', () => {
    expect(
      deletionsOf([
        { Account: '1', Region: 'us-east-1' },
        { Account: '2', Region: 'us-west-2' },
        { Account: '3', Region: 'us-west-2' },
        { Account: '4', Region: 'eu-west-1', OrganizationalUnitId: 'ou-1' },
      ])
    ).toEqual([
      { targets: { Accounts: ['1'] }, regions: ['us-east-1'] },
      { targets: { Accounts: ['2', '3'] }, regions: ['us-west-2'] },
      { targets: { OrganizationalUnitIds: ['ou-1'] }, regions: ['eu-west-1'] },
    ]);
  });

  const destroy = (properties: Bag) =>
    stackSetInstancesThenDelete.run({
      region: 'us-east-1',
      physicalId: 'phys',
      logicalId: 'R',
      properties,
    } as never);

  it('empties the stack set before it deletes it, as the delegated administrator if declared', async () => {
    await destroy({ ...groups(['us-east-1', 'us-west-2']), CallAs: 'DELEGATED_ADMIN' });
    const names = cfn.mock.calls.map(([c]) => (c as Command).constructor.name);
    expect(names.indexOf('DeleteStackInstancesCommand')).toBeGreaterThan(-1);
    expect(names.at(-1)).toBe('DeleteStackSetCommand');
    expect(cfn.mock.calls.every(([c]) => (c as Command).input['CallAs'] === 'DELEGATED_ADMIN')).toBe(true);
  });

  const SPREADING =
    "Account 1 should have 'exec' role with trust relationship to Role 'admin'.";

  it.each([
    ['an account file', { AccountsUrl: 'https://b.s3.amazonaws.com/a.csv' }],
    ['an account filter', { OrganizationalUnitIds: ['ou-1'], Accounts: ['1'], AccountFilterType: 'DIFFERENCE' }],
  ])('lets AWS evaluate %s, in the declared Regions that hold a stack', async (_name, targets) => {
    await destroy(groups(['us-east-1', 'eu-west-1'], targets));
    expect(
      sent(cfn, 'DeleteStackInstancesCommand').map((c) => [c.input['DeploymentTargets'], c.input['Regions']])
    ).toEqual([[targets, ['us-east-1']]]);
  });

  it.each([
    { Accounts: ['***'] },
    { OrganizationalUnitIds: ['ou-1'], Accounts: ['1'], AccountFilterType: '***' },
  ])('sends no redacted target: %j', async (targets) => {
    await destroy(groups(['us-east-1'], targets));
    expect(sent(cfn, 'DeleteStackInstancesCommand')).toEqual([]);
  });

  it('waits for a running operation, a busy stack set and every page of instances', async () => {
    const answer = cfn.getMockImplementation()!;
    let polls = 0;
    let deletes = 0;
    const seen: string[] = [];
    cfn.mockImplementation(async (c: Command) => {
      const name = c.constructor.name;
      if (name === 'ListStackInstancesCommand' && c.input['NextToken'] === undefined)
        return { Summaries: [], NextToken: 'n' };
      if (name === 'DescribeStackSetOperationCommand' && ++polls === 1)
        return { StackSetOperation: { Status: 'RUNNING' } };
      if (name === 'DeleteStackInstancesCommand' && ++deletes === 1)
        throw Object.assign(new Error('busy'), { name: 'OperationInProgressException' });
      if (name === 'DeleteStackSetCommand') seen.push(`set after ${polls} polls`);
      return answer(c);
    });
    await destroy({ ...groups(['us-east-1', 'us-west-2']), OperationPreferences: { MaxConcurrentCount: 2 } });
    expect(deletes).toBe(2);
    expect(seen).toEqual(['set after 2 polls']);
    expect(sent(cfn, 'DeleteStackInstancesCommand')[1]!.input['OperationPreferences']).toEqual({ MaxConcurrentCount: 2 });
  });

  it('does not retry a reason that reads like a permission still spreading, and masks the caller', async () => {
    operationFailures = [
      'User: arn:aws:sts::123456789012:assumed-role/exec/s is not authorized to perform: ssm:DeleteParameter',
    ];
    const error = await destroy(groups(['us-east-1', 'us-west-2'])).catch((e) => e);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(error.message).toContain('ssm:DeleteParameter');
    expect(error.message).not.toContain('123456789012');
  });

  it.each(['Rate exceeded', 'Too Many Requests'])('sends an operation again that failed with %s', async (reason) => {
    operationFailures = [reason];
    await destroy(groups(['us-east-1', 'us-west-2']));
    expect(sent(cfn, 'DeleteStackInstancesCommand')).toHaveLength(2);
    expect(sent(cfn, 'DeleteStackSetCommand')).toHaveLength(1);
  });

  it('deletes no instances for a delegated administrator that declared no groups', async () => {
    await destroy({ CallAs: 'DELEGATED_ADMIN' });
    expect(cfn.mock.calls.every(([c]) => (c as Command).input['CallAs'] === 'DELEGATED_ADMIN')).toBe(true);
    expect(sent(cfn, 'DeleteStackInstancesCommand')).toEqual([]);
  });

  it('deletes a filtered group once, however many failed updates sent it', async () => {
    const DeploymentTargets = { OrganizationalUnitIds: ['ou-1'], Accounts: ['1'], AccountFilterType: 'DIFFERENCE' };
    const reordered = Object.fromEntries(Object.entries(DeploymentTargets).reverse());
    await destroy({
      StackInstancesGroup: [
        { DeploymentTargets, Regions: ['us-east-1', 'us-west-2'] },
        { DeploymentTargets, Regions: ['us-east-1'] },
        { DeploymentTargets: reordered, Regions: ['us-east-1'] },
      ],
    });
    expect(sent(cfn, 'DeleteStackInstancesCommand').map((c) => c.input['Regions'])).toEqual([
      ['us-east-1', 'us-west-2'],
    ]);
  });

  it('reports a stopped operation and does not send it again', async () => {
    const answer = cfn.getMockImplementation()!;
    cfn.mockImplementation(async (c: Command) =>
      c.constructor.name === 'DescribeStackSetOperationCommand'
        ? { StackSetOperation: { Status: 'STOPPED', StatusReason: 'Rate exceeded' } }
        : answer(c)
    );
    await expect(destroy(groups(['us-east-1', 'us-west-2']))).rejects.toThrow('Rate exceeded');
    expect(sent(cfn, 'DeleteStackInstancesCommand')).toHaveLength(1);
    expect(sent(cfn, 'ListStackSetOperationResultsCommand')).toEqual([]);
  });

  it.each([{ FailureToleranceCount: 1 }, { FailureTolerancePercentage: 10 }])(
    'reports a stack left behind by an operation %j let succeed, also on a later page',
    async (OperationPreferences) => {
    const answer = cfn.getMockImplementation()!;
    cfn.mockImplementation(async (c: Command) =>
      c.constructor.name !== 'ListStackSetOperationResultsCommand'
        ? answer(c)
        : c.input['NextToken'] === undefined
          ? { Summaries: [{ Status: 'SUCCEEDED' }], NextToken: 'n' }
          : { Summaries: [{ Status: 'FAILED', StatusReason: 'role is gone' }] }
    );
    await expect(
      destroy({ ...groups(['us-east-1', 'us-west-2']), OperationPreferences })
    ).rejects.toThrow('role is gone');
    expect(sent(cfn, 'DeleteStackSetCommand')).toEqual([]);
  });

  it('asks for no results where the declared tolerance is 0', async () => {
    await destroy({ ...groups(['us-east-1', 'us-west-2']), OperationPreferences: { FailureToleranceCount: 0 } });
    expect(sent(cfn, 'ListStackSetOperationResultsCommand')).toEqual([]);
  });

  it('waits for roles made in the same deploy', async () => {
    operationFailures = [SPREADING, SPREADING];
    await destroy(groups(['us-east-1', 'us-west-2']));
    expect(sent(cfn, 'DeleteStackInstancesCommand')).toHaveLength(3);
    expect(sent(cfn, 'DeleteStackSetCommand')).toHaveLength(1);
  });

  it('keeps the stack set when an instance cannot be deleted', async () => {
    operationFailures = ['the bucket is not empty'];
    await expect(destroy(groups(['us-east-1', 'us-west-2']))).rejects.toThrow('the bucket is not empty');
    expect(sent(cfn, 'DeleteStackSetCommand')).toEqual([]);
  });

  it('takes a stack set that is gone as deleted', async () => {
    cfn.mockRejectedValue(Object.assign(new Error('gone'), { name: 'StackSetNotFoundException' }));
    await expect(destroy(groups(['us-east-1']))).resolves.toBeUndefined();
  });
});
