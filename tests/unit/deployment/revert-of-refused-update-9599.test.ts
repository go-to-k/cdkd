/**
 * go-to-k/cdkd#9599: `--revert-failed` undid what a failed update sent, although AWS had refused
 * that update as a whole. AWS then refuses the undo too, on every re-run.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayFailedOperations,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { undoScope } from '../../../src/deployment/rollback-executor/replay-failed-undo.js';
import { undoSent } from '../../../src/deployment/refused-undo.js';
import type { ResourceState } from '../../../src/types/state.js';

type Props = Record<string, unknown>;
const refused = (name: string): Error =>
  new Error(`Failed to update R: ${name}`, {
    cause: Object.assign(new Error(name), { name, $metadata: { httpStatusCode: 400 } }),
  });

async function revert(before: Props, attempted: Props, live: Props, marks: Props = {}) {
  const record: ResourceState = {
    physicalId: 'r-1',
    resourceType: 'AWS::EC2::VPCEndpoint',
    properties: before,
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
  };
  const update = vi.fn(async (...args: unknown[]) => {
    const [desired, previous] = [args[3], args[4]] as [Props, Props];
    const list = (bag: Props): string[] => (bag['RouteTableIds'] as string[] | undefined) ?? [];
    const removed = list(previous).filter((id) => !list(desired).includes(id));
    const held = list(live);
    if (removed.some((id) => !held.includes(id))) throw refused('InvalidRouteTableId.NotFound');
    const encrypted = (bag: Props): boolean =>
      (bag['StreamEncryption'] as Props | undefined)?.['EncryptionType'] === 'KMS';
    if (encrypted(previous) && !encrypted(desired) && !encrypted(live)) {
      throw refused('InvalidArgumentException');
    }
    const added = list(desired).filter((id) => !list(previous).includes(id));
    if (list(live).length > 0 || added.length > 0) {
      live['RouteTableIds'] = [...held.filter((id) => !removed.includes(id)), ...added];
    }
    return { physicalId: 'r-1', wasReplaced: false };
  });
  const provider = { update, readCurrentState: vi.fn(async () => structuredClone(live)) };
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn(), child: () => logger };
  const resources = { R: record };
  const result = await replayFailedOperations(
    [
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: record.resourceType,
        physicalId: 'r-1',
        previousState: structuredClone(record),
        attemptedProperties: attempted,
        ...marks,
      } as unknown as FailedOperation,
    ],
    resources,
    'S',
    {
      region: 'us-east-1',
      logger,
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
    } as unknown as RollbackExecutorContext,
    {}
  );
  return { failures: result.failures, live, sends: update.mock.calls.length, record: resources.R };
}

describe('--revert-failed after an update AWS refused as a whole (#9599)', () => {
  it.each([
    ['no mark, and sends nothing more', {}, 1],
    ['a mark that AWS accepted a call', { acceptedWrite: true }, 2],
  ])('finishes where AWS holds none of it, journaled with %s', async (_label, marks, sends) => {
    const before = { RouteTableIds: ['a'] };
    const after = await revert(before, { RouteTableIds: ['b', 'missing'] }, { RouteTableIds: ['a'] }, marks);
    expect(after).toMatchObject({ failures: 0, live: before, sends });
    expect(after.record.properties).toEqual(before);
  });

  it('finishes where AWS never took a member', async () => {
    const attempted = { ShardCount: 1, StreamEncryption: { EncryptionType: 'KMS', KeyId: 'missing' } };
    const live = { ShardCount: 1, StreamEncryption: { EncryptionType: 'NONE' } };
    expect(await revert({ ShardCount: 1 }, attempted, live)).toMatchObject({
      failures: 0,
      sends: 1,
    });
  });

  it('sends once when AWS holds all of it', async () => {
    const before = { RouteTableIds: ['a'] };
    expect(await revert(before, { RouteTableIds: ['b'] }, { RouteTableIds: ['b'] })).toMatchObject({
      failures: 0,
      live: before,
      sends: 1,
    });
  });
});

describe('when a refused undo may finish without another send (#9599)', () => {
  const record = (properties: Props, unsettledProperties?: string[]): ResourceState =>
    ({ physicalId: 'r-1', resourceType: 'T', properties, unsettledProperties }) as ResourceState;
  const op = (over: object = {}): FailedOperation =>
    ({
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: 'T',
      previousState: record({ A: 1, B: 1, P: '***' }),
      attemptedProperties: { A: 2, B: 2 , P: '***' },
      sentAsChanged: ['A', 'B'],
      ...over,
    }) as unknown as FailedOperation;
  const names = { names: new Set(['A']), items: new Map() };

  const other = { B: 1, P: '***' };

  it.each<[string, 'reads only' | 'may send' | 'refusal stands', FailedOperation, ResourceState, typeof names | undefined, Props]>([
    ['nothing is known accepted', 'reads only', op(), record({}), undefined, { A: 1, ...other }],
    ['a call was accepted', 'may send', op({ acceptedWrite: true }), record({}), undefined, { A: 1, ...other }],
    ['the update was sent as recorded', 'may send', op(), record({}), names, { A: 1, ...other }],
    ['the deploy died before it saved its marks', 'refusal stands', op({ ownUpdateMarked: true }), record({}), undefined, { A: 1, ...other }],
    ['its marks are saved', 'reads only', op({ ownUpdateMarked: true }), record({}, ['A']), undefined, { A: 1, ...other }],
    ['a masked value may have changed', 'refusal stands', op({ sentAsChanged: undefined }), record({}), undefined, { A: 1, ...other }],
    ['a masked value changed', 'refusal stands', op({ sentAsChanged: ['A', 'B', 'P'] }), record({}), undefined, { A: 1, ...other }],
    ['a masked member of a key that changed beside it', 'refusal stands', op({ attemptedProperties: { A: { M: 2, P: '***' }, B: 2 }, sentAsChanged: ['A', 'B'] }), record({}), undefined, { A: 1, ...other }],
    // The reference sent as `2` resolves to `1` by now.
    ['a reference now resolves to the earlier value', 'refusal stands', op(), record({}), undefined, { A: 2, ...other }],
  ])('%s: %s', (_label, expected, failed, current, sentOwn, restored) => {
    const { keys, ifNoneHeld } = undoScope(failed, current, sentOwn, { A: 2, B: 2, P: '***' }, restored);
    if (keys.size === 0) expect(ifNoneHeld).toBeUndefined();
    const got = keys.size === 0 ? 'refusal stands' : ifNoneHeld ? 'reads only' : 'may send';
    expect(got).toBe(expected);
  });
});

/** Whether the revert finishes, and with what sends, for one property `P`. */
async function undo(
  sent: unknown,
  declared: unknown,
  live: unknown,
  refusedAs: string | Error = 'Invalid',
  unread: string[] = [],
  ifNoneHeld: string | null = 'nothing'
) {
  const refusal = typeof refusedAs === 'string' ? refused(refusedAs) : refusedAs;
  const send = vi.fn(async (_previous: Props): Promise<string> => {
    throw refusal;
  });
  const warn = vi.fn();
  const bag = (value: unknown): Props => (value === undefined ? {} : { P: value });
  const result = await undoSent(
    {
      provider: {
        readCurrentState: async () => ({ Seen: true, ...bag(live) }),
        getDriftUnknownPaths: () => unread,
      } as never,
      logicalId: 'R',
      physicalId: 'r-1',
      resourceType: 'AWS::EC2::VPCEndpoint',
      recordedProperties: bag(declared),
      previous: bag(sent),
      desired: bag(declared),
      keys: new Set(['P']),
      ...(ifNoneHeld !== null && { ifNoneHeld }),
      mayResend: () => true,
      warn,
    },
    send
  ).catch((error: unknown) => error);
  // Whatever AWS holds, nothing more is sent.
  expect(send).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledTimes(result === refusal ? 0 : 1);
  return result === 'nothing' ? 'finishes' : 'refused';
}

