/**
 * What a look for hidden values may cost or break beside them: reads of another stack's record,
 * branches that are not taken, empty lists, and the user's own asterisks.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vite-plus/test';

const STORE = vi.hoisted(() => ({ states: new Map<string, unknown>(), otherAccountReads: 0 }));
vi.mock('../../../src/utils/logger.js', () => {
  const fns: Record<string, unknown> = {
    ...Object.fromEntries(
      ['setLevel', 'debug', 'info', 'warn', 'error'].map((name) => [name, vi.fn()])
    ),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/deployment/intrinsic-resolver/stack-state.js', async (actual) => ({
  ...(await actual<object>()),
  getCrossAccountStackState: async (_resolver: unknown, name: string) => {
    STORE.otherAccountReads++;
    const state = STORE.states.get(name);
    return state ? { state: structuredClone(state), etag: 'e' } : null;
  },
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async ({ input }: { input: { SecretId: string } }) => ({
        SecretString: 'alphaalpha-alphaone',
        ARN: `arn:${input.SecretId}`,
        VersionId: '00000000-0000-4000-8000-000000000001',
      }),
    },
  }),
}));
vi.mock('@aws-sdk/client-kms', async (actual) =>
  (await import('./_held-reference-doubles.js')).kmsModule(await actual<object>())
);

import { loadProviderClasses } from '../../../src/provisioning/register-providers.js';
import { secretSplitHarness, type Harness } from './_secret-split-harness.js';

await loadProviderClasses();

const REF = '{{resolve:secretsmanager:db}}';
const cut = (index: number, delimiter: string, value: unknown) => ({
  'Fn::Select': [index, { 'Fn::Split': [delimiter, value] }],
});
const parameter = (Value: unknown, more: object = {}) => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', Value, Description: 'a', ...more },
});
const nested = (child: object, Parameters: object) => ({
  Type: 'AWS::CloudFormation::Stack',
  Properties: {
    TemplateURL: createHash('sha256').update(JSON.stringify(child)).digest('hex'),
    Parameters,
  },
});
const exported = (Value: unknown, Name: string) => ({
  Resources: { X: parameter('x') },
  Outputs: { O: { Value, Export: { Name } } },
});
const harness = (): Harness => Object.assign(secretSplitHarness(), { readsBack: true, repeats: true });
const valueOf = (h: Harness, id: string): unknown => h.live.get(id)?.['Value'];

async function deploy(h: Harness, stack: string, template: object, options = {}, child?: object) {
  h.stack = stack;
  h.reads = 0;
  STORE.otherAccountReads = 0;
  await h.deploy(structuredClone(template) as never, options, child as never);
  return h.sent;
}
async function diff(h: Harness, stack: string, template: object) {
  h.stack = stack;
  h.reads = 0;
  STORE.otherAccountReads = 0;
  await h.diff(structuredClone(template) as never);
}

/** Measured on the commit before the look for hidden values. */
const READS_OF_OTHER_ACCOUNT = 3;
const READS = { 'unchanged deploy': 4, diff: 3, 'diff of two readers': 3 };

describe("the user's own asterisks", () => {
  it('in a parameter are cut as any other text', async () => {
    const h = harness();
    const template = {
      Parameters: { P: { Type: 'String' } },
      Resources: { R: parameter(cut(0, ',', { Ref: 'P' })) },
    };
    await deploy(h, 's', template, { parameters: { P: 'abc***def,tail' } });
    expect(valueOf(h, 'R')).toBe('abc***def');
  });
  it('in an output of another account are read as text, and cost no more reads', async () => {
    for (const text of ['banner *** ready', 'plain text']) {
      const h = harness();
      await deploy(h, 'q', {
        Resources: { X: parameter(text) },
        Outputs: { O: { Value: { 'Fn::GetAtt': ['X', 'Value'] } } },
      });
      STORE.states.set('q', h.states.get('q'));
      h.states.delete('q');
      const from = {
        StackName: 'q',
        OutputName: 'O',
        RoleArn: 'arn:aws:iam::210987654321:role/r',
      };
      const template = (Description: string) => ({
        Resources: { R: parameter({ 'Fn::GetStackOutput': from }, { Description }) },
      });
      await deploy(h, 'c', template('a'));
      expect(valueOf(h, 'R')).toBe(text);
      await deploy(h, 'c', template('b'));
      expect(valueOf(h, 'R')).toBe(text);
      expect(STORE.otherAccountReads, text).toBeLessThanOrEqual(READS_OF_OTHER_ACCOUNT);
      await diff(h, 'c', template('b'));
      expect(STORE.otherAccountReads, text).toBeLessThanOrEqual(READS_OF_OTHER_ACCOUNT);
    }
  });
});

