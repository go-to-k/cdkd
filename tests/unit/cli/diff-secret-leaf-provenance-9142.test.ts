/**
 * A leaf read from secret references alone is unchanged while its own source is, whatever its
 * neighbors in the property hold; every change of the leaf or of a neighbor stays in the diff.
 */
import { describe, expect, it } from 'vite-plus/test';
import { computeStackDiff } from '../../../src/cli/commands/diff-recursive.js';
import { maskUnmovedRedactionMasks } from '../../../src/analyzer/diff-calculator/redaction-masks.js';
import {
  publicReferenceFingerprint,
  type PublicReferenceOf,
} from '../../../src/deployment/masked-property-fingerprints/public-references.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import {
  maskedInputFingerprint,
  maskedPropertyFingerprint,
} from '../../../src/deployment/masked-property-fingerprints.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const NO_ECHO_VALUE = 'no-echo-value-1';
const QUEUE_ARN = 'arn:aws:sqs:us-east-1:123456789012:q';
const SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:db-AbCdEf';

interface Piece {
  secret: string;
  jsonKey: string;
  version: string;
  delimiter: string;
  index: number;
  around: string;
}
const PIECE: Piece = {
  secret: 'db',
  jsonKey: 'a',
  version: '',
  delimiter: '"',
  index: 7,
  around: 'h=',
};
const PIECE_CHANGES: Record<string, Partial<Piece>> = {
  'another secret': { secret: 'other' },
  'another json key': { jsonKey: 'b' },
  'another version': { version: 'v2' },
  'another region': { secret: SECRET_ARN.replace('us-east-1', 'eu-west-1') },
  'another delimiter': { delimiter: ':' },
  'another index': { index: 3 },
};
const text = (p: Piece): string =>
  `{{resolve:secretsmanager:${p.secret}:SecretString:${p.jsonKey}::${p.version}}}`;
const select = (p: Piece, from: unknown = text(p)): unknown => ({
  'Fn::Select': [p.index, { 'Fn::Split': [p.delimiter, from] }],
});
/** As the CDK writes a reference to a secret of the same app. */
const joinedText = (p: Piece): unknown => ({
  'Fn::Join': [
    '',
    [
      '{{resolve:secretsmanager:',
      p.secret === 'db' ? { Ref: 'Db' } : p.secret,
      `:SecretString:${p.jsonKey}::${p.version}}}`,
    ],
  ],
});

const LEAVES: Record<string, { of: (p: Piece) => unknown; around?: true; literal?: true }> = {
  'the first piece': { of: (p) => select({ ...p, index: p.index === 7 ? 0 : p.index }), literal: true },
  'a later piece': { of: (p) => select(p), literal: true },
  'a piece of a secret of the app': { of: (p) => select(p, joinedText(p)) },
  'a piece inside text': {
    of: (p) => ({ 'Fn::Join': ['', [p.around, select(p)]] }),
    around: true,
    literal: true,
  },
  'a piece in Fn::Sub': {
    of: (p) => ({ 'Fn::Sub': [`${p.around}\${P}`, { P: select(p) }] }),
    around: true,
    literal: true,
  },
  'a piece in Base64': { of: (p) => ({ 'Fn::Base64': select(p) }), literal: true },
};

interface Neighbor {
  source: unknown;
  recorded: unknown;
  noEcho?: true;
  /** The input differs from the last deploy's although the template text does not. */
  moved?: { state?: string; parameter?: string; echoed?: true; recorded?: unknown };
}
const NEIGHBORS: Record<string, Neighbor> = {
  'no input': { source: 'plain', recorded: 'plain' },
  'a NoEcho parameter': {
    source: { Ref: 'Hidden' },
    recorded: '***',
    noEcho: true,
    moved: { echoed: true },
  },
  'a NoEcho parameter an older cdkd stored': {
    source: { Ref: 'Hidden' },
    recorded: NO_ECHO_VALUE,
    moved: { recorded: 'an-older-no-echo-value' },
  },
  'text around a NoEcho parameter': {
    source: { 'Fn::Join': ['', ['pw=', { Ref: 'Hidden' }]] },
    recorded: '***',
    noEcho: true,
    moved: { echoed: true },
  },
  'an attribute': {
    source: { 'Fn::GetAtt': ['Queue', 'Arn'] },
    recorded: QUEUE_ARN,
    moved: { state: `${QUEUE_ARN}2` },
  },
  'a parameter': { source: { Ref: 'Plain' }, recorded: 'plain-1', moved: { parameter: 'plain-2' } },
  'an attribute of a resource that reads a secret': {
    source: { 'Fn::GetAtt': ['Tainted', 'Arn'] },
    recorded: 'tainted-arn',
    moved: { recorded: 'tainted-arn-0' },
  },
  'an attribute recorded masked': { source: { 'Fn::GetAtt': ['Queue', 'Sec'] }, recorded: '***' },
  'the whole secret': { source: text(PIECE), recorded: text(PIECE) },
  'a value left out': { source: { Ref: 'AWS::NoValue' }, recorded: undefined },
};

