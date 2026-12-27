/**
 * What a deploy says, sends, reads and saves when a secret moves: a reader left behind is named, a
 * refusal names a change that works, and a deploy that changes nothing costs nothing.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

const VALUES: Record<string, string> = vi.hoisted(() => ({}));
const KMS = vi.hoisted(() => ({ down: false }));
const ROTATED = vi.hoisted(() => 'deltadelta-deltaone');
const CALLS = vi.hoisted(() => ({ lookups: 0, kms: 0 }));
const WARNED = vi.hoisted(() => [] as string[]);

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: (text: string) => void WARNED.push(text),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async ({ input }: { input: { SecretId: string; VersionId?: string } }) => {
        CALLS.lookups++;
        const rotated = VALUES[input.SecretId] === ROTATED && input.VersionId?.endsWith('1') !== true;
        return {
          SecretString: VALUES[input.SecretId] === ROTATED && !rotated ? 'alphaalpha-alphaone' : VALUES[input.SecretId],
          ARN: `arn:${input.SecretId}`,
          VersionId: `00000000-0000-4000-8000-00000000000${rotated ? 2 : 1}`,
        };
      },
    },
  }),
}));
vi.mock('@aws-sdk/client-kms', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  const { createHmac } = await import('node:crypto');
  class FakeKMSClient {
    async send(command: { input: { Message?: Uint8Array } }): Promise<unknown> {
      CALLS.kms++;
      if (command.input.Message === undefined) {
        throw Object.assign(new Error('no key'), { name: 'NotFoundException' });
      }
      if (KMS.down) throw Object.assign(new Error('no'), { name: 'AccessDeniedException' });
      return {
        KeyId: 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555',
        Mac: new Uint8Array(createHmac('sha256', 'k').update(command.input.Message).digest()),
      };
    }
    destroy(): void {}
  }
  return { ...actual, KMSClient: FakeKMSClient };
});

import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { CHILD, PARENT, secretSplitHarness, type Harness } from './_secret-split-harness.js';

const FIRST = 'alphaalpha-alphaone';
Object.assign(VALUES, { db: FIRST, other: 'bravobravo-bravotwo' });

type Stack = readonly [parent: object, child?: object];
const reference = (name: string): string => `{{resolve:secretsmanager:${name}}}`;
const attr = (id: string, name: string): object => ({ 'Fn::GetAtt': [id, name] });
const ssm = (Value: unknown, Description = 'a'): object => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', Value, Description },
});
const custom = (properties: object = {}): object => ({
  Type: 'Custom::Token',
  Properties: { ServiceToken: 'arn:f', Which: 'db', ...properties },
});
const nested = (url: string, In: unknown): object => ({
  Type: 'AWS::CloudFormation::Stack',
  Properties: { TemplateURL: `https://s3.amazonaws.com/b/${url}.json`, Parameters: { In } },
});
const NO_ECHO = { Parameters: { In: { Type: 'String', NoEcho: true } } };

const started = ({ kms = true, readsBack = false }): Harness => {
  VALUES['db'] = FIRST;
  KMS.down = !kms;
  WARNED.length = 0;
  const h = secretSplitHarness();
  h.readsBack = readsBack;
  h.echo = (properties) =>
    'Value' in properties
      ? { ...properties, Alias: properties['Value'], Url: `https://h/${String(properties['Value'])}` }
      : properties;
  h.noEchoData = (properties) => ({ Secret: VALUES[String(properties['Which'])] });
  return h;
};
/** The error of a deploy, `''` where it succeeds. */
const run = async (h: Harness, [parent, child]: Stack, options: object = {}): Promise<string> => {
  WARNED.length = 0;
  try {
    await h.deploy(
      parent as CloudFormationTemplate,
      { captureObservedState: true, ...options },
      child as CloudFormationTemplate
    );
    return '';
  } catch (error) {
    const texts: string[] = [];
    for (let at = error as Error | undefined; at; at = at.cause as Error | undefined) {
      texts.push(at.message);
    }
    return texts.join(' <- ');
  }
};
const valueOf = (h: Harness, id: string): unknown => h.live.get(id)?.['Value'];
const expectNoSecret = (h: Harness): void =>
  expect(JSON.stringify([...h.states.values()].map(({ resources, outputs }) => [resources, outputs]))).not.toMatch(
    /(?:alpha|bravo|delta)[a-z]+/
  );
