/**
 * go-to-k/cdkd#9077: one secret-derived value in a list element masked the whole element in the
 * drift baseline, so an edit to a plain member beside it was never reported. The real resolver and
 * the real create-path scrub, then the refresh of an unchanged resource.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import {
  scrubResourceRecord,
  markSameGenerationBag,
  maskObservedAtCoordinates,
  redactionClaimOf,
  SECRET_MASK,
} from '../../../src/deployment/secret-redaction.js';
import { derivedSecretCoordinatesOf } from '../../../src/deployment/secret-redaction/derived-secret-leaves.js';
import { markWrittenFromDeployedTemplate } from '../../../src/deployment/masked-property-fingerprints.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

type Bag = Record<string, unknown>;
const PIECES = ['pieceonevalue', 'piecetwovalue'];
const REF = '{{resolve:secretsmanager:pieces-9077}}';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async () => ({
        SecretString: 'pieceonevalue-piecetwovalue',
        ARN: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:pieces-9077-AbCdEf',
      }),
    },
  }),
}));

const piece = (i: number): unknown => ({ 'Fn::Select': [i, { 'Fn::Split': ['-', REF] }] });
const input = (i: number): unknown => ({ 'Fn::Join': ['', ['{"h":"', piece(i), '"}']] });
const M = SECRET_MASK;

interface Case {
  declared: unknown[];
  /** AWS's list, from the one that was sent. */
  live: (sent: Bag[]) => unknown[];
  baseline: unknown[];
  /** The refresh of an unchanged resource, where it differs: it knows no reference's value. */
  refreshed?: unknown[];
}

const CASES: Record<string, Case> = {
  'one element': {
    declared: [{ Id: 't', Arn: 'arn:q', Input: input(0) }],
    live: (sent) => sent,
    baseline: [{ Id: 't', Arn: 'arn:q', Input: M }],
  },
  'a plain member already changed outside': {
    declared: [{ Id: 't', Arn: 'arn:q', Input: input(0) }],
    live: ([a]) => [{ ...a, Arn: 'arn:other' }],
    baseline: [{ Id: 't', Arn: 'arn:other', Input: M }],
  },
  'two elements in another order': {
    declared: [
      { Id: 'a', Arn: 'arn:a', Input: input(0) },
      { Id: 'b', Arn: 'arn:b', Input: input(1) },
    ],
    live: ([a, b]) => [b, a],
    baseline: [
      { Id: 'b', Arn: 'arn:b', Input: M },
      { Id: 'a', Arn: 'arn:a', Input: M },
    ],
  },
  'the secret swapped into an element that declares none': {
    declared: [
      { Id: 'a', Arn: 'arn:a', Input: input(0) },
      { Id: 'b', Arn: 'arn:b', Input: 'public' },
    ],
    live: ([a, b]) => [
      { ...a, Input: 'x' },
      { ...b, Input: a!['Input'] },
    ],
    baseline: [
      { Id: 'a', Arn: 'arn:a', Input: M },
      { Id: 'b', Arn: 'arn:b', Input: M },
    ],
  },
  'an element added outside': {
    declared: [{ Id: 'a', Arn: 'arn:a', Input: input(0) }],
    live: ([a]) => [a, { Id: 'n', Arn: 'arn:n', Input: a!['Input'] }],
    baseline: [
      { Id: 'a', Arn: 'arn:a', Input: M },
      { Id: 'n', Arn: 'arn:n', Input: M },
    ],
  },
  'a member AWS returns under another name': {
    declared: [{ Id: 'a', Input: input(0) }],
    live: ([a]) => [{ Id: 'a', InputText: a!['Input'], Enabled: true, Retry: { Max: 3, Mode: null } }],
    baseline: [{ Id: 'a', InputText: M, Enabled: M, Retry: { Max: M, Mode: null } }],
  },
  'an object AWS returns as text': {
    declared: [{ Id: 'a', Doc: { Host: piece(0) } }],
    live: ([a]) => [{ Id: 'a', Doc: JSON.stringify(a!['Doc']) }],
    baseline: [{ Id: 'a', Doc: M }],
  },
  'text AWS returns as an object': {
    declared: [{ Id: 'a', Doc: input(0) }],
    live: ([a]) => [{ Id: 'a', Doc: JSON.parse(a!['Doc'] as string) }],
    baseline: [{ Id: 'a', Doc: { h: M } }],
  },
  'an object beside the secret, with a default AWS adds': {
    declared: [{ Id: 'a', Input: input(0), Dlq: { Arn: 'arn:d' } }],
    live: ([a]) => [{ ...a, Dlq: { Arn: 'arn:d', Mode: 'ON' } }],
    baseline: [{ Id: 'a', Input: M, Dlq: { Arn: 'arn:d', Mode: 'ON' } }],
  },
  'a nested keyed list': {
    declared: [
      {
        Http: {
          Url: 'https://u',
          Headers: [
            { Key: 'h1', Value: piece(0) },
            { Key: 'h2', Value: 'plain' },
          ],
        },
      },
    ],
    live: ([a]) => {
      const http = a!['Http'] as { Url: string; Headers: unknown[] };
      return [{ Http: { ...http, Headers: [...http.Headers].reverse() } }];
    },
    baseline: [
      {
        Http: {
          Url: 'https://u',
          Headers: [
            { Key: 'h2', Value: 'plain' },
            { Key: 'h1', Value: M },
          ],
        },
      },
    ],
  },
  'a whole reference in another member': {
    declared: [{ Id: 'a', Input: input(0), Token: REF }],
    live: (sent) => sent,
    baseline: [{ Id: 'a', Input: M, Token: REF }],
  },
  'a whole reference AWS returns in another form': {
    declared: [
      { Id: 'a', Input: input(0), Token: REF },
      { Id: 'b', Input: 'public', Token: 'tok-b' },
    ],
    live: ([a, b]) => [b, { ...a, Token: (a!['Token'] as string).toUpperCase() }],
    baseline: [
      { Id: 'b', Input: 'public', Token: 'tok-b' },
      { Id: 'a', Input: M, Token: M },
    ],
    // Without the template, no element is known to be free of the secret.
    refreshed: [
      { Id: 'b', Input: M, Token: M },
      { Id: 'a', Input: M, Token: M },
    ],
  },
  'pieces in a list of text': {
    declared: [{ Id: 'a', Args: [piece(0), 'public'] }],
    live: ([a]) => [{ Id: 'a', Args: [...(a!['Args'] as unknown[])].reverse() }],
    baseline: [{ Id: 'a', Args: [M, M] }],
  },
};

