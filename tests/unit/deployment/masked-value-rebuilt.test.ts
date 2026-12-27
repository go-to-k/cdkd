/**
 * A value cdkd stores masked reaches its readers again. Every producer of one x how AWS returns the
 * secret x how it is read x the edit x the record x rotation: an edited reader is sent what the
 * producer holds or its deploy fails by name, `cdkd diff` lists what the deploy does, no secret is
 * stored or printed, and the deploy after it costs nothing.
 */
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const FIRST = vi.hoisted(() => 'alphaalpha-alphaone');
const STORE = vi.hoisted(() => ({ current: 1, gone: false, reads: 0 }));
const PRINTED = vi.hoisted(() => [] as string[]);

vi.mock('../../../src/utils/logger.js', () => {
  const print = (text: string) => void PRINTED.push(String(text));
  const fns = {
    setLevel: vi.fn(),
    debug: print,
    info: print,
    warn: print,
    error: print,
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async ({ input }: { input: { VersionId?: string } }) => {
        STORE.reads++;
        const version = input.VersionId ? Number(input.VersionId.slice(-1)) : STORE.current;
        if (STORE.gone && version !== STORE.current) {
          throw Object.assign(new Error('no such version'), { name: 'ResourceNotFoundException' });
        }
        return {
          SecretString: version === 1 ? FIRST : 'deltadelta-deltaone',
          ARN: 'arn:db',
          VersionId: `00000000-0000-4000-8000-00000000000${version}`,
        };
      },
    },
  }),
}));

import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { secretSplitHarness, type Harness } from './_secret-split-harness.js';

const REFERENCE = '{{resolve:secretsmanager:db}}';
const SECRET_TEXT = /alphaalpha|deltadelta|alphaone|deltaone/;
const VERSION_GONE = 'Could not read the secret version';
const NAMED = /Cannot resolve (P|R|Child)\.\S+ for (R|Z|Child)/;

interface Row {
  producer: 'parameter' | 'readback' | 'noReadback' | 'nested' | 'nestedNoEcho';
  /** `Same` is the attribute named like the property it repeats. */
  form: 'Equal' | 'Combo' | 'Same';
  given: 'piece' | 'whole';
  read: 'whole' | 'join' | 'parameter';
  edit: 'reader' | 'producer' | 'both' | 'none' | 'rolledBack' | 'withdrawn';
  rotated: boolean;
  gone: boolean;
  record: 'ours' | 'older';
}
interface Edit {
  reader?: string;
  producer?: string;
}
type Pair = readonly [CloudFormationTemplate, CloudFormationTemplate | undefined];

const getAtt = (id: string, name: string) => ({ 'Fn::GetAtt': [id, name] });
const attributeOf = (row: Row): string =>
  row.form !== 'Same' ? row.form : /adback/i.test(row.producer) ? 'Pass' : 'Value';
const isNested = (row: Row): boolean => row.producer.startsWith('nested');

function templates(row: Row, edit: Edit = {}): Pair {
  const given = (value: unknown): unknown =>
    row.given === 'whole' ? value : { 'Fn::Select': [0, { 'Fn::Split': ['-', value] }] };
  const producer = (value: unknown): object =>
    row.producer === 'readback' || row.producer === 'noReadback'
      ? {
          Type: 'AWS::SQS::Queue',
          Properties: { Pass: given(value), Host: edit.producer ?? 'a' },
        }
      : {
          Type: 'AWS::SSM::Parameter',
          Properties: { Type: 'String', Value: given(value), Description: edit.producer ?? 'a' },
        };
  const reader = (value: unknown): object => ({
    Type: 'AWS::SSM::Parameter',
    Properties: { Type: 'String', Value: value, Description: edit.reader ?? 'a' },
  });
  /** Reads the reader in turn. */
  const Z = {
    Type: 'AWS::SSM::Parameter',
    Properties: { Type: 'String', Value: getAtt('R', 'Combo') },
  };
  const nested = (child: object, parameters: object): Pair => [
    {
      Resources: {
        ...parent,
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: {
            TemplateURL: createHash('sha256').update(JSON.stringify(child)).digest('hex'),
            Parameters: parameters,
          },
        },
      },
    } as unknown as CloudFormationTemplate,
    child as CloudFormationTemplate,
  ];
  let parent: object = {};
  if (row.read === 'parameter') {
    parent = { P: producer(REFERENCE) };
    return nested(
      { Parameters: { V: { Type: 'String' } }, Resources: { R: reader({ Ref: 'V' }), Z } },
      { V: getAtt('P', attributeOf(row)) }
    );
  }
  const source = isNested(row) ? getAtt('Child', 'Outputs.O') : getAtt('P', attributeOf(row));
  const R = reader(row.read === 'join' ? { 'Fn::Join': ['/', ['pre', source]] } : source);
  if (!isNested(row)) {
    return [{ Resources: { P: producer(REFERENCE), R, Z } } as CloudFormationTemplate, undefined];
  }
  parent = { R, Z };
  const noEcho = row.producer === 'nestedNoEcho' && { NoEcho: true };
  return nested(
    {
      Parameters: { In: { Type: 'String', ...noEcho } },
      Resources: { P: producer({ Ref: 'In' }) },
      Outputs: { O: { Value: getAtt('P', attributeOf(row)) } },
    },
    { In: REFERENCE }
  );
}

