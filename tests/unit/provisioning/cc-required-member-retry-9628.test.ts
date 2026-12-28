import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mockCloudControlSend = vi.hoisted(() => vi.fn());
const mockCloudFormationSend = vi.hoisted(() => vi.fn());
const lines = vi.hoisted((): string[] => []);

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
    cloudFormation: { send: mockCloudFormationSend },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const push = (line: unknown): void => void lines.push(String(line));
  const child = { debug: push, info: push, warn: push, error: push, child: () => child };
  return { getLogger: () => child };
});

import { isRequestShapeRefusal } from '../../../src/deployment/retryable-errors/fresh-principal-provenance.js';
import { withRetry } from '../../../src/deployment/retry.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction/pairs.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearRemovableMembersCache } from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import {
  missingMembers,
  withDeclaredProperties,
} from '../../../src/provisioning/cc-required-member-retry.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import type { UpdateContext } from '../../../src/types/resource.js';

type Bag = Record<string, any>;

const TYPE = 'AWS::ServiceCatalog::ServiceAction';
const SCHEMA = {
  properties: {
    AcceptLanguage: { type: 'string' },
    Name: { type: 'string' },
    DefinitionType: { type: 'string' },
    Definition: { type: 'array', items: { $ref: '#/definitions/DefinitionParameter' } },
    Description: { type: 'string' },
    Id: { type: 'string' },
  },
  definitions: {
    DefinitionParameter: {
      type: 'object',
      properties: { Key: { type: 'string' }, Value: { type: 'string' } },
      required: ['Key', 'Value'],
    },
  },
  required: ['Name', 'DefinitionType', 'Definition'],
  readOnlyProperties: ['/properties/Id'],
  writeOnlyProperties: ['/properties/AcceptLanguage'],
};

const entry = (Key: string, Value: string): Bag => ({ Key, Value });
const DECLARED = [entry('Name', 'AWS-RestartEC2Instance'), entry('Version', '1'), entry('Parameters', '[]')];
/** What AWS answers, in its own order, with the entry it adds. */
const readBack = (declared: Bag[]): Bag[] => {
  const held = [...declared].reverse();
  return declared.some((e) => e['Key'] === 'AssumeRole')
    ? held
    : [...held.slice(0, 2), { Key: 'AssumeRole' }, ...held.slice(2)];
};
const bag = (Description: string, Definition: Bag[] = DECLARED): Bag => ({
  Name: 'n',
  DefinitionType: 'SSM_AUTOMATION',
  Definition,
  Description,
});

const commandName = (c: unknown): string => (c as { constructor: { name: string } }).constructor.name;
const sentPatches = (): JsonPatchOp[][] =>
  mockCloudControlSend.mock.calls
    .map(([c]) => c as { input: { PatchDocument?: string } })
    .filter((c) => commandName(c) === 'UpdateResourceCommand')
    .map((c) => JSON.parse(c.input.PatchDocument!) as JsonPatchOp[]);
const paths = (): string[][] => sentPatches().map((ops) => ops.map((op) => op.path));

let live: Bag;
let afterUpdate: (model: Bag) => Bag;

beforeEach(() => {
  clearWriteOnlyPropertiesCache();
  clearReadOnlyPropertiesCache();
  clearCreateOnlyPropertiesCache();
  clearRemovableMembersCache();
  lines.length = 0;
  mockCloudFormationSend.mockResolvedValue({ Schema: JSON.stringify(SCHEMA) });
  live = { ...bag('a', readBack(DECLARED)), Id: 'act-1' };
  afterUpdate = (model) => ({ ...model, Definition: readBack(model['Definition']) });
  mockCloudControlSend.mockImplementation((cmd: unknown) => {
    const { input } = cmd as { input: Bag };
    switch (commandName(cmd)) {
      case 'UpdateResourceCommand': {
        const model = structuredClone(live);
        for (const { op, path, value } of JSON.parse(input['PatchDocument']) as JsonPatchOp[]) {
          if (op === 'remove') delete model[path.slice(1)];
          else model[path.slice(1)] = value;
        }
        const bad = (model['Definition'] as Bag[]).findIndex((e) => !Object.hasOwn(e, 'Value'));
        if (bad !== -1) {
          return Promise.reject(
            Object.assign(
              new Error(`Model validation failed (#/Definition/${bad}: required key [Value] not found)`),
              { name: 'ValidationException' }
            )
          );
        }
        live = afterUpdate(model);
        return Promise.resolve({ ProgressEvent: { RequestToken: 't' } });
      }
      case 'GetResourceRequestStatusCommand':
        return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'act-1' } });
      case 'GetResourceCommand':
        return Promise.resolve({
          ResourceDescription: { Identifier: 'act-1', Properties: JSON.stringify(live) },
        });
      default:
        return Promise.resolve({});
    }
  });
});

