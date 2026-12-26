/**
 * A producer P takes a value from a source, R reads P through an attribute, Z reads R. Whatever
 * fails, is killed, is rolled back or is written another way on the way: a deploy that ends in
 * success leaves every reader with what a new stack gets, one that does not names the reader, and
 * no record holds the secret.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

const VALUES: Record<string, string> = vi.hoisted(() => ({}));
const KMS = vi.hoisted(() => ({ down: false }));
const ROTATED = vi.hoisted(() => 'deltadelta-deltaone');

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
import { PARENT, secretSplitHarness, type Harness } from './_secret-split-harness.js';


Object.assign(VALUES, {
  db: 'alphaalpha-alphaone',
  other: 'bravobravo-bravotwo',
  beside: 'gammagamma-gammaone',
});
type Which = 'db' | 'other';
interface Written {
  value: unknown;
  parameters?: object;
  resources?: object;
  more?: object;
}
const reference = (name: string): string => `{{resolve:secretsmanager:${name}}}`;
const select = (index: number, delimiter: string, value: unknown): unknown => ({
  'Fn::Select': [index, { 'Fn::Split': [delimiter, value] }],
});
const parameter = (Default: string, NoEcho = false): Written => ({
  value: { Ref: 'In' },
  parameters: { In: { Type: 'String', Default, ...(NoEcho && { NoEcho }) } },
});
const SOURCES = {
  'a NoEcho parameter': (which: Which) => parameter(VALUES[which]!, true),
  'a reference': (which: Which): Written => ({ value: reference(which) }),
  'custom resource data': (which: Which): Written => ({
    value: { 'Fn::GetAtt': ['C', 'Secret'] },
    resources: { C: { Type: 'Custom::Token', Properties: { ServiceToken: 'arn:f', Which: which } } },
  }),
};
type Source = keyof typeof SOURCES;
const PRODUCED: Record<string, (value: unknown) => unknown> = {
  'the value': (value) => value,
  'a piece of it': (value) => select(1, '-', value),
  'public text beside it': (value) => ({ 'Fn::Join': ['|', [{ Ref: 'AWS::Region' }, value]] }),
  'the value beside a secret': (value) => ({ 'Fn::Join': ['-', [value, reference('beside')]] }),
};
const ssm = (Value: unknown, Description = 'a'): object => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', Value, Description },
});
const attr = (id: string, name: string): object => ({ 'Fn::GetAtt': [id, name] });
const cross = <A, B>(as: readonly A[], bs: readonly B[]): Array<A & B> =>
  as.flatMap((a) => bs.map((b) => ({ ...a, ...b })));
const each = <K extends string, V>(key: K, values: readonly V[]): Array<Record<K, V>> =>
  values.map((value) => ({ [key]: value }) as Record<K, V>);

const started = (row: { kms: boolean; readsBack: boolean }): Harness => {
  const h = secretSplitHarness();
  h.readsBack = row.readsBack;
  h.echo = (properties) =>
    'Value' in properties
      ? { ...properties, Alias: properties['Value'], Url: `https://h/${String(properties['Value'])}` }
      : properties;
  h.noEchoData = (properties) => ({ Secret: VALUES[String(properties['Which'])] });
  KMS.down = !row.kms;
  return h;
};
/** The error of a deploy, or what it says it left unsent; `''` where it sent everything. */
const run = async (
  h: Harness,
  template: object,
  child?: object,
  options: object = {}
): Promise<string> => {
  WARNED.length = 0;
  try {
    await h.deploy(template as CloudFormationTemplate, { captureObservedState: true, ...options }, child as CloudFormationTemplate);
    return WARNED.filter((text) => / was not sent: cdkd cannot read /.test(text)).join('\n');
  } catch (error) {
    const texts: string[] = [];
    for (let at = error as Error | undefined; at; at = at.cause as Error | undefined) texts.push(at.message);
    return texts.join(' <- ');
  }
};
const held = (h: Harness, ids: readonly string[]): unknown[] => ids.map((id) => h.live.get(id)?.['Value']);
const NAMED = /Cannot resolve \S+ for [PRZN]\b|needs a credential|holds only as \*\*\*|[PRZN]: \w+ was not sent: /;
/** Changes one property of each resource a refusal names as the one to change. */
const asTold = (refusal: string, template: object): object => {
  const told =
    /change to ([\w, ]+) in the SAME run/.exec(refusal)?.[1] ??
    /change a property of ([\w, ]+?) in the (?:same|next) deploy/.exec(refusal)?.[1];
  expect(told, refusal).toBeDefined();
  const { Resources, ...rest } = structuredClone(template) as {
    Resources: Record<string, { Type: string; Properties: Record<string, unknown> }>;
  };
  for (const id of told!.split(', ')) {
    const { Type, Properties } = Resources[id]!;
    Properties[Type.startsWith('Custom::') ? 'Nonce' : 'Description'] = 'again';
  }
  return { ...rest, Resources };
};
const expectNoSecret = (h: Harness): void =>
  expect(JSON.stringify([...h.states.values()].map(({ resources, outputs }) => [resources, outputs]))).not.toMatch(/(?:alpha|bravo|gamma|delta)[a-z]+/);