const returned = (value: string): Record<string, string> => ({
  Equal: value,
  Combo: `user:${value}@h/${value}`,
});

const returnedAs = (row: Row, value: string): string =>
  returned(value)[row.form === 'Same' ? 'Equal' : row.form]!;

/** The record a cdkd that knew no such mask wrote: only what a template spells is no clear text. */
function asOlder(h: Harness, row: Row): void {
  const noEcho = row.producer === 'nestedNoEcho';
  for (const state of h.states.values()) {
    for (const [id, record] of Object.entries(state.resources)) {
      const bag = record as unknown as Record<string, unknown>;
      const live = h.live.get(id) ?? {};
      const producer = h.live.get('P')!;
      const sent = (producer['Value'] ?? producer['Pass']) as string;
      const spelled = id === 'P' && row.given === 'whole' && !noEcho;
      const secretKey = 'Pass' in live ? 'Pass' : 'Value';
      const ownPiece = id === 'P' && !isNested(row) && row.given === 'piece';
      for (const field of Object.keys(bag)) {
        const known = ownPiece && !/Spelled/.test(field);
        if (/^(maskedSources|nestedOutputGenerations|nestedNameAttributes)$/.test(field)) delete bag[field];
        else if (/^(derivedSecretLeaves|maskedProperty)/.test(field) && !known) delete bag[field];
      }
      if (id === 'P' && noEcho) continue;
      if (ownPiece) {
        record.attributes = {
          ...record.attributes,
          [secretKey]: '***',
          Equal: '***',
          Combo: returned(sent)['Combo'],
        };
        delete bag['referenceProvenance'];
        delete bag['noEchoAttributeNames'];
        continue;
      }
      if (id === 'Child') {
        if (row.read === 'parameter') {
          record.properties['Parameters'] = { V: h.live.get('R')!['Value'] };
          delete bag['referenceProvenance'];
        } else if (row.given === 'piece') {
          record.attributes = { ...record.attributes, 'Outputs.O': returnedAs(row, sent) };
        }
        delete bag['noEchoAttributeNames'];
        continue;
      }
      if (!spelled) {
        record.properties[secretKey] = live[secretKey];
        if (id !== 'P') delete bag['referenceProvenance'];
      }
      const text = record.properties[secretKey] as string;
      record.attributes = { ...record.attributes, [secretKey]: text, ...returned(text) };
      delete bag['noEchoAttributeNames'];
      if ('noEchoLeaves' in bag) bag['noEchoLeaves'] = [];
    }
  }
}

function heldByProducer(row: Row, h: Harness): string {
  const live = h.live.get('P')!;
  const text = returnedAs(row, (live['Value'] ?? live['Pass']) as string);
  return row.read === 'join' ? `pre/${text}` : text;
}

async function deployed(
  h: Harness,
  pair: Pair,
  /** Whether an older record still shows the text it holds in the clear. */
  older = false
): Promise<{ error: string; listed: boolean; sentReader: boolean; reads: number }> {
  PRINTED.length = 0;
  const diff = await h.diff(...pair);
  const rows = [...diff.changes, ...(diff.child?.changes ?? [])];
  const listed = rows.some(([id, change]) => (id === 'R' || id === 'Child') && change.changeType !== 'NO_CHANGE');
  if (!older) expect(diff.printed).not.toMatch(SECRET_TEXT);
  if (!older) expect(diff.json).not.toMatch(SECRET_TEXT);
  const before = STORE.reads;
  h.sent.length = 0;
  let error = '';
  try {
    await h.deploy(pair[0], { captureObservedState: true }, pair[1]);
  } catch (thrown) {
    for (let e = thrown as Error | undefined; e; e = e.cause as Error | undefined) {
      error += `${e.message}\n`;
    }
  }
  if (!older) expect(PRINTED.join('\n')).not.toMatch(SECRET_TEXT);
  expect(error).not.toMatch(SECRET_TEXT);
  return {
    error,
    listed,
    sentReader: h.sent.some((line) => / R$/.test(line)),
    reads: STORE.reads - before,
  };
}

