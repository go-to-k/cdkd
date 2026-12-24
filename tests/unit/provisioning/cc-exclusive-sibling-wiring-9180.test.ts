import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mockCloudControlSend = vi.hoisted(() => vi.fn());
const mockCloudFormationSend = vi.hoisted(() => vi.fn());
const warn = vi.hoisted(() => vi.fn());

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
  const child = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), child: () => child };
  return { getLogger: () => child };
});

import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { replayFailedOperations, replayRollback } from '../../../src/deployment/rollback-executor.js';
import { sendWithoutExclusiveSiblings } from '../../../src/provisioning/cc-exclusive-sibling-retry.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  clearRemovableMembersCache,
  sendWithEmptyKeyRetry,
} from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import type { UpdateContext } from '../../../src/types/resource.js';

type Bag = Record<string, any>;

const TYPE = 'AWS::Glue::Schema';
const SCHEMA = {
  properties: {
    Arn: { type: 'string' },
    Name: { type: 'string' },
    DataFormat: { type: 'string' },
    Compatibility: { type: 'string' },
    SchemaDefinition: { type: 'string' },
    CheckpointVersion: { $ref: '#/definitions/SchemaVersion' },
  },
  definitions: {
    SchemaVersion: {
      type: 'object',
      properties: {
        IsLatest: { type: 'boolean' },
        VersionNumber: { type: 'integer' },
        FilledRequired: { type: 'string' },
        FilledReadOnly: { type: 'string' },
        FilledCreateOnly: { type: 'string' },
      },
      required: ['FilledRequired'],
    },
  },
  required: ['Name', 'DataFormat', 'Compatibility'],
  createOnlyProperties: ['/properties/Name', '/properties/DataFormat', '/properties/SchemaDefinition', '/properties/CheckpointVersion/FilledCreateOnly'],
  readOnlyProperties: ['/properties/Arn', '/properties/CheckpointVersion/FilledReadOnly'],
  writeOnlyProperties: ['/properties/SchemaDefinition'],
};
const BASE = { Name: 'orders', DataFormat: 'AVRO' };
const REFUSAL =
  'One of versionNumber or isLatestVersion has to be provided, both cannot be provided. (Service: Glue, Status Code: 400)';

const commandName = (c: unknown): string => (c as { constructor: { name: string } }).constructor.name;
const sentPatches = (): JsonPatchOp[][] =>
  mockCloudControlSend.mock.calls
    .map(([c]) => c as { input: { PatchDocument?: string } })
    .filter((c) => commandName(c) === 'UpdateResourceCommand')
    .map((c) => JSON.parse(c.input.PatchDocument!) as JsonPatchOp[]);

let live: Bag;
/** What AWS fills beside the member an accepted request holds. */
let fill: (checkpoint: Bag) => Bag;

beforeEach(() => {
  clearWriteOnlyPropertiesCache();
  clearReadOnlyPropertiesCache();
  clearCreateOnlyPropertiesCache();
  clearRemovableMembersCache();
  mockCloudFormationSend.mockResolvedValue({ Schema: JSON.stringify(SCHEMA) });
  live = { ...BASE, Arn: 'arn', Compatibility: 'NONE', CheckpointVersion: { IsLatest: true, VersionNumber: 1 } };
  fill = (checkpoint) => ({ IsLatest: true, VersionNumber: 1, ...checkpoint });
  const outcomes = new Map<string, string | undefined>();
  mockCloudControlSend.mockImplementation((cmd: unknown) => {
    const { input } = cmd as { input: Bag };
    switch (commandName(cmd)) {
      case 'UpdateResourceCommand': {
        const token = `tok${outcomes.size + 1}`;
        const model = structuredClone(live);
        for (const { op, path, value } of JSON.parse(input.PatchDocument) as JsonPatchOp[]) {
          const keys = path.slice(1).split('/');
          const holder = keys.slice(0, -1).reduce<Bag>((at, key) => at[key], model);
          if (op === 'remove') delete holder[keys.at(-1)!];
          else holder[keys.at(-1)!] = value;
        }
        const held = model['CheckpointVersion'] ?? {};
        const refused = Object.hasOwn(held, 'IsLatest') === Object.hasOwn(held, 'VersionNumber');
        outcomes.set(token, refused ? REFUSAL : undefined);
        if (!refused) live = { ...model, CheckpointVersion: fill(model['CheckpointVersion']) };
        return Promise.resolve({ ProgressEvent: { RequestToken: token } });
      }
      case 'GetResourceRequestStatusCommand': {
        const refused = outcomes.get(input.RequestToken);
        return Promise.resolve({
          ProgressEvent: refused
            ? { OperationStatus: 'FAILED', ErrorCode: 'InvalidRequest', StatusMessage: refused }
            : { OperationStatus: 'SUCCESS', Identifier: 'arn' },
        });
      }
      case 'GetResourceCommand':
        return Promise.resolve({
          ResourceDescription: { Identifier: 'arn', Properties: JSON.stringify(live) },
        });
      default:
        return Promise.resolve({});
    }
  });
});

