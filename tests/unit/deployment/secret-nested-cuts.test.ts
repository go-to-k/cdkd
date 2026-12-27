/**
 * A cut of a cut takes its piece from the text the inner cut gives, whatever stands beside the
 * secret; an export that reads the same text under another name moves with it.
 */
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const STORE = vi.hoisted(() => ({ current: 1, reads: 0 }));
vi.mock('../../../src/utils/logger.js', () => {
  const fns: Record<string, unknown> = {
    ...Object.fromEntries(
      ['setLevel', 'debug', 'info', 'warn', 'error'].map((name) => [name, vi.fn()])
    ),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async ({ input }: { input: { SecretId: string; VersionId?: string } }) => {
        STORE.reads++;
        const version = input.VersionId ? Number(input.VersionId.slice(-1)) : STORE.current;
        return {
          SecretString: ['alphaalpha-alphaone', 'deltadelta-deltaone'][version - 1],
          ARN: `arn:${input.SecretId}`,
          VersionId: `00000000-0000-4000-8000-00000000000${version}`,
        };
      },
    },
  }),
}));
vi.mock('@aws-sdk/client-kms', async (actual) =>
  (await import('./_held-reference-doubles.js')).kmsModule(await actual<object>())
);

import { getLogger } from '../../../src/utils/logger.js';
import {
  clearMaskedSources,
  noteComposedSources,
  noteReferenceSource,
  noteSplitSources,
  sourceOf,
} from '../../../src/deployment/secret-redaction/masked-sources.js';
import { secretSplitHarness, type Harness } from './_secret-split-harness.js';

const REF = '{{resolve:secretsmanager:db}}';
const cut = (index: number, delimiter: string, value: unknown) => ({
  'Fn::Select': [index, { 'Fn::Split': [delimiter, value] }],
});
const join = (...items: unknown[]) => ({ 'Fn::Join': ['', items] });
const read = (id: string, attribute: string) => ({ 'Fn::GetAtt': [id, attribute] });
const parameter = (Value: unknown, more: object = {}) => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', Value, Description: 'a', ...more },
});
const nested = (child: object) => ({
  Type: 'AWS::CloudFormation::Stack',
  Properties: { TemplateURL: createHash('sha256').update(JSON.stringify(child)).digest('hex') },
});
type Template = { Resources: Record<string, unknown>; Outputs?: Record<string, unknown> };

const warn = vi.mocked(getLogger().warn);
beforeEach(() => {
  STORE.current = 1;
  warn.mockClear();
});
function harness(): Harness {
  const h = secretSplitHarness();
  h.readsBack = true;
  h.noEchoData = () => undefined;
  h.echo = (sent) => ({ ...sent, Url: sent['Value'] });
  return h;
}
const valueOf = (h: Harness, id: string): string => (h.live.get(id) as { Value: string }).Value;

/** What the deploy refused, or an empty text. */
async function deploy(h: Harness, stack: string, template: Template, child?: Template) {
  h.stack = stack;
  h.sent.length = 0;
  h.saves = 0;
  STORE.reads = 0;
  try {
    await h.deploy(structuredClone(template) as never, {}, child as never);
    return '';
  } catch (thrown) {
    let text = '';
    for (let at = thrown as Error | undefined; at; at = at.cause as Error | undefined) {
      text += `${at.message}\n`;
    }
    return text;
  }
}
/** The resources and outputs `cdkd diff` lists. */
async function listed(h: Harness, stack: string, template: Template, child?: Template) {
  h.stack = stack;
  const { changes, outputs } = await h.diff(structuredClone(template) as never, child as never);
  const changed = [...changes].filter(([, change]) => change.changeType !== 'NO_CHANGE');
  return [...changed.map(([id]) => id), ...outputs];
}

const url = (user: string, host = 'h1:80/db') => join(`pg://${user}:`, REF, `@${host}`);
/** Each takes the user name. */
const USER = {
  two: (value: unknown) => cut(0, ':', cut(1, '//', value)),
  three: (value: unknown) => cut(0, ':', cut(1, '//', cut(0, '@', value))),
  joined: (value: unknown) => cut(0, ':', join(cut(1, '//', value), ':x')),
};