const undoKnownAccepted = (sent: unknown, declared: unknown, live: unknown, error: Error) =>
  undo(sent, declared, live, error, [], null);

describe('no undo is sent for what AWS holds after a refused update (#9599)', () => {
  it('never finishes on a refusal that says another operation still runs (#9940)', async () => {
    const running = Object.assign(
      new Error(
        'Concurrent operation found for resource r-1 with RequestToken 68123b24-5f1e-4f6c-9d1b-0a1b2c3d4e5f'
      ),
      { name: 'ConcurrentOperationException', $metadata: { httpStatusCode: 400 } }
    );
    expect(await undo(7200, 3600, 3600, running)).toBe('refused');
    // Where a call is known accepted, AWS may be sent more.
    expect(await undoKnownAccepted(7200, 3600, 3600, running)).toBe('refused');
  });

  const kms = (KeyId: string): Props => ({ EncryptionType: 'KMS', KeyId });
  const tag = (Key: string, Value: string): Props => ({ Key, Value });
  const deny = (more: Props = {}): Props => ({ Effect: 'Deny', Action: '*', ...more });
  const allow = { Effect: 'Allow', Action: '*' };

  it.each<[string, unknown, unknown, unknown]>([
    ['the declared list', ['b'], ['a'], ['a']],
    ['the declared list in another order', ['b'], ['a', 'c'], ['c', 'a']],
    ['the declared scalar as text', 5, 3, '3'],
    ['the declared tag', [tag('Env', 'new')], [tag('Env', 'old')], [tag('Env', 'old')]],
    ['the declared object with a member AWS fills in', { A: 1 }, { A: 2 }, { A: 2, Filled: true }],
    ['the default where nothing was declared', 2048, undefined, 1024],
    ['an empty list where none was declared', ['missing'], undefined, []],
    ['the declared order', ['B', 'A'], ['A', 'B'], ['A', 'B']],
    ['encryption off where none was declared', kms('a'), undefined, { EncryptionType: 'NONE' }],
  ])('finishes where AWS holds %s', async (_label, sent, declared, live) => {
    expect(await undo(sent, declared, live)).toBe('finishes');
  });

  it.each<[string, unknown, unknown, unknown]>([
    ['what was sent', ['b'], ['a'], ['b']],
    ['part of what was sent', ['a', 'b', 'missing'], ['a'], ['a', 'b']],
    ['an object as sent', kms('a'), undefined, kms('a')],
    ['a member that was sent', { A: 2, B: 'sent' }, { A: 2 }, { A: 2, B: 'sent' }],
    ['an entry with a member that was sent', [{ A: 1, B: 2 }], [{ A: 1 }], [{ A: 1, B: 2 }]],
    ['a tag of a third value', [tag('Team', 'new')], [tag('Team', 'old')], [tag('Team', 'other')]],
    ['a scalar of a third value', 'sent', 'old', 'other'],
    [
      'a statement somebody added',
      { Statement: [allow, deny({ Condition: { C: 1 } })] },
      { Statement: [allow] },
      { Statement: [allow, deny()] },
    ],
    [
      'a policy where none was declared',
      { Statement: [allow] },
      undefined,
      { Statement: [allow, deny()] },
    ],
    ['the sent order', ['B', 'A'], ['A', 'B'], ['B', 'A']],
    ['the sent order without an added entry', ['B', 'A', 'C'], ['A', 'B'], ['B', 'A']],
    [
      'a statement somebody added inside an entry',
      [],
      [{ PolicyName: 'P', PolicyDocument: { Statement: [deny({ Condition: { C: 1 } })] } }],
      [{ PolicyName: 'P', PolicyDocument: { Statement: [deny({ Condition: { C: 1 } }), deny()] } }],
    ],
    ['a key named by its alias', { KmsKeyId: 'alias/x' }, undefined, { KmsKeyId: 'arn:key/y' }],
    ['nothing where a value was declared', ['b'], ['a'], undefined],
    ['no word of a member that was sent', { A: 1, S: 'new' }, { A: 1 }, { A: 1 }],
    [
      'an error for the variables',
      { Variables: { MODE: 'new' } },
      {},
      { Variables: {}, Error: { ErrorCode: 'AccessDeniedException' } },
    ],
    ['the sent order of a repeated entry', ['A', 'A', 'B'], ['A', 'B', 'A'], ['A', 'A', 'B']],
    ['a list that was sent', { M: 'A', L: ['x'] }, undefined, { M: 'B', L: ['x'] }],
  ])('keeps the refusal where AWS holds %s', async (_label, sent, declared, live) => {
    expect(await undo(sent, declared, live)).toBe('refused');
  });

  it.each(['ResourceInUseException', 'InvalidClusterState', 'OperationInProgress'])(
    'keeps the refusal where AWS is still changing the resource: %s',
    async (name) => {
      expect(await undo(5, 3, 3, name)).toBe('refused');
      expect(await undo(5, 3, 3)).toBe('finishes');
    }
  );

  it.each([
    ['ConcurrentOperationException', 'Failed to update'],
    ['ConcurrentModificationException', 'Please retry'],
    ['ValidationException', 'A change is already in progress'],
    ['ValidationException', 'The cluster is being updated'],
  ])('keeps the refusal where only a wrapped error says so: %s, %s', async (name, message) => {
    const cause = Object.assign(new Error(message), { name, $metadata: { httpStatusCode: 400 } });
    expect(await undo(5, 3, 3, new Error('Failed to update R', { cause }))).toBe('refused');
  });

  it.each(['PendingStream', 'r-1 in progress'])('a wrapper that names %s changes nothing', async (id) => {
    const cause = Object.assign(new Error('Stream r-1 is not encrypted'), {
      name: 'InvalidArgumentException',
      $metadata: { httpStatusCode: 400 },
    });
    expect(await undo(5, 3, 3, new Error(`Failed to update ${id}`, { cause }))).toBe('finishes');
  });

  it('keeps the refusal where a member that was sent is never read back', async () => {
    const finish = [{ On: true, S: 'new' }, undefined, { On: false }] as const;
    expect(await undo(...finish)).toBe('finishes');
    expect(await undo(...finish, 'Invalid', ['P.S'])).toBe('refused');
    expect(await undo({ A: 2 }, { A: 1 }, { A: 1 }, 'Invalid', ['P.S'])).toBe('refused');
  });

  it('a property the read leaves out is never settled', async () => {
    expect(await undo('sent', undefined, undefined, 'NoSuchThing')).toBe('refused');
    expect(await undo('sent', undefined, undefined)).toBe('refused');
  });
});
