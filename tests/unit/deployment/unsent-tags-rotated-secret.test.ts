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

import { EARLIER, FIRST, HANDS, PW, SECOND, SHAPES, TagWorld } from './_rotated-tags-world.js';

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
        // Beside a secret, no earlier text comes back that nothing shows any more.
        expect(world.stored).toEqual({ color, team: 'core', token: `a ${PW}` });
        hasNoSecret(world);
      });

      it('an accepted tag the template does not have, removed by hand', async () => {
        const world = await start();
        const accepted = { ...world.stored, extra: 'accepted' };
        world.baseline[world.shape.key] = world.shape.hold(accepted);
        if (isRotated) secret.pw = SECOND;
        await run(world);
        expect(world.liveTags).not.toHaveProperty('extra');
        expect(world.stored).toEqual({ color, team: 'core', token: `a ${PW}` });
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
    world.isStale = true;
    expect(await world.deploy(world.template('blue'))).toBeUndefined();
    expect(world.stored).toEqual({ color: 'blue', team: 'core', token: `a ${PW}` });
    hasNoSecret(world);
  });
});