async function capture(declared: unknown[], live: Case['live']) {
  const properties = { Targets: declared };
  const ctx: ResolverContext = {
    template: {
      Resources: { R: { Type: 'AWS::Events::Rule', Properties: properties } },
    } as unknown as CloudFormationTemplate,
    resources: {},
    parameters: {},
    conditions: { C: true },
    recordedSecretValues: new Map(),
    secretNameNeedles: () => undefined,
  };
  const resolved = (await new IntrinsicFunctionResolver('us-east-1').resolve(properties, ctx)) as {
    Targets: Bag[];
  };
  const readback = { Targets: live(structuredClone(resolved.Targets)) };
  const record = {
    physicalId: 'phys',
    resourceType: 'AWS::Events::Rule',
    properties: markWrittenFromDeployedTemplate(markSameGenerationBag(structuredClone(resolved))),
    observedProperties: structuredClone(readback) as Bag,
  };
  const out = scrubResourceRecord(record, ctx.recordedSecretValues!, properties, undefined, {
    properties: redactionClaimOf(record.properties),
    observed: 'unproven',
  });
  const marks = derivedSecretCoordinatesOf(properties, resolved, ctx.recordedSecretValues!);
  return { readback, out, marks };
}

const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

describe('the baseline of a list with a secret-derived value (#9077)', () => {
  it.each(Object.entries(CASES))('%s', async (_name, { declared, live, baseline, refreshed }) => {
    const { readback, out, marks } = await capture(declared, live);
    expect(plain(out.observedProperties)).toEqual({ Targets: baseline });
    // A deploy that leaves the resource alone reads it again, with only the record to go by.
    const token = declared.some((d) => (d as Bag)['Token'] === REF)
      ? [['Targets', 0, 'Token']]
      : [];
    const again = maskObservedAtCoordinates(
      readback,
      out.properties,
      [...marks, ...token],
      'AWS::Events::Rule'
    );
    const text = JSON.stringify(again);
    for (const secret of PIECES) expect(text).not.toContain(secret);
    expect(plain(again)).toEqual({
      Targets: JSON.parse(JSON.stringify(refreshed ?? baseline).replaceAll(REF, M)),
    });
  });

  it('masks whole each element it cannot tell from one a condition supplies with a secret', async () => {
    const node = { 'Fn::If': ['C', { Id: 'a', Input: input(0) }, { Id: 'z' }] };
    const { out } = await capture([node, { Id: 'b', Arn: 'arn:b' }], ([a, b]) => [b, a]);
    expect(plain(out.observedProperties)).toEqual({
      // The template spells this one whole.
      Targets: [
        { Id: 'b', Arn: 'arn:b' },
        { Id: M, Input: M },
      ],
    });
  });

  it('names the list where an element was left out of what was sent', async () => {
    const properties = [{ Id: 'a', Input: input(0) }, { Ref: 'AWS::NoValue' }];
    const { marks } = await capture(properties, (sent) => sent);
    expect(marks).toEqual([['Targets']]);
  });
});

