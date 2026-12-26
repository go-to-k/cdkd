/** A consumer of another stack's output whose recorded secret version cannot be read. */
import { beforeEach, expect, it, vi } from 'vite-plus/test';

const STORE = vi.hoisted(() => ({ current: 1, gone: false }));
const WARNED = vi.hoisted(() => [] as string[]);
const FAR = vi.hoisted(() => ({ states: new Map<string, unknown>() }));
vi.mock('../../../src/utils/logger.js', () => {
  const fns: Record<string, unknown> = {
    ...Object.fromEntries(['setLevel', 'debug', 'info', 'error'].map((name) => [name, vi.fn()])),
    warn: (text: string) => void WARNED.push(text),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => {
  const ambient = {
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async ({ input }: { input: { VersionId?: string } }) => {
        const version = input.VersionId ? Number(input.VersionId.slice(-1)) : STORE.current;
        if (STORE.gone && version === 1) {
          throw Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' });
        }
        return {
          SecretString: ['', 'alphaalpha-alphaone', 'deltadelta-deltaone'][version],
          ARN: 'arn:db',
          VersionId: `00000000-0000-4000-8000-00000000000${version}`,
        };
      },
    },
    configuredRegion: 'us-east-1',
    withRegion: () => ambient,
  };
  return { getAwsClients: () => ambient };
});
vi.mock('../../../src/deployment/intrinsic-resolver/stack-state.js', async (actual) => ({
  ...(await actual<object>()),
  getCrossAccountStackState: async (_role: string, name: string) => ({
    state: structuredClone(FAR.states.get(name)),
    etag: 'e',
  }),
}));

import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { secretSplitHarness, type Harness } from './_secret-split-harness.js';

const REFERENCE = '{{resolve:secretsmanager:db}}';
const PIECE = { 'Fn::Select': [0, { 'Fn::Split': ['-', REFERENCE] }] };
const parameter = (Value: unknown, Description = 'a'): object => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', Value, Description },
});
const producer = (value: unknown, attribute: string): CloudFormationTemplate =>
  ({
    Resources: { P: parameter(value) },
    Outputs: { O: { Value: { 'Fn::GetAtt': ['P', attribute] }, Export: { Name: 'shared' } } },
  }) as never;
const READS = {
  import: { 'Fn::ImportValue': 'shared' },
  output: { 'Fn::GetStackOutput': { StackName: 'q', OutputName: 'O' } },
  account: {
    'Fn::GetStackOutput': {
      StackName: 'q',
      OutputName: 'O',
      RoleArn: 'arn:aws:iam::210987654321:role/reader',
    },
  },
};
const reader = (resources: Record<string, object>): CloudFormationTemplate =>
  ({ Resources: resources }) as never;

let h: Harness;
beforeEach(() => {
  STORE.current = 1;
  STORE.gone = false;
  h = secretSplitHarness();
  h.readsBack = true;
  h.echo = (sent) => ({ ...sent, Alias: sent['Value'], Url: `https://${String(sent['Value'])}@h` });
  FAR.states = h.states as Map<string, unknown>;
});
async function run(stack: string, template: CloudFormationTemplate): Promise<string> {
  h.stack = stack;
  WARNED.length = 0;
  let error = '';
  try {
    await h.deploy(template);
  } catch (thrown) {
    for (let e = thrown as Error | undefined; e; e = e.cause as Error | undefined) {
      error += `${e.message}\n`;
    }
  }
  return error;
}
const servedToday = (): string[] =>
  WARNED.filter((text) => text.includes('serving its current value instead'));

it.each(
  (['import', 'output'] as const).flatMap((read) =>
    ['Value', 'Alias', 'Url'].map((attribute) => [read, attribute] as const)
  )
)('%s of %s: an edited reader is sent the value of today only with a warning', async (read, attribute) => {
  expect(await run('q', producer(REFERENCE, attribute))).toBe('');
  expect(await run('c', reader({ R: parameter(READS[read]) }))).toBe('');
  STORE.current = 2;
  STORE.gone = true;
  expect(await run('c', reader({ R: parameter(READS[read]) }))).toBe('');
  expect(h.sent).toEqual([]);
  expect(await run('c', reader({ R: parameter(READS[read], 'b') }))).toBe('');
  expect(h.sent).toEqual(['update R']);
  expect(servedToday()).toHaveLength(1);
});

it('names every read of a secret version that is gone, not only the first', async () => {
  const both = (text: string): CloudFormationTemplate =>
    reader({ A: parameter(READS.import, text), B: parameter(READS.output, text) });
  expect(await run('q', producer(REFERENCE, 'Alias'))).toBe('');
  expect(await run('c', both('a'))).toBe('');
  STORE.current = 2;
  STORE.gone = true;
  expect(await run('c', both('b'))).toBe('');
  const warned = servedToday();
  expect(warned.filter((text) => text.includes('Fn::ImportValue'))).toHaveLength(1);
  expect(warned.filter((text) => text.includes('Fn::GetStackOutput'))).toHaveLength(1);
});