interface Container {
  type: string;
  key: string;
  /** Whether the diff may replace the resource over this property. */
  createOnly?: true;
  /** Without `beside`, the leaf has no neighbor in the property. */
  value: (leaf: unknown, beside: unknown) => unknown;
  /** Where the neighbor stands in the recorded property. */
  at: Array<string | number>;
}
const omitting = <T,>(items: Array<[unknown, T]>): T[] =>
  items.filter(([value]) => value !== undefined).map(([, item]) => item);
const CONTAINERS: Record<string, Container> = {
  'a map member': {
    type: 'AWS::Lambda::Function',
    key: 'Environment',
    value: (leaf, beside) => ({
      Variables: Object.fromEntries(
        omitting<[string, unknown]>([[beside, ['A', beside]], [leaf, ['B', leaf]]])
      ),
    }),
    at: ['Variables', 'A'],
  },
  'a list item': {
    type: 'AWS::Lambda::Function',
    key: 'Layers',
    value: (leaf, beside) => omitting([[leaf, leaf], [beside, beside]]),
    at: [1],
  },
  'an object in a list': {
    type: 'AWS::Events::Rule',
    key: 'Targets',
    value: (leaf, beside) => [
      { Id: 'one', ...(beside !== undefined && { Arn: beside }), ...(leaf !== undefined && { Input: leaf }) },
    ],
    at: [0, 'Arn'],
  },
  'a nested list of a create-only property': {
    type: 'AWS::ECS::TaskDefinition',
    key: 'ContainerDefinitions',
    createOnly: true,
    value: (leaf, beside) => [
      {
        Name: 'c',
        Image: 'i',
        Environment: omitting([
          [leaf, { Name: 'H', Value: leaf }],
          [beside, isNoValue(beside) ? beside : { Name: 'S', Value: beside }],
        ]),
      },
    ],
    at: [0, 'Environment', 1, 'Value'],
  },
};
function isNoValue(source: unknown): boolean {
  return JSON.stringify(source) === '{"Ref":"AWS::NoValue"}';
}

interface Run {
  container: Container;
  deployed: unknown;
  recorded: unknown;
  now: unknown;
  neighbor?: Neighbor;
  moved?: Neighbor['moved'];
  inputs?: 'recorded' | 'none';
  nested?: boolean;
  dbArn?: string;
}