const rows: Row[] = [];
for (const producer of ['parameter', 'readback', 'noReadback', 'nested', 'nestedNoEcho'] as const) {
  for (const form of ['Equal', 'Combo', 'Same'] as const) {
    for (const given of ['piece', 'whole'] as const) {
      for (const read of ['whole', 'join', 'parameter'] as const) {
        if (read === 'parameter' && producer.startsWith('nested')) continue;
        for (const edit of ['reader', 'producer', 'both', 'none', 'rolledBack', 'withdrawn'] as const) {
          for (const [rotated, gone] of [
            [false, false],
            [true, false],
            [true, true],
          ] as const) {
            for (const record of ['ours', 'older'] as const) {
              rows.push({ producer, form, given, read, edit, rotated, gone, record });
            }
          }
        }
      }
    }
  }
}

const EDITS: Record<Row['edit'], Edit> = {
  reader: { reader: 'b' },
  producer: { producer: 'b' },
  both: { reader: 'b', producer: 'b' },
  none: {},
  rolledBack: { reader: 'b', producer: 'b' },
  withdrawn: { reader: 'b', producer: 'b' },
};

async function runRow(row: Row): Promise<void> {
  STORE.current = 1;
  STORE.gone = false;
  const h = secretSplitHarness();
  h.readsBack = row.producer === 'readback';
  h.echo = (properties) => {
    const sent = properties['Value'] ?? properties['Pass'];
    return typeof sent === 'string' ? { ...properties, ...returned(sent) } : properties;
  };
  const older = row.record === 'older';
  const base = templates(row);
  expect((await deployed(h, base)).error).toBe('');
  if (row.record === 'ours') expect(JSON.stringify([...h.states])).not.toMatch(SECRET_TEXT);
  else asOlder(h, row);
  if (row.rotated) STORE.current = 2;
  STORE.gone = row.gone;

  let edited = templates(row, EDITS[row.edit]);
  if (row.edit === 'rolledBack' || row.edit === 'withdrawn') {
    h.refused.add('R');
    expect((await deployed(h, edited, older)).error).not.toBe('');
    h.refused.clear();
    edited = row.edit === 'withdrawn' ? base : templates(row, { reader: 'c' });
  }
  const result = await deployed(h, edited, older);
  if (result.error !== '') {
    expect(result.error).toMatch(NAMED);
    // Or an older record that already held the mask, and no source of it.
    const unproven = row.rotated || row.form !== 'Same' || row.read === 'parameter';
    const lost =
      older && !isNested(row) && row.form !== 'Combo' && row.given === 'piece' && unproven;
    expect(row.gone || lost).toBe(true);
  } else if (row.edit !== 'none' && row.edit !== 'producer' && row.edit !== 'withdrawn') {
    const live = h.live.get('R')!;
    expect(live['Description']).toBe(row.edit === 'rolledBack' ? 'c' : 'b');
    // Text beside a reference takes the value of today, with a warning, once its version is gone.
    const tookCurrent = row.gone && PRINTED.some((line) => line.includes(VERSION_GONE));
    if (!tookCurrent) expect(live['Value']).toBe(heldByProducer(row, h));
  }
  if (result.sentReader || result.error !== '') expect(result.listed).toBe(true);
  if (result.error !== '') return;

  // Records in clear text are masked one reader further on each deploy.
  for (let i = 0; i < (older ? 2 : 1); i++) {
    expect((await deployed(h, edited, older)).error).toBe('');
  }
  const again = await deployed(h, edited, older);
  // A deploy never runs a nested stack only to mask an older record, whose reader stays listed.
  const listed = older && row.read === 'parameter' ? again.listed : false;
  expect(again).toEqual({ error: '', listed, sentReader: false, reads: 0 });
  if (!row.gone) {
    const { Combo } = returned(h.live.get('R')!['Value'] as string);
    expect(h.live.get('Z')!['Value']).toBe(Combo);
  }
  if (row.record === 'ours') expect(JSON.stringify([...h.states])).not.toMatch(SECRET_TEXT);
}

describe('a value stored masked is rebuilt for its readers', () => {
  beforeEach(() => {
    PRINTED.length = 0;
  });
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const name = [row.producer, row.form, row.given, row.read, row.edit].join(' ');
    groups.set(name, [...(groups.get(name) ?? []), row]);
  }
  it.each([...groups])('%s', async (_name, members) => {
    for (const row of members) {
      try {
        await runRow(row);
      } catch (error) {
        (error as Error).message = `${JSON.stringify(row)}\n${(error as Error).message}`;
        throw error;
      }
    }
  });
});