const update = (desired: Bag, previous: Bag, context?: UpdateContext) =>
  new CloudControlProvider().update('Act', 'act-1', TYPE, desired, previous, context);
const revertContext = (declaredBag: Bag | undefined): UpdateContext => ({
  desiredFromAwsReadback: true,
  declaredBag,
});

describe('a service action whose read model lacks a required Value (go-to-k/cdkd#9628)', () => {
  it.each<[string, UpdateContext | undefined]>([
    ['a deploy', undefined],
    ['a rollback', { replayingState: true }],
  ])('%s changes the description and keeps the definition', async (_route, context) => {
    await update(bag('b'), bag('a'), context);
    expect(paths()).toEqual([['/Description'], ['/Description', '/Definition']]);
    expect(sentPatches()[1]![1]).toEqual({ op: 'replace', path: '/Definition', value: DECLARED });
    expect(live['Description']).toBe('b');
    expect(live['Definition']).toEqual(readBack(DECLARED));
  });

  it('a removed description goes through the same way', async () => {
    const { Description: _gone, ...desired } = bag('a');
    await update(desired, bag('a'));
    expect(paths()).toEqual([['/Description'], ['/Description', '/Definition']]);
  });

  it('an update of the definition itself is sent once', async () => {
    const next = [...DECLARED.slice(0, 2), entry('Parameters', '[1]')];
    await update(bag('b', next), bag('a'));
    expect(sentPatches()).toHaveLength(1);
  });

  it('an update AWS accepts makes no added call', async () => {
    const full = [...DECLARED, entry('AssumeRole', 'r')];
    live = { ...bag('a', readBack(full)), Id: 'act-1' };
    const calls = async (): Promise<string[]> => {
      await update(bag('b', full), bag('a', full));
      return mockCloudControlSend.mock.calls.map(([c]) => commandName(c));
    };
    const made = await calls();
    expect(made.filter((name) => name === 'UpdateResourceCommand')).toHaveLength(1);
    expect(made.filter((name) => name === 'GetResourceCommand')).toHaveLength(2);
  });

  it('a revert of the description sends the declared definition', async () => {
    live['Description'] = 'by hand';
    await update(bag('a', readBack(DECLARED)), bag('by hand', readBack(DECLARED)), revertContext(bag('a')));
    expect(paths()).toEqual([['/Description'], ['/Description', '/Definition']]);
    expect(live['Description']).toBe('a');
  });

  it('a revert of the definition itself replaces the read-back AWS refuses', async () => {
    const byHand = [entry('Name', 'AWS-StopEC2Instance'), ...DECLARED.slice(1)];
    live = { ...bag('a', readBack(byHand)), Id: 'act-1' };
    await update(bag('a', readBack(DECLARED)), bag('a', readBack(byHand)), revertContext(bag('a')));
    expect(sentPatches()).toHaveLength(2);
    expect(sentPatches()[1]).toEqual([{ op: 'replace', path: '/Definition', value: DECLARED }]);
    expect(live['Definition']).toEqual(readBack(DECLARED));
  });

  it.each<[string, Bag | undefined]>([
    ['knows no template', undefined],
    ['has a baseline the template does not match', bag('a', [entry('Name', 'Other'), ...DECLARED.slice(1)])],
    ['holds only a mask of the value', bag('a', [entry('Name', SECRET_MASK), ...DECLARED.slice(1)])],
    ['lacks an entry the baseline holds', bag('a', DECLARED.slice(0, 2))],
    ['declares none of the entries the baseline holds', bag('a', [])],
  ])('a revert that %s keeps the refusal', async (_why, declaredBag) => {
    live['Description'] = 'by hand';
    await expect(
      update(bag('a', readBack(DECLARED)), bag('by hand', readBack(DECLARED)), revertContext(declaredBag))
    ).rejects.toThrow('required key [Value] not found');
    expect(sentPatches()).toHaveLength(1);
    expect(live).toEqual({ ...bag('by hand', readBack(DECLARED)), Id: 'act-1' });
  });

  it.each<[string, Bag[]]>([
    ['another value', readBack([DECLARED[0]!, entry('Version', '2'), DECLARED[2]!])],
    ['an entry gone', readBack(DECLARED.slice(0, 2))],
  ])('a revert sends nothing over a definition changed since the drift read: %s', async (_what, changed) => {
    live = { ...bag('by hand', changed), Id: 'act-1' };
    await expect(
      update(bag('a', readBack(DECLARED)), bag('by hand', readBack(DECLARED)), revertContext(bag('a')))
    ).rejects.toThrow('required key [Value] not found');
    expect(live['Definition']).toEqual(changed);
  });

  it('a revert keeps an entry whose missing member AWS never reads back', async () => {
    mockCloudFormationSend.mockResolvedValue({
      Schema: JSON.stringify({
        ...SCHEMA,
        writeOnlyProperties: ['/properties/AcceptLanguage', '/properties/Definition/*/Value'],
      }),
    });
    live['Description'] = 'by hand';
    await expect(
      update(bag('a', readBack(DECLARED)), bag('by hand', readBack(DECLARED)), revertContext(bag('a')))
    ).rejects.toThrow('required key [Value] not found');
    expect(sentPatches()).toHaveLength(1);
  });

  it('a revert that loses a recorded entry fails, naming the property', async () => {
    afterUpdate = (model) => model;
    live['Description'] = 'by hand';
    await expect(
      update(bag('a', readBack(DECLARED)), bag('by hand', readBack(DECLARED)), revertContext(bag('a')))
    ).rejects.toThrow("AWS accepted the revert only with the template's Definition");
  });

  it('a refused re-send says it was one, and is not repeated', async () => {
    const answer = mockCloudControlSend.getMockImplementation()!;
    mockCloudControlSend.mockImplementation((cmd: unknown) => {
      if (commandName(cmd) === 'UpdateResourceCommand' && sentPatches().length > 1) {
        return Promise.reject(Object.assign(new Error('second answer'), { name: 'ValidationException' }));
      }
      return answer(cmd);
    });
    const failure = await update(bag('b'), bag('a')).catch((e: Error) => e);
    expect((failure as Error).message).toMatch(
      /second answer\ncdkd: this answers a re-send with what the template declares/
    );
    expect(sentPatches()).toHaveLength(2);
  });

  it('a revert keeps a value set on the refused entry before the model is read again', async () => {
    const answer = mockCloudControlSend.getMockImplementation()!;
    live = { ...bag('by hand', readBack(DECLARED)), Id: 'act-1' };
    const filled = readBack(DECLARED).map((e) => (e['Key'] === 'AssumeRole' ? entry('AssumeRole', 'r') : e));
    mockCloudControlSend.mockImplementation((cmd: unknown) => {
      const answered = answer(cmd);
      if (commandName(cmd) === 'UpdateResourceCommand') live = { ...live, Definition: filled };
      return answered;
    });
    await expect(
      update(bag('a', readBack(DECLARED)), bag('by hand', readBack(DECLARED)), revertContext(bag('a')))
    ).rejects.toThrow('required key [Value] not found');
    expect(sentPatches()).toHaveLength(1);
    expect(live['Definition']).toEqual(filled);
  });

  it('adds nothing to the answer that the retry rules read as a schema refusal', async () => {
    const answer = mockCloudControlSend.getMockImplementation()!;
    mockCloudControlSend.mockImplementation((cmd: unknown) =>
      commandName(cmd) === 'UpdateResourceCommand' && sentPatches().length > 1
        ? Promise.reject(
            Object.assign(new Error('The specified principal is invalid'), { name: 'ValidationException' })
          )
        : answer(cmd)
    );
    const failure = await update(bag('b'), bag('a')).catch((e: Error) => e);
    expect((failure as Error).message).toContain('The specified principal is invalid');
    expect(isRequestShapeRefusal(failure)).toBe(false);
  });

  it.each([
    ['a throttle', { name: 'ThrottlingException' }, 'Rate exceeded'],
    ['a server error', { name: 'ServiceUnavailable', $metadata: { httpStatusCode: 503 } }, 'try later'],
  ])('%s on the re-send is retried like any other', async (_what, shape, message) => {
    const answer = mockCloudControlSend.getMockImplementation()!;
    let failed = false;
    mockCloudControlSend.mockImplementation((cmd: unknown) => {
      if (commandName(cmd) === 'UpdateResourceCommand' && sentPatches().length === 2 && !failed) {
        failed = true;
        return Promise.reject(Object.assign(new Error(message), shape));
      }
      return answer(cmd);
    });
    const answers: string[] = [];
    const attempt = () =>
      update(bag('b'), bag('a')).catch((e: Error) => {
        answers.push(e.message);
        throw e;
      });
    await withRetry(attempt, 'Act', { initialDelayMs: 1, maxDelayMs: 1 });
    expect(answers.join()).toContain(message);
    expect(answers.join()).not.toContain('answers a re-send');
    expect(live['Description']).toBe('b');
  });

  it('logs the property name and never its value', async () => {
    const secret = 'hunter2-plaintext';
    const held = [entry('Name', secret), ...DECLARED.slice(1)];
    live = { ...bag('a', readBack(held)), Id: 'act-1' };
    await update(bag('b', held), bag('a', held));
    expect(lines.some((l) => l.includes('under Definition') && l.includes('9628'))).toBe(true);
    expect(lines.filter((l) => l.includes(secret))).toEqual([]);
  });

  it.each([
    ['during the send', 'UpdateResourceCommand', 0],
    ['during the read before the re-send', 'GetResourceCommand', 1],
  ])('sends nothing more once the resource deadline has passed %s', async (_when, slow, after) => {
    const answer = mockCloudControlSend.getMockImplementation()!;
    mockCloudControlSend.mockImplementation(async (cmd: unknown) => {
      if (commandName(cmd) === slow && sentPatches().length >= after) await new Promise((r) => setTimeout(r, 60));
      return answer(cmd);
    });
    await expect(
      withResourceDeadline(() => update(bag('b'), bag('a')), {
        warnAfterMs: 5,
        timeoutMs: 20,
        onTimeout: () => new Error('timed out'),
      })
    ).rejects.toThrow('timed out');
    await new Promise((r) => setTimeout(r, 150));
    expect(sentPatches()).toHaveLength(1);
  });
});