describe('every baseline writer masks by member (#9077)', () => {
  it('only a rollback, which sends what it reads, still masks a whole list', () => {
    const root = join(import.meta.dirname, '../../../src');
    const callers = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts'))
      .filter((file) =>
        /(?<!function )maskReadbackAtCoordinates\(/.test(readFileSync(join(root, file), 'utf8'))
      );
    expect(callers.sort()).toEqual([
      // Only positions already paired by index.
      'cli/commands/drift/redaction.ts',
      'deployment/rollback-executor/replay-noecho.ts',
    ]);
  });

  it('a position the record does not spell masks the list whole', () => {
    const declared = { L: [{ Id: 'a', Pw: 'plain' }, { Id: 'z' }] };
    const live = { L: [{ Id: 'a', Pw: PIECES[0] }] };
    expect(maskObservedAtCoordinates(live, declared, [['L', 1, 'Pw']], 'Custom::X')).toEqual({
      L: [{ Id: M, Pw: M }],
    });
  });

  it('a method response list cdkd cannot pair stays masked whole, as the comparison restores it', () => {
    const declared = { MethodResponses: [{ StatusCode: '200', Models: { a: M } }] };
    const live = { MethodResponses: [{ StatusCode: 'x', Models: { a: PIECES[0] } }] };
    const at = [['MethodResponses', 0, 'Models', 'a']];
    expect(maskObservedAtCoordinates(live, declared, at, 'AWS::ApiGateway::Method')).toEqual({
      MethodResponses: [{ StatusCode: M, Models: { a: M } }],
    });
  });
});

/** Every way AWS may lay out the sent elements must keep each piece out. */
describe('no layout of the read-back list stores a piece (#9077)', () => {
  const MEMBERS: Bag[] = [{ V: piece(0) }, { V: 'pub' }, { W: piece(1) }, { N: { V: piece(1) } }];
  const LAYOUTS: Record<string, (item: Bag) => unknown> = {
    'as sent': (item) => item,
    'under another name': (item) => ({ Id: item['Id'], Other: { ...item, Id: undefined } }),
    'one level down': (item) => ({ Id: item['Id'], N: item }),
    'as text': (item) => ({ Id: item['Id'], N: JSON.stringify(item) }),
    'in a list': (item) => ({ Id: item['Id'], N: [item] }),
    'as text alone': (item) => JSON.stringify(item),
  };
  const lists = MEMBERS.flatMap((a, i) => MEMBERS.slice(i).map((b) => [a, b])).filter((list) =>
    JSON.stringify(list).includes('Fn::')
  );
  it.each(Object.entries(LAYOUTS))('%s', async (_name, layout) => {
    for (const list of lists) {
      const declared = list.map((member, i) => ({ Id: `e${i}`, ...member }));
      for (const size of [1, 2]) {
        const { readback, out, marks } = await capture(declared.slice(0, size), (sent) =>
          [...sent].reverse().map(layout)
        );
        const again = maskObservedAtCoordinates(readback, out.properties, marks, 'AWS::Events::Rule');
        for (const bag of size === 1 && marks.length === 0 ? [] : [out.observedProperties, again]) {
          const text = JSON.stringify(bag);
          for (const secret of PIECES) expect(text, JSON.stringify(declared)).not.toContain(secret);
        }
      }
    }
  });
});
