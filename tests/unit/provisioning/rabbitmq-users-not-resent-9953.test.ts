import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { ccSend, cfnSend, warn } = vi.hoisted(() => ({
  ccSend: vi.fn(),
  cfnSend: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: ccSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: cfnSend },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), child: () => logger };
  return { getLogger: () => logger };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  clearWriteOnlyPropertiesCache,
  getWriteOnlyKeysKeptWhenOmittedOnRevert,
  writeOnlyKeysKeptWhenOmittedCandidates,
} from '../../../src/provisioning/write-only-properties.js';
import { createSecretMasker } from '../../../src/deployment/secret-redaction.js';
import { dropFailedUpdateMacs } from '../../../src/deployment/deploy-engine/noecho-macs.js';
import { recordAfterRollbackUpdate } from '../../../src/deployment/rollback-executor/replay-retry.js';
import type { UpdateContext } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#9953: the handler refuses an update of a RabbitMQ broker that holds `Users`, even
 * unchanged. Every route into `update` must leave an unchanged one out, whatever else changes.
 */

const TYPE = 'AWS::AmazonMQ::Broker';
const REFERENCE = '{{resolve:secretsmanager:mq:SecretString:password::}}';
const SECRET = 'Hunt-Plum-42';
const WRITE_ONLY = ['Users', 'Configuration', 'EngineVersion', 'DataReplicationPrimaryBrokerArn'];

type Bag = Record<string, unknown>;
type Op = { op: string; path: string; value?: unknown };

/** What AWS reads back: everything but the write-only keys, with each update applied. */
let live: Bag = {};
const readable = (bag: Bag): Bag =>
  Object.fromEntries(Object.entries(bag).filter(([key]) => !WRITE_ONLY.includes(key)));

const users = (password: string): Bag[] => [{ Username: 'admin', Password: password }];

function broker(engine: string, over: Bag = {}): Bag {
  return {
    BrokerName: 'b',
    EngineType: engine,
    EngineVersion: '3.13',
    Configuration: { Id: 'c-1', Revision: 2 },
    Logs: { General: false },
    Users: users(SECRET),
    ...over,
  };
}

const USERS: ReadonlyArray<{ name: string; before: unknown; after: unknown; sent: boolean }> = [
  { name: 'the same literal', before: users(SECRET), after: users(SECRET), sent: false },
  { name: 'the same reference', before: users(REFERENCE), after: users(SECRET), sent: false },
  { name: 'a masked record', before: users('***'), after: users(SECRET), sent: false },
  { name: 'removed from the template', before: users(SECRET), after: undefined, sent: false },
  // AWS refuses these, as under CloudFormation: the user must see that.
  { name: 'another literal', before: users('Old-Plum-41'), after: users(SECRET), sent: true },
  {
    name: 'another username beside a masked password',
    before: [{ Username: 'old', Password: '***' }],
    after: users(SECRET),
    sent: true,
  },
  { name: 'no recorded value', before: undefined, after: users(SECRET), sent: true },
];

const CHANGES: ReadonlyArray<{ name: string; change: Bag }> = [
  { name: 'nothing else', change: {} },
  { name: 'Configuration', change: { Configuration: { Id: 'c-1', Revision: 4 } } },
  { name: 'EngineVersion', change: { EngineVersion: '4.2' } },
  { name: 'Logs', change: { Logs: { General: true } } },
  {
    name: 'every key',
    change: {
      Configuration: { Id: 'c-1', Revision: 4 },
      EngineVersion: '4.2',
      Logs: { General: true },
    },
  },
];

const ROUTES: ReadonlyArray<{ name: string; context: UpdateContext; previous: (bag: Bag) => Bag }> = [
  { name: 'a deploy', context: {}, previous: (bag) => bag },
  {
    name: 'a deploy after a failed update',
    context: { unsettledProperties: new Set(WRITE_ONLY), markUnsettled: () => undefined },
    previous: (bag) => bag,
  },
  {
    // The read holds no write-only key.
    name: 'a revert from the read',
    context: { desiredFromAwsReadback: true },
    previous: readable,
  },
  {
    // AWS still holds the recorded user: no update it took could change that.
    name: 'a rollback',
    context: { replayingState: true, unsettledProperties: new Set(WRITE_ONLY) },
    previous: (bag) => bag,
  },
];

const RESTORES = new Set(['a revert from the read', 'a rollback']);

const CASES = ROUTES.flatMap((route) =>
  USERS.flatMap((user) => CHANGES.map((change) => ({ route, user, change })))
);

function without(bag: Bag): Bag {
  return Object.fromEntries(Object.entries(bag).filter(([, value]) => value !== undefined));
}

/** Runs the update's waits on a fake clock. */
async function settle(update: Promise<unknown>): Promise<void> {
  const done = update.then(() => undefined);
  let finished = false;
  void done.finally(() => (finished = true)).catch(() => undefined);
  while (!finished) await vi.advanceTimersByTimeAsync(1_000);
  await done;
}

