/**
 * An input pointed at another secret, over every way a reader takes it: whole, a piece, joined with
 * a second secret, and through an attribute that repeats a producer's property. The deploy must
 * leave AWS as a first deploy of the same template would, `cdkd diff` must show each such change,
 * and every masked property must hold the hashes the next deploy compares.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

const VALUES: Record<string, string> = vi.hoisted(() => ({
  one: 'alphaalpha-alphaone',
  two: 'bravobravo-bravotwo',
  // The first piece is too short to be masked by its value.
  short: 'q-charliecharlie',
  uncut: 'deltadeltadelta',
  api: 'apikeyapikey-omegaomega',
}));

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
      return {
        KeyId: 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555',
        Mac: new Uint8Array(createHmac('sha256', 'k').update(command.input.Message).digest()),
      };
    }
    destroy(): void {}
  }
  return { ...actual, KMSClient: FakeKMSClient };
});

import { maskedLeafCoordinatesOf } from '../../../src/deployment/secret-redaction/noecho-leaves.js';
import { SOURCES } from './_secret-retargeted-sources.js';
import { CHILD, PARENT, secretSplitHarness, type Harness } from './_secret-split-harness.js';

const NAMES = ['one', 'two', 'short', 'uncut'];
const PAIRS = NAMES.flatMap((from) =>
  NAMES.filter((to) => to !== from).map((to) => [from, to] as const)
);

function started(): Harness {
  const h = secretSplitHarness();
  h.repeats = true;
  return h;
}
const liveOf = (h: Harness): Record<string, unknown> =>
  Object.fromEntries([...h.live].sort(([a], [b]) => a.localeCompare(b)));
const recordsOf = (h: Harness): Array<[string, any]> =>
  [PARENT, CHILD].flatMap((stack) => Object.entries(h.states.get(stack)?.resources ?? {}));

describe.each(Object.entries(SOURCES))('%s', (_name, { parent, child, shownUnchanged = [] }) => {
  it.each(PAIRS)('from %s to %s: shown, sent, then settled', async (from, to) => {
    const h = started();
    await h.deploy(parent(from), {}, child);
    const before = structuredClone(liveOf(h));
    if (child === undefined) {
      const { changes } = await h.diff(parent(from));
      const rows = [...changes].filter(([, c]) => c.changeType !== 'NO_CHANGE').map(([id]) => id);
      expect(rows.sort()).toEqual([...shownUnchanged].sort());
    }
    await h.deploy(parent(from), {}, child);
    expect(h.sent).toEqual([]);

    const fresh = started();
    await fresh.deploy(parent(to), {}, child);
    const expected = liveOf(fresh);
    const shown = await h.diff(parent(to), child);
    const differs = Object.keys(expected).filter(
      (id) => JSON.stringify(expected[id]) !== JSON.stringify(before[id])
    );
    // The value a parent passes stays unhashed, so the plan shows it at the parent's row only.
    const hidden =
      child === undefined
        ? differs.filter((id) => shown.changes.get(id)?.changeType === 'NO_CHANGE')
        : [...shown.changes].filter(([, c]) => c.changeType === 'NO_CHANGE').map(([id]) => id);
    expect.soft(hidden).toEqual([]);
    for (const value of Object.values(VALUES)) {
      expect(shown.printed).not.toContain(value);
      expect(JSON.stringify([...h.states])).not.toContain(value);
    }

    await h.deploy(parent(to), {}, child);
    const live = liveOf(h);
    expect
      .soft(Object.keys(expected).filter((id) => JSON.stringify(live[id]) !== JSON.stringify(expected[id])))
      .toEqual([]);
    await h.deploy(parent(to), {}, child);
    expect(h.sent).toEqual([]);
  });

  it.each(NAMES)('%s: every masked position is listed, and hashed with its inputs', async (name) => {
    const h = started();
    await h.deploy(parent(name), {}, child);
    const unlisted: string[] = [];
    const unhashed: string[] = [];
    for (const [id, record] of recordsOf(h)) {
      const listed = [...(record.derivedSecretLeaves ?? []), ...(record.noEchoLeaves ?? [])].map(
        (coordinate) => JSON.stringify(coordinate)
      );
      for (const coordinate of maskedLeafCoordinatesOf(record.properties)) {
        if (!listed.includes(JSON.stringify(coordinate))) unlisted.push(`${id}.${coordinate.join('.')}`);
        const key = String(coordinate[0]);
        const input = record.maskedPropertyInputFingerprints?.[key];
        if (input === undefined) unhashed.push(`${id}.${key}`);
      }
    }
    expect(unlisted).toEqual([]);
    expect([...new Set(unhashed)]).toEqual([]);
  });
});