async function changeOf(run: Run): Promise<ResourceChange> {
  const { container, neighbor, moved } = run;
  const { type, key } = container;
  const template = (echoed: boolean, plain: string): CloudFormationTemplate => ({
    Parameters: {
      Hidden: { Type: 'String', Default: NO_ECHO_VALUE, ...(!echoed && { NoEcho: true }) },
      Plain: { Type: 'String', Default: plain },
    },
    Resources: {
      Queue: { Type: 'AWS::SQS::Queue', Properties: {} },
      Tainted: { Type: 'AWS::SQS::Queue', Properties: { QueueName: text(PIECE) } },
      Db: { Type: 'AWS::SecretsManager::Secret', Properties: {} },
      R: { Type: type, Properties: { [key]: run.now } },
    },
  });
  const deployedInputs: Record<string, unknown> = {
    '{"Fn::GetAtt":["Queue","Arn"]}': QUEUE_ARN,
    '{"Fn::GetAtt":["Queue","Sec"]}': '***',
    '{"Ref":"Db"}': SECRET_ARN,
  };
  const stamped =
    run.inputs === 'none'
      ? undefined
      : await maskedInputFingerprint(run.deployed, {
          template: template(false, 'plain-1'),
          parameterInput: (name: string) =>
            name === 'Hidden' ? { kind: 'secret' } : { kind: 'value', value: 'plain-1' },
          resolve: async (node: unknown) => ({
            value: deployedInputs[JSON.stringify(node)],
            secrets: new Map(),
          }),
        } as never);
  const state: StackState = {
    stackName: 'S',
    region: 'us-east-1',
    resources: {
      Queue: {
        physicalId: 'q',
        resourceType: 'AWS::SQS::Queue',
        properties: {},
        attributes: { Arn: moved?.state ?? QUEUE_ARN, Sec: '***' },
      },
      Tainted: {
        physicalId: 't',
        resourceType: 'AWS::SQS::Queue',
        properties: { QueueName: text(PIECE) },
        attributes: { Arn: 'tainted-arn' },
      },
      Db: {
        physicalId: run.dbArn ?? SECRET_ARN,
        resourceType: 'AWS::SecretsManager::Secret',
        properties: {},
      },
      R: {
        physicalId: 'r',
        resourceType: type,
        properties: { [key]: run.recorded },
        maskedPropertyFingerprints: { [key]: maskedPropertyFingerprint(run.deployed) },
        ...(stamped && { maskedPropertyInputFingerprints: { [key]: stamped } }),
        ...(neighbor?.noEcho && { noEchoLeaves: [[key, ...container.at]] }),
      } as never,
    },
    outputs: {},
    version: 11,
    lastModified: 0,
  };
  const { changes } = await computeStackDiff(
    state,
    template(moved?.echoed === true, moved?.parameter ?? 'plain-1'),
    'us-east-1',
    'S',
    { getState: async () => null } as unknown as S3StateBackend,
    new DiffCalculator(),
    { previewMaskedInputs: run.nested !== true }
  );
  const change = changes.get('R')!;
  const shown = JSON.stringify(
    (change.propertyChanges ?? []).map((pc) => [pc.oldValue, pc.newValue])
  );
  if (moved?.echoed !== true) expect(shown).not.toContain(NO_ECHO_VALUE);
  expect(shown).not.toContain('an-older-no-echo-value');
  return change;
}

const cells = Object.entries(CONTAINERS).flatMap(([where, container]) =>
  Object.entries(NEIGHBORS).flatMap(([beside, neighbor]) =>
    Object.entries(LEAVES).map(([leaf, kind]) => {
      const run = (p: Partial<Piece> = {}, over: Partial<Run> = {}): Run => {
        const value = (piece: Piece) => container.value(kind.of(piece), neighbor.source);
        return {
          container,
          neighbor,
          deployed: value(PIECE),
          recorded: container.value('***', neighbor.recorded),
          now: value({ ...PIECE, ...p }),
          ...over,
        };
      };
      return { name: `${leaf} beside ${beside} in ${where}`, container, neighbor, kind, run };
    })
  )
);

it('covers every leaf, neighbor and container', () => {
  expect(cells).toHaveLength(240);
});