/** `q` lies in the other account, and an older cdkd left its output in the clear. */
async function readAcrossAccounts(others: Record<string, object> = {}): Promise<StackState> {
  expect(await run('q', producer(PIECE, 'Url'))).toBe('');
  const masked = h.states.get('q')!;
  h.states.set('q', { ...masked, outputs: { O: 'https://alphaalpha@h' } } as StackState);
  expect(await run('c', reader({ R: parameter(READS.account), ...others }))).toBe('');
  return masked;
}
const REFUSED = /R reads Fn::GetStackOutput 'O'[^]*does not read another account's secret/;

it('a reader in another account deploys until its producer is deployed again', async () => {
  await readAcrossAccounts();
  expect(await run('c', reader({ R: parameter(READS.account) }))).toBe('');
  expect(h.sent).toEqual([]);
  expect(await run('c', reader({ R: parameter(READS.account, 'b') }))).toBe('');
  expect(h.sent).toEqual(['update R']);
  expect(h.live.get('R')!['Value']).toBe('https://alphaalpha@h');
});

it.each([
  ['unchanged', { R: parameter(READS.account), S: parameter('s') }],
  ['edited', { R: parameter(READS.account, 'b'), S: parameter('s') }],
  ['newly pointed at the output', { R: parameter('r'), S: parameter(READS.account) }],
  ['beside an edited resource', { R: parameter(READS.account), S: parameter('s', 'b') }],
])('a reader in another account of a masked piece, %s, is refused by name', async (_name, next) => {
  const masked = await readAcrossAccounts({ S: parameter('s') });
  h.states.set('q', masked);
  // A secret of the same name in this account holds the version that the record of `q` names.
  const error = await run('c', reader(next));
  expect(error.replaceAll('S reads', 'R reads')).toMatch(REFUSED);
  expect(error).not.toMatch(/--all|alphaalpha/);
  expect(h.sent.filter((write) => write !== 'update S')).toEqual([]);
  expect(h.live.get('S')!['Value']).toBe('s');
});

it('an unchanged deploy names again what its outputs are made from, where a rollback dropped it', async () => {
  expect(await run('q', producer(PIECE, 'Url'))).toBe('');
  const { outputMaskedSources, ...rest } = h.states.get('q')!;
  expect(outputMaskedSources).toBeDefined();
  h.states.set('q', { ...rest, outputMaskedSources: [] } as StackState);
  expect(await run('q', producer(PIECE, 'Url'))).toBe('');
  expect(h.sent).toEqual([]);
  expect(h.states.get('q')!.outputMaskedSources).toEqual(outputMaskedSources);
});

it('no save of a nested stack that is rolled back names a source its resources moved from', async () => {
  let calls = 0;
  h.echo = (sent) =>
    'Pw' in sent ? { CS: `pg://${String(sent['Pw'])}@h?t=token${(calls += 1)}` } : sent;
  const child = {
    Resources: {
      C: { Type: 'AWS::SQS::Queue', Properties: { Pw: PIECE, Rev: 'a' } },
    },
    Outputs: { O: { Value: { 'Fn::GetAtt': ['C', 'CS'] } } },
  };
  const at = (text: string): readonly [CloudFormationTemplate, CloudFormationTemplate] => {
    const inner = structuredClone(child);
    inner.Resources.C.Properties.Rev = text;
    const Child = { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: text } };
    const W = { ...parameter('w', text), DependsOn: ['Child'] };
    return [reader({ Child, W }), inner as never];
  };
  h.stack = 'q';
  await h.deploy(at('a')[0], {}, at('a')[1]);
  h.refused.add('W');
  await expect(h.deploy(at('b')[0], { noRollback: true }, at('b')[1])).rejects.toThrow();
  const saves: string[] = [];
  const set = h.states.set.bind(h.states);
  h.states.set = (name, state) => {
    if (name === 'q~Child') {
      const token = (value: unknown): string | undefined =>
        /token\d/.exec(JSON.stringify(value) ?? '')?.[0];
      const held = state.resources['C']!.maskedSources?.find(({ path }) => path[1] === 'CS');
      saves.push(`${token(held)} ${token(state.outputMaskedSources) ?? 'none'}`);
    }
    return set(name, state);
  };
  await h.rollback();
  // The last one puts the outputs back as recorded, and the stack above sends their readers again.
  expect(saves.length).toBeGreaterThan(1);
  for (const save of saves.slice(0, -1)) expect(save).toMatch(/^(\S+) (none|\1)$/);
});
