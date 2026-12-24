/**
 * An input pointed at another secret, over every way a reader takes it: whole, a piece, joined with
 * a second secret, and through an attribute that repeats a producer's property. The deploy must
 * leave AWS as a first deploy of the same template would, `cdkd diff` must show each such change,
 * and every masked property must hold the hashes the next deploy compares.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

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
import { CHILD, PARENT, secretSplitHarness, type Harness } from './_secret-split-harness.js';

const API = '{{resolve:secretsmanager:api}}';
const token = (name: string): string => `{{resolve:secretsmanager:${name}}}`;
const piece = (value: unknown, index = 0): unknown => ({
  'Fn::Select': [index, { 'Fn::Split': ['-', value] }],
});
const joined = (...items: unknown[]): unknown => ({ 'Fn::Join': ['/', items] });

/** Each way to write a value that takes `source`. */
const SHAPES: Record<string, (source: unknown) => unknown> = {
  whole: (source) => source,
  piece: (source) => piece(source),
  joined: (source) => joined(source, API),
  joinedAfter: (source) => joined(API, source),
  pieceJoined: (source) => joined(piece(source), API),
  encoded: (source) => ({ 'Fn::Base64': { 'Fn::Join': ['', ['pw=', source]] } }),
};

const parameterOf = (properties: object): object => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', ...properties },
});

const PRODUCED = ['whole', 'piece', 'joined', 'pieceJoined'];

/** Every shape over the source itself, beside one another in a bag, and over a repeating attribute. */
function readersOf(source: unknown): Record<string, unknown> {
  const resources: Record<string, unknown> = {
    Bag: parameterOf({
      Tags: Object.fromEntries(
        Object.entries(SHAPES).map(([name, shape]) => [name, shape(source)])
      ),
      Value: 'v',
    }),
  };
  for (const [name, shape] of Object.entries(SHAPES)) {
    resources[`R${name}`] = parameterOf({ Value: shape(source) });
  }
  for (const producer of PRODUCED) {
    for (const [name, shape] of Object.entries(SHAPES)) {
      const read = { 'Fn::GetAtt': [`R${producer}`, 'Value'] };
      resources[`X${producer}To${name}`] = parameterOf({ Value: shape(read) });
    }
  }
  return resources;
}

/**
 * Shown by `cdkd diff` though the deploy sends nothing: a map where a joined parameter stands
 * beside a readable reference, and a piece of a property that AWS was sent a reference's text for.
 */
const SHOWN_UNCHANGED = ['Bag', 'XwholeTopiece', 'XpieceTopiece'];

interface Source {
  shownUnchanged?: readonly string[];
  parent: (name: string) => CloudFormationTemplate;
  child?: CloudFormationTemplate;
}
const PASSED = {
  Parameters: { Passed: { Type: 'String' } },
  Resources: readersOf({ Ref: 'Passed' }),
} as unknown as CloudFormationTemplate;
const passing = (value: unknown, extra: object = {}): CloudFormationTemplate =>
  ({
    ...extra,
    Resources: {
      Child: {
        Type: 'AWS::CloudFormation::Stack',
        Properties: { TemplateURL: 'u', Parameters: { Passed: value } },
      },
    },
  }) as unknown as CloudFormationTemplate;
const db = (text: string): object => ({ Parameters: { Db: { Type: 'String', Default: text } } });

const SOURCES: Record<string, Source> = {
  'a parameter': {
    shownUnchanged: SHOWN_UNCHANGED,
    parent: (name) => ({ ...db(token(name)), Resources: readersOf({ Ref: 'Db' }) }) as never,
  },
  'a mapping entry': {
    shownUnchanged: SHOWN_UNCHANGED,
    parent: (name) =>
      ({
        Mappings: { Secrets: { dev: { db: token(name) } } },
        Resources: readersOf({ 'Fn::FindInMap': ['Secrets', 'dev', 'db'] }),
      }) as never,
  },
  'a reference built from a parameter': {
    parent: (name) =>
      ({
        ...db(name),
        Resources: readersOf({ 'Fn::Sub': '{{resolve:secretsmanager:${Db}}}' }),
      }) as never,
  },
  'a reference passed to a nested stack': {
    parent: (name) => passing(token(name)),
    child: PASSED,
  },
  'a parameter passed to a nested stack': {
    parent: (name) => passing({ Ref: 'Db' }, db(token(name))),
    child: PASSED,
  },
};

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