const cross = <A, B>(as: readonly A[], bs: readonly B[]): Array<A & B> =>
  as.flatMap((a) => bs.map((b) => ({ ...a, ...b })));
const each = <K extends string, V>(key: K, values: readonly V[]): Array<Record<K, V>> =>
  values.map((value) => ({ [key]: value }) as Record<K, V>);

/** The parent passes a secret in, the child's K holds it, an output gives it back to Y. */
const PASSED: Record<string, (which: string) => { value: unknown; parameters?: object }> = {
  reference: (which) => ({ value: reference(which) }),
  noecho: (which) => ({
    value: { Ref: 'S' },
    parameters: { S: { Type: 'String', NoEcho: true, Default: VALUES[which]! } },
  }),
};
const SHAPES: Record<string, (value: unknown) => unknown> = {
  whole: (value) => value,
  base64: (value) => ({ 'Fn::Base64': value }),
};
const OUTPUTS: Record<string, unknown> = {
  attribute: attr('K', 'Value'),
  chain: attr('K2', 'Value'),
  parameter: { Ref: 'In' },
};
/** What stands beside Y in the parent: a second reader the change adds, or a reader of Y. */
const BESIDE: Record<string, (late: boolean) => object> = {
  nothing: () => ({}),
  'a new reader': (late) => (late ? { N: ssm(attr('Child', 'Outputs.O')) } : {}),
  'a reader of Y': () => ({ N: ssm(attr('Y', 'Url')) }),
};
const EVENTS = ['edit', 'edit, K lost', 'edit, Y lost', 'edit, Y refused', 'move', 'move, K refused'];
const ROWS = cross(
  cross(each('passed', Object.keys(PASSED)), each('shape', Object.keys(SHAPES))),
  cross(
    cross(
      cross(each('output', Object.keys(OUTPUTS)), each('beside', Object.keys(BESIDE))),
      each('kms', [true, false])
    ),
    cross(each('noRollback', [true, false]), each('event', EVENTS))
  )
);
const through = (row: (typeof ROWS)[number], which: string, edit: string, late = false): Stack => {
  const { value, parameters } = PASSED[row.passed]!(which);
  return [
    {
      ...(parameters && { Parameters: parameters }),
      Resources: {
        Child: nested(edit, value),
        Y: ssm(attr('Child', 'Outputs.O')),
        ...BESIDE[row.beside]!(late),
      },
    },
    {
      Parameters: { In: { Type: 'String', ...(parameters && { NoEcho: true }) } },
      Resources: {
        K: ssm(SHAPES[row.shape]!({ Ref: 'In' }), edit),
        K2: ssm(attr('K', 'Value')),
      },
      Outputs: { O: { Value: OUTPUTS[row.output] } },
    },
  ];
};

