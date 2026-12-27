import { beforeEach, describe, expect, it } from 'vite-plus/test';
import type { MaskedLeafSource } from '../../../src/types/state/resource-state.js';
import { clearMaskedSources, noteBase64Source, noteReferenceSource, noteResolvedText, noteSplitSources, noteUnsourcedSecret, sourceOf, WITHHELD } from '../../../src/deployment/secret-redaction/masked-sources.js';
import { maskedSourcesOf, provenSentAgain, rebuildableLeaves, rebuildText, withMaskedSources, withVersionsOfReplacedText } from '../../../src/deployment/secret-redaction/masked-sources/records.js';
import { withRecipesAsWritten } from '../../../src/deployment/moved-source-reads.js';

const REF = '{{resolve:secretsmanager:db}}';
const SECRET = 'username-Tr0ub4dor';
const VERSION = 'v-1';
const NONE = new Map<string, string>();
const whole = { ref: REF, version: VERSION, region: 'us-east-1' };
interface Stored {
  attributes: Record<string, unknown>;
  properties?: Record<string, unknown>;
  referenceProvenance?: Record<string, { versions: string[]; region?: string }>;
  maskedSources?: MaskedLeafSource[];
}
const base64 = (text: string): string => Buffer.from(text).toString('base64');
const rebuilt = (source: Parameters<typeof rebuildText>[0]): Promise<string> =>
  rebuildText(source, async () => SECRET);

beforeEach(() => {
  clearMaskedSources();
  noteReferenceSource(SECRET, REF, VERSION, 'us-east-1');
  noteSplitSources(SECRET, '-', SECRET.split('-'), NONE);
  noteBase64Source(SECRET, base64(SECRET), NONE);
});

describe('what rebuilds an attribute', () => {
  const list = (leaves: unknown[], known: number[]) => ({
    attributes: { List: leaves },
    maskedSources: known.map((at) => ({ path: ['attributes', 'List', at], source: whole })),
  });
  it('needs a source for each masked leaf', () => {
    const masked = ['***', 'public', '***'];
    expect(rebuildableLeaves(list(masked, [0, 2]) as never, 'List')).toHaveLength(2);
    // The other leaf came from a NoEcho value.
    expect(rebuildableLeaves(list(masked, [0]) as never, 'List')).toBeUndefined();
    expect(rebuildableLeaves(list(masked, [2]) as never, 'List')).toBeUndefined();
    expect(rebuildableLeaves(list(masked, []) as never, 'List')).toBeUndefined();
    expect(rebuildableLeaves(list(['public'], []) as never, 'List')).toBeUndefined();
  });
});