describe('a cut of a cut around a secret', () => {
  for (const [name, cutOf] of Object.entries(USER)) {
    for (const attribute of ['Value', 'Url']) {
      it(`${name}, ${attribute}: an unchanged create-only name stays`, async () => {
        const h = harness();
        const template = (user = 'bob', Description = 'a'): Template => ({
          Resources: {
            P: parameter(url(user), { Description }),
            R: parameter('p', { Name: cutOf(read('P', attribute)) }),
          },
        });
        expect(await deploy(h, 'q', template())).toBe('');
        expect(h.live.get('R')).toMatchObject({ Name: 'bob' });
        for (let run = 0; run < 3; run++) {
          expect(await listed(h, 'q', template())).toEqual([]);
          expect(await deploy(h, 'q', template())).toBe('');
          expect(h.sent).toEqual([]);
        }
        expect(await deploy(h, 'q', template('bob', 'b'))).toBe('');
        expect(h.sent).toEqual(['update P']);
        // Another name replaces a stateful resource: it is asked for, not done.
        expect(await deploy(h, 'q', template('alo', 'b'))).toContain('requires replacement');
        expect(h.live.get('R')).toMatchObject({ Name: 'bob' });
      });
    }
  }
});

describe('a short public piece of an output, cut from the tail', () => {
  const port = (value: unknown) => cut(0, '/', cut(1, ':', cut(1, '@', value)));
  const user = (value: unknown) => cut(1, '//', cut(0, ':alpha', cut(0, '@', value)));
  for (const [name, of] of Object.entries({
    alone: (value: unknown) => join('p=', port(value)),
    'before the head': (value: unknown) => join('p=', port(value), ';', cut(0, '@', value)),
    'before the user': (value: unknown) => join('p=', port(value), ';', user(value)),
  })) {
    it(`${name}: follows an edit`, async () => {
      const h = harness();
      const producer = (host: string): Template => ({
        Resources: { P: parameter(url('bob', host)) },
        Outputs: { O: { Value: read('P', 'Value') } },
      });
      const consumer: Template = {
        Resources: {
          R: parameter(of({ 'Fn::GetStackOutput': { StackName: 'q', OutputName: 'O' } })),
        },
      };
      expect(await deploy(h, 'q', producer('h1:80/db'))).toBe('');
      expect(await deploy(h, 'c', consumer)).toBe('');
      expect(valueOf(h, 'R')).toContain('p=80');
      expect(await listed(h, 'c', consumer)).toEqual([]);
      expect(await deploy(h, 'q', producer('h1:81/db'))).toBe('');
      warn.mockClear();
      expect(await deploy(h, 'c', consumer)).toBe('');
      expect(valueOf(h, 'R')).toContain('p=81');
      expect(warn).not.toHaveBeenCalled();
    });
  }
});

describe('an export of text beside a piece of a secret, read by another stack', () => {
  const of = {
    whole: (attribute: string) => read('P', attribute),
    host: (attribute: string) => cut(1, '@', read('P', attribute)),
  };
  const deployed = async (output: keyof typeof of, attribute: string) => {
    const h = harness();
    const producer = (user: string, host: string): Template => ({
      Resources: { P: parameter(join(`pg://${user}:`, cut(0, '-', REF), `@${host}`)) },
      Outputs: { O: { Value: of[output](attribute), Export: { Name: 'dsn' } } },
    });
    const consumer: Template = { Resources: { R: parameter({ 'Fn::ImportValue': 'dsn' }) } };
    expect(await deploy(h, 'q', producer('bob', 'h1'))).toBe('');
    expect(await deploy(h, 'c', consumer)).toBe('');
    return { h, producer };
  };
  for (const attribute of ['Value', 'Url']) {
    for (const output of ['whole', 'host'] as const) {
      it(`${output} of ${attribute}: a moved host is refused`, async () => {
        const { h, producer } = await deployed(output, attribute);
        expect(await deploy(h, 'q', producer('bob', 'h2'))).toContain('exports');
        expect(h.sent).toEqual([]);
      });
    }
  }
  it('another user name does not move an export of the host', async () => {
    const { h, producer } = await deployed('host', 'Url');
    expect(await deploy(h, 'q', producer('alice', 'h1'))).toBe('');
    expect(h.sent).toEqual(['update P']);
  });
});

it('a text cut again and again is noted once', () => {
  clearMaskedSources();
  const secret = 'alphaalpha-alphaone';
  const secrets = new Map([[secret, REF]]);
  noteReferenceSource(secret, REF, 'v1', 'us-east-1');
  noteSplitSources(`user@${secret}`, '@', ['user', secret], secrets);
  const started = performance.now();
  // Each round notes `user` as a piece of a text that holds it twice.
  for (let round = 0; round < 24; round++) {
    noteSplitSources('user:user', ':', ['user', 'user'], secrets);
  }
  noteComposedSources('user:user', secrets);
  sourceOf(`user:user:${secret}`, secrets);
  expect(performance.now() - started).toBeLessThan(500);
  clearMaskedSources();
});