it.each(ROWS)(
  'a nested output beside $beside: $event, $passed, $shape, $output, KMS $kms, noRollback $noRollback',
  async (row) => {
    const [edit, failure] = row.event.split(', ');
    const h = started(row);
    expect(await run(h, through(row, 'db', 'a'))).toBe('');
    // An edit of K sends the whole resource, with a secret rotated since.
    if (edit === 'edit') VALUES['db'] = ROTATED;
    const target = through(row, edit === 'move' ? 'other' : 'db', edit === 'move' ? 'a' : 'b', true);
    const said: string[] = [];
    if (failure !== undefined) {
      const [id, how] = failure.split(' ') as [string, string];
      (how === 'lost' ? h.appliedThenFailed : h.refused).add(id);
      expect(await run(h, target, { noRollback: row.noRollback })).not.toBe('');
      said.push(...WARNED);
      h.appliedThenFailed.clear();
      h.refused.clear();
      expectNoSecret(h);
    }
    for (let deploys = 0; deploys < 4; deploys++) {
      expect(await run(h, target)).toBe('');
      said.push(...WARNED);
      expectNoSecret(h);
    }
    // Without the MAC key nothing shows that a NoEcho value stayed, so it is sent each time.
    if (row.kms || row.passed !== 'noecho') expect(h.sent).toEqual([]);
    const secret = edit === 'move' ? VALUES['other']! : ROTATED;
    const shown = (value: string): string =>
      row.shape === 'base64' ? Buffer.from(value).toString('base64') : value;
    for (const [id, wanted] of [
      ['K', shown(secret)],
      ['K2', shown(secret)],
      ['Y', row.output === 'parameter' ? secret : shown(secret)],
      ...(row.beside === 'a new reader'
        ? [['N', row.output === 'parameter' ? secret : shown(secret)] as const]
        : []),
    ] as const) {
      if (valueOf(h, id) === wanted) continue;
      expect(said.some((text) => text.startsWith(`${id}: Value was not sent`)), `${id} is stale without a word`).toBe(true);
    }
  }
);

interface Chained {
  /** The named resources take a changed property. */
  build: (changed: readonly string[]) => Stack;
  told: readonly string[];
  says: RegExp;
}
const note = (changed: readonly string[], id: string): string => (changed.includes(id) ? 'b' : 'a');
const nonce = (changed: readonly string[], id: string): object => (changed.includes(id) ? { Nonce: 'n' } : {});
const secretInside = (changed: readonly string[]): object => ({
  ...NO_ECHO,
  Resources: { P: ssm({ Ref: 'In' }, note(changed, 'P')) },
  Outputs: { O: { Value: attr('P', 'Alias') } },
});
const CHAINS: Record<string, Chained> = {
  'two custom resources': {
    build: (changed) => [
      {
        Resources: {
          C: custom(nonce(changed, 'C')),
          Q: custom({ In: attr('C', 'Secret'), ...nonce(changed, 'Q') }),
          R: ssm(attr('Q', 'Secret'), note(changed, 'R')),
        },
      },
    ],
    told: ['C'],
    says: /deploy a change to C in the SAME run as R\b/,
  },
  'a custom resource whose secret a nested stack gives back': {
    build: (changed) => [
      {
        Resources: {
          C: custom(nonce(changed, 'C')),
          Child: nested(note(changed, 'P'), attr('C', 'Secret')),
          R: ssm(attr('Child', 'Outputs.O'), note(changed, 'R')),
        },
      },
      secretInside(changed),
    ],
    told: ['C', 'P'],
    says: /change a property of the nested stack's producer .* in the same deploy a property of C\b/,
  },
};
it.each(Object.entries(CHAINS))('a refusal behind %s names a change that works', async (_name, { build, told, says }) => {
  const h = started({});
  expect(await run(h, build([]))).toBe('');
  const refusal = await run(h, build(['R']));
  expect(refusal).toMatch(/Cannot resolve \S+ for R\b/);
  expect(refusal).toMatch(says);
  expect(await run(h, build(['R', ...told]))).toBe('');
  expect(valueOf(h, 'R')).toBe(FIRST);
  expectNoSecret(h);
  expect(await run(h, build(['R', ...told]))).toBe('');
  expect(h.sent).toEqual([]);
});

const FIELDS = /secretResends|[oO]utputGenerations/;
const PLAIN: Stack = [
  { Resources: { Child: nested('a', 'public'), Y: ssm(attr('Child', 'Outputs.O')) } },
  {
    Parameters: { In: { Type: 'String' } },
    Resources: { K: ssm({ Ref: 'In' }), C: custom() },
    Outputs: { O: { Value: attr('K', 'Value') }, P: { Value: attr('C', 'Which') } },
  },
];
const SECRET = through({ ...ROWS[0]!, passed: 'reference', shape: 'whole', output: 'chain' }, 'db', 'a');

