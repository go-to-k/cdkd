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
const NAMED = /Cannot resolve (P|Child)\.\S+ for (R|Child)/;

interface Row {
  producer: 'parameter' | 'readback' | 'noReadback' | 'nested' | 'nestedNoEcho';
  form: 'Equal' | 'Combo';
  given: 'piece' | 'whole';
  read: 'whole' | 'join' | 'parameter';
  edit: 'reader' | 'producer' | 'both' | 'none' | 'rolledBack';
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
      { Parameters: { V: { Type: 'String' } }, Resources: { R: reader({ Ref: 'V' }) } },
      { V: getAtt('P', row.form) }
    );
  }
  const source = isNested(row) ? getAtt('Child', 'Outputs.O') : getAtt('P', row.form);
  const R = reader(row.read === 'join' ? { 'Fn::Join': ['/', ['pre', source]] } : source);
  if (!isNested(row)) {
    return [{ Resources: { P: producer(REFERENCE), R } } as CloudFormationTemplate, undefined];
  }
  parent = { R };
  const noEcho = row.producer === 'nestedNoEcho' && { NoEcho: true };
  return nested(
    {
      Parameters: { In: { Type: 'String', ...noEcho } },
      Resources: { P: producer({ Ref: 'In' }) },
      Outputs: { O: { Value: getAtt('P', row.form) } },
    },
    { In: REFERENCE }
  );
}

const returned = (value: string): Record<string, string> => ({
  Equal: value,
  Combo: `user:${value}@h/${value}`,
});

/** The record a cdkd that knew no such mask wrote: the texts AWS returned, in the clear. */
function asOlder(h: Harness, form: Row['form']): void {
  for (const state of h.states.values()) {
    for (const [id, record] of Object.entries(state.resources)) {
      const clear = (bag: Record<string, unknown> | undefined, live: Record<string, unknown>) => {
        for (const [name, value] of Object.entries(bag ?? {})) {
          if (value === '***' && typeof live[name] === 'string') bag![name] = live[name];
        }
      };
      const live = h.live.get(id) ?? {};
      const sent = (live['Value'] ?? live['Pass']) as string;
      if (id === 'R' || id === 'Child') {
        clear(record.properties, live);
        clear(record.properties['Parameters'] as Record<string, unknown> | undefined, {
          V: h.live.get('R')?.['Value'],
        });
        for (const field of Object.keys(record)) {
          if (field === 'derivedSecretLeaves' || field.startsWith('maskedProperty')) {
            delete (record as unknown as Record<string, unknown>)[field];
          }
        }
      }
      clear(record.attributes, {
        ...returned(sent),
        'Outputs.O': returned((h.live.get('P')?.['Value'] ?? '') as string)[form],
      });
      delete (record as { maskedSources?: unknown }).maskedSources;
      if (id === 'P') delete (record.attributes as Record<string, unknown>)['Value'];
    }
  }
}

function heldByProducer(row: Row, h: Harness): string {
  const live = h.live.get('P')!;
  const text = returned((live['Value'] ?? live['Pass']) as string)[row.form]!;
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
  for (const form of ['Equal', 'Combo'] as const) {
    for (const given of ['piece', 'whole'] as const) {
      for (const read of ['whole', 'join', 'parameter'] as const) {
        if (read === 'parameter' && producer.startsWith('nested')) continue;
        for (const edit of ['reader', 'producer', 'both', 'none', 'rolledBack'] as const) {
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
  else asOlder(h, row.form);
  if (row.rotated) STORE.current = 2;
  STORE.gone = row.gone;

  let edited = templates(row, EDITS[row.edit]);
  if (row.edit === 'rolledBack') {
    h.refused.add('R');
    expect((await deployed(h, edited, older)).error).not.toBe('');
    h.refused.clear();
    edited = templates(row, { reader: 'c' });
  }
  const result = await deployed(h, edited, older);
  if (result.error !== '') {
    expect(result.error).toMatch(NAMED);
    // Nothing but a version that is gone, or an older record that never named it, stops it.
    expect(row.gone || row.record === 'older').toBe(true);
  } else if (row.edit !== 'none' && row.edit !== 'producer') {
    const live = h.live.get('R')!;
    expect(live['Description']).toBe(row.edit === 'rolledBack' ? 'c' : 'b');
    // Text beside a reference takes the value of today, with a warning, once its version is gone.
    const tookCurrent = row.gone && PRINTED.some((line) => line.includes(VERSION_GONE));
    if (!tookCurrent) expect(live['Value']).toBe(heldByProducer(row, h));
  }
  if (result.sentReader || result.error !== '') expect(result.listed).toBe(true);
  if (result.error !== '') return;

  const settling = await deployed(h, edited, older);
  expect(settling.error).toBe('');
  const again = await deployed(h, edited, older);
  // A deploy never runs a nested stack only to mask an older record, whose reader stays listed.
  const listed = older && row.read === 'parameter' ? again.listed : false;
  expect(again).toEqual({ error: '', listed, sentReader: false, reads: 0 });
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