describe.each(cells)('$name', ({ container, neighbor, kind, run }) => {
  it('is no change while nothing changed', async () => {
    expect((await changeOf(run())).changeType).toBe('NO_CHANGE');
  });

  it('is an update after a change of the leaf', async () => {
    const changes: Array<[string, Partial<Piece>]> = [
      ...Object.entries(PIECE_CHANGES),
      ...(kind.around ? [['other text around it', { around: 'g=' }] as [string, Partial<Piece>]] : []),
    ];
    for (const [name, change] of changes) {
      const row = await changeOf(run(change));
      expect(row.changeType, name).toBe('UPDATE');
      expect(row.propertyChanges?.some((pc) => pc.requiresReplacement) ?? false, name).toBe(
        container.createOnly === true
      );
    }
  });

  it('is an update after the leaf or its neighbor is added, removed or moved', async () => {
    const leaf = kind.of(PIECE);
    const { source, recorded } = neighbor;
    const updates: Array<[string, Partial<Run>]> = [
      ['leaf removed', { now: container.value(undefined, source) }],
      [
        'leaf added',
        { deployed: container.value(undefined, source), recorded: container.value(undefined, recorded) },
      ],
      ['leaf and neighbor swapped', { now: container.value(source, leaf) }],
    ];
    if (recorded !== undefined) {
      updates.push(['neighbor removed', { now: container.value(leaf, undefined) }]);
    }
    for (const [name, over] of updates) {
      expect((await changeOf(run({}, over))).changeType, name).toBe('UPDATE');
    }
  });

  it.runIf(neighbor.moved)('is an update after only the value beside it changed', async () => {
    const moved = neighbor.moved!;
    const recorded = container.value('***', moved.recorded ?? neighbor.recorded);
    for (const inputs of ['recorded', 'none'] as const) {
      const change = await changeOf(run({}, { moved, recorded, inputs }));
      expect(change.changeType, inputs).toBe('UPDATE');
      if (kind.literal) {
        // Its template text alone proves the leaf unchanged, so the row shows no reference for it.
        const shown = change.propertyChanges!.map((pc) => JSON.stringify(pc.newValue)).join();
        expect(shown.split(text(PIECE)).length - 1, inputs).toBe(0);
      }
    }
  });

  it.runIf(kind.literal)('needs no input fingerprint to be proven unchanged', async () => {
    expect((await changeOf(run({}, { inputs: 'none' }))).changeType).toBe('NO_CHANGE');
    expect((await changeOf(run({}, { nested: true }))).changeType).toBe('NO_CHANGE');
  });

  it.skipIf(kind.literal)('is an update after the secret of the app moved', async () => {
    const moved = run({}, { dbArn: `${SECRET_ARN}2` });
    expect((await changeOf(moved)).changeType).toBe('UPDATE');
  });
});

describe('a piece that is a whole property', () => {
  const container: Container = {
    type: 'AWS::SSM::Parameter',
    key: 'Value',
    value: (leaf) => leaf,
    at: [],
  };
  it.each(Object.entries(LEAVES))('%s', async (_, kind) => {
    const base = { container, deployed: kind.of(PIECE), recorded: '***' };
    expect((await changeOf({ ...base, now: kind.of(PIECE) })).changeType).toBe('NO_CHANGE');
    for (const [name, change] of Object.entries(PIECE_CHANGES)) {
      const now = kind.of({ ...PIECE, ...change });
      expect((await changeOf({ ...base, now })).changeType, name).toBe('UPDATE');
    }
  });

  it('the list of all pieces', async () => {
    const pieces = (p: Piece) => ({ 'Fn::Split': [p.delimiter, text(p)] });
    const base = {
      container: { ...container, type: 'AWS::Lambda::Function', key: 'Layers' },
      deployed: pieces(PIECE),
      recorded: ['***', 'x', '***'],
    };
    expect((await changeOf({ ...base, now: pieces(PIECE) })).changeType).toBe('NO_CHANGE');
    const now = pieces({ ...PIECE, delimiter: ':' });
    expect((await changeOf({ ...base, now })).changeType).toBe('UPDATE');
  });
});

