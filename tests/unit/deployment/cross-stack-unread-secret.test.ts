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

it('a reader in another account of a masked piece is refused with a way out that applies', async () => {
  expect(await run('q', producer(PIECE, 'Url'))).toBe('');
  const masked = h.states.get('q')!;
  h.states.set('q', { ...masked, outputs: { O: 'https://alphaalpha@h' } } as StackState);
  expect(await run('c', reader({ R: parameter(READS.account) }))).toBe('');
  h.states.set('q', masked);
  const error = await run('c', reader({ R: parameter(READS.account, 'b') }));
  expect(error).toMatch(/R reads Fn::GetStackOutput 'O'[^]*does not read another account's secret/);
  expect(error).not.toMatch(/--all|alphaalpha/);
  expect(h.sent).toEqual([]);
});
