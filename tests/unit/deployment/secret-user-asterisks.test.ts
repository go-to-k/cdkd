/**
 * Asterisks in a user's own text read as the mask. They are sent, compared and rolled back as any
 * other text; only text that cdkd hid is refused.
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
import { loadProviderClasses } from '../../../src/provisioning/register-providers.js';
import { hidesOutputText } from '../../../src/deployment/secret-redaction/user-asterisks.js';
import { secretSplitHarness, type Harness } from './_secret-split-harness.js';

await loadProviderClasses();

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

const TEXTS = {
  'a banner': (n: number) => `**** note ${n} ****`,
  'three asterisks': (n: number) => `*** x@${n} ***`,
};
const ROUTES = ['same', 'nested', 'import', 'output'] as const;
const READERS: Record<string, (value: unknown) => unknown> = {
  value: (value) => value,
  join: (value) => join('r ', value),
  split: (value) => cut(0, '@', value),
  base64: (value) => ({ 'Fn::Base64': value }),
};
/** Beside the output, a stack that hides nothing or a piece of a secret. */
const BESIDE = { 'no secret': {}, 'a masked piece': { Z: parameter(cut(0, '-', REF)) } };

type Stacks = [string, Template, Template?][];
function stacks(route: string, text: string, of: string, beside: object, extra = {}): Stacks {
  const P = parameter(text);
  const reader = (value: unknown) => ({ R: parameter(READERS[of]!(value)), ...extra });
  const O = { Value: read('P', 'Value'), ...(route === 'import' && { Export: { Name: 'o' } }) };
  if (route === 'same') return [['q', { Resources: { P, ...beside, ...reader(O.Value) } }]];
  const producer = { Resources: { P, ...beside }, Outputs: { O } };
  if (route === 'nested') {
    const Child = nested(producer);
    return [['q', { Resources: { Child, ...reader(read('Child', 'Outputs.O')) } }, producer]];
  }
  const from =
    route === 'import'
      ? { 'Fn::ImportValue': 'o' }
      : { 'Fn::GetStackOutput': { StackName: 'q', OutputName: 'O' } };
  return [
    ['q', producer],
    ['c', { Resources: reader(from) }],
  ];
}
async function run(h: Harness, all: Stacks) {
  const seen = { diff: [] as string[], sent: [] as string[], saves: 0, refused: '' };
  for (const [stack, template, child] of all) {
    seen.diff.push(...(await listed(h, stack, template, child)));
    seen.refused += await deploy(h, stack, template, child);
    seen.sent.push(...h.sent);
    seen.saves += h.saves;
  }
  return seen;
}
const QUIET = { diff: [], sent: [], saves: 0, refused: '' };
const textOf = (of: string, text: string): string =>
  ({
    value: text,
    join: `r ${text}`,
    split: text.split('@')[0]!,
    base64: Buffer.from(text).toString('base64'),
  })[of]!;

for (const [beside, more] of Object.entries(BESIDE)) {
  describe(`the user's own asterisks beside ${beside}`, () => {
    for (const [name, text] of Object.entries(TEXTS)) {
      for (const route of ROUTES) {
        it(`${name}, ${route}: is sent, compared and restored as text`, async () => {
          for (const of of Object.keys(READERS)) {
            const h = harness();
            const at = (n: number, extra = {}) => stacks(route, text(n), of, more, extra);
            expect((await run(h, at(1))).refused, of).toBe('');
            expect(valueOf(h, 'R'), of).toBe(textOf(of, text(1)));
            for (let again = 0; again < 2; again++) expect(await run(h, at(1)), of).toEqual(QUIET);
            // An export in use is not moved, whatever its text.
            if (route === 'import') continue;
            h.refused.add('F');
            const F = { ...parameter('f'), DependsOn: ['R'] };
            expect((await run(h, at(2, { F }))).refused, of).toContain('refused by AWS');
            h.refused.clear();
            if (route !== 'output') expect(valueOf(h, 'R'), of).toBe(textOf(of, text(1)));
            expect((await run(h, at(3))).refused, of).toBe('');
            expect(valueOf(h, 'R'), of).toBe(textOf(of, text(3)));
            expect(await run(h, at(3)), of).toEqual(QUIET);
          }
        });
      }
    }
  });
}