describe('what a record stores instead of a masked text', () => {
  it.each([
    ['the secret', SECRET],
    ['text around it', `https://${SECRET}@host`],
    ['a piece of it', 'Tr0ub4dor'],
    ['text around a piece', 'https://host/Tr0ub4dor?x'],
    ['its Base64', base64(SECRET)],
    ['Base64 of text around it', base64(`me:${SECRET}`)],
    ['text around such Base64', `Basic ${base64(`me:${SECRET}`)}`],
  ])('%s: rebuilds it and names no part of it', async (_name, text) => {
    const source = sourceOf(text, NONE)!;
    expect(source).toBeDefined();
    const stored = JSON.stringify(source);
    for (const part of ['username', 'Tr0ub4dor', base64(SECRET).slice(0, 8)]) {
      expect(stored).not.toContain(part);
    }
    expect(await rebuilt(source)).toBe(text);
  });

  it.each([
    ['a part of the secret', `${SECRET} and username`],
    ['an eight-character part of it', `${SECRET}/r0ub4dor`],
    ['a part of it in Base64', `${SECRET}/${base64('xx username')}`],
    ['the mask of a value nothing rebuilds', `${SECRET}/***`],
  ])('stores nothing where the text beside it holds %s', (_name, text) => {
    const source = sourceOf(text, NONE);
    // A piece the process knows by its cut is no literal.
    if (source !== undefined) expect(JSON.stringify(source)).not.toMatch(/username|r0ub4dor/);
    else expect(source).toBeUndefined();
  });

  it('stores nothing where the text beside it holds a NoEcho value', () => {
    noteUnsourcedSecret({ nested: ['hunter2hunter2', 'ab'] });
    expect(sourceOf(`${SECRET}/hunter2hunter2`, NONE)).toBeUndefined();
    expect(sourceOf(`${SECRET}/ab`, NONE)).toBeUndefined();
    expect(sourceOf(`${SECRET}/${base64('is hunter2hunter2')}`, NONE)).toBeUndefined();
    expect(sourceOf(`${SECRET}/cd`, NONE)).toEqual([whole, '/cd']);
  });

  it.each(['7', 'q7', 'x9z', 7])('stores nothing beside the short NoEcho value %s', (hidden) => {
    noteUnsourcedSecret(hidden);
    const text = String(hidden);
    expect(sourceOf(`pin=${text}/${SECRET}`, NONE)).toBeUndefined();
    expect(sourceOf(`pin=${base64(text)}/${SECRET}`, NONE)).toBeUndefined();
    expect(sourceOf(`pin=/${SECRET}`, NONE)).toEqual(['pin=/', whole]);
    noteResolvedText(
      `pin=${text}/${REF}`,
      `pin=${text}/${SECRET}`,
      [{ token: REF, value: SECRET, secret: true }],
      NONE
    );
    expect(sourceOf(`pin=${text}/${SECRET}`, NONE)).toBeUndefined();
    const raw = {
      attributes: { A: `pin=${text}/${REF}` },
      referenceProvenance: { [REF]: { versions: [VERSION], region: 'us-east-1' } },
    };
    const stored: Stored = { ...raw, attributes: { A: '***' } };
    expect(withMaskedSources(raw, stored, NONE).maskedSources).toBeUndefined();
  });

  it.each(['-', 'Tr0', 'name-Tr0u'])('stores no cut at the NoEcho delimiter %s', (delimiter) => {
    clearMaskedSources();
    noteReferenceSource(SECRET, REF, VERSION, 'us-east-1');
    const pieces = SECRET.split(delimiter);
    noteUnsourcedSecret(delimiter);
    noteSplitSources(SECRET, delimiter, pieces, NONE);
    for (const piece of pieces) expect(sourceOf(piece, NONE)).toBeUndefined();
    clearMaskedSources();
    noteReferenceSource(SECRET, REF, VERSION, 'us-east-1');
    noteSplitSources(SECRET, delimiter, pieces, NONE);
    expect(sourceOf(pieces[0]!, NONE)).toEqual({ cut: [delimiter, 0], of: whole });
  });

  it('stores nothing where the text beside it holds another secret of the pass', () => {
    const pass = new Map([['otherSecret1', '{{resolve:ssm-secure:x:1}}']]);
    expect(sourceOf(`${SECRET}/otherSecret1`, pass)).toBeUndefined();
  });

  it('names no reference a NoEcho value holds, and none without a version', () => {
    clearMaskedSources();
    noteUnsourcedSecret('{{resolve:secretsmanager:hidden}}');
    noteReferenceSource('first-Secret-1', '{{resolve:secretsmanager:hidden}}', VERSION, undefined);
    noteReferenceSource('second-Secret-2', REF, undefined, undefined);
    expect(sourceOf('first-Secret-1', NONE)).toBeUndefined();
    expect(sourceOf('second-Secret-2', NONE)).toBeUndefined();
  });

  it('decides a long text beside a long secret in reasonable time', () => {
    clearMaskedSources();
    let seed = 7;
    const random = (length: number): string =>
      Array.from({ length }, () => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/'[(seed >>> 16) % 64];
      }).join('');
    const secret = random(20_000);
    noteReferenceSource(secret, REF, VERSION, undefined);
    const start = performance.now();
    expect(sourceOf(`${secret}${'.-~ '.repeat(5_000)}`, NONE)).toBeDefined();
    expect(performance.now() - start).toBeLessThan(10_000);
  });
});