/** After `result`, does what a refusal says, and then expects an unchanged deploy to send nothing. */
const settles = async (
  h: Harness,
  result: string,
  [parent, child]: readonly [object, object?],
  readers: readonly string[]
): Promise<void> => {
  expectNoSecret(h);
  let deployed: readonly [object, object?] = [parent, child];
  if (result !== '') {
    expect(result).toMatch(NAMED);
    // Each reader it is about is named.
    expect(readers.some((id) => new RegExp(`\\b${id}\\b`).test(result))).toBe(true);
    if (child === undefined) deployed = [asTold(result, parent)];
    else {
      expect(result).toMatch(/change a property of the (nested stack's producer|resource inside|resource .* that supplies)/);
      const again = structuredClone(child) as {
        Resources: Record<string, { Properties: Record<string, unknown> }>;
      };
      again.Resources['P']!.Properties['Description'] = 'again';
      const row = structuredClone(parent) as {
        Resources: Record<string, { Properties: Record<string, unknown> }>;
      };
      row.Resources['Child']!.Properties['TemplateURL'] = 'https://s3.amazonaws.com/b/d.json';
      deployed = [row, again];
    }
    expect(await run(h, ...deployed)).toBe('');
    expectNoSecret(h);
  }
  expect(await run(h, ...deployed)).toBe('');
  // A reader of a nested output may be sent the same value once more.
  if (child !== undefined && h.sent.length > 0) {
    expect(h.sent.every((op) => /^update [RN]$/.test(op))).toBe(true);
    expect(await run(h, ...deployed)).toBe('');
  }
  expect(h.sent).toEqual([]);
};

const FACTS = cross(each('kms', [true, false]), each('readsBack', [true, false]));
const FLOWS = cross(
  cross(FACTS, each('source', Object.keys(SOURCES) as Source[])),
  cross(each('produced', Object.keys(PRODUCED)), each('attribute', ['Value', 'Alias']))
);
const chain = (row: (typeof FLOWS)[number], which: Which): object => {
  const { value, parameters, resources } = SOURCES[row.source](which);
  return {
    ...(parameters && { Parameters: parameters }),
    Resources: { ...resources, P: ssm(PRODUCED[row.produced]!(value)), R: ssm(attr('P', row.attribute)), Z: ssm(attr('R', 'Value')) },
  };
};
const expected = async (row: (typeof FLOWS)[number], which: Which): Promise<unknown[]> => {
  const fresh = started(row);
  expect(await run(fresh, chain(row, which))).toBe('');
  return held(fresh, ['P', 'R', 'Z']);
};

/** Without the MAC key nothing records that a send began, and AWS already shows the new value. */
const killedUnseen = (event: string, row: (typeof FLOWS)[number]): boolean =>
  event === 'P killed' &&
  !row.kms &&
  row.readsBack &&
  row.source === 'a NoEcho parameter' &&
  row.attribute === 'Alias';

const EVENTS = ['P lost', 'P killed', 'R refused', 'R lost', 'R killed', 'Z refused', 'Z lost'];
describe.each(EVENTS)('%s', (event) => {
  it.each(cross(FLOWS, each('noRollback', [true, false])))(
    'then the retry: KMS $kms, readback $readsBack, $source, $produced, $attribute, noRollback $noRollback',
    async (row) => {
      const right = await expected(row, 'other');
      const h = started(row);
      await run(h, chain(row, 'db'));
      const [id, kind] = event.split(' ') as [string, string];
      if (kind === 'refused') h.refused.add(id);
      else if (kind === 'lost') h.appliedThenFailed.add(id);
      else h.killedAfter = id;
      await run(h, chain(row, 'other'), undefined, { noRollback: row.noRollback });
      h.refused.clear();
      h.appliedThenFailed.clear();
      delete h.killedAfter;
      const retried = await run(h, chain(row, 'other'));
      expectNoSecret(h);
      if (killedUnseen(event, row)) {
        const old = await expected(row, 'db');
        expect(held(h, ['P', 'R', 'Z'])).toEqual([right[0], old[1], old[2]]);
        const nudged = asTold('change to P in the SAME run', chain(row, 'other'));
        expect(await run(h, nudged)).toBe('');
        expect(held(h, ['P', 'R', 'Z'])).toEqual(right);
      } else if (retried === '') expect(held(h, ['P', 'R', 'Z'])).toEqual(right);
      else {
        expect(retried).toMatch(NAMED);
        expect(await run(h, asTold(retried, chain(row, 'other')))).toBe('');
        expect(held(h, ['P', 'R', 'Z'])).toEqual(right);
        expectNoSecret(h);
      }
    }
  );
});

it.each(cross(FLOWS, each('event', ['P lost', 'P killed'])))(
  '$event, then a retry that never reaches R: KMS $kms, readback $readsBack, $source, $produced, $attribute',
  async (row) => {
    const right = await expected(row, 'other');
    const h = started(row);
    const beside = (which: Which, text: string): object => {
      const { Resources, ...rest } = chain(row, which) as { Resources: Record<string, object> };
      const R = { ...Resources['R'], DependsOn: ['W'] };
      return { ...rest, Resources: { ...Resources, R, W: ssm(text) } };
    };
    await run(h, beside('db', 'one'));
    if (row.event === 'P lost') h.appliedThenFailed.add('P');
    else h.killedAfter = 'P';
    await run(h, beside('other', 'one'), undefined, { noRollback: true });
    h.appliedThenFailed.clear();
    delete h.killedAfter;
    h.refused.add('W');
    await run(h, beside('other', 'two'), undefined, { noRollback: true });
    h.refused.clear();
    const retried = await run(h, beside('other', 'two'));
    expectNoSecret(h);
    if (killedUnseen(row.event, row)) return;
    if (retried === '') expect(held(h, ['P', 'R', 'Z'])).toEqual(right);
    else {
        expect(retried).toMatch(NAMED);
        expect(await run(h, asTold(retried, beside('other', 'two')))).toBe('');
        expect(held(h, ['P', 'R', 'Z'])).toEqual(right);
        expectNoSecret(h);
      }
  }
);

describe.each(['P', 'R', 'Z'])('%s refused and rolled back', (id) => {
  it.each(FLOWS)('then the old template: KMS $kms, readback $readsBack, $source, $produced, $attribute', async (row) => {
    const right = await expected(row, 'db');
    const h = started(row);
    await run(h, chain(row, 'db'));
    h.refused.add(id);
    await run(h, chain(row, 'other'));
    h.refused.clear();
    const result = await run(h, chain(row, 'db'));
    expectNoSecret(h);
    if (result === '') expect(held(h, ['P', 'R', 'Z'])).toEqual(right);
    else {
        expect(result).toMatch(NAMED);
        expect(await run(h, asTold(result, chain(row, 'db')))).toBe('');
        expect(held(h, ['P', 'R', 'Z'])).toEqual(right);
        expectNoSecret(h);
      }
  });
});

/** The value was returned once, and neither the record nor AWS gives it again. */
const returnedOnce = (row: (typeof FLOWS)[number]): boolean => row.source === 'custom resource data';

const CREATE_ONLY: Record<string, (read: unknown) => unknown> = {
  whole: (read) => read,
  'public piece': (read) => select(0, '|', { 'Fn::Join': ['|', [{ Ref: 'AWS::Region' }, read]] }),
  Join: (read) => ({ 'Fn::Join': ['/', ['pre', read]] }),
};
it.each(cross(FLOWS, each('name', Object.keys(CREATE_ONLY))))(
  'an unrelated edit never replaces a create-only reader: KMS $kms, readback $readsBack, $source, $produced, $attribute, $name',
  async (row) => {
    const h = started(row);
    const rule = (Description: string): object => {
      const { Resources, ...rest } = chain(row, 'db') as { Resources: Record<string, unknown> };
      const Name = CREATE_ONLY[row.name]!(attr('P', row.attribute));
      return { ...rest, Resources: { ...Resources, R: { Type: 'AWS::Events::Rule', Properties: { Name, Description, ScheduleExpression: 'rate(1 day)' } }, Z: ssm('z') } };
    };
    expect(await run(h, rule('a'))).toBe('');
    expect(await run(h, rule('a'))).toBe('');
    expect(h.sent.filter((op) => op.endsWith(' R'))).toEqual([]);
    const edited = await run(h, rule('b'));
    if (returnedOnce(row)) {
      expect(edited).toMatch(NAMED);
      expect(h.sent.filter((op) => op.endsWith(' R'))).toEqual([]);
      expect(await run(h, asTold(edited, rule('b')))).toBe('');
      expect(h.live.get('R')).toMatchObject({ Description: 'b' });
      expectNoSecret(h);
    } else {
      expect(edited).toBe('');
      expect(h.sent.filter((op) => op.endsWith(' R'))).toEqual(['update R']);
    }
    expectNoSecret(h);
  }
);

const subscriptionTo = (row: (typeof FLOWS)[number], which: Which): object => {
  const { Resources, ...rest } = chain(row, which) as { Resources: Record<string, unknown> };
  const Endpoint = attr('P', row.attribute);
  const R = {
    Type: 'AWS::SNS::Subscription',
    Properties: { Protocol: 'https', TopicArn: 't', Endpoint },
  };
  return { ...rest, Resources: { ...Resources, R, Z: ssm('z') } };
};
const ofReader = (h: Harness): string[] => h.sent.filter((op) => op.endsWith(' R'));

it.each(FLOWS.filter((row) => row.source === 'a NoEcho parameter'))(
  'a create-only reader of a moved value: KMS $kms, readback $readsBack, $produced, $attribute',
  async (row) => {
    const h = started(row);
    expect(await run(h, subscriptionTo(row, 'db'))).toBe('');
    WARNED.length = 0;
    expect(await run(h, subscriptionTo(row, 'other'))).toBe('');
    const replaced = ofReader(h).length > 0;
    if (row.kms) expect(ofReader(h)).toEqual(['create R', 'delete R']);
    if (!replaced) {
      const flags = [...(WARNED.find((text) => /^R: Endpoint is create-only/.test(text)) ?? '').matchAll(/--recreate-via-(\S+) R\b/g)].map(([, via]) => via);
      expect(flags).toEqual(['cc-api', 'sdk-provider']);
      const recreateTargets = { stackName: PARENT, viaCcApi: new Set(), viaSdkProvider: new Set(['R']) };
      expect(await run(h, subscriptionTo(row, 'other'), undefined, { recreateTargets })).toBe('');
      expect(ofReader(h).toSorted()).toEqual(['create R', 'delete R']);
    }
    expect(h.live.get('R')?.['Endpoint']).toBe(h.live.get('P')?.['Value']);
    expectNoSecret(h);
  }
);

const SPELLED: Record<string, (which: Which) => Written> = {
  literal: (which) => ({ value: reference(which) }),
  parameter: (which) => parameter(reference(which)),
  mapping: (which) => ({ value: { 'Fn::FindInMap': ['M', 'a', 'b'] }, more: { Mappings: { M: { a: { b: reference(which) } } } } }),
};
const SHAPES: Record<string, (value: unknown) => unknown> = {
  cut: (value) => select(0, '-', value),
  'two joined': (value) => ({ 'Fn::Join': ['/', [value, reference('beside')]] }),
  'text joined': (value) => ({ 'Fn::Join': ['/', ['pre', value]] }),
  sub: (value) => ({ 'Fn::Sub': ['${V}/x', { V: value }] }),
  'cut of a join': (value) => select(0, '/', { 'Fn::Join': ['/', [value, 'tail']] }),
};
const TEXTS = Object.keys(SPELLED).flatMap((spelled) => Object.keys(SHAPES).map((shape) => ({ spelled, shape })));
/** A reference in a parameter or a mapping has no `-` to cut at, and is sent as its text. */
const sendsText = (text: (typeof TEXTS)[number]): boolean =>
  text.spelled !== 'literal' && text.shape === 'cut';
const RESPELLED = cross(
  cross(cross(FACTS, each('nested', [false, true])), each('attribute', ['Value', 'Alias'])),
  cross(cross(each('from', TEXTS), each('to', TEXTS)), each('which', ['db', 'other'] as const))
).map((row) => ({ ...row, title: `${row.from.spelled} ${row.from.shape} -> ${row.to.spelled} ${row.to.shape}` })).filter(
  // State records that text and the secret alike, so such a move is not seen, as before.
  (row) => row.which === 'other' || sendsText(row.from) === sendsText(row.to)
);
// Every pair of texts, each under a few of the other facts.
it.each(RESPELLED.filter(
    (row, i) =>
      i % 11 === 0 ||
      // A record that holds `***` where the new spelling is stored as a reference.
      (!row.nested && row.attribute === 'Value' && row.which === 'db' && row.from.spelled !== 'literal' && row.to.spelled === 'literal')
  ))(
  'written another way: $title of $which, nested $nested, $attribute, KMS $kms, readback $readsBack',
  async (row) => {
    const templates = (text: (typeof TEXTS)[number], which: Which, Description: string): [object, object?] => {
      const { value, parameters, more } = SPELLED[text.spelled]!(which);
      const written = SHAPES[text.shape]!(value);
      const base = { ...more, ...(parameters && { Parameters: parameters }) };
      if (!row.nested) return [{ ...base, Resources: { P: ssm(written), R: ssm(attr('P', row.attribute), Description) } }];
      const Child = {
        Type: 'AWS::CloudFormation::Stack',
        Metadata: { 'aws:asset:path': 'child.nested.template.json' },
        Properties: { TemplateURL: 'https://s3.amazonaws.com/b/c.json', Parameters: { X: written } },
      };
      return [
        { ...base, Resources: { Child, R: ssm(attr('Child', 'Outputs.O'), Description) } },
        { Parameters: { X: { Type: 'String' } }, Resources: { P: ssm({ Ref: 'X' }) }, Outputs: { O: { Value: attr('P', row.attribute) } } },
      ];
    };
    const fresh = started(row);
    expect(await run(fresh, ...templates(row.to, row.which, 'a'))).toBe('');
    const h = started(row);
    await run(h, ...templates(row.from, 'db', 'a'));
    await run(h, ...templates(row.from, 'db', 'a'));
    const changed = await run(h, ...templates(row.to, row.which, 'a'));
    expectNoSecret(h);
    expect(changed).toBe('');
    expect(held(h, ['P', 'R'])).toEqual(held(fresh, ['P', 'R']));
    const edited = await run(h, ...templates(row.to, row.which, 'b'));
    // The producer's property says the value, however it is written.
    if (!row.nested && row.attribute === 'Value') expect(edited).toBe('');
    await settles(h, edited, templates(row.to, row.which, 'b'), ['P', 'R']);
    expect(held(h, ['P', 'R'])).toEqual(held(fresh, ['P', 'R']));

    // A resource that is new reads it too, where nothing else changed.
    const other = started(row);
    await run(other, ...templates(row.from, 'db', 'a'));
    await run(other, ...templates(row.from, 'db', 'a'));
    expect(await run(other, ...templates(row.to, row.which, 'a'))).toBe('');
    const [parent, child] = templates(row.to, row.which, 'a') as [
      { Resources: Record<string, object> },
      object?,
    ];
    const withNew = { ...parent, Resources: { ...parent.Resources, N: parent.Resources['R']! } };
    const added = await run(other, withNew, child);
    await settles(other, added, [withNew, child], ['N']);
    expect(held(other, ['P', 'R'])).toEqual(held(fresh, ['P', 'R']));
    expect(other.live.get('N')?.['Value']).toEqual(other.live.get('R')?.['Value']);
  }
);

it.each(cross(FACTS, each('attribute', ['Value', 'Alias'])))(
  'a nested value written another way after a rotation: KMS $kms, readback $readsBack, $attribute',
  async (row) => {
    const templates = (X: unknown): [object, object] => [
      {
        Resources: {
          Child: {
            Type: 'AWS::CloudFormation::Stack',
            Metadata: { 'aws:asset:path': 'child.nested.template.json' },
            Properties: { TemplateURL: 'https://s3.amazonaws.com/b/c.json', Parameters: { X } },
          },
          R: ssm(attr('Child', 'Outputs.O')),
        },
      },
      {
        Parameters: { X: { Type: 'String' } },
        Resources: { P: ssm({ Ref: 'X' }) },
        Outputs: { O: { Value: attr('P', row.attribute) } },
      },
    ];
    const before = VALUES['db']!;
    const h = started(row);
    expect(await run(h, ...templates(SHAPES['cut of a join']!(reference('db'))))).toBe('');
    try {
      VALUES['db'] = ROTATED;
      expect(await run(h, ...templates(reference('db')))).toBe('');
      const [producer, reader] = held(h, ['P', 'R']);
      expect(reader).toBe(producer);
      expectNoSecret(h);
      expect(await run(h, ...templates(reference('db')))).toBe('');
      expect(h.sent).toEqual([]);
    } finally {
      VALUES['db'] = before;
    }
  }
);

it.each(cross(FACTS, each('attribute', ['Value', 'Alias'])))(
  'a value written another way in the deploy after a rotation is not sent until its resource and the reader change: KMS $kms, readback $readsBack, $attribute',
  async (row) => {
    const template = (value: unknown, Description: string): object => ({
      Resources: {
        P: ssm(select(0, '/', { 'Fn::Join': ['/', [value, 'tail']] }), Description),
        R: ssm(attr('P', row.attribute), Description),
      },
      Mappings: { M: { a: { b: reference('db') } } },
    });
    const mapped = { 'Fn::FindInMap': ['M', 'a', 'b'] };
    const before = VALUES['db']!;
    const h = started(row);
    expect(await run(h, template(reference('db'), 'a'))).toBe('');
    try {
      VALUES['db'] = ROTATED;
      expect(await run(h, template(mapped, 'a'))).toBe('');
      expect(held(h, ['P', 'R'])).toEqual([before, before]);
      expect(await run(h, template(mapped, 'b'))).toBe('');
      expect(held(h, ['P', 'R'])).toEqual([ROTATED, ROTATED]);
      expectNoSecret(h);
    } finally {
      VALUES['db'] = before;
    }
  }
);

describe.each(Object.keys(SOURCES) as Source[])('a rollback killed inside a revert: %s', (source) => {
  it.each(['Value', 'Alias'])('%s', async (attribute) => {
    const at = (which: Which): object => {
      const { value, parameters, resources } = SOURCES[source](which);
      return {
        ...(parameters && { Parameters: parameters }),
        Resources: { ...resources, P: ssm(value), R: ssm(attr('P', attribute)), X: { ...ssm('x', which), DependsOn: 'R' } },
      };
    };
    const h = started({ kms: true, readsBack: true });
    expect(await run(h, at('db'))).toBe('');
    h.refused.has = (id) => {
      if (id === 'X') h.killedAfter = 'R';
      return id === 'X';
    };
    await run(h, at('other'));
    // The kill comes in R's revert: its record must not be trusted.
    expect(h.states.get(PARENT)!.resources['R']!.unsettledProperties).toEqual(['Value']);
    h.refused = new Set();
    delete h.killedAfter;
    expect(await run(h, at('other'))).toBe('');
    expect(held(h, ['R'])).toEqual([VALUES['other']]);
    expectNoSecret(h);
  });
});

it('a rollback killed inside a revert: a rotated reference its records spell alike is marked too', async () => {
  VALUES['one'] = 'alphaalpha-alphaone';
  const at = (now: string): object => ({
    Resources: { P: ssm(reference('one'), now), R: ssm(attr('P', 'Value'), now), X: { ...ssm('x', now), DependsOn: 'R' } },
  });
  const h = started({ kms: true, readsBack: true });
  expect(await run(h, at('a'))).toBe('');
  VALUES['one'] = 'deltadelta-deltaone';
  h.refused.has = (id) => {
    if (id === 'X') h.killedAfter = 'R';
    return id === 'X';
  };
  await run(h, at('b'));
  expect(h.states.get(PARENT)!.resources['R']!.unsettledProperties).toEqual(['Description', 'Value']);
});

describe('a credential AWS returns only when it creates the key K', () => {
  const PLACES = ['in one stack', 'from a nested stack', 'into a nested stack'];
  const FAILURES = ['none', 'X refused', 'Rd refused', 'K refused', 'U refused', 'Rd lost', 'K lost', 'Rd killed', 'K killed'];
  const EVENTS = { 'a rotation': [2, '/a/'], 'a rotation beside another update': [2, '/b/'], 'another update': [1, '/b/'] } as const;
  const ROWS = cross(
    cross(each('place', PLACES), each('reader', ['whole', 'joined', 'parameter'])),
    cross(cross(each('event', Object.keys(EVENTS)), each('failure', FAILURES)), cross(each('rollback', [true, false]), each('readsBack', [true, false])))
  );
  const build = (place: string, reader: string, serial: number, path: string): [object, object?] => {
    const U = { Type: 'AWS::IAM::User', Properties: { UserName: 'u', Path: path } };
    const K = { Type: 'AWS::IAM::AccessKey', DependsOn: ['U'], Properties: { UserName: 'u', Serial: serial } };
    const rd = (value: unknown): object =>
      reader === 'parameter'
        ? ssm(value)
        : {
            Type: 'AWS::SecretsManager::Secret',
            Properties: { SecretString: reader === 'whole' ? value : { 'Fn::Join': ['', ['{"k":"', value, '"}']] } },
          };
    const X = (on: string): object => ({ ...ssm(`${serial}${path}`), DependsOn: [on] });
    const child = (rest: object): object => ({
      Type: 'AWS::CloudFormation::Stack',
      Properties: { TemplateURL: `https://s3.amazonaws.com/b/${serial}${path.replaceAll('/', '')}.json`, ...rest },
    });
    const secret = attr('K', 'SecretAccessKey');
    if (place === PLACES[0]) return [{ Resources: { U, K, Rd: rd(secret), X: X('Rd') } }];
    if (place === PLACES[1]) {
      return [
        { Resources: { Child: child({}), Rd: rd(attr('Child', 'Outputs.O')), X: X('Rd') } },
        { Resources: { U, K }, Outputs: { O: { Value: secret } } },
      ];
    }
    return [
      { Resources: { U, K, Child: child({ Parameters: { In: secret } }), X: X('Child') } },
      { Parameters: { In: { Type: 'String', NoEcho: true } }, Resources: { Rd: rd({ Ref: 'In' }) } },
    ];
  };
  for (const place of PLACES) {
    it(`never blocks a retry, and names a reader it may have left behind: ${place}`, async () => {
      let named = 0;
      for (const row of ROWS.filter((at) => at.place === place)) {
        const title = JSON.stringify(row);
        const h = started({ kms: true, readsBack: row.readsBack });
        let minted = 0;
        h.echo = (p) => ('Serial' in p ? { ...p, SecretAccessKey: `alphaalpha-key${(minted += 1)}` } : p);
        const copyOf = (id: string): Record<string, unknown> => {
          const record = [...h.states.values()].map((at) => at.resources[id]).find((at) => at)!;
          return h.copies.get(record.physicalId)!;
        };
        const deploy = async (at: readonly [object, object?], options: object = {}): Promise<string> => {
          WARNED.length = 0;
          const result = await run(h, at[0], at[1], options);
          expectNoSecret(h);
          return result;
        };
        const current = (): boolean => {
          const rd = copyOf('Rd');
          return String(rd['SecretString'] ?? rd['Value']).includes(String(copyOf('K')['SecretAccessKey']));
        };
        const [serial, path] = EVENTS[row.event as keyof typeof EVENTS];
        expect(await deploy(build(row.place, row.reader, 1, '/a/')), title).toBe('');
        const target = build(row.place, row.reader, serial, path);
        const [at, how] = row.failure.split(' ');
        if (how === 'refused') h.refused.add(at!);
        else if (how === 'lost') h.appliedThenFailed.add(at!);
        else if (how === 'killed') h.killedAfter = at!;
        await deploy(target, { noRollback: !row.rollback });
        h.refused.clear();
        h.appliedThenFailed.clear();
        delete h.killedAfter;
        for (let i = 0; i < 2; i += 1) {
          const result = await deploy(target);
          // A nested stack that has to run needs each of its parameters.
          if (place === PLACES[2] && /Child reads K\.SecretAccessKey/.test(result)) continue;
          const told = WARNED.some((text) => /^(Rd|Child): \w+ was not sent: .*\b(change )?its Serial\b/.test(text));
          if (!told) expect(result, title).toBe('');
          expect(told || current(), title).toBe(true);
          if (told) named += 1;
          if (i > 0) expect(h.sent, title).toEqual([]);
        }
        // What the warning says to do.
        expect(await deploy(build(row.place, row.reader, 3, path)), title).toBe('');
        expect(current(), title).toBe(true);
        expect(WARNED.filter((text) => text.includes('was not sent')), title).toEqual([]);
      }
      expect(named > 0).toBe(place !== PLACES[2]);
    }, 120_000);
  }
});