describe('`cdkd rollback` in a later process', () => {
  const cases = (['parameter', 'readback', 'nested'] as const).flatMap((producer) =>
    (['Equal', 'Combo'] as const).flatMap((form) =>
      (['ours', 'older'] as const).flatMap((record) =>
        [true, false].map((moved) => ({ producer, form, record, moved }))
      )
    )
  );
  it.each(cases)(
    '$producer $form, record $record, the masked property moved $moved: the reader is put back',
    async ({ producer, form, record, moved }) => {
      STORE.current = 1;
      STORE.gone = false;
      const row: Row = {
        producer,
        form,
        given: 'piece',
        read: 'whole',
        edit: 'reader',
        rotated: false,
        gone: false,
        record,
      };
      const h = secretSplitHarness();
      h.readsBack = true;
      h.echo = (properties) => {
        const sent = properties['Value'] ?? properties['Pass'];
        return typeof sent === 'string' ? { ...properties, ...returned(sent) } : properties;
      };
      expect((await deployed(h, templates(row))).error).toBe('');
      if (record === 'older') asOlder(h, row);
      const before = structuredClone(h.live.get('R'));

      const [root, child] = structuredClone(templates(row, { reader: 'b' }));
      const { R } = root.Resources as Record<string, { Properties: Record<string, unknown> }>;
      const value = R!.Properties['Value'];
      if (moved) R!.Properties['Value'] = { 'Fn::Join': ['/', ['moved', value]] };
      const failing = { Type: 'AWS::SSM::Parameter', DependsOn: ['R'], Properties: { Value: 'x' } };
      (root.Resources as Record<string, unknown>)['Failing'] = failing;
      h.refused.add('Failing');
      await expect(h.deploy(root, { noRollback: true }, child)).rejects.toThrow();
      const sent = h.live.get('R')!;
      expect(sent['Description']).toBe('b');

      PRINTED.length = 0;
      await h.rollback();
      // An older record masked by that cdkd has no source: what AWS holds stays, and is named.
      const kept = record === 'older' && producer !== 'nested' && form === 'Equal' && moved;
      expect(h.live.get('R')).toEqual(kept ? { ...before, Value: sent['Value'] } : before);
      expect(PRINTED.some((line) => line.includes('the value AWS holds now'))).toBe(
        kept || (record === 'older' && producer !== 'nested' && form === 'Equal')
      );
      expect(PRINTED.join('\n')).not.toMatch(SECRET_TEXT);
      if (record === 'ours') expect(JSON.stringify([...h.states])).not.toMatch(SECRET_TEXT);
    }
  );
});

describe('a handler that returns the secret of the call before', () => {
  const read = (id: string, name: string, how: string): unknown =>
    how === 'join' ? { 'Fn::Join': ['', ['x', getAtt(id, name)]] } : getAtt(id, name);
  it.each(
    [true, false].flatMap((gone) =>
      ['whole', 'join'].flatMap((how) =>
        ['deploy', 'later'].map((undone) => ({ gone, how, undone }))
      )
    )
  )('version gone $gone, read $how, rolled back by $undone', async ({ gone, how, undone }) => {
    STORE.current = 1;
    STORE.gone = false;
    const h = secretSplitHarness();
    h.noEchoData = () => undefined;
    let before: string | undefined;
    let returnedLast = '';
    h.echo = (sent) => {
      if (!('Pw' in sent)) return { ...sent };
      returnedLast = `pg://${before ?? String(sent['Pw'])}@h`;
      before = String(sent['Pw']);
      return { CS: returnedLast };
    };
    const template = (text: string, readerText = text): CloudFormationTemplate =>
      ({
        Resources: {
          P: { Type: 'AWS::SSM::Parameter', Properties: { Value: REFERENCE, Description: text } },
          C: { Type: 'Custom::Conn', Properties: { ServiceToken: 't', Pw: getAtt('P', 'Value'), Note: text } },
          R: {
            Type: 'AWS::SSM::Parameter',
            Properties: { Value: read('C', 'CS', how), Description: readerText },
          },
        },
      }) as unknown as CloudFormationTemplate;
    expect((await deployed(h, [template('a'), undefined])).error).toBe('');
    STORE.current = 2;
    STORE.gone = gone;
    h.refused.add('R');
    await expect(h.deploy(template('b'), { noRollback: undone === 'later' })).rejects.toThrow();
    if (undone === 'later') await h.rollback();
    h.refused.clear();
    expect(JSON.stringify([...h.states])).not.toMatch(SECRET_TEXT);
    const { error } = await deployed(h, [template('a', 'c'), undefined]);
    if (error !== '') expect(error).toMatch(/Cannot resolve C\.CS for R/);
    else expect(h.live.get('R')!['Value']).toBe(how === 'join' ? `x${returnedLast}` : returnedLast);
    expect(JSON.stringify([...h.states])).not.toMatch(SECRET_TEXT);
  });
});