describe('the sources of a record', () => {
  const raw = {
    attributes: { Url: `https://h/${SECRET}`, Arn: 'arn:x', List: ['a', { B: SECRET }] },
    properties: { Pass: SECRET },
  };
  const masked: Stored = {
    attributes: { Url: '***', Arn: 'arn:x', List: ['a', { B: '***' }] },
    properties: { Pass: '***' },
  };

  it('has one for each masked leaf, and an attribute rebuilds from its own only', () => {
    const stored = withMaskedSources(raw, masked, NONE);
    expect(stored.maskedSources?.map(({ path }) => path)).toEqual([
      ['attributes', 'Url'],
      ['attributes', 'List', 1, 'B'],
      ['properties', 'Pass'],
    ]);
    expect(rebuildableLeaves(stored, 'Url')).toEqual([
      { path: ['attributes', 'Url'], source: ['https://h/', whole] },
    ]);
    expect(rebuildableLeaves(stored, 'Arn')).toBeUndefined();
    expect(rebuildableLeaves(stored, 'Missing')).toBeUndefined();
  });

  it('keeps the source of a leaf that was masked before, and drops one of a leaf now public', () => {
    const stored = withMaskedSources(raw, masked, NONE);
    clearMaskedSources();
    expect(withMaskedSources(stored, stored, NONE).maskedSources).toEqual(stored.maskedSources);
    const open = { ...stored, attributes: { Url: 'x' }, properties: {} };
    expect(withMaskedSources(open, open, NONE)).not.toHaveProperty('maskedSources');
  });

  it('adds no field to a record that masks nothing or that nothing rebuilds', () => {
    const plain = { attributes: { Arn: 'arn:x' }, properties: {} };
    expect(withMaskedSources(plain, plain, NONE)).toBe(plain);
    const noEcho = { attributes: { Data: '***' } };
    expect(withMaskedSources({ attributes: { Data: 'noEcho-value' } }, noEcho, NONE)).toBe(noEcho);
  });

  it.each([
    ['no list', 'x'],
    ['no entries', [null, 1, {}]],
    ['a path that is no list', [{ path: 'attributes', source: whole }]],
    ['a cut without an index', [{ path: ['attributes', 'Url'], source: { cut: ['-'], of: whole } }]],
    ['a reference without a version', [{ path: ['attributes', 'Url'], source: { ref: REF } }]],
    ['an unknown node', [{ path: ['attributes', 'Url'], source: ['a', { value: 'x' }] }]],
  ])('ignores a field with %s', (_name, maskedSources) => {
    const record = { ...masked, maskedSources } as never;
    expect(maskedSourcesOf(record)).toEqual([]);
    expect(rebuildableLeaves(record, 'Url')).toBeUndefined();
  });

  it('gives a nested output held as text around a reference a source with its version', () => {
    const attributes = { 'Outputs.O': `pre/${REF}` };
    const referenceProvenance = { [REF]: { versions: [VERSION], region: 'us-east-1' } };
    const record: Stored = { attributes, referenceProvenance };
    expect(withMaskedSources(record, record, NONE).maskedSources).toEqual([
      { path: ['attributes', 'Outputs.O'], source: ['pre/', whole] },
    ]);
    clearMaskedSources();
    // The text beside a value this process did not read may hold a part of it.
    expect(withMaskedSources(record, record, NONE)).not.toHaveProperty('maskedSources');
    const unversioned = { attributes };
    expect(withMaskedSources(unversioned, unversioned, NONE)).not.toHaveProperty('maskedSources');
  });

  it('tells a property sent again from one that moved', () => {
    const stored = withMaskedSources(raw, masked, NONE);
    expect(provenSentAgain(stored, { Pass: SECRET }, 'Pass', NONE)).toBe(true);
    expect(provenSentAgain(stored, { Pass: 'other' }, 'Pass', NONE)).toBe(false);
    clearMaskedSources();
    expect(provenSentAgain(stored, { Pass: SECRET }, 'Pass', NONE)).toBe(false);
  });
});

