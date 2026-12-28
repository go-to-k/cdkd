/**
 * go-to-k/cdkd#9634 with go-to-k/cdkd#9626: one tag holds a secret that was rotated, another was
 * edited by hand, and the write changes a third. The baseline keeps the earlier value of the edited
 * one, so that drift reports it, and holds no secret, whatever the earlier baseline masks.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const secret = vi.hoisted(() => ({ pw: '' }));
const log = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const write = (...args: unknown[]): void => void log.lines.push(args.map(String).join(' '));
  const fns = {
    ...{ setLevel: () => undefined, debug: write, info: write, warn: write, error: write },
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  SecretsManagerClient: class {
    config = { region: async () => 'us-east-1' };
    async send(): Promise<unknown> {
      return { SecretString: JSON.stringify(secret), VersionId: secret.pw };
    }
    destroy(): void {}
  },
}));

import { planTagDiff } from '../../../src/provisioning/tag-list.js';
import { planningTagsOf, tagHolderAt } from '../../../src/provisioning/tag-sends.js';
import { type Bag, UnsentSecretWorld } from './_unsent-secret-harness-9626.js';

type Tags = Record<string, unknown>;
const PW = '{{resolve:secretsmanager:s:SecretString:pw}}';
const [FIRST, SECOND] = ['first-password-1', 'second-password-2'];

const toList = (tags: Tags): Bag[] =>
  Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));
const fromList = (value: unknown): Tags =>
  Object.fromEntries(((value ?? []) as Bag[]).map((tag) => [tag['Key'], tag['Value']]));

interface Shape {
  type: string;
  key: string;
  /** The property that holds `tags`. */
  hold: (tags: Tags) => unknown;
  /** The tags in it, or whatever stands in their place. */
  tags: (held: unknown) => unknown;
  holder?: string;
}
const replica = (value: unknown): Bag => (value as Bag[])[0]!;
const SHAPES: Readonly<Record<string, Shape>> = {
  'a list': { type: 'AWS::SQS::Queue', key: 'Tags', hold: toList, tags: (held) => held },
  'a map': { type: 'AWS::SSM::Parameter', key: 'Tags', hold: (tags) => tags, tags: (held) => held },
  'the list of a replica': {
    type: 'AWS::DynamoDB::GlobalTable',
    key: 'Replicas',
    hold: (tags) => [{ Region: 'us-east-1', Tags: toList(tags) }],
    tags: (held) => (Array.isArray(held) ? replica(held)['Tags'] : held),
    holder: tagHolderAt(['Replicas', 'us-east-1']),
  },
};
const mapOf = (value: unknown): Tags =>
  Array.isArray(value) ? fromList(value) : ((value ?? {}) as Tags);

const HANDS: Readonly<Record<string, (live: Tags) => void>> = {
  edited: (live) => void (live['team'] = 'hand'),
  removed: (live) => void delete live['team'],
  'left alone': () => undefined,
};

class TagWorld extends UnsentSecretWorld {
  constructor(readonly shape: Shape) {
    super(shape.type);
    const whole = this.provider.update;
    /** Sends the difference of the tags, like most services take it, and says so. */
    this.provider.update = async (id, physicalId, type, props, previous, context) => {
      if (type !== this.type) return whole(id, physicalId, type, props, previous, context);
      const { key, tags, holder } = shape;
      const [next, was] = [props, previous].map((bag) => toList(mapOf(tags(bag[key]))));
      const plan = () => planTagDiff(was, next);
      const { set, remove } = holder === undefined ? plan() : planningTagsOf([holder], plan);
      this.edit((live) => {
        for (const name of remove) delete live[name];
        for (const [name, value] of set) live[name] = value;
      });
      return { physicalId, wasReplaced: false };
    };
  }

  edit(change: (tags: Tags) => void): void {
    const tags = mapOf(this.shape.tags(this.live[this.shape.key]));
    change(tags);
    this.live[this.shape.key] = this.shape.hold(tags);
  }

  get liveTags(): Tags {
    return mapOf(this.shape.tags(this.live[this.shape.key]));
  }

  get baseline(): Bag {
    return this.state.resources['R']!.observedProperties!;
  }

  get stored(): Tags {
    return mapOf(this.shape.tags(this.baseline[this.shape.key]));
  }

  template(color: string): unknown {
    const { type, key, hold } = this.shape;
    const tags = { color, team: 'core', token: `a ${PW}` };
    return {
      Resources: {
        R: { Type: type, Properties: { [key]: hold(tags) } },
        Later: {
          Type: 'AWS::SNS::Topic',
          Properties: { DisplayName: color },
          DependsOn: 'R',
        },
      },
    };
  }
}