describe('missingMembers', () => {
  const refused = (body: string, extra: object = {}): Error =>
    Object.assign(new Error(`Model validation failed (${body})`), { name: 'ValidationException', ...extra });
  it.each<[string, string, string[][]]>([
    ['a list entry', '#/A/2: required key [V] not found', [['A', '2']]],
    ['the property itself', '#/A: required key [V] not found', [['A']]],
    ['nested lists', '#/A/0/B/11/C: required key [V] not found', [['A', '0', 'B', '11', 'C']]],
    ['two properties', '#/A/2: required key [V] not found\n#/B: required key [W] not found', [['A', '2'], ['B']]],
    ['a tally line', '#: 2 schema violations found\n#/A/0: required key [V] not found\n#/A/1: required key [V] not found', [['A', '0'], ['A', '1']]],
    ['another violation under it', '#/A/0: required key [V] not found\n#/A/0/K: expected minLength: 1, actual: 0', [['A', '0']]],
    ['a violation elsewhere', '#/A/0: required key [V] not found\n#/B: expected minItems: 1', []],
    ['a missing top-level key', '#: required key [V] not found', []],
    ['a missing top-level key beside it', '#: required key [V] not found\n#/A/0: required key [W] not found', []],
    ['another constraint', '#/A/0/K: expected minLength: 1, actual: 0', []],
  ])('%s', (_what, body, at) => {
    expect(missingMembers(refused(body)).map((m) => m.path)).toEqual(at);
  });

  it('reads a failed operation, not an interrupted wait or another code', () => {
    const body = '#/A/2: required key [V] not found';
    const failed = Object.assign(new Error(`UPDATE failed for R: Model validation failed (${body})`), {
      name: 'CloudControlOperationFailedError',
      ccOperation: 'UPDATE',
      ccErrorCode: 'InvalidRequest',
    });
    expect(missingMembers(failed)).toEqual([{ path: ['A', '2'], member: 'V' }]);
    expect(missingMembers(refused(body, { name: 'InterruptedWaitError' }))).toEqual([]);
    expect(missingMembers(refused(body, { ccErrorCode: 'Throttling' }))).toEqual([]);
    expect(missingMembers(undefined)).toEqual([]);
  });
});

