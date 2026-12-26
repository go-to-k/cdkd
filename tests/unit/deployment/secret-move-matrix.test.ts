/**
 * A template that moves a secret value must leave AWS as a first deploy of the new template does,
 * then send nothing, and keep every value out of the state.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

const VALUES: Record<string, string> = vi.hoisted(() => ({}));
const KMS = vi.hoisted(() => ({ down: false }));

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async (command: { input: { SecretId: string } }) => ({
        SecretString: VALUES[command.input.SecretId],
        ARN: `arn:${command.input.SecretId}`,
        VersionId: '00000000-0000-4000-8000-000000000001',
      }),
    },
  }),
}));
vi.mock('@aws-sdk/client-kms', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  const { createHmac } = await import('node:crypto');
  class FakeKMSClient {
    async send(command: { input: { Message?: Uint8Array } }): Promise<unknown> {
      if (command.input.Message === undefined) {
        throw Object.assign(new Error('no key'), { name: 'NotFoundException' });
      }
      if (KMS.down) throw Object.assign(new Error('no'), { name: 'AccessDeniedException' });
      return {
        KeyId: 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555',
        Mac: new Uint8Array(createHmac('sha256', 'k').update(command.input.Message).digest()),
      };
    }
    destroy(): void {}
  }
  return { ...actual, KMSClient: FakeKMSClient };
});

import {
  clearText,
  LEVELS,
  MOVES,
  PLACES,
  SECRETS,
  valuesOf,
  type Place,
  type Stacks,
} from './_secret-move-matrix.js';
import { GRANDCHILD_PATH, secretSplitHarness, type Harness } from './_secret-split-harness.js';

Object.assign(VALUES, SECRETS);
const started = (): Harness => {
  const h = secretSplitHarness();
  h.repeats = true;
  return h;
};
const deploy = (h: Harness, { parent, child, grandchild }: Stacks): Promise<void> =>
  h.deploy(parent, { noRollback: true }, child, grandchild);
const wrong = (h: Harness, expected: Record<string, unknown>): string[] => {
  const now = valuesOf(h);
  return Object.keys(expected)
    .filter((id) => now[id] !== expected[id])
    .map((id) => `${id}: ${String(now[id])}, not ${String(expected[id])}`);
};

/** cdkd sends the text of a parameter's reference, and a record cannot tell it from its value. */
const UNTOLD = 'R to a parameter of it';
/** With it the parent cannot tell a rotation, so these take one more update, of the same value. */
const RESENT = ['whole', 'piece', 'prefixed', 'beside', 'Sub'].map(
  (read) => `update YAbesideTo${read}`
);

const cases = Object.keys(LEVELS).flatMap((level) =>
  [true, false].flatMap((usable) =>
    (Object.keys(PLACES) as Place[]).map((place) => [level, usable, place] as const)
  )
);
describe.each(cases)('%s, KMS usable: %s, %s', (level, usable, place) => {
  const build = LEVELS[level]!(GRANDCHILD_PATH, place);
  it.each(Object.entries(MOVES))('%s', async (name, [from, to]) => {
    KMS.down = !usable;
    const fresh = started();
    await deploy(fresh, build(to));
    const expected = valuesOf(fresh);
    const h = started();
    const seen: Record<string, unknown> = {};
    const note = (what: string, found: readonly string[]): void => {
      if (found.length > 0) seen[what] = [...found];
    };
    await deploy(h, build(from));
    const before = valuesOf(h);
    await deploy(h, build(from));
    note('unchanged', h.sent);
    await deploy(h, build(to));
    if (name !== UNTOLD) note('not sent', wrong(h, expected));
    note(
      'replaced for nothing',
      h.sent.filter((sent) => {
        const id = /^create (.*)$/.exec(sent)?.[1];
        return id !== undefined && before[id] === expected[id];
      })
    );
    for (const redeploy of ['1', '2', '3']) {
      await deploy(h, build(to));
      const again = name === UNTOLD && usable && redeploy === '1' ? RESENT : [];
      note(
        `redeploy ${redeploy}`,
        h.sent.filter((sent) => !again.includes(sent))
      );
    }
    note('clear', clearText(h));
    expect(seen).toEqual({});
  });
});