const BY_NUMBER = { VersionNumber: 1 };
const BY_LATEST = { IsLatest: true };
const bag = (Compatibility: string, CheckpointVersion?: Bag): Bag => ({
  ...BASE,
  Compatibility,
  ...(CheckpointVersion && { CheckpointVersion }),
});
const update = (desired: Bag, previous: Bag, context?: UpdateContext) =>
  new CloudControlProvider().update('Gn', 'arn', TYPE, desired, previous, context);
const removals = (): string[] =>
  sentPatches().at(-1)!.filter(({ op }) => op === 'remove').map(({ path }) => path);

describe('every route to a Cloud Control update (go-to-k/cdkd#9180)', () => {
  const readBack = (compatibility: string): Bag => bag(compatibility, { IsLatest: true, VersionNumber: 1 });
  const ROUTES: [string, Bag, Bag, UpdateContext | undefined, string][] = [
    ['deploy, VersionNumber declared', bag('BACKWARD', BY_NUMBER), bag('NONE', BY_NUMBER), undefined, 'IsLatest'],
    ['deploy, IsLatest declared', bag('BACKWARD', BY_LATEST), bag('NONE', BY_LATEST), undefined, 'VersionNumber'],
    ['rollback, VersionNumber declared', bag('BACKWARD', BY_NUMBER), bag('FULL', BY_NUMBER), { replayingState: true }, 'IsLatest'],
    ['revert, VersionNumber declared', readBack('BACKWARD'), readBack('DISABLED'), { desiredFromAwsReadback: true, recordedTemplate: bag('BACKWARD', BY_NUMBER) }, 'IsLatest'],
    ['revert, IsLatest declared', readBack('BACKWARD'), readBack('DISABLED'), { desiredFromAwsReadback: true, recordedTemplate: bag('BACKWARD', BY_LATEST) }, 'VersionNumber'],
  ];
  it.each(ROUTES)('%s', async (_route, desired, previous, context, removed) => {
    await update(desired, previous, context);
    expect(sentPatches()).toHaveLength(2);
    expect(sentPatches()[0]!.map(({ path }) => path)).toEqual(['/Compatibility']);
    expect(removals()).toEqual([`/CheckpointVersion/${removed}`]);
    expect(live['Compatibility']).toBe('BACKWARD');
    expect(warn.mock.calls.some(([line]) => String(line).includes(`/CheckpointVersion/${removed}`))).toBe(true);
  });

  it('leaves in what the resource schema says no update can remove', async () => {
    const fixed = { FilledRequired: 'r', FilledReadOnly: 'o', FilledCreateOnly: 'c' };
    Object.assign(live['CheckpointVersion'], fixed);
    await update(bag('BACKWARD', BY_NUMBER), bag('NONE', BY_NUMBER));
    expect(removals()).toEqual(['/CheckpointVersion/IsLatest']);
    expect(live['CheckpointVersion']).toMatchObject(fixed);
  });

  it('a member declared as AWS::NoValue is undeclared', async () => {
    const resolved = async (compatibility: string): Promise<Bag> =>
      (await new IntrinsicFunctionResolver().resolve(
        bag(compatibility, { ...BY_NUMBER, IsLatest: { Ref: 'AWS::NoValue' } }),
        { template: { Resources: {} }, resources: {}, parameters: {} } as never
      )) as Bag;
    await update(await resolved('BACKWARD'), await resolved('NONE'));
    expect(sentPatches()).toHaveLength(2);
    expect(removals()).toEqual(['/CheckpointVersion/IsLatest']);
  });

  it.each(['cdkd rollback', 'cdkd rollback --revert-failed'])('%s, through the executor', async (command) => {
    live['Compatibility'] = 'BACKWARD';
    const record = (properties: Bag): any => ({
      physicalId: 'arn', resourceType: TYPE, provisionedBy: 'cc-api', properties, attributes: {}, dependencies: [],
    });
    const logger: any = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn(), child: () => logger };
    const provider = new CloudControlProvider();
    const context: any = {
      region: 'us-east-1', logger, captureObservedState: false,
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }) },
    };
    const failed = command.endsWith('--revert-failed');
    const op: any = {
      logicalId: 'Gn', changeType: 'UPDATE', resourceType: TYPE, physicalId: 'arn', provisionedBy: 'cc-api',
      previousState: record(bag('NONE', BY_NUMBER)),
      ...(failed && { attemptedProperties: bag('BACKWARD', BY_NUMBER) }),
    };
    const state = { Gn: record(bag(failed ? 'NONE' : 'BACKWARD', BY_NUMBER)) };
    const outcome = failed
      ? await replayFailedOperations([op], state, 'S', context)
      : await replayRollback([op], state, 'S', context);
    expect(outcome.failures).toBe(0);
    expect(sentPatches()).toHaveLength(2);
    expect(removals()).toEqual(['/CheckpointVersion/IsLatest']);
    expect(live['Compatibility']).toBe('NONE');
  });

  it('a revert that does not know the template, or whose template lacks the object, stays refused', async () => {
    for (const recordedTemplate of [undefined, bag('BACKWARD')]) {
      mockCloudControlSend.mockClear();
      await expect(
        update(readBack('BACKWARD'), readBack('DISABLED'), { desiredFromAwsReadback: true, recordedTemplate })
      ).rejects.toThrow('both cannot be provided');
      expect(sentPatches()).toHaveLength(1);
    }
  });

  it('a revert that makes AWS change the removed member fails, naming it', async () => {
    fill = (checkpoint) => ({ ...checkpoint, IsLatest: false });
    await expect(
      update(readBack('BACKWARD'), readBack('DISABLED'), {
        desiredFromAwsReadback: true,
        recordedTemplate: bag('BACKWARD', BY_NUMBER),
      })
    ).rejects.toThrow('/CheckpointVersion/IsLatest');
  });

  it('a member removed in the same update leaves nothing to re-send without', async () => {
    await update(bag('BACKWARD', BY_NUMBER), bag('NONE', { IsLatest: true, VersionNumber: 1 }));
    expect(sentPatches()).toHaveLength(1);
    expect(sentPatches()[0]).toContainEqual({ op: 'add', path: '/CheckpointVersion', value: BY_NUMBER });
  });

  it('a revert that cannot read the result back fails, naming the member', async () => {
    const answer = mockCloudControlSend.getMockImplementation()!;
    mockCloudControlSend.mockImplementation((cmd: unknown) =>
      commandName(cmd) === 'GetResourceCommand' && sentPatches().length === 2
        ? Promise.reject(new Error('read refused'))
        : answer(cmd)
    );
    await expect(
      update(readBack('BACKWARD'), readBack('DISABLED'), {
        desiredFromAwsReadback: true,
        recordedTemplate: bag('BACKWARD', BY_NUMBER),
      })
    ).rejects.toThrow(/without \/CheckpointVersion\/IsLatest.*could not read whether AWS changed/);
    expect(live['Compatibility']).toBe('BACKWARD');
  });
});

