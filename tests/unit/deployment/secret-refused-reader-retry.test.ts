/**
 * An input pointed at another secret while AWS refuses the update of one reader: the retry must
 * leave AWS as the same change without the refusal does, and the deploy after it sends nothing.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

const VALUES: Record<string, string> = vi.hoisted(() => ({
  one: 'alphaalpha-alphaone',
  two: 'bravobravo-bravotwo',
  api: 'apikeyapikey-omegaomega',
}));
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
  PASSED,
  passing,
  readersOf,
  SOURCES,
  token,
  type Source,
} from './_secret-retargeted-sources.js';
import { GRANDCHILD_PATH, secretSplitHarness, type Harness } from './_secret-split-harness.js';

const CASES: Record<string, Source> = {
  ...SOURCES,
  'a reference passed on to a nested stack of a nested stack': {
    parent: (name) => passing(token(name)),
    child: {
      Parameters: PASSED.Parameters,
      Resources: {
        Inner: {
          Type: 'AWS::CloudFormation::Stack',
          Metadata: { 'aws:asset:path': GRANDCHILD_PATH },
          Properties: { TemplateURL: 'u', Parameters: { Passed: { Ref: 'Passed' } } },
        },
      },
    } as never,
    grandchild: PASSED,
  },
};
/** Only a value the parent passes is compared by a MAC. */
const KMS_STATES = ['usable', 'never usable', 'not usable for the retry'] as const;
const READERS = Object.keys(readersOf('x'));
const liveOf = (h: Harness): Record<string, unknown> => Object.fromEntries(h.live);

describe.each(Object.entries(CASES))('%s', (_name, { parent, child, grandchild }) => {
  const started = (): Harness => {
    const h = secretSplitHarness();
    h.repeats = true;
    return h;
  };
  const deploy = (h: Harness, name: string, noRollback = true): Promise<void> =>
    h.deploy(parent(name), { noRollback }, child, grandchild);
  const planned = new Map<boolean, Promise<{ expected: Record<string, unknown>; changed: string[] }>>();
  /** What the change does where AWS refuses nothing. */
  const unrefused = (usable: boolean) => {
    let known = planned.get(usable);
    if (known === undefined) {
      known = (async () => {
        KMS.down = !usable;
        const h = started();
        await deploy(h, 'one');
        const before = structuredClone(liveOf(h));
        await deploy(h, 'two');
        const expected = liveOf(h);
        const changed = READERS.filter(
          (id) => JSON.stringify(expected[id]) !== JSON.stringify(before[id])
        );
        return { expected, changed };
      })();
      planned.set(usable, known);
    }
    return known;
  };

  it('the change reaches every reader, or without KMS those a hash tells', async () => {
    const all = [...READERS].sort();
    expect((await unrefused(true)).changed.sort()).toEqual(all);
    const { changed } = await unrefused(false);
    // With no MAC a value the parent passed counts as unchanged, and the plan warns.
    if (child === undefined) expect(changed.sort()).toEqual(all);
    else expect(changed.length).toBeLessThan(all.length);
  });

  it.each(
    READERS.flatMap((refused) =>
      [true, false].flatMap((noRollback) =>
        KMS_STATES.filter((kms) => child !== undefined || kms === 'usable').map((kms) => ({
          refused,
          noRollback,
          kms,
        }))
      )
    )
  )('$refused refused, noRollback $noRollback, KMS $kms: sent again, once', async (row) => {
    const { refused, noRollback, kms } = row;
    const { expected, changed } = await unrefused(kms !== 'never usable');
    if (!changed.includes(refused)) return;
    KMS.down = kms === 'never usable';
    const h = started();
    await deploy(h, 'one');
    h.refused.add(refused);
    await expect(deploy(h, 'two', noRollback)).rejects.toThrow();
    h.refused.clear();
    expect(JSON.stringify([...h.states])).not.toMatch(new RegExp(Object.values(VALUES).join('|')));
    KMS.down = kms !== 'usable';
    await deploy(h, 'two');
    const live = liveOf(h);
    // A reader the failed deploy never reached needs the MAC the retry cannot make.
    const compared = kms === 'not usable for the retry' ? [refused] : READERS;
    expect(
      compared.filter((id) => JSON.stringify(live[id]) !== JSON.stringify(expected[id]))
    ).toEqual([]);
    await deploy(h, 'two');
    expect(h.sent).toEqual([]);
  });
});