it('a list given to a join in a parameter of a nested stack is resolved', async () => {
  const h = harness();
  const child = {
    Parameters: { Q: { Type: 'String' } },
    Resources: { R: parameter({ Ref: 'Q' }) },
  };
  const joined = { 'Fn::Join': ['', { 'Fn::Split': ['-', { Ref: 'P' }] }] };
  const template = {
    Parameters: { P: { Type: 'String' } },
    Resources: { Child: nested(child, { Q: cut(0, ':', joined) }) },
  };
  await deploy(h, 's', template, { parameters: { P: 'ab-c:d' } }, child);
  expect(valueOf(h, 'R')).toBe('abc');
});

describe('an export of a secret that a stack imports', () => {
  it.each([[{ Ref: 'AWS::Region' }], ['text'], [{ Ref: 'X' }]])(
    'is not moved to %j',
    async (value) => {
      const h = harness();
      await deploy(h, 'q', exported(REF, 'o'));
      await deploy(h, 'c', { Resources: { R: parameter({ 'Fn::ImportValue': 'o' }) } });
      await expect(deploy(h, 'q', exported(value, 'o'))).rejects.toThrow(/exports/);
    }
  );
});

it('an import in a branch that is not taken is neither read nor recorded', async () => {
  const h = harness();
  await deploy(h, 'u', exported('a-b', 'Unused'));
  const template = (Description: string, delimiter: string) => {
    const other = cut(0, delimiter, { 'Fn::ImportValue': 'Unused' });
    return {
      Conditions: { T: { 'Fn::Equals': ['a', 'a'] } },
      Resources: { R: parameter({ 'Fn::If': ['T', REF, other] }, { Description }) },
    };
  };
  for (const [text, delimiter] of [['a', '-'], ['b', 'z'], ['b', '-']] as const) {
    await deploy(h, 'c', template(text, delimiter));
    expect(h.states.get('c')?.imports ?? []).toEqual([]);
  }
});

describe('a stack that reads a public output', () => {
  const NODES = {
    output: { 'Fn::GetStackOutput': { StackName: 'q', OutputName: 'O' } },
    import: { 'Fn::ImportValue': 'o' },
  };
  it.each(Object.entries(NODES))('%s: takes the reads it took before', async (_name, node) => {
    const h = harness();
    await deploy(h, 'q', exported('plain', 'o'));
    const one = { Resources: { R: parameter(node) } };
    await deploy(h, 'c', one);
    const reads: Record<string, number> = {};
    await deploy(h, 'c', one);
    reads['unchanged deploy'] = h.reads;
    await diff(h, 'c', one);
    reads['diff'] = h.reads;
    const two = { Resources: { R: parameter(node), S: parameter(node) } };
    await diff(h, 'c', two);
    reads['diff of two readers'] = h.reads;
    expect(reads).toEqual(READS);
    // A producer that a newer cdkd wrote is still read.
    h.newer.add('q');
    await deploy(h, 'c', two);
    expect(valueOf(h, 'S')).toBe('plain');
  });
});

it.each(['own', 'earlier'])(
  "the user's own asterisks in a nested stack that also hides a NoEcho value, on %s records",
  async (records) => {
    const h = harness();
    const Pw = { Type: 'String', NoEcho: true, Default: 'pwpwpwpw-pwone' };
    const child = (text: string) => ({
      Parameters: { Pw },
      Resources: { P: parameter(text), Q: parameter(cut(0, '-', { Ref: 'Pw' })) },
      Outputs: { O: { Value: { 'Fn::GetAtt': ['P', 'Value'] } } },
    });
    const run = (text: string, Description: string) => {
      const R = parameter({ 'Fn::GetAtt': ['Child', 'Outputs.O'] }, { Description });
      return deploy(h, 's', { Resources: { Child: nested(child(text), {}), R } }, {}, child(text));
    };
    await run('a *** b', 'a');
    if (records === 'earlier') {
      for (const state of h.states.values()) {
        const bag = state as { resources: Record<string, object>; outputMaskedSources?: unknown };
        delete bag.outputMaskedSources;
        for (const record of Object.values(bag.resources)) Reflect.deleteProperty(record, 'maskedSources');
      }
    }
    expect(await run('a *** b', 'a')).toEqual([]);
    await run('a *** b', 'b');
    expect(h.live.get('R')).toMatchObject({ Value: 'a *** b', Description: 'b' });
    await run('c *** d', 'b');
    expect(valueOf(h, 'R')).toBe('c *** d');
    expect(await run('c *** d', 'b')).toEqual([]);
  }
);