function sentPatches(): Op[][] {
  return ccSend.mock.calls
    .filter(([command]) => command.constructor.name === 'UpdateResourceCommand')
    .map(([command]) => JSON.parse(command.input.PatchDocument as string) as Op[]);
}

async function patchesOf(engine: string, { route, user, change }: (typeof CASES)[number]) {
  const previous = without(broker(engine, { Users: user.before }));
  const desired = without(broker(engine, { ...change.change, Users: user.after }));
  live = readable(previous);
  await settle(
    new CloudControlProvider().update('Br', 'b-1', TYPE, desired, route.previous(previous), {
      ...route.context,
      // The engine compares the template with the record; a replay or a revert has no template.
      ...(!RESTORES.has(route.name) && { changedAsWritten: new Set(user.sent ? ['Users'] : []) }),
      maskSecrets: createSecretMasker(new Map([[SECRET, REFERENCE]])),
    })
  );
  return sentPatches();
}

describe("a RabbitMQ broker's unchanged Users stays out of an update (go-to-k/cdkd#9953)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    clearWriteOnlyPropertiesCache();
    cfnSend.mockResolvedValue({
      Schema: JSON.stringify({ writeOnlyProperties: WRITE_ONLY.map((k) => `/properties/${k}`) }),
    });
    ccSend.mockImplementation((command: { constructor: { name: string }; input: Bag }) => {
      switch (command.constructor.name) {
        case 'UpdateResourceCommand':
          for (const op of JSON.parse(command.input['PatchDocument'] as string) as Op[]) {
            const key = op.path.split('/')[1]!;
            if (!WRITE_ONLY.includes(key)) live[key] = op.value;
          }
          return Promise.resolve({ ProgressEvent: { RequestToken: 't' } });
        case 'GetResourceRequestStatusCommand':
          return Promise.resolve({
            ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'b-1' },
          });
        default:
          return Promise.resolve({ ResourceDescription: { Properties: JSON.stringify(live) } });
      }
    });
  });

  it.each(CASES.map((c) => [c.route.name, c.change.name, c.user.name, c] as const))(
    '%s changing %s, with %s: sends Users only if it changed',
    async (route, changed, _user, c) => {
      const patches = await patchesOf('RABBITMQ', c);
      const paths = patches.flat().map((op) => op.path);
      const sent = c.user.sent && !RESTORES.has(route);
      expect(paths.some((path) => path.startsWith('/Users'))).toBe(sent);
      // cdkd cannot compare a masked value, so it says that it did not send it.
      const untold = c.user.name === 'a masked record' && !RESTORES.has(route);
      expect(warn.mock.calls.flat().some((line) => String(line).includes('only as a mask'))).toBe(
        untold
      );
      for (const key of Object.keys(c.change.change)) {
        expect(paths.some((path) => path.startsWith(`/${key}`))).toBe(true);
      }
      if (changed === 'nothing else' && route === 'a deploy' && !sent && c.user.after !== undefined) {
        expect(patches).toEqual([]);
      }
    }
  );

  it('warns when only the unsettled value is a mask', async () => {
    const kept = vi.fn();
    const desired = broker('RABBITMQ', { Logs: { General: true } });
    live = readable(broker('RABBITMQ'));
    const attempted = broker('RABBITMQ', { Users: users('Other-Plum-40') });
    const update = new CloudControlProvider().update('Br', 'b-1', TYPE, desired, attempted, {
      unsettledProperties: new Set(['Users', 'Logs']),
      unsettledRecordedValues: { Users: users('***') },
      changedAsWritten: new Set(),
      markUnsettled: () => undefined,
      keptNoEchoOnlyProperty: kept,
    });
    await settle(update);
    expect(sentPatches().flat().map((op) => op.path)).toEqual(['/Logs']);
    expect(warn.mock.calls.flat().join()).toContain('only as a mask');
    expect(kept.mock.calls).toEqual([['Users']]);
  });

  it('sends a user the template changed, although the record holds a mask', async () => {
    const previous = broker('RABBITMQ', { Users: users('***') });
    const desired = broker('RABBITMQ', { Logs: { General: true } });
    live = readable(previous);
    const update = new CloudControlProvider().update('Br', 'b-1', TYPE, desired, previous, {
      changedAsWritten: new Set(['Users']),
    });
    await settle(update);
    expect(sentPatches().flat().map((op) => op.path)).toContain('/Users');
    expect(warn.mock.calls.flat().join()).not.toContain('only as a mask');
  });

  it('leaves out a user the template only writes another way', async () => {
    // The password moved from a literal to a reference that resolves to the same value.
    const previous = broker('RABBITMQ');
    live = readable(previous);
    const desired = broker('RABBITMQ', { Logs: { General: true } });
    const update = new CloudControlProvider().update('Br', 'b-1', TYPE, desired, previous, {
      changedAsWritten: new Set(['Users', 'Logs']),
    });
    await settle(update);
    expect(sentPatches().flat().map((op) => op.path)).toEqual(['/Logs']);
  });

  it('never hands a replay the mask of a user', async () => {
    const masked = { Users: users('***') };
    const forward = broker('RABBITMQ', { ...masked, Logs: { General: true } });
    live = readable(forward);
    const update = new CloudControlProvider().update(
      'Br',
      'b-1',
      TYPE,
      broker('RABBITMQ', masked),
      forward,
      { replayingState: true }
    );
    await settle(update);
    expect(sentPatches().flat().map((op) => op.path)).toEqual(['/Logs']);
    expect(JSON.stringify(ccSend.mock.calls)).not.toContain('***');
  });

  it('keeps the digest and the settled state of a user whose update AWS refused', async () => {
    const previous = broker('RABBITMQ', { Users: users('***') });
    const desired = broker('RABBITMQ', { Logs: { General: true } });
    live = readable(previous);
    const answers = ccSend.getMockImplementation()!;
    ccSend.mockImplementation((command: { constructor: { name: string } }) =>
      command.constructor.name === 'GetResourceRequestStatusCommand'
        ? Promise.resolve({
            ProgressEvent: {
              OperationStatus: 'FAILED',
              ErrorCode: 'InvalidRequest',
              StatusMessage: 'Users cannot be specified in this type of update to RabbitMQ',
            },
          })
        : answers(command)
    );
    const marked: string[] = [];
    const update = new CloudControlProvider().update('Br', 'b-1', TYPE, desired, previous, {
      changedAsWritten: new Set(['Users', 'Logs']),
      markUnsettled: (key) => void marked.push(key),
    });
    await expect(settle(update)).rejects.toThrow('Users cannot be specified');
    expect(marked).toContain('Logs');
    expect(marked).not.toContain('Users');

    const macs = { Users: { Pw: 'digest' }, Logs: { Lv: 'digest' } };
    const record = (engine: string): ResourceState => ({
      physicalId: 'b-1',
      resourceType: TYPE,
      properties: broker(engine),
      attributes: {},
      dependencies: [],
      noEchoValueMacs: macs,
    });
    const afterFailure = (engine: string): unknown => {
      const resources = { Br: record(engine) };
      const noEchoMacSent = new Map([['Br', new Set(['Users', 'Logs'])]]);
      dropFailedUpdateMacs({ noEchoRun: { noEchoMacSent } } as never, resources);
      return resources.Br.noEchoValueMacs;
    };
    expect(afterFailure('RABBITMQ')).toEqual({ Users: macs.Users });
    expect(afterFailure('ACTIVEMQ')).toBeUndefined();
    const afterRollback = (engine: string, wasReplaced: boolean): unknown =>
      recordAfterRollbackUpdate(record(engine), { physicalId: 'b-1', wasReplaced }).noEchoValueMacs;
    expect(afterRollback('RABBITMQ', false)).toEqual({ Users: macs.Users });
    expect(afterRollback('RABBITMQ', true)).toBeUndefined();
    expect(afterRollback('ACTIVEMQ', false)).toBeUndefined();
  });

  it('attests no secret version for a user no update sends', () => {
    const candidates = (engine: string) =>
      writeOnlyKeysKeptWhenOmittedCandidates(TYPE, broker(engine)).has('Users');
    expect(candidates('RABBITMQ')).toBe(false);
    expect(candidates('ACTIVEMQ')).toBe(true);
  });

  it('sends nothing for a user an earlier failed update did not get through', async () => {
    // The template went back to the recorded user; AWS never took the other one.
    const desired = broker('RABBITMQ', { Logs: { General: true } });
    live = readable(broker('RABBITMQ'));
    const attempted = broker('RABBITMQ', { Users: users('Other-Plum-40') });
    const update = new CloudControlProvider().update('Br', 'b-1', TYPE, desired, attempted, {
      unsettledProperties: new Set(['Users', 'Logs']),
      unsettledRecordedValues: { Users: users(SECRET) },
      markUnsettled: () => undefined,
    });
    await settle(update);
    expect(sentPatches().flat().map((op) => op.path)).toEqual(['/Logs']);
  });

  it('still sends the unchanged user of an ActiveMQ broker beside a changed Configuration', async () => {
    const c = CASES.find((each) => each.change.name === 'Configuration')!;
    const paths = (await patchesOf('ACTIVEMQ', c)).flat().map((op) => op.path);
    expect(paths.some((path) => path.startsWith('/Users'))).toBe(true);
  });

  it('leaves the unchanged user out of a drift revert', () => {
    const declared = broker('RABBITMQ');
    const aws = readable(declared);
    for (const changed of ['Logs', 'Configuration', 'EngineVersion']) {
      const kept = getWriteOnlyKeysKeptWhenOmittedOnRevert(
        TYPE,
        declared,
        aws,
        new Set([changed]),
        new Set(WRITE_ONLY)
      );
      expect(kept.has('Users')).toBe(true);
    }
  });
});