it('a stack without a secret records none of the marks', async () => {
  const h = started({});
  // Its handler declares nothing NoEcho.
  h.noEchoData = () => undefined;
  expect(await run(h, PLAIN)).toBe('');
  h.refused.add('Y');
  const [parent, child] = structuredClone(PLAIN) as [Record<string, any>, Record<string, any>];
  parent['Resources'].Y.Properties.Description = 'b';
  child['Resources'].K.Properties.Description = 'b';
  parent['Resources'].Child.Properties.TemplateURL = 'https://s3.amazonaws.com/b/b.json';
  expect(await run(h, [parent, child], { noRollback: true })).not.toBe('');
  h.refused.clear();
  expect(await run(h, [parent, child])).toBe('');
  expect(JSON.stringify([...h.states.values()])).not.toMatch(FIELDS);
});

it('records that an older cdkd wrote without the marks: nothing is sent until something changes', async () => {
  const h = started({});
  expect(await run(h, SECRET)).toBe('');
  for (const state of h.states.values()) {
    delete state.outputGenerations;
    for (const record of Object.values(state.resources)) delete record.nestedOutputGenerations;
  }
  expect(await run(h, SECRET)).toBe('');
  expect(h.sent).toEqual([]);
  VALUES['db'] = ROTATED;
  const edited = through({ ...ROWS[0]!, passed: 'reference', shape: 'whole', output: 'chain' }, 'db', 'b');
  for (let deploys = 0; deploys < 3; deploys++) expect(await run(h, edited)).toBe('');
  expect(['K', 'K2', 'Y'].map((id) => valueOf(h, id))).toEqual([ROTATED, ROTATED, ROTATED]);
  expect(h.sent).toEqual([]);
});

it.each(cross(each('passed', Object.keys(PASSED)), each('output', Object.keys(OUTPUTS))))(
  'an unchanged deploy sends, saves and looks up nothing: $passed, $output',
  async ({ passed, output }) => {
    const h = started({});
    const stack = through({ ...ROWS[0]!, passed, output }, 'db', 'a');
    for (let deploys = 0; deploys < 2; deploys++) expect(await run(h, stack)).toBe('');
    const written = (): string => JSON.stringify([...h.states]).replace(/"lastModified":\d+/g, '');
    const before = written();
    h.saves = 0;
    h.reads = 0;
    CALLS.lookups = 0;
    CALLS.kms = 0;
    expect(await run(h, stack)).toBe('');
    expect(h.sent).toEqual([]);
    // A nested stack given a NoEcho value always runs, and its parent then saves.
    expect(h.saves).toBe(passed === 'noecho' ? 1 : 0);
    // Each stack's record and journal; a MAC per NoEcho parameter.
    expect(h.reads).toBe(6);
    expect(CALLS).toEqual({ lookups: 0, kms: passed === 'noecho' ? 1 : 0 });
    expect(written()).toBe(before);
  }
);

const select = (index: number, delimiter: string, value: unknown): object => ({
  'Fn::Select': [index, { 'Fn::Split': [delimiter, value] }],
});

it.each(['one stack', 'a nested stack'])(
  'a rollback puts back a cut of three characters, and the next deploy sends nothing: %s',
  async (where) => {
    const h = started({ readsBack: true });
    const inChild = where === 'a nested stack';
    const flat = (index: number, edit: string): Stack => {
      const owner = {
        Resources: {
          P: ssm({ 'Fn::Sub': ['s-${V}', { V: reference('db') }] }, edit),
          R: ssm(select(index, 'a', attr('P', 'Alias'))),
        },
      };
      if (!inChild) return [owner];
      return [
        { Resources: { Child: nested(`${index}${edit}`, 'public') } },
        { Parameters: { In: { Type: 'String' } }, ...owner },
      ];
    };
    expect(await run(h, flat(1, 'a'))).toBe('');
    const before = valueOf(h, 'R');
    h.appliedThenFailed.add('R');
    expect(await run(h, flat(6, 'b'), { noRollback: true })).not.toBe('');
    h.appliedThenFailed.clear();
    expect(valueOf(h, 'R')).not.toBe(before);
    await h.rollback({ revertFailed: true });
    expect(valueOf(h, 'R')).toBe(before);
    expect(await run(h, flat(1, 'a'))).toBe('');
    expect(h.sent).toEqual([]);
    expect(valueOf(h, 'R')).toBe(before);
    expect(await run(h, flat(1, 'a'))).toBe('');
    expect(h.sent).toEqual([]);
    expectNoSecret(h);
  }
);