describe('the re-send itself (go-to-k/cdkd#9180)', () => {
  const PATCH: JsonPatchOp[] = [{ op: 'replace', path: '/Mode', value: 'new' }];
  const refusal = (text: string): Error =>
    Object.assign(new Error(`UPDATE failed for R: ${text}`), {
      name: 'CloudControlOperationFailedError',
      ccOperation: 'UPDATE',
      ccErrorCode: 'InvalidRequest',
    });
  /** `answers` per request, then accepted; an accepted request makes AWS hold `after`. */
  async function send(before: Bag, after: Bag, answers: string[], flags: Bag): Promise<{ sends: JsonPatchOp[][]; error: unknown }> {
    const sends: JsonPatchOp[][] = [];
    let now = before;
    const error = await sendWithEmptyKeyRetry({
      patch: PATCH,
      desired: before,
      resourceType: 'AWS::Example::Thing',
      removable: () => Promise.resolve(() => true),
      namedRemovable: () => Promise.resolve(() => true),
      replaceable: () => Promise.resolve(undefined),
      readLiveModel: () => Promise.resolve(structuredClone(now)),
      onRetry: () => undefined,
      send: (ops) => {
        sends.push([...ops]);
        const refused = answers[sends.length - 1];
        if (refused !== undefined) return Promise.reject(refusal(refused));
        now = after;
        return Promise.resolve('ok');
      },
      ...flags,
    }).then(() => undefined, (e: unknown) => e);
    return { sends, error };
  }

  const rules = (...items: Bag[]): Bag => ({ Mode: 'new', RuleList: items });
  const a = { RuleName: 'a', FilledIds: ['x', 'y'] };
  const b = { RuleName: 'b', FilledIds: ['z'] };
  const LISTS: [string, Bag, boolean][] = [
    ['in the same order', rules(a, b), true],
    ['with its elements in another order', rules(b, a), true],
    ['with a filled list in another order', rules({ ...a, FilledIds: ['y', 'x'] }, b), true],
    ['with another filled value', rules(b, { ...a, FilledIds: ['x', 'w'] }), false],
    ['without a filled value', rules({ RuleName: 'a' }, b), false],
  ];
  it.each(LISTS)('a revert whose list AWS returns %s', async (_name, after, unchanged) => {
    const { sends, error } = await send({ ...rules(a, b), Mode: 'old' }, after, ['ruleName is not valid here'], {
      desiredIsReadBack: true,
      recordedTemplate: rules({ RuleName: 'a' }, { RuleName: 'b' }),
    });
    expect(sends[1]!.slice(1).map(({ path }) => path)).toEqual(['/RuleList/0/FilledIds', '/RuleList/1/FilledIds']);
    if (unchanged) expect(error).toBeUndefined();
    else expect(String(error)).toContain('AWS changed the value there');
  });

  const held = {
    Mode: 'old',
    FirstConfig: { DeclaredName: 'a', FilledName: 'b' },
    SecondConfig: { DeclaredArn: 'c', FilledArn: 'd' },
  };
  const template = { Mode: 'new', FirstConfig: { DeclaredName: 'a' }, SecondConfig: { DeclaredArn: 'c' } };

  it('a protection flip takes no part', async () => {
    const { sends } = await send(held, held, ['declaredName is not valid here'], { desired: template });
    expect(sends).toHaveLength(1);
  });

  it('takes no part after a refused re-send without a member AWS named', async () => {
    const { sends, error } = await send(held, held, ['filledName is not valid here', 'declaredArn is not valid here'], {
      desired: template,
      retryNamedUndeclaredMembers: true,
    });
    expect(sends.map((ops) => ops.slice(1).map(({ path }) => path))).toEqual([[], ['/FirstConfig/FilledName']]);
    expect(String(error)).toContain('declaredArn');
  });

  const DECLARED = { desired: template, retryNamedUndeclaredMembers: true };

  it('takes no part when an earlier re-send ended in a throttle', async () => {
    // The empty list is removed up front, so the first fallback sends the request with it.
    const withEmpty = { ...held, FirstConfig: { ...held.FirstConfig, FilledList: [] } };
    const { sends, error } = await send(withEmpty, withEmpty, ['declaredName is not valid here', 'Rate exceeded'], DECLARED);
    expect(sends.map((ops) => ops.slice(1).map(({ path }) => path))).toEqual([['/FirstConfig/FilledList'], []]);
    expect(String(error)).toContain('Rate exceeded');
  });

  it('keeps an undeclared empty member', async () => {
    const withEmpty = { ...held, FirstConfig: { ...held.FirstConfig, FilledMap: {} } };
    const { sends, error } = await send(withEmpty, withEmpty, ['declaredName is not valid here'], DECLARED);
    expect(error).toBeUndefined();
    expect(sends[1]!.slice(1).map(({ path }) => path)).toEqual(['/FirstConfig/FilledName']);
  });

  it('a revert never empties an object the template declares', async () => {
    const before = { Mode: 'old', FirstConfig: { FilledName: 'b' } };
    const { sends, error } = await send(before, before, ['filledName is not valid here'], {
      desiredIsReadBack: true,
      recordedTemplate: { Mode: 'new', FirstConfig: {} },
    });
    expect(sends).toHaveLength(1);
    expect(String(error)).toContain('filledName');
  });

  /** The step alone, with what it announced and sent. */
  function alone(first: Error, readLiveModel: () => Promise<Bag>) {
    const seen = { announced: [] as string[], sends: 0 };
    const done = sendWithoutExclusiveSiblings(first, first, PATCH, {
      ...DECLARED,
      namedRemovable: () => Promise.resolve(() => true),
      readLiveModel,
      onExclusiveSiblingsRemoved: (paths) => seen.announced.push(...paths),
      send: () => Promise.resolve(++seen.sends),
    }).then(() => undefined, (e: unknown) => e);
    return { seen, done };
  }

  it("reads the member from AWS's own words, not from a note cdkd added", async () => {
    const own = alone(refusal('declaredName is not valid here'), () => Promise.resolve(held));
    await own.done;
    expect(own.seen).toEqual({ announced: ['/FirstConfig/FilledName'], sends: 1 });
    const noted = alone(refusal('not valid here\ncdkd: a re-send with declaredName was refused'), () => Promise.resolve(held));
    await noted.done;
    expect(noted.seen).toEqual({ announced: [], sends: 0 });
  });

  it('sends and announces nothing past the resource deadline', async () => {
    const first = refusal('declaredName is not valid here');
    let release!: (model: Bag) => void;
    let step!: ReturnType<typeof alone>;
    await expect(
      withResourceDeadline(
        () => {
          step = alone(first, () => new Promise((resolve) => (release = resolve)));
          return step.done;
        },
        { warnAfterMs: 5, timeoutMs: 10, onTimeout: () => new Error('timed out') }
      )
    ).rejects.toThrow('timed out');
    release(held);
    expect(await step.done).toBe(first);
    expect(step.seen).toEqual({ announced: [], sends: 0 });
  });
});