/** What an earlier deploy that was not certain can have stored, and what it accepted. */
const EARLIER: Readonly<Record<string, (world: TagWorld) => void>> = {
  'as the first deploy stored it': () => undefined,
  'with a mask for all of it': (world) => void (world.baseline[world.shape.key] = '***'),
  'with a mask for the tags': (world) => {
    const { key, holder } = world.shape;
    if (holder === undefined) world.baseline[key] = '***';
    else replica(world.baseline[key])['Tags'] = '***';
  },
  'with a mask for that tag': (world) => {
    world.baseline[world.shape.key] = world.shape.hold({ ...world.stored, team: '***' });
  },
  'with a mask for its place': (world) => {
    const held = world.shape.tags(world.baseline[world.shape.key]);
    if (Array.isArray(held)) held[1] = '***';
    else world.baseline[world.shape.key] = '***';
  },
};

const ROUTES: Readonly<Record<string, { color: string; run: (world: TagWorld) => Promise<void> }>> = {
  'a deploy': {
    color: 'blue',
    run: async (world) => expect(await world.deploy(world.template('blue'))).toBeUndefined(),
  },
  'a deploy after one that did not finish': {
    color: 'green',
    run: async (world) => {
      world.failsLater = true;
      expect(await world.deploy(world.template('blue'), { noRollback: true })).toBeInstanceOf(Error);
      expect(world.state.resources['R']!.observedProperties).toBeUndefined();
      Object.assign(world, { failsLater: false, readsJournal: true });
      expect(await world.deploy(world.template('green'))).toBeUndefined();
    },
  },
  'a rollback': {
    color: 'red',
    run: async (world) => {
      world.failsLater = true;
      expect(await world.deploy(world.template('blue'))).toBeInstanceOf(Error);
    },
  },
};

beforeEach(() => {
  secret.pw = FIRST;
  log.lines.length = 0;
});

describe.each(Object.keys(SHAPES))('%s', (name) => {
  const start = async (): Promise<TagWorld> => {
    const world = new TagWorld(SHAPES[name]!);
    expect(await world.deploy(world.template('red'))).toBeUndefined();
    expect(world.stored).toEqual({ color: 'red', team: 'core', token: `a ${PW}` });
    return world;
  };
  const hasNoSecret = (world: TagWorld): void => {
    const texts = JSON.stringify([world.saved, world.journaled, log.lines]);
    for (const text of [FIRST, SECOND]) expect(texts).not.toContain(text);
  };

  describe.each(Object.keys(ROUTES))('%s', (route) => {
    const { color, run } = ROUTES[route]!;
    describe.each([true, false])('rotated: %s', (isRotated) => {
      for (const [earlier, mask] of Object.entries(EARLIER)) {
        it.each(Object.keys(HANDS))(`the earlier baseline ${earlier}, another tag %s`, async (hand) => {
          const world = await start();
          mask(world);
          const recorded = structuredClone(world.baseline);
          world.edit(HANDS[hand]!);
          const { team } = world.liveTags;
          if (isRotated) secret.pw = SECOND;
          await run(world);
          expect(world.liveTags['team']).toBe(team);
          expect(world.liveTags['token']).toBe(`a ${secret.pw}`);
          // A rollback does not refresh a record with a mask: drift says that it was not compared.
          if (route === 'a rollback' && JSON.stringify(recorded).includes('***')) {
            expect(world.baseline).toEqual(recorded);
          } else {
            expect(world.stored).toEqual({ color, team: 'core', token: `a ${PW}` });
          }
          hasNoSecret(world);
        });
      }

      it('an accepted value of another tag, edited again', async () => {
        const world = await start();
        world.baseline[world.shape.key] = world.shape.hold({ ...world.stored, team: 'accepted' });
        world.edit(HANDS['edited']!);
        if (isRotated) secret.pw = SECOND;
        await run(world);
        expect(world.stored).toEqual({ color, team: 'accepted', token: `a ${PW}` });
        hasNoSecret(world);
      });

      it('a tag added by hand', async () => {
        const world = await start();
        world.edit((live) => void (live['extra'] = 'hand'));
        if (isRotated) secret.pw = SECOND;
        await run(world);
        expect(world.liveTags['extra']).toBe('hand');
        expect(world.stored).toEqual({ color, team: 'core', token: `a ${PW}` });
        hasNoSecret(world);
      });
    });
  });

  it('a secret the service does not show yet stays out of the baseline', async () => {
    const world = await start();
    world.edit(HANDS['edited']!);
    secret.pw = SECOND;
    const { shape } = world;
    world.render = (live) => ({
      ...live,
      [shape.key]: shape.hold({ ...mapOf(shape.tags(live[shape.key])), token: `a ${FIRST}` }),
    });
    expect(await world.deploy(world.template('blue'))).toBeUndefined();
    expect(world.stored).toEqual({ color: 'blue', team: 'core', token: `a ${PW}` });
    hasNoSecret(world);
  });
});
