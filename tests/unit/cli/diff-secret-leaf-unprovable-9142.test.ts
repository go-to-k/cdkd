/**
 * Members whose own source proves nothing, beside and inside the pieces of a secret: a comparison
 * member by member decides them as the comparison of the whole property did, and a producer this
 * run changes is always shown.
 */
import { describe, expect, it } from 'vite-plus/test';
import { computeStackDiff } from '../../../src/cli/commands/diff-recursive.js';
import { CrossStackPreview } from '../../../src/analyzer/cross-stack-preview.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import {
  inputFingerprinter,
  maskedPropertyFingerprint,
  maskedSpelledFingerprintsFor,
} from '../../../src/deployment/masked-property-fingerprints.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const HIDDEN = 'no-echo-value-1';
const TOKEN = '{{resolve:secretsmanager:db:SecretString:a::}}';
const pieceOf = (from: unknown, index = 7): unknown => ({
  'Fn::Select': [index, { 'Fn::Split': ['"', from] }],
});
const IMPORT = { 'Fn::ImportValue': 'p-res' };
const OUTPUT = { 'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'Res' } };
const join = (...parts: unknown[]): unknown => ({ 'Fn::Join': ['', parts] });

interface Member {
  source: unknown;
  recorded: unknown;
  noEcho?: true;
}
const M = (source: unknown, recorded: unknown = '***'): Member => ({ source, recorded });
const HIDDEN_PARAMETER: Member = { source: { Ref: 'Hidden' }, recorded: '***', noEcho: true };

const parameters = (hidden = HIDDEN, plain = 'plain-1', fed = TOKEN) => ({
  Hidden: { Type: 'String', NoEcho: true, Default: hidden },
  Plain: { Type: 'String', Default: plain },
  SecretFed: { Type: 'String', Default: fed },
});
const template = (
  properties: Record<string, unknown>,
  type: string,
  hidden?: string,
  queue: Record<string, unknown> = {},
  plain?: string,
  fed?: string
) =>
  ({
    Parameters: parameters(hidden, plain, fed),
    Conditions: {
      OnPlain: { 'Fn::Equals': [{ Ref: 'Plain' }, 'plain-1'] },
      OnHidden: { 'Fn::Equals': [{ Ref: 'Hidden' }, HIDDEN] },
    },
    Resources: {
      Queue: { Type: 'AWS::SQS::Queue', Properties: queue },
      R: { Type: type, Properties: properties },
    },
  }) as CloudFormationTemplate;

type Producer = 'same' | 'known' | 'unknown';
const producerState = {
  stackName: 'Producer',
  region: 'us-east-1',
  version: 16,
  lastModified: 0,
  outputs: { Res: 'arn-old', 'p-res': 'arn-old' },
  exportNames: ['p-res'],
  resources: {
    Q: { resourceType: 'AWS::SQS::Queue', physicalId: 'q', properties: {}, attributes: {} },
  },
} as unknown as StackState;
const producerTemplate = (moves: Producer) =>
  ({
    Resources: {
      Q: { Type: 'AWS::SQS::Queue', Properties: {} },
      ...(moves === 'unknown' && { New: { Type: 'AWS::SQS::Queue', Properties: {} } }),
    },
    Outputs: {
      Res: {
        Value: { same: 'arn-old', known: 'arn-new', unknown: { Ref: 'New' } }[moves],
        Export: { Name: 'p-res' },
      },
    },
  }) as unknown as CloudFormationTemplate;

const CONTAINERS = {
  map: {
    type: 'AWS::Lambda::Function',
    key: 'Environment',
    of: (values: unknown[]) => ({
      Variables: Object.fromEntries(values.map((value, i) => [`V${i}`, value])),
    }),
    at: (i: number) => ['Variables', `V${i}`],
  },
  list: {
    type: 'AWS::ECS::TaskDefinition',
    key: 'ContainerDefinitions',
    of: (values: unknown[]) => [
      { Name: 'c', Environment: values.map((Value, i) => ({ Name: `V${i}`, Value })) },
    ],
    at: (i: number) => [0, 'Environment', i, 'Value'],
  },
};

async function rowOf(
  where: keyof typeof CONTAINERS,
  members: Member[],
  over: {
    producer?: Producer;
    inputs?: false;
    hidden?: string;
    plain?: string;
    fed?: string;
    /** The record holds the hashes of the references its inputs stood for. */
    spelled?: true;
    getState?: (name: string) => void;
    now?: unknown;
    queue?: Record<string, unknown>;
    movedParameters?: ReadonlySet<string>;
    deployed?: unknown;
    recorded?: unknown;
    reverse?: true;
  } = {}
): Promise<ResourceChange> {
  const { type, key, of, at } = CONTAINERS[where];
  const deployed = over.deployed ?? of(members.map((m) => m.source));
  const inputs: Record<string, unknown> = {
    [JSON.stringify(IMPORT)]: 'arn-old',
    [JSON.stringify(OUTPUT)]: 'arn-old',
    '{"Fn::GetAtt":["Queue","Sec"]}': '***',
    '{"Fn::GetAtt":["Queue","Arn"]}': 'arn-old',
  };
  const fingerprinter = inputFingerprinter({ [key]: deployed }, {
    template: template({}, type),
    conditions: { OnPlain: true, OnHidden: true },
    parameterInput: (name: string) =>
      name === 'Plain'
        ? { kind: 'value', value: 'plain-1' }
        : { kind: 'secret', ...(name === 'SecretFed' && { spelled: TOKEN }) },
    resolve: async (node: unknown) => ({
      value: inputs[JSON.stringify(node)],
      secrets: new Map(),
    }),
  } as never);
  const stamped = over.inputs === false ? undefined : await fingerprinter(key);
  const spelled = over.spelled && (await maskedSpelledFingerprintsFor([key], fingerprinter));
  const noEcho = members.flatMap((m, i) => (m.noEcho ? [[key, ...(over.recorded ? [i, 'Environment', 0, 'Value'] : at(i))]] : []));
  const state = {
    stackName: 'S',
    region: 'us-east-1',
    version: 16,
    lastModified: 0,
    outputs: {},
    resources: {
      Queue: {
        physicalId: 'q',
        resourceType: 'AWS::SQS::Queue',
        properties: {},
        attributes: { Sec: '***', Arn: 'arn-old' },
      },
      R: {
        physicalId: 'r',
        resourceType: type,
        properties: { [key]: over.recorded ?? of(members.map((m) => m.recorded)) },
        maskedPropertyFingerprints: { [key]: maskedPropertyFingerprint(deployed) },
        ...(stamped && { maskedPropertyInputFingerprints: { [key]: stamped } }),
        ...(spelled && { maskedPropertySpelledFingerprints: spelled }),
        ...(noEcho.length > 0 && { noEchoLeaves: noEcho }),
      },
    },
  } as unknown as StackState;
  const backend = {
    listStacks: async () => [{ stackName: 'Producer', region: 'us-east-1' }],
    getState: async (name: string) => {
      over.getState?.(name);
      return name === 'Producer' ? { state: producerState, etag: 'e' } : null;
    },
  } as unknown as S3StateBackend;
  const preview = new CrossStackPreview();
  if (over.producer !== undefined) {
    await computeStackDiff(
      producerState,
      producerTemplate(over.producer),
      'us-east-1',
      'Producer',
      backend,
      new DiffCalculator(),
      { crossStackPreview: preview, recordCrossStackPreview: true }
    );
  }
  const { changes } = await computeStackDiff(
    state,
    template({ [key]: over.now ?? deployed }, type, over.hidden, over.queue, over.plain, over.fed),
    'us-east-1',
    'S',
    backend,
    new DiffCalculator(),
    {
      previewMaskedInputs: over.movedParameters === undefined,
      crossStackPreview: preview,
      ...(over.movedParameters && { parentMovedParameters: over.movedParameters }),
      ...(over.reverse && {
        canonicalizeProperties: (_: string, bag: Record<string, unknown>) => ({
          ...bag,
          ...(Array.isArray(bag[key]) && { [key]: [...(bag[key] as unknown[])].reverse() }),
        }),
      }),
    }
  );
  const row = changes.get('R')!;
  expect(JSON.stringify(row.propertyChanges ?? [])).not.toMatch(/no-echo-value/);
  return row;
}

const LEAVES: Record<string, Member> = {
  'a piece': M(pieceOf(TOKEN)),
  'a piece in a branch': M({ 'Fn::If': ['OnPlain', pieceOf(TOKEN), 'x'] }),
  'a piece in a branch of a NoEcho condition': M({ 'Fn::If': ['OnHidden', pieceOf(TOKEN), 'x'] }),
  'a piece of a NoEcho parameter': { ...M(pieceOf({ Ref: 'Hidden' }, 0)), noEcho: true },
  'a piece of a parameter that holds a secret': M(pieceOf({ Ref: 'SecretFed' })),
  'a piece beside a masked attribute in one text': M(
    join(pieceOf(TOKEN), { 'Fn::GetAtt': ['Queue', 'Sec'] })
  ),
  'a piece whose reference a Fn::Sub puts together': M(
    pieceOf({ 'Fn::Sub': ['{{resolve:secretsmanager:${N}:SecretString:a::}}', { N: 'db' }] })
  ),
};
const NEIGHBORS: Record<string, Member[]> = {
  nothing: [],
  'a literal': [M('plain', 'plain')],
  'a NoEcho parameter': [HIDDEN_PARAMETER],
  'an attribute recorded masked': [M({ 'Fn::GetAtt': ['Queue', 'Sec'] })],
  'the whole secret': [M(TOKEN, TOKEN)],
  'a piece': [M(pieceOf(TOKEN, 3))],
};

const verdictOf = (row: ResourceChange): string =>
  row.propertyChanges?.some((pc) => pc.requiresReplacement) ? 'REPLACE' : row.changeType;
const shownIn = (where: string): string => (where === 'list' ? 'REPLACE' : 'UPDATE');
const WHERE = ['map', 'list'] as const;

/** What the comparison of the whole property already showed, and no proof of a leaf takes back. */
const staysShown = (leaf: string, beside: string, inputs: false | undefined): boolean => {
  if (leaf === 'a piece of a parameter that holds a secret') {
    if (beside === 'the whole secret' || beside === 'a piece') return false;
    // Without the entry of its reference, the parameter is warned of and counts as unchanged.
    if (beside === 'an attribute recorded masked') return inputs === false;
    return inputs === false || beside === 'a NoEcho parameter';
  }
  if (beside !== 'a NoEcho parameter') return false;
  return (
    leaf === 'a piece beside a masked attribute in one text' ||
    leaf === 'a piece in a branch of a NoEcho condition' ||
    (leaf === 'a piece in a branch' && inputs === false)
  );
};

const cells = WHERE.flatMap((where) =>
  Object.keys(LEAVES).flatMap((leaf) => Object.keys(NEIGHBORS).map((beside) => ({ where, leaf, beside })))
);
it('covers every leaf, neighbor and container', () => expect(cells).toHaveLength(84));

it.each(cells)('unchanged: $leaf beside $beside in a $where', async ({ where, leaf, beside }) => {
  for (const inputs of [undefined, false] as const) {
    for (const first of [true, false]) {
      const members = first
        ? [LEAVES[leaf]!, ...NEIGHBORS[beside]!]
        : [...NEIGHBORS[beside]!, LEAVES[leaf]!];
      const expected = staysShown(leaf, beside, inputs) ? shownIn(where) : 'NO_CHANGE';
      expect(verdictOf(await rowOf(where, members, { inputs })), `${inputs} ${first}`).toBe(expected);
    }
  }
});

describe.each([
  ['Fn::ImportValue', IMPORT],
  ['Fn::GetStackOutput', OUTPUT],
])('%s', (name, read) => {
  const piece = M(pieceOf(TOKEN));
  const named = (index: number) =>
    M(pieceOf(join('{{resolve:secretsmanager:', read, ':SecretString:a::}}'), index));
  /**
   * What proves an unmoved producer unchanged, and the most state reads that takes with and
   * without the recorded inputs. Without them, one read tells whether the producer's value is a
   * reference, which the diff then names in its warning.
   */
  const rows: Array<[string, Member[], 'template' | 'inputs', [number, number]]> = [
    ['alone beside NoEcho', [M(read, 'arn-old'), HIDDEN_PARAMETER], 'template', [2, 2]],
    ['before a piece and NoEcho', [M(read, 'arn-old'), piece, HIDDEN_PARAMETER], 'template', [2, 2]],
    ['after a piece', [piece, M(read, 'arn-old'), HIDDEN_PARAMETER], 'template', [2, 2]],
    ['in a text', [M(join('x-', read), 'x-arn-old'), piece, HIDDEN_PARAMETER], 'template', [2, 2]],
    ['in a text with a secret, beside NoEcho', [M(join(read, '-', TOKEN)), HIDDEN_PARAMETER], 'inputs', [2, 2]],
    ['in a text with a secret', [M(join(read, '-', TOKEN))], 'template', [2, 3]],
    ['beside a whole secret', [M(read, 'arn-old'), M(TOKEN, TOKEN)], 'template', [1, 1]],
    ['beside a piece', [M(read, 'arn-old'), piece], 'template', [2, 2]],
    ['naming the secret of a later piece', [named(7), HIDDEN_PARAMETER], 'inputs', [3, 3]],
    ['naming the secret of the first piece', [named(0), HIDDEN_PARAMETER], 'inputs', [2, 2]],
    ['naming the secret, without NoEcho', [named(7)], name === 'Fn::ImportValue' ? 'inputs' : 'template', [3, 4]],
  ];

  it.each(rows.flatMap(([title, members, provenBy, most]) => WHERE.map((where) => ({ title, members, provenBy, most, where }))))(
    '$title in a $where',
    async ({ members, provenBy, most, where }) => {
      for (const inputs of [undefined, false] as const) {
        for (const producer of ['known', 'unknown'] as const) {
          const row = await rowOf(where, members, { producer, inputs });
          expect(verdictOf(row), `${producer} ${inputs}`).toBe(shownIn(where));
        }
        let reads = 0;
        const row = await rowOf(where, members, {
          producer: 'same',
          inputs,
          getState: (stack) => (reads += stack === 'Producer' ? 1 : 0),
        });
        const unchanged = provenBy === 'template' || inputs !== false;
        expect(verdictOf(row), `same ${inputs}`).toBe(unchanged ? 'NO_CHANGE' : shownIn(where));
        expect(reads).toBeLessThanOrEqual(most[inputs === false ? 1 : 0]!);
      }
    }
  );
});

it.each([IMPORT, OUTPUT])('shows the planned value of %j beside a text that joins it with a secret', async (read) => {
  const members = [M(join(read, '-', TOKEN)), M(read, 'arn-old')];
  const row = await rowOf('map', members, { producer: 'known' });
  const { Variables } = row.propertyChanges![0]!.newValue as { Variables: Record<string, unknown> };
  expect(Variables['V1']).toBe('arn-new');
  expect(Variables['V0']).not.toBe('***');
});

describe('one property', () => {
  it.each([
    ['OnPlain', 'NO_CHANGE'],
    ['OnHidden', 'REPLACE'],
  ])('a list chosen by %s', async (condition, expected) => {
    const { of } = CONTAINERS.list;
    const chosen = (index: number) => ({
      'Fn::If': [condition, of([{ Ref: 'Hidden' }, pieceOf(TOKEN, index)]), []],
    });
    const members = [HIDDEN_PARAMETER, M(pieceOf(TOKEN, 1))];
    const over = { deployed: chosen(1) };
    expect(verdictOf(await rowOf('list', members, over))).toBe(expected);
    expect(verdictOf(await rowOf('list', members, { ...over, now: chosen(2) }))).toBe('REPLACE');
  });

  it('a changed NoEcho value is left to the deploy, beside a piece as beside a literal', async () => {
    for (const beside of [M('plain', 'plain'), M(pieceOf(TOKEN))]) {
      const row = await rowOf('map', [HIDDEN_PARAMETER, beside], { hidden: 'no-echo-value-2' });
      expect(row.changeType).toBe('NO_CHANGE');
    }
  });

  it('a list whose items a provider reorders is decided whole', async () => {
    const items = (hidden: unknown, piece: unknown) => [
      { Name: 'a', Environment: [{ Name: 'V0', Value: hidden }] },
      { Name: 'b', Environment: [{ Name: 'V1', Value: piece }] },
    ];
    const members = [HIDDEN_PARAMETER, M(pieceOf(TOKEN))];
    const row = (reverse?: true) =>
      rowOf('list', members, {
        deployed: items({ Ref: 'Hidden' }, pieceOf(TOKEN)),
        recorded: items('***', '***'),
        ...(reverse && { reverse }),
      });
    expect(verdictOf(await row())).toBe('NO_CHANGE');
    expect(verdictOf(await row(true))).toBe('REPLACE');
  });

  it('a text a Fn::Sub puts together from another literal', async () => {
    const from = (secret: string) =>
      pieceOf({ 'Fn::Sub': ['{{resolve:secretsmanager:${N}:SecretString:a::}}', { N: secret }] });
    const now = CONTAINERS.map.of([{ Ref: 'Hidden' }, from('other')]);
    expect(verdictOf(await rowOf('map', [HIDDEN_PARAMETER, M(from('db'))], { now }))).toBe('UPDATE');
  });
});

describe('a changed value of a plain parameter', () => {
  const PLAIN = { Ref: 'Plain' };
  const named = pieceOf(join('{{resolve:secretsmanager:', PLAIN, ':SecretString:a::}}'));
  it.each<[string, Member]>([
    ['names the secret of a piece', M(named)],
    ['stands in a text with a secret', M(join(PLAIN, '-', TOKEN))],
    ['stands in a text with a piece', M(join(PLAIN, pieceOf(TOKEN)))],
  ])('%s', async (_, member) => {
    for (const where of WHERE) {
      for (const beside of [[], [HIDDEN_PARAMETER], [M(pieceOf(TOKEN)), HIDDEN_PARAMETER]]) {
        const members = [member, ...beside];
        expect(verdictOf(await rowOf(where, members))).toBe('NO_CHANGE');
        expect(verdictOf(await rowOf(where, members, { plain: 'plain-2' }))).toBe(shownIn(where));
      }
    }
  });
});

const BESIDE: Record<string, Member> = {
  attribute: M({ 'Fn::GetAtt': ['Queue', 'Arn'] }, 'arn-old'),
  plain: M({ Ref: 'Plain' }, 'plain-1'),
  secret: M(TOKEN, TOKEN),
  piece: M(pieceOf(TOKEN, 3)),
  literal: M('x', 'x'),
  NoEcho: HIDDEN_PARAMETER,
};
it.each(WHERE)('a piece of a parameter that holds a secret, beside every mix of members in a %s', async (where) => {
  const names = Object.keys(BESIDE);
  const moved = TOKEN.replace(':db:', ':other:');
  for (let mix = 0; mix < 2 ** names.length; mix++) {
    const beside = names.filter((_, i) => mix & (1 << i));
    const has = (...any: string[]) => any.some((name) => beside.includes(name));
    const rest = beside.map((name) => BESIDE[name]!);
    const unprovable = (index: number) =>
      has('NoEcho') || (has('attribute', 'plain') && (has('piece') || index === 7));
    for (const index of [0, 7]) {
      const leaf = M(pieceOf({ Ref: 'SecretFed' }, index));
      for (const members of [[leaf, ...rest], [...rest, leaf]]) {
        const verdict = async (over: Parameters<typeof rowOf>[2]): Promise<string> =>
          verdictOf(await rowOf(where, members, over));
        const at = `${beside} ${index}`;
        // A record of this cdkd tells the reference the parameter held; an older one does not.
        expect(await verdict({ spelled: true, fed: moved }), at).toBe(shownIn(where));
        const unchanged = unprovable(index) ? shownIn(where) : 'NO_CHANGE';
        // It also tells what the whole value was written from, where nothing but text goes in.
        const told = has('NoEcho', 'attribute') ? unchanged : 'NO_CHANGE';
        expect(await verdict({ spelled: true }), at).toBe(told);
        const older = unprovable(index) || !has('secret', 'piece') ? shownIn(where) : 'NO_CHANGE';
        expect(await verdict({}), at).toBe(older);
        expect(await verdict({ fed: moved }), at).toBe(older);
      }
    }
  }
});

describe('an input this run moves inside the stack', () => {
  const ARN = { 'Fn::GetAtt': ['Queue', 'Arn'] };
  const piece = M(pieceOf(TOKEN));
  const readers = (read: unknown, recorded: string): Array<[string, Member[]]> => [
    ['beside a piece', [M(read, recorded), piece]],
    ['beside a piece and NoEcho', [M(read, recorded), piece, HIDDEN_PARAMETER]],
    ['in a text with a secret', [M(join(read, '-', TOKEN))]],
    ['in a text with a secret, beside NoEcho', [M(join(read, '-', TOKEN)), HIDDEN_PARAMETER]],
  ];

  it.each(readers(ARN, 'arn-old'))('an attribute of a resource it replaces: %s', async (_, members) => {
    for (const where of WHERE) {
      expect(verdictOf(await rowOf(where, members))).toBe('NO_CHANGE');
      const queue = { QueueName: 'renamed' };
      expect(verdictOf(await rowOf(where, members, { queue }))).toBe(shownIn(where));
    }
  });

  it.each([
    ...readers({ Ref: 'Plain' }, 'plain-1'),
    ['under a condition', [M({ 'Fn::If': ['OnPlain', pieceOf(TOKEN), 'x'] }), HIDDEN_PARAMETER]] as [string, Member[]],
  ])('a parameter the parent stack moves: %s', async (_, members) => {
    for (const where of WHERE) {
      const row = await rowOf(where, members, { movedParameters: new Set(['Plain']) });
      expect(verdictOf(row)).toBe(shownIn(where));
    }
  });
});