describe('withDeclaredProperties', () => {
  const touch: JsonPatchOp = { op: 'replace', path: '/D', value: 'n' };
  const live = { D: 'o', A: { X: '1', Gone: 'g', L: [{ K: 'k' }] } };
  const declared = { D: 'n', A: { X: '1', R: 'r' } };
  const whole = (value: unknown): JsonPatchOp => ({ op: 'replace', path: '/A', value });
  it.each<[string, JsonPatchOp[], JsonPatchOp[] | undefined]>([
    ['leaves other ops alone', [touch], [touch, whole(declared.A)]],
    [
      'keeps what an op below it asks for',
      [touch, { op: 'add', path: '/A/Reset', value: 'default' }, { op: 'remove', path: '/A/Gone' }],
      [touch, whole({ ...declared.A, Reset: 'default' })],
    ],
    ['declines when the patch writes it', [touch, { op: 'add', path: '/A', value: { X: '1' } }], undefined],
    ['declines when the patch removes it', [touch, { op: 'remove', path: '/A' }], undefined],
    ['declines beside an op on a list position', [touch, { op: 'replace', path: '/A/L/0/K', value: 'z' }], undefined],
  ])('%s', (_what, patch, expected) => {
    expect(withDeclaredProperties(['A'], { patch, declared, live })).toEqual(expected);
  });

  it.each([
    ['drops an entry that lacks every member AWS named', { Key: 'r' }, true],
    ['keeps an entry that has gained one of them', { Key: 'r', V: '1' }, false],
  ])('a revert %s', (_what, held, sent) => {
    const refused = ['V', 'W'].map((member) => ({ path: ['A', '1'], member }));
    const own = { Key: 'k', V: '1', W: '1' };
    expect(
      withDeclaredProperties(['A'], {
        patch: [touch],
        declared: { A: [own] },
        live: { A: [own, held] },
        revert: true,
        refused,
      }) !== undefined
    ).toBe(sent);
  });

  it('declines when it would send the same model again', () => {
    expect(withDeclaredProperties(['A'], { patch: [touch], declared: live, live })).toBeUndefined();
  });

  it('declines unless every named property can be written', () => {
    const reference = { ...declared, B: '{{resolve:ssm-secure:/p}}' };
    expect(
      withDeclaredProperties(['B'], { patch: [touch], declared: reference, live: { ...live, B: 'x' } })
    ).toBeUndefined();
    const both = { ...declared, B: SECRET_MASK };
    const input = { patch: [touch], declared: both, live: { ...live, B: 'x' } };
    expect(withDeclaredProperties(['A', 'B'], input)).toBeUndefined();
    expect(withDeclaredProperties(['A', 'Absent'], input)).toBeUndefined();
  });
});
