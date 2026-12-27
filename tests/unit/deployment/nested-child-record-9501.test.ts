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
import { CHILD_RECORD_CHANGED_KEY } from '../../../src/state/nested-child-record.js';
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
  Object.hasOwn(recordOf(w, stack, id)['properties'] as Bag, CHILD_RECORD_CHANGED_KEY);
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
    expect((await w.diff(template)).changed).toContain(`${stack}/U`);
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
    expect(marked(w, 'R', 'C')).toBe(false);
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
  it("after the child's own rollback, the next deploy sends it", async () => {
    const w = new World();
    const template = (u: string): Bag => ({
      Resources: { C: w.nested({ Resources: { U: topic(u) } }) },
    });
    expect(await w.deploy(template('u'))).toBeUndefined();
    w.acceptedThenFailing.add('U');
    expect(await w.deploy(template('u2'), run('run-1'))).toBeInstanceOf(Error);
    recordOf(w, 'R~C', 'U')['unsettledProperties'] = ['DisplayName'];
    expect((await w.diff(template('u'))).changed).toContain('R/C');
    expect(await w.deploy(template('u'), run('run-2'))).toBeUndefined();
    expect(sentIds(w)).toEqual(['update U']);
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