it.each(
  cross(
    cross(each('kms', [true, false]), each('text', ['whole', 'joined'])),
    each('attribute', ['Value', 'Alias'])
  )
)(
  'a nested output cut elsewhere and back again: $text, $attribute, KMS $kms',
  async ({ kms, text, attribute }) => {
    const h = started({ kms });
    const stack = (index: number): Stack => [
      {
        Resources: {
          Child: nested(String(index), reference('db')),
          R: ssm(attr('Child', 'Outputs.O')),
        },
      },
      {
        ...NO_ECHO,
        Resources: { P: ssm(text === 'whole' ? { Ref: 'In' } : { 'Fn::Sub': 's-${In}' }) },
        Outputs: { O: { Value: select(index, 'a', attr('P', attribute)) } },
      },
    ];
    expect(await run(h, stack(1))).toBe('');
    const before = valueOf(h, 'R');
    // The child is not sent, so only its record gives the piece of `Alias`.
    expect(await run(h, stack(6))).toBe('');
    expect(valueOf(h, 'R')).toBe(FIRST.split('a')[6]);
    const back = await run(h, stack(1));
    expect([back, valueOf(h, 'R')]).toEqual(['', before]);
    expectNoSecret(h);
  }
);

it.each(
  cross(
    cross(each('passed', Object.keys(PASSED)), each('shape', Object.keys(SHAPES))),
    cross(each('output', Object.keys(OUTPUTS)), each('kms', [true, false]))
  )
)(
  'a change beside the secret in a nested stack sends that alone: $passed, $shape, $output, KMS $kms',
  async (row) => {
    // Without the MAC key nothing shows that a NoEcho value stayed.
    if (row.passed === 'noecho' && !row.kms) return;
    const h = started(row);
    const stack = (edit: string): Stack => {
      const [parent, child] = through({ ...ROWS[0]!, ...row }, 'db', edit) as [
        Stack[0],
        { Resources: Record<string, object> },
      ];
      child.Resources['K'] = ssm(SHAPES[row.shape]!({ Ref: 'In' }));
      child.Resources['L'] = ssm('public', edit);
      return [parent, child];
    };
    expect(await run(h, stack('a'))).toBe('');
    expect(await run(h, stack('b'))).toBe('');
    expect(h.sent).toEqual(['update L']);
  }
);

it('a reader of a nested output beside its own rotated secret is sent with a change beside it', async () => {
  const h = started({});
  const stack = (edit: string): Stack => [
    {
      Resources: {
        Child: nested(edit, reference('other')),
        Y: ssm({ 'Fn::Join': ['/', [attr('Child', 'Outputs.O'), reference('db')]] }),
      },
    },
    {
      ...NO_ECHO,
      Resources: { K: ssm({ Ref: 'In' }), L: ssm('public', edit) },
      Outputs: { O: { Value: attr('K', 'Value') } },
    },
  ];
  expect(await run(h, stack('a'))).toBe('');
  VALUES['db'] = ROTATED;
  expect(await run(h, stack('b'))).toBe('');
  expect(h.sent).toEqual(['update L', 'update Y']);
  expect(valueOf(h, 'Y')).toBe(`${VALUES['other']}/${ROTATED}`);
  expect(await run(h, stack('b'))).toBe('');
  expect(h.sent).toEqual([]);
  expectNoSecret(h);
});