describe('leaves whose proof is not the input fingerprint alone', () => {
  const MASKED = { Variables: { A: '***', B: '***' } };
  const propertyOf = (leaf: unknown) => ({ Variables: { A: { Ref: 'Hidden' }, B: leaf } });
  const settle = (
    leaf: unknown,
    over: {
      verdict?: string;
      input?: string;
      references?: PublicReferenceOf;
      recordedReferences?: Record<string, string>;
    } = {}
  ) => {
    const raw = propertyOf(leaf);
    const input = `inputs-sha256:1+${maskedPropertyFingerprint(raw)}`;
    return maskUnmovedRedactionMasks(
      {
        physicalId: 'r',
        resourceType: 'AWS::Lambda::Function',
        properties: { Environment: MASKED },
        maskedPropertyFingerprints: { Environment: maskedPropertyFingerprint(raw) },
        maskedPropertyInputFingerprints: { Environment: input },
        ...(over.recordedReferences && {
          maskedPropertyReferenceFingerprints: over.recordedReferences,
        }),
      } as never,
      { Environment: raw },
      { Environment: MASKED },
      { Environment: { Variables: { A: '***', B: 'as resolved' } } },
      Object.assign(async () => over.input ?? input, {
        form: async () => raw,
        concrete: async () => false,
        passedSecretVerdict: async () => over.verdict ?? 'n/a',
      }) as never,
      over.references
    );
  };
  const UNMOVED = { Environment: MASKED };
  const MOVED = { Environment: { Variables: { A: '***', B: 'as resolved' } } };

  it.each([
    ['confirmed', UNMOVED],
    ['changed', MOVED],
    ['none', MOVED],
    ['absent', MOVED],
    ['n/a', MOVED],
  ])('a parameter the parent passed as a secret, verdict %s', async (verdict, expected) => {
    expect(await settle(select(PIECE, { Ref: 'Passed' }), { verdict })).toEqual(expected);
  });

  it('a confirmed parameter whose other inputs moved', async () => {
    const leaf = select(PIECE, { Ref: 'Passed' });
    const input = 'inputs-sha256:2+sha256:x';
    expect(await settle(leaf, { verdict: 'confirmed', input })).toEqual(MOVED);
  });

  it('a piece of an SSM parameter, by whether its reference is proven unmoved', async () => {
    const reference = '{{resolve:ssm:/p}}';
    const leaf = select(PIECE, reference);
    const secret: PublicReferenceOf = () => 'secret';
    const recorded = (await publicReferenceFingerprint(
      'Environment',
      propertyOf(leaf),
      secret,
      async () => `inputs-sha256:1+${maskedPropertyFingerprint(propertyOf(leaf))}`
    ))!;
    const recordedReferences = { Environment: recorded };
    expect(await settle(leaf, { references: secret, recordedReferences })).toEqual(UNMOVED);
    expect(await settle(leaf, { references: () => ({ value: 'v' }), recordedReferences })).toEqual(MOVED);
    expect(await settle(leaf, { references: () => undefined, recordedReferences })).toEqual(MOVED);
    expect(await settle(leaf, { references: secret })).toEqual(MOVED);
  });

  it.each<[string, unknown]>([
    ['the NoEcho parameter too', { 'Fn::Join': ['', [{ Ref: 'Hidden' }, text(PIECE)]] }],
    [
      'the NoEcho parameter in Fn::Sub',
      { 'Fn::Sub': [`\${Hidden}${text(PIECE)}`, {}, { Hidden: { Ref: 'Hidden' } }] },
    ],
    ['a lookup', { 'Fn::Join': ['', [{ 'Fn::ImportValue': 'x' }, text(PIECE)]] }],
    ['an SSM reference put together', { 'Fn::Join': ['', ['{{resolve:ss', 'm:/p}}', text(PIECE)]] }],
    ['no reference at all', { Ref: 'Plain' }],
  ])('a leaf that reads %s stays as resolved', async (_, leaf) => {
    expect(await settle(leaf)).toEqual(MOVED);
  });
});

describe('the template text alone, with no input fingerprint', () => {
  const settle = async (raw: unknown, recorded: unknown, desired: unknown) =>
    (
      await maskUnmovedRedactionMasks(
        {
          physicalId: 'r',
          resourceType: 'AWS::Lambda::Function',
          properties: { P: recorded },
          maskedPropertyFingerprints: { P: maskedPropertyFingerprint(raw) },
        } as never,
        { P: raw },
        { P: recorded },
        { P: desired },
        undefined
      )
    )['P'];

  it.each<[string, unknown, string]>([
    ['reads a parameter by placeholder', { 'Fn::Sub': `\${Plain}${text(PIECE)}` }, 'as resolved'],
    ['names its own variable', { 'Fn::Sub': [`\${V}${text(PIECE)}`, { V: 'v' }] }, '***'],
  ])('an Fn::Sub that %s', async (_, leaf, expected) => {
    expect(await settle({ A: leaf }, { A: '***' }, { A: 'as resolved' })).toEqual({ A: expected });
  });

  it('a list whose conditional items moved the positions', async () => {
    const optional = (condition: string, value: unknown) => ({
      'Fn::If': [condition, value, { Ref: 'AWS::NoValue' }],
    });
    const piece = select(PIECE, text(PIECE));
    const raw = [optional('First', { Ref: 'Hidden' }), piece, optional('Last', 'plain')];
    const desired = [piece, 'plain'];
    expect(await settle(raw, ['***', '***'], desired)).toEqual(desired);
  });
});
