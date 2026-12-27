/**
 * A command other than a deploy can change a nested stack's own record. The row in the parent stays
 * the same, so a mark on it makes the next deploy run the child, once.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', async () =>
  (await import('./_held-reference-doubles.js')).loggerModule()
);
vi.mock('../../../src/utils/aws-clients.js', async () =>
  (await import('./_held-reference-doubles.js')).awsClientsModule()
);
vi.mock('@aws-sdk/client-cloudformation', async (actual) =>
  (await import('./_held-reference-doubles.js')).cloudFormationModule(await actual<object>())
);
vi.mock('@aws-sdk/client-ssm', async (actual) =>
  (await import('./_held-reference-doubles.js')).ssmModule(await actual<object>())
);
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { markNestedRowsForNextDeploy } from '../../../src/cli/commands/nested-child-record-mark.js';
import { classifyRollbackOp } from '../../../src/deployment/rollback-executor/plan/classify.js';
import {
  CHILD_RECORD_CHANGED_KEY as KEY,
  keepingCommandMark,
  withChildRecordChanged,
  withoutChildRecordMark,
} from '../../../src/state/nested-child-record.js';
import type { ResourceState } from '../../../src/types/state.js';
import { resetDoubles } from './_held-reference-doubles.js';
import type { Bag } from './_held-reference-harness.js';
import { World } from './_held-reference-world.js';

beforeEach(() => resetDoubles());

const topic = (DisplayName: unknown, extra: Bag = {}): Bag => ({
  Type: 'AWS::SNS::Topic',
  Properties: { DisplayName },
  ...extra,
});
const sentIds = (w: World): string[] => w.sent.map(({ op, id }) => `${op} ${id}`);
const recordOf = (w: World, stack: string, id: string): Bag =>
  w.states.get(stack)!.resources[id] as never as Bag;
const marked = (w: World, stack: string, id: string): boolean =>
  Object.hasOwn(recordOf(w, stack, id)['properties'] as Bag, KEY);
const run = (runId: string): Bag => ({
  eventRecorder: { runId, record: () => undefined, flush: async () => undefined },
});
const locks = (held?: string) => {
  const taken: string[] = [];
  const released: string[] = [];
  return {
    taken,
    released,
    manager: {
      acquireLock: async (name: string) => name !== held && taken.push(name) > 0,
      releaseLock: async (name: string) => void released.push(name),
    },
  };
};
const mark = (w: World, stack: string, lock = locks()) =>
  markNestedRowsForNextDeploy(stack, 'us-east-1', {
    stateBackend: w.backend as never,
    lockManager: lock.manager as never,
    owner: 'me',
    operation: 'test',
  });

const leaf: Bag = { Resources: { U: topic('u'), V: topic('v') } };
const SHAPES: Record<string, { stack: string; build: (w: World) => Bag }> = {
  child: { stack: 'R~C', build: (w) => ({ Resources: { C: w.nested(leaf) } }) },
  grandchild: {
    stack: 'R~C~D',
    build: (w) => ({ Resources: { C: w.nested({ Resources: { D: w.nested(leaf) } }) } }),
  },
};
const CHANGES: Record<string, { change: (w: World, stack: string) => void; sent: string }> = {
  'a resource dropped from the record': {
    change: (w, stack) => void delete w.states.get(stack)!.resources['U'],
    sent: 'create U',
  },
  'a key marked to be sent again': {
    change: (w, stack) => {
      recordOf(w, stack, 'U')['unsettledProperties'] = ['DisplayName'];
      w.live.set('U', { DisplayName: 'half' });
    },
    sent: 'update U',
  },
};

describe.each(Object.keys(SHAPES))('the record of a %s', (shape) => {
  it.each(Object.keys(CHANGES))('%s: the next deploy sends it, once', async (kind) => {
    const { stack, build } = SHAPES[shape]!;
    const { change, sent } = CHANGES[kind]!;
    const w = new World();
    const template = build(w);
    expect(await w.deploy(template)).toBeUndefined();
    change(w, stack);
    expect(await mark(w, stack)).toEqual({});
    const shown = await w.diff(template);
    expect(shown.changed).toContain(`${stack}/U`);
    expect(JSON.stringify(shown)).not.toContain(KEY);
    expect(await w.deploy(template)).toBeUndefined();
    expect(sentIds(w)).toEqual([sent]);
    expect(w.live.get('U')).toEqual({ DisplayName: 'u' });
    expect(marked(w, 'R', 'C')).toBe(false);
    expect((await w.diff(template)).changed).toEqual([]);
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.sent).toEqual([]);
  });
});

it('a deploy that fails below the row keeps the mark for the next one', async () => {
  const w = new World();
  const template = SHAPES['child']!.build(w);
  expect(await w.deploy(template)).toBeUndefined();
  CHANGES['a key marked to be sent again']!.change(w, 'R~C');
  await mark(w, 'R~C');
  w.failing.add('U');
  expect(await w.deploy(template)).toBeInstanceOf(Error);
  expect(marked(w, 'R', 'C')).toBe(true);
  expect(await w.deploy(template)).toBeUndefined();
  expect(w.live.get('U')).toEqual({ DisplayName: 'u' });
  expect(marked(w, 'R', 'C')).toBe(false);
});

describe('marking the rows', () => {
  const deployed = async (): Promise<World> => {
    const w = new World();
    expect(await w.deploy(SHAPES['grandchild']!.build(w))).toBeUndefined();
    return w;
  };
  it('marks every ancestor under its own lock, and writes a marked one no more', async () => {
    const w = await deployed();
    const lock = locks();
    expect(await mark(w, 'R~C~D', lock)).toEqual({});
    expect(marked(w, 'R~C', 'D') && marked(w, 'R', 'C')).toBe(true);
    expect(lock.taken).toEqual(['R~C', 'R']);
    expect(lock.released).toEqual(['R~C', 'R']);
    const save = vi.spyOn(w.backend, 'saveState');
    await mark(w, 'R~C~D');
    expect(save).not.toHaveBeenCalled();
  });
  it('names the ancestor another run holds, and leaves its record alone', async () => {
    const w = await deployed();
    const lock = locks('R');
    expect(await mark(w, 'R~C~D', lock)).toEqual({ lockedBy: 'R' });
    expect(marked(w, 'R', 'C') || marked(w, 'R~C', 'D')).toBe(false);
    expect(lock.released).toEqual(['R~C']);
  });
  it('writes nothing for a root stack, a parent with no record, or a row that is no nested stack', async () => {
    const w = await deployed();
    const save = vi.spyOn(w.backend, 'saveState');
    expect(await mark(w, 'R')).toEqual({});
    expect(await mark(w, 'Gone~C')).toEqual({});
    expect(await mark(w, 'R~Missing')).toEqual({});
    expect(await mark(w, 'R~C~D~U')).toEqual({});
    expect(save).not.toHaveBeenCalled();
  });
});

describe('a rollback that leaves a key to be sent again below the row', () => {
  it.each(['R~C', 'R~C~D'])('after the own rollback of %s, the next deploy sends it', async (stack) => {
    const w = new World();
    const template = (u: string): Bag => {
      const holder = { Resources: { U: topic(u) } };
      const child = stack === 'R~C' ? holder : { Resources: { D: w.nested(holder) } };
      return { Resources: { C: w.nested(child) } };
    };
    expect(await w.deploy(template('u'))).toBeUndefined();
    const save = w.backend.saveState;
    const spy = vi.spyOn(w.backend, 'saveState').mockImplementation(async (name, region, state) => {
      const etag = await save(name, region, state);
      if (name === stack) recordOf(w, stack, 'U')['unsettledProperties'] = ['DisplayName'];
      return etag;
    });
    w.acceptedThenFailing.add('U');
    expect(await w.deploy(template('u2'), run('run-1'))).toBeInstanceOf(Error);
    spy.mockImplementation(save);
    expect(recordOf(w, 'R', 'C')['properties']).toMatchObject({ [KEY]: 'unsettled' });
    // `cdkd rollback` of the parent drops the journal that names the failure.
    w.journals.clear();
    expect(await w.deploy(template('u'), run('run-2'))).toBeUndefined();
    expect(sentIds(w)).toEqual(['update U']);
    expect(marked(w, 'R', 'C')).toBe(false);
  });
  it('a child record that cannot be read after the failure runs the child once more', async () => {
    const w = new World();
    const template = SHAPES['child']!.build(w);
    expect(await w.deploy(template)).toBeUndefined();
    const get = w.states.get.bind(w.states);
    const broken = vi.spyOn(w.states, 'get').mockImplementation((name) => {
      if (name === 'R~C' && failed) throw new Error('unreadable');
      return get(name);
    });
    w.failing.add('U');
    let failed = false;
    const add = w.failing.delete.bind(w.failing);
    vi.spyOn(w.failing, 'delete').mockImplementation((id) => (failed = true) && add(id));
    const moved = { Resources: { C: w.nested({ Resources: { U: topic('u2'), V: topic('v') } }) } };
    expect(await w.deploy(moved, run('run-1'))).toBeInstanceOf(Error);
    broken.mockRestore();
    expect(marked(w, 'R', 'C')).toBe(true);
    expect(await w.deploy(template)).toBeUndefined();
    expect(marked(w, 'R', 'C')).toBe(false);
  });
  it('a run that leaves the key to be sent once more marks the row once more', async () => {
    const w = new World();
    const template = SHAPES['grandchild']!.build(w);
    expect(await w.deploy(template)).toBeUndefined();
    CHANGES['a key marked to be sent again']!.change(w, 'R~C~D');
    await mark(w, 'R~C~D');
    const save = w.backend.saveState;
    const spy = vi.spyOn(w.backend, 'saveState').mockImplementation(async (name, region, state) => {
      const etag = await save(name, region, state);
      if (name === 'R~C~D') recordOf(w, name, 'U')['unsettledProperties'] = ['DisplayName'];
      return etag;
    });
    expect(await w.deploy(template)).toBeUndefined();
    spy.mockImplementation(save);
    expect(marked(w, 'R', 'C') && marked(w, 'R~C', 'D')).toBe(true);
    expect(await w.deploy(template)).toBeUndefined();
    expect(sentIds(w)).toEqual(['update U']);
    expect(marked(w, 'R', 'C') || marked(w, 'R~C', 'D')).toBe(false);
  });
  it.each([
    ['R~C', true],
    ['R~C', false],
    ['R~C~D', true],
  ] as const)("after the parent's rollback, the rows above %s are marked: %s", async (stack, left) => {
    const w = new World();
    const template = (u: string, z: string): Bag => {
      const holder = { Resources: { U: topic(u) } };
      const child = stack === 'R~C' ? holder : { Resources: { D: w.nested(holder) } };
      return { Resources: { C: w.nested(child), Z: topic(z, { DependsOn: 'C' }) } };
    };
    expect(await w.deploy(template('u', 'z'))).toBeUndefined();
    const save = w.backend.saveState;
    let updated = false;
    vi.spyOn(w.backend, 'saveState').mockImplementation(async (name, region, state) => {
      const etag = await save(name, region, state);
      const shown = name === stack ? recordOf(w, stack, 'U')['properties'] : undefined;
      const value = (shown as Bag | undefined)?.['DisplayName'];
      updated ||= value === 'u2';
      if (left && updated && value === 'u') {
        recordOf(w, stack, 'U')['unsettledProperties'] = ['DisplayName'];
      }
      return etag;
    });
    w.failing.add('Z');
    expect(await w.deploy(template('u2', 'z2'), run('run-1'))).toBeInstanceOf(Error);
    expect(recordOf(w, stack, 'U')['properties']).toEqual({ DisplayName: 'u' });
    expect(marked(w, 'R', 'C')).toBe(left);
    if (stack === 'R~C~D') expect(marked(w, 'R~C', 'D')).toBe(true);
    expect(await w.deploy(template('u', 'z'), run('run-2'))).toBeUndefined();
    expect(sentIds(w)).toEqual(left ? ['update U'] : []);
  });
});

describe('the two marks', () => {
  const row = (mark?: unknown, resourceType = 'AWS::CloudFormation::Stack'): ResourceState =>
    ({ resourceType, properties: { p: 1, ...(mark !== undefined && { [KEY]: mark }) } }) as never;
  it("a command's one replaces the other, and is never replaced by it", () => {
    expect(withChildRecordChanged(row('unsettled')).properties![KEY]).toBe(true);
    expect(withChildRecordChanged(row(true), 'unsettled').properties![KEY]).toBe(true);
  });
  it("only a command's one is kept over a revert", () => {
    expect(keepingCommandMark(row(true), row()).properties).toEqual({ p: 1, [KEY]: true });
    expect(keepingCommandMark(row('unsettled'), row()).properties).toEqual({ p: 1 });
  });
  it('a property of that name on another type is its own', () => {
    const own = row(true, 'Custom::Example');
    expect(withoutChildRecordMark(own.resourceType, own.properties)).toBe(own.properties);
    const before = row(undefined, 'Custom::Example');
    expect(keepingCommandMark(own, before)).toBe(before);
    expect(withoutChildRecordMark(row().resourceType, row(true).properties)).toEqual({ p: 1 });
  });
});

describe("a rollback of the parent keeps a command's mark", () => {
  const template = (w: World, u: string, z: string): Bag => ({
    Resources: {
      C: w.nested({ Resources: { U: topic(u), V: topic('v') } }),
      Z: topic(z, { DependsOn: 'C' }),
    },
  });
  it.each(['u', 'u2'])('the failed deploy created the dropped resource (U: %s)', async (u) => {
    const w = new World();
    expect(await w.deploy(template(w, 'u', 'z'))).toBeUndefined();
    delete w.states.get('R~C')!.resources['V'];
    await mark(w, 'R~C');
    w.failing.add('Z');
    expect(await w.deploy(template(w, u, 'z2'), run('run-1'))).toBeInstanceOf(Error);
    expect(w.states.get('R~C')!.resources['V']).toBeUndefined();
    expect(recordOf(w, 'R', 'C')['properties']).toMatchObject({ [KEY]: true });
    expect(await w.deploy(template(w, 'u', 'z'), run('run-2'))).toBeUndefined();
    expect(sentIds(w)).toEqual(['create V']);
    expect(marked(w, 'R', 'C')).toBe(false);
  });
  const row = (properties: Bag): Bag => ({
    physicalId: 'c',
    resourceType: 'AWS::CloudFormation::Stack',
    properties,
    attributes: {},
    dependencies: [],
  });
  it.each([
    ['only the child moved, and it was marked again', { p: 1 }, 'revert'],
    ['the row moved too', { p: 2 }, 'revert'],
  ])('%s: the child is reverted', (_name, now, verdict) => {
    const op = {
      logicalId: 'C',
      changeType: 'UPDATE',
      resourceType: 'AWS::CloudFormation::Stack',
      physicalId: 'c',
      wasReplaced: false,
      previousState: row({ p: 1, [KEY]: true }),
      properties: now,
    };
    const resources = { C: row({ ...now, [KEY]: true }) };
    expect(classifyRollbackOp(op as never, resources as never, new Set())).toBe(verdict);
  });
  it('a row already put back is not reverted again for its mark', () => {
    const op = {
      logicalId: 'C',
      changeType: 'UPDATE',
      resourceType: 'AWS::CloudFormation::Stack',
      physicalId: 'c',
      wasReplaced: false,
      previousState: row({ p: 1 }),
      properties: { p: 2 },
    };
    const resources = { C: row({ p: 1, [KEY]: true }) };
    expect(classifyRollbackOp(op as never, resources as never, new Set())).toBe('skip-already-done');
  });
});