describe('an export of the user\'s own asterisks that a stack imports', () => {
  const cuts: Record<string, (value: unknown) => unknown> = {
    whole: (value) => value,
    second: (value) => cut(1, '@', value),
    joined: (value) => join('x', cut(1, '@', value)),
  };
  for (const [name, of] of Object.entries(cuts)) {
    it(`${name}: another change deploys, and a moved text is refused`, async () => {
      for (const more of Object.values(BESIDE)) {
        for (const spelled of [false, true]) {
          const h = harness();
          const producer = (text: string, Description: string): Template => ({
            Resources: { P: parameter(text, { Description }), ...more },
            Outputs: { O: { Value: of(spelled ? text : read('P', 'Value')), Export: { Name: 'o' } } },
          });
          const consumer = { Resources: { R: parameter({ 'Fn::ImportValue': 'o' }) } };
          expect(await deploy(h, 'q', producer('*** a@b ***', 'a'))).toBe('');
          expect(await deploy(h, 'c', consumer)).toBe('');
          expect(await deploy(h, 'q', producer('*** a@b ***', 'b'))).toBe('');
          expect(await deploy(h, 'q', producer('*** a@c ***', 'b'))).toContain('exports');
          expect(h.sent).toEqual([]);
        }
      }
    });
  }
});

describe('the text of an output that holds the mask', () => {
  const resources = (value: string) => ({
    P: { physicalId: 'p', resourceType: 'T', properties: {}, attributes: { Value: value } },
  });
  const hides = (value: string, state: object | undefined): Promise<boolean> =>
    hidesOutputText('O', value, () => Promise.resolve(state as never));
  it('is hidden where the producer hides a value and does not say that the text is its own', async () => {
    const hiding = { resources: resources('***') };
    expect(await hides('t ***', hiding)).toBe(true);
    expect(await hides('t ******', hiding)).toBe(true);
    expect(await hides('t ***', undefined)).toBe(true);
    const own = { ...hiding, outputMaskedSources: [{ path: ['O'], source: 't ***' }] };
    expect(await hides('t ***', own)).toBe(false);
  });
  it('is public where nothing is hidden, or where the asterisks are no masks', async () => {
    expect(await hides('t ***', { resources: resources('clear') })).toBe(false);
    expect(await hides('**** t ****', undefined)).toBe(false);
    expect(await hides('***', { resources: resources('clear') })).toBe(true);
  });
});

describe('a rollback of a property that holds asterisks and a whole secret', () => {
  const failing = async (template: (n: number, extra?: object) => Template) => {
    const h = harness();
    expect(await deploy(h, 'q', template(1))).toBe('');
    const before = valueOf(h, 'R');
    h.refused.add('F');
    const F = { ...parameter('f'), DependsOn: ['R'] };
    expect(await deploy(h, 'q', template(2, { F }))).toContain('refused by AWS');
    expect(h.sent.filter((call) => call === 'update R')).toHaveLength(2);
    return { before, after: valueOf(h, 'R'), state: JSON.stringify([...h.states]) };
  };
  it('restores the value, not the text of the reference', async () => {
    const { before, after, state } = await failing((n, extra = {}) => ({
      Resources: { R: parameter(join('**** note ', String(n), ' **** ', REF)), ...extra },
    }));
    expect(after).toBe(before);
    expect(after).toBe('**** note 1 **** alphaalpha-alphaone');
    expect(state).not.toContain('alphaalpha');
  });
  it('restores a reader of such a value', async () => {
    const { after } = await failing((n, extra = {}) => ({
      Resources: {
        P: parameter(join('**** note ', String(n), ' **** ', REF)),
        R: parameter(join('r ', read('P', 'Value'))),
        ...extra,
      },
    }));
    expect(after).toBe('r **** note 1 **** alphaalpha-alphaone');
  });
});