it.each(['Alias', 'Url'])(
  'the step a warning names reaches every reader of %s, also after a retry was rolled back',
  async (attribute) => {
    const h = started({ readsBack: true });
    const stack = (which: string, edit = 'a'): Stack => {
      const { value, parameters } = PASSED['noecho']!(which);
      return [
        {
          Parameters: parameters,
          Resources: {
            Child: nested(edit, value),
            Y: ssm(attr('Child', 'Outputs.O')),
            N: ssm(attr('Child', 'Outputs.O')),
          },
        },
        {
          ...NO_ECHO,
          Resources: { K: ssm({ Ref: 'In' }, edit) },
          Outputs: { O: { Value: attr('K', attribute) } },
        },
      ];
    };
    expect(await run(h, stack('db'))).toBe('');
    h.refused.add('Y');
    expect(await run(h, stack('other'), { noRollback: true })).not.toBe('');
    h.refused.clear();
    for (let retries = 0; retries < 2; retries++) {
      expect(await run(h, stack('other'))).toBe('');
      expect(h.sent).toEqual([]);
      expect(WARNED.join(' ')).toMatch(/Y: Value was not sent.*change a property of /);
    }
    expect(await run(h, stack('other', 'b'))).toBe('');
    expect(h.sent.sort()).toEqual(['update K', 'update N', 'update Y']);
    const wanted = attribute === 'Url' ? `https://h/${VALUES['other']}` : VALUES['other'];
    expect([valueOf(h, 'Y'), valueOf(h, 'N')]).toEqual([wanted, wanted]);
    expect(await run(h, stack('other', 'b'))).toBe('');
    expect(h.sent).toEqual([]);
    expectNoSecret(h);
  }
);

it.each([
  ['with the KMS key', true],
  ['without the KMS key', false],
])('a reader of a nested output beside its own changed NoEcho parameter is sent (%s)', async (_, kms) => {
  const h = started({ kms });
  const stack = (own: string, edit: string): Stack => [
    {
      Parameters: { S: { Type: 'String', NoEcho: true, Default: FIRST }, Own: { Type: 'String', NoEcho: true, Default: own } },
      Resources: {
        Child: nested(edit, { Ref: 'S' }),
        Y: ssm({ 'Fn::Join': ['/', [attr('Child', 'Outputs.O'), { Ref: 'Own' }]] }),
      },
    },
    {
      ...NO_ECHO,
      Resources: { K: ssm({ Ref: 'In' }), L: ssm('public', edit) },
      Outputs: { O: { Value: attr('K', 'Value') } },
    },
  ];
  expect(await run(h, stack('ownsecret-one', 'a'))).toBe('');
  expect(await run(h, stack('ownsecret-two', 'b'))).toBe('');
  expect(valueOf(h, 'Y')).toBe(`${FIRST}/ownsecret-two`);
  expectNoSecret(h);
});

it.each([false, true])(
  'an unfinished nested stack that is owed a custom resource value: %s',
  async (noRollback) => {
    const h = started({});
    const stack = (which: string, edit: string, own = edit): Stack => [
      {
        Resources: {
          C: custom({ Which: which, Own: own }),
          Child: nested(edit, attr('C', 'Secret')),
        },
      },
      { ...NO_ECHO, Resources: { K: ssm({ Ref: 'In' }, edit), L: ssm('public', edit) } },
    ];
    expect(await run(h, stack('db', 'a'))).toBe('');
    h.refused.add('L');
    expect(await run(h, stack('other', 'b'), { noRollback: true })).not.toBe('');
    h.refused.clear();
    const said: string[] = [];
    for (let deploys = 0; deploys < 3; deploys++) {
      const error = await run(h, stack('other', 'a', 'b'), { noRollback });
      said.push(`${error === '' ? 'ok' : 'refused'}: ${[error, ...WARNED].join(' ')}`);
      expect(h.sent.filter((s) => / (K|L)$/.test(s))).toEqual([]);
    }
    expect(said[0]).toMatch(/^ok:.*left the update of this nested stack unfinished.*in one deploy/s);
    for (const later of said.slice(1)) {
      expect(later).toMatch(/^ok:.*Child: Parameters was not sent: cdkd cannot read C\.Secret again.*change a property of C in the next deploy/s);
    }
    expect(await run(h, stack('other', 'c'))).toBe('');
    expect(valueOf(h, 'K')).toBe(VALUES['other']);
    expect(await run(h, stack('other', 'c'))).toBe('');
    expect(h.sent).toEqual([]);
    expectNoSecret(h);
  }
);