describe('the version of a value an older cdkd stored in the clear', () => {
  const provenance = { [REF]: { versions: [VERSION], region: 'us-east-1' } };

  it('is the one whose value the record held', () => {
    expect(
      withVersionsOfReplacedText(
        { properties: { Url: [`https://${SECRET}`] } },
        { properties: { Url: [`https://${REF}`] } }
      )
    ).toEqual({ properties: { Url: [`https://${REF}`] }, referenceProvenance: provenance });
  });

  it.each([
    ['another value', { Url: 'https://other' }, { Url: `https://${REF}` }],
    ['the reference already', { Url: REF }, { Url: REF }],
    ['no such property', {}, { Url: REF }],
    ['two references', { Url: SECRET + SECRET }, { Url: `${REF}{{resolve:ssm-secure:x:1}}` }],
  ])('stays unknown where the record held %s', (_name, was, now) => {
    const stored = { properties: now };
    expect(withVersionsOfReplacedText({ properties: was }, stored)).toBe(stored);
  });

  it('does not replace a version the record names', () => {
    const stored = {
      properties: { Url: REF },
      referenceProvenance: { [REF]: { versions: ['v-0'] } },
    };
    expect(withVersionsOfReplacedText({ properties: { Url: SECRET } }, stored)).toBe(stored);
  });
});

describe('a recipe written as the template writes it', () => {
  const cut = { cut: ['-', 1], of: whole };
  const P = { physicalId: 'p', resourceType: 'T', properties: {}, attributes: { Url: '***' }, maskedSources: [{ path: ['attributes', 'Url'], source: ['https://', whole, '@h'] }] };
  const read = { 'Fn::GetAtt': ['P', 'Url'] };
  const written = (value: unknown, sent: string, source: unknown, secrets = NONE): unknown => {
    const R = { physicalId: 'r', resourceType: 'T', properties: { Value: '***' }, maskedSources: [{ path: ['properties', 'Value'], source }] };
    const out = withRecipesAsWritten(R as never, { P } as never, { Value: value }, { Value: sent }, secrets);
    return (out.maskedSources as MaskedLeafSource[])[0]!.source;
  };
  const url = `https://${SECRET}@h`;
  const byPieces = [['https://', { cut: ['-', 0], of: whole }], '-', cut, '@h'];

  it('replaces one that was found in pieces, where both give the text sent', () => {
    expect(written(read, url, byPieces)).toEqual(['https://', whole, '@h']);
    expect(written(read, '***', byPieces)).toEqual(['https://', whole, '@h']);
  });
  it('keeps the text the template spells, also where a secret holds the same letters', () => {
    const joined = { 'Fn::Join': ['', [read, '/Tr0ub4']] };
    expect(written(joined, `${url}/Tr0ub4`, [byPieces, WITHHELD])).toEqual(['https://', whole, '@h/Tr0ub4']);
  });
  it.each([
    ['the text sent is another one', read, `https://${SECRET}@other`, ['https://', whole, '@other']],
    ['the template says nothing', { Ref: 'X' }, url, byPieces],
  ])('stays where %s', (_name, value, sent, source) => {
    expect(written(value, sent, source)).toEqual(source);
  });
  it('stays where its text holds another secret of the run', () => {
    const source = [byPieces, '***'];
    const secrets = new Map([['otherSecret', '{{resolve:secretsmanager:two}}']]);
    const value = { 'Fn::Join': ['', [read, '/otherSecret']] };
    expect(written(value, `${url}/otherSecret`, source, secrets)).toEqual(source);
  });
});
