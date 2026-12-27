/**
 * State that the last released cdkd (0.388.2) wrote: `_secret-released-records.json`, one row per
 * value x form x reader x source x route. It records a short secret in the clear and says nothing
 * of a hidden one, so an equal text there means that nothing moved.
 */
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const STORE = vi.hoisted(() => ({ secret: '' }));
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
      send: async ({ input }: { input: { SecretId: string } }) => ({
        SecretString: input.SecretId === 'short' ? STORE.secret : 'alphaalpha-alphaone',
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
import { secretSplitHarness } from './_secret-split-harness.js';

await loadProviderClasses();
import RELEASED from './_secret-released-records.json' with { type: 'json' };

const VALUES: Record<string, string> = { 1: '^', 8: '^q9^w8^e' };
const get = (id: string, attribute = 'Value') => ({ 'Fn::GetAtt': [id, attribute] });
const join = (...items: unknown[]) => ({ 'Fn::Join': ['', items] });
const FORMS: Record<string, (value: unknown) => unknown> = {
  whole: (value) => value,
  cut: (value) => ({ 'Fn::Select': [1, { 'Fn::Split': ['/', join('pub/', value)] }] }),
};
const READERS: Record<string, (value: unknown) => unknown> = {
  whole: (value) => value,
  join: (value) => join('my-table-', value),
};
const SOURCES: Record<string, unknown> = {
  noecho: { Ref: 'Pin' },
  ref: '{{resolve:secretsmanager:short}}',
};
const ssm = (Value: unknown, Description: string) => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', Value, Description },
});
const stackOf = (child: object, passed?: object) => ({
  Type: 'AWS::CloudFormation::Stack',
  Properties: {
    TemplateURL: createHash('sha256').update(JSON.stringify(child)).digest('hex'),
    ...(passed && { Parameters: passed }),
  },
});

function stacks(row: string, producer: string, reader: string): Array<[string, object, object?]> {
  const [value, form, read, source, route] = row.split(' ') as [string, ...string[]];
  const Parameters = { Pin: { Type: 'String', NoEcho: true, Default: VALUES[value] } };
  const P = ssm(FORMS[form!]!(SOURCES[source!]), producer);
  const readers = (from: unknown) => ({ R: ssm(READERS[read!]!(from), reader) });
  if (route === 'same') return [['q', { Parameters, Resources: { P, ...readers(get('P')) } }]];
  if (route === 'nested') {
    const child = { Parameters, Resources: { P }, Outputs: { O: { Value: get('P') } } };
    const Child = stackOf(child);
    return [['q', { Resources: { Child, ...readers(get('Child', 'Outputs.O')) } }, child]];
  }
  if (route === 'param') {
    const child = { Parameters: { In: { Type: 'String' } }, Resources: readers({ Ref: 'In' }) };
    return [
      ['q', { Parameters, Resources: { P, Child: stackOf(child, { In: get('P') }) } }, child],
    ];
  }
  const O = { Value: get('P'), Export: { Name: 'o' } };
  return [
    ['q', { Parameters, Resources: { P }, Outputs: { O } }],
    ['c', { Resources: readers({ 'Fn::ImportValue': 'o' }) }],
  ];
}

beforeEach(() => {
  STORE.secret = '';
});

describe('records of the last released version', () => {
  it.each(Object.entries(RELEASED))('%s', async (row, seed) => {
    STORE.secret = VALUES[row[0]!]!;
    const h = secretSplitHarness(9);
    h.readsBack = false;
    h.echo = (sent) => ({ ...sent });
    for (const kind of ['states', 'live', 'copies'] as const) {
      for (const [key, value] of structuredClone(seed[kind]) as Array<[string, never]>) {
        h[kind].set(key, value);
      }
    }
    const run = async (producer: string, reader: string) => {
      const sent: string[] = [];
      let refused = '';
      for (const [name, template, child] of stacks(row, producer, reader)) {
        h.stack = name;
        await h
          .deploy(template as never, { captureObservedState: false }, child as never)
          .catch((error: Error) => {
            for (let at: Error | undefined = error; at; at = at.cause as Error) refused += at.message;
          });
        sent.push(...h.sent);
      }
      return { sent, refused };
    };
    // The released version refused to create `R` from a `NoEcho` value of another stack.
    const valueOf = (id: string) => (h.live.get(id) as { Value: string } | undefined)?.Value;
    const held = [valueOf('P'), valueOf('R')];
    // Main refuses these too: no record gives the value, and nothing sends it again.
    const shared = /noecho import$/.test(row)
      ? /Cannot create or update a resource that reads a value another stack's /
      : row.endsWith('nested')
        ? /^(Failed to update resource R)?Cannot resolve Child\.Outputs\.O for R/
        : /^$/;
    // The first run may send a value again, to record what it is built from.
    for (const [producer, sends] of [['a', 1], ['a', 0], ['b', 2]] as const) {
      const { sent, refused } = await run(producer, producer);
      if (refused !== '') expect(refused).toMatch(shared);
      expect(sent.length).toBeLessThanOrEqual(sends);
      expect([valueOf('P'), valueOf('R')]).toEqual(held);
    }
  });
});
