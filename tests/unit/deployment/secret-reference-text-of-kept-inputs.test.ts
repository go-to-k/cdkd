/**
 * An input that stands for a `{{resolve:...}}` reference and is pointed at another secret, over
 * every way a property reads it: the plan shows it, the deploy sends it, and the record holds a hash
 * of the reference's text and of nothing else.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const log = vi.hoisted(() => ({ lines: [] as string[] }));
const store = vi.hoisted(() => ({
  values: {
    dbone: 'alphaalpha-alphaone',
    dbtwo: 'bravobravo-bravotwo',
    api: 'apikeyapikey-secret',
    // The physical id the harness gives the first resource it creates.
    'p-1': 'namednamed-secret',
  } as Record<string, string>,
}));

vi.mock('../../../src/utils/logger.js', () => {
  const write = (...args: unknown[]): void => void log.lines.push(args.map(String).join(' '));
  const fns = {
    setLevel: vi.fn(),
    debug: write,
    info: write,
    warn: write,
    error: write,
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async (command: { input: { SecretId: string } }) => ({
        SecretString: store.values[command.input.SecretId],
        ARN: `arn:${command.input.SecretId}`,
        VersionId: '00000000-0000-4000-8000-000000000001',
      }),
    },
  }),
}));

import {
  inputFingerprinter,
  parameterInputsFor,
} from '../../../src/deployment/masked-property-fingerprints.js';
import { canonicalJson } from '../../../src/deployment/masked-property-fingerprints/core.js';
import { valueTextDigest } from '../../../src/deployment/masked-property-fingerprints/value-text.js';
import { CHILD, PARENT, secretSplitHarness } from './_secret-split-harness.js';

const A = '{{resolve:secretsmanager:dbone}}';
const B = '{{resolve:secretsmanager:dbtwo}}';
const API = '{{resolve:secretsmanager:api}}';
const INLINE = 'inline-plain-text';

const REF_DB = { Ref: 'Db' };
const LOOKUP = { 'Fn::FindInMap': ['Secrets', 'dev', 'db'] };
const piece = (value: unknown): unknown => ({
  'Fn::Select': [0, { 'Fn::Split': ['-', value] }],
});

/** Replaces its resource, which holds no data, so no approval is asked for. */
const CREATE_ONLY = 'Endpoint';

interface Row {
  template: (text: string, property?: string) => CloudFormationTemplate;
  /** What the entry must hash for a reference text. */
  pairs: (text: string) => Array<[unknown, unknown]>;
  value: (secret: string) => string;
  text?: (reference: string) => string;
}

function templateOf(value: unknown, property: string, extra: object = {}): CloudFormationTemplate {
  return {
    ...extra,
    Resources: {
      R:
        property === CREATE_ONLY
          ? {
              Type: 'AWS::SNS::Subscription',
              Properties: { Protocol: 'https', TopicArn: 't', [property]: value },
            }
          : {
              Type: 'AWS::SSM::Parameter',
              Properties: { Name: '/n', Type: 'String', Value: 'v', [property]: value },
            },
    },
  } as unknown as CloudFormationTemplate;
}
const parameter = (text: string, more: object = {}): object => ({
  Parameters: { Db: { Type: 'String', Default: text }, ...more },
});
const join = (...items: unknown[]): unknown => ({ 'Fn::Join': ['/', items] });
const api = store.values['api']!;
const fromParameter = (
  value: unknown,
  resolved: Row['value'],
  extra: object = {}
): Row => ({
  template: (text, property = 'Value') =>
    templateOf(value, property, { ...parameter(text), ...extra }),
  pairs: (text) => [[REF_DB, text]],
  value: resolved,
});

const ROWS: Record<string, Row> = {
  'a parameter beside a reference': fromParameter(join(REF_DB, API), (s) => `${s}/${api}`),
  'a piece of a parameter beside a reference': fromParameter(
    join(piece(REF_DB), API),
    (s) => `${s}/${api}`
  ),
  'a parameter in Fn::Sub': fromParameter({ 'Fn::Sub': `\${Db}/${API}` }, (s) => `${s}/${api}`),
  'a parameter in a taken branch': fromParameter(
    join({ 'Fn::If': ['Yes', REF_DB, 'no'] }, API),
    (s) => `${s}/${api}`,
    { Conditions: { Yes: { 'Fn::Equals': ['a', 'a'] } } }
  ),
  'a parameter alone in an encoded text': fromParameter(
    { 'Fn::Base64': { 'Fn::Join': ['', ['pw=', REF_DB]] } },
    (s) => Buffer.from(`pw=${s}`).toString('base64')
  ),
  'a parameter with text around its reference': {
    ...fromParameter(join(REF_DB, API), (s) => `${INLINE}:${s}/${api}`),
    text: (reference) => `${INLINE}:${reference}`,
  },
  'a mapping entry': {
    template: (text, property = 'Value') =>
      templateOf(join(LOOKUP, API), property, { Mappings: { Secrets: { dev: { db: text } } } }),
    pairs: (text) => [[LOOKUP, text]],
    value: (s) => `${s}/${api}`,
  },
};
const rows = Object.entries(ROWS).map(
  ([name, row]) => [name, row, (reference: string) => row.text?.(reference) ?? reference] as const
);

function digestOf(pairs: Array<[unknown, unknown]>): string {
  const digests = pairs.map(([node, text]) =>
    createHash('sha256').update(canonicalJson({ layout: 1, node, text })).digest('hex')
  );
  return `spelled-sha256:${digests.sort().join(',')}`;
}

/** The digest of what the whole value is written from. */
const VALUE_TEXT = /,?v[0-9a-f]{64}(?=\+|$)/;

function recordOf(h: ReturnType<typeof secretSplitHarness>, stack = PARENT): ResourceState {
  return h.states.get(stack)!.resources['R']!;
}
const spelledOf = (record: ResourceState): Record<string, string> =>
  record.maskedPropertySpelledFingerprints ?? {};

describe('an input pointed at another secret', () => {
  it.each(rows)('%s: shown, sent, then settled', async (_name, row, text) => {
    const h = secretSplitHarness();
    await h.deploy(row.template(text(A)));
    expect(recordOf(h).properties['Value']).toBe('***');
    expect((await h.diff(row.template(text(A)))).changes.get('R')!.changeType).toBe('NO_CHANGE');

    log.lines.length = 0;
    const shown = await h.diff(row.template(text(B)));
    expect(shown.changes.get('R')!.changeType).toBe('UPDATE');
    expect(shown.printed).not.toContain(INLINE);
    await h.deploy(row.template(text(B)));
    expect(h.sent).toEqual(['update R']);
    expect(h.live.get('R')!['Value']).toBe(row.value(store.values['dbtwo']!));
    expect(log.lines.filter((line) => line.includes(INLINE) && !line.includes('using default value'))).toEqual([]);
    expect(log.lines.join('\n')).not.toContain('cannot be proven unchanged');

    await h.deploy(row.template(text(B)));
    expect(h.sent).toEqual([]);
  });

  it.each(rows)('%s: the entry hashes the reference text alone', async (_name, row, text) => {
    const h = secretSplitHarness();
    await h.deploy(row.template(text(A)));
    const before = recordOf(h);
    const entry = spelledOf(before)['Value']!;
    expect(entry).toMatch(VALUE_TEXT);
    expect(entry.replace(VALUE_TEXT, '')).toBe(
      `${digestOf(row.pairs(text(A)))}+${before.maskedPropertyInputFingerprints!['Value']!}`
    );
    const saved = JSON.stringify(before);
    for (const secret of [...Object.values(store.values), INLINE]) {
      expect(saved).not.toContain(secret);
    }
    // The hash an older cdkd compares does not move with the reference.
    await h.deploy(row.template(text(B)));
    expect(recordOf(h).maskedPropertyInputFingerprints).toEqual(
      before.maskedPropertyInputFingerprints
    );
    // Nor does the entry move with the secret's value.
    const rotated = secretSplitHarness();
    const old = store.values['dbone']!;
    store.values['dbone'] = 'rotatedrotated-value';
    try {
      await rotated.deploy(row.template(text(A)));
    } finally {
      store.values['dbone'] = old;
    }
    expect(spelledOf(recordOf(rotated))['Value']).toBe(entry);
  });

  describe.each(['Value', CREATE_ONLY])('an older record of a masked %s', (property) => {
    const replaces = property === CREATE_ONLY;

    it.each(rows)('%s: warned of, never sent, then recorded', async (_name, row, text) => {
      for (const reference of [A, B]) {
        const h = secretSplitHarness();
        const at = (now: string): CloudFormationTemplate => row.template(text(now), property);
        await h.deploy(at(A));
        expect(recordOf(h).properties[property]).toBe('***');
        delete recordOf(h).maskedPropertySpelledFingerprints;
        delete recordOf(h).maskedSources;
        const { physicalId } = recordOf(h);
        const warnings = (): string[] =>
          log.lines.filter((line) => line.includes('cannot be proven unchanged'));

        log.lines.length = 0;
        expect((await h.diff(at(reference))).changes.get('R')!.changeType).toBe('NO_CHANGE');
        expect(warnings()).toHaveLength(1);
        log.lines.length = 0;
        await h.deploy(at(reference));
        expect(h.sent).toEqual([]);
        expect(warnings()).toEqual([expect.stringContaining(`R: ${property} `)]);
        expect(warnings()[0]).toContain("edit the property's expression");
        expect(recordOf(h).physicalId).toBe(physicalId);
        expect(spelledOf(recordOf(h))[property]).toContain(digestOf(row.pairs(text(reference))));

        log.lines.length = 0;
        await h.deploy(at(reference));
        expect(h.sent).toEqual([]);
        expect(warnings()).toEqual([]);
        const next = await h.diff(at(reference === A ? B : A));
        expect(next.changes.get('R')!.propertyChanges).toMatchObject([
          { path: property, requiresReplacement: replaces },
        ]);
        await h.deploy(at(reference === A ? B : A));
        expect(h.sent.filter((line) => !line.startsWith('delete'))).toEqual([
          replaces ? 'create R' : 'update R',
        ]);
      }
    });

    it.each(rows)('%s: recorded by an update of another property', async (_name, row, text) => {
      const h = secretSplitHarness();
      const at = (reference: string, type: string): CloudFormationTemplate => {
        const template = row.template(text(reference), property);
        template.Resources['R']!.Properties!['Tier'] = type;
        return template;
      };
      await h.deploy(at(A, 'Standard'));
      expect(recordOf(h).properties[property]).toBe('***');
      delete recordOf(h).maskedPropertySpelledFingerprints;
      await h.deploy(at(A, 'Advanced'));
      expect(h.sent).toEqual(['update R']);
      expect(spelledOf(recordOf(h))).toHaveProperty(property);
    });
  });

  describe.each([
    ['its own update went through', 'Value', 'Z', 'dbone'],
    ['its own update failed', 'Value', 'R', 'dbone'],
    ['it was replaced', CREATE_ONLY, 'Z', 'dbone'],
  ] as const)('a failed deploy, where %s', (_when, property, refused, held) => {
    it.each(rows)('%s: the entry names the secret AWS holds', async (_name, row, text) => {
      const h = secretSplitHarness();
      // Text beside a reference may be a password, so nothing recorded rebuilds the value.
      const holds = property === 'Value' && refused === 'Z' && row.text !== undefined ? 'dbtwo' : held;
      const at = (reference: string, other: string): CloudFormationTemplate => {
        const template = row.template(text(reference), property);
        template.Resources['Z'] = {
          Type: 'AWS::SSM::Parameter',
          DependsOn: 'R',
          Properties: { Name: '/z', Type: 'String', Value: other },
        };
        return template;
      };
      await h.deploy(at(A, 'one'));
      expect(recordOf(h).properties[property]).toBe('***');
      const { physicalId } = recordOf(h);
      h.refused.add(refused);
      await expect(h.deploy(at(B, 'two'))).rejects.toThrow();
      h.refused.clear();
      if (refused === 'Z') expect(h.sent).toContain(property === CREATE_ONLY ? 'create R' : 'update R');
      if (property === CREATE_ONLY) expect(recordOf(h).physicalId).toBe(physicalId);
      expect(spelledOf(recordOf(h))[property]).toContain(
        digestOf(row.pairs(text(holds === 'dbone' ? A : B)))
      );
      for (const [reference, name] of [
        [A, 'dbone'],
        [B, 'dbtwo'],
      ] as const) {
        // Its own failed update may have reached AWS all the same, so either text is sent again.
        const sent = refused === 'R' || name !== holds;
        expect((await h.diff(at(reference, 'one'))).changes.get('R')!.changeType).toBe(
          sent ? 'UPDATE' : 'NO_CHANGE'
        );
      }
    });
  });
});

describe('an input the property does not take', () => {
  const REF_OTHER = { Ref: 'Other' };
  const PW = { Pw: { Type: 'String', NoEcho: true } };
  const OVER_SECRET = { Has: { 'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'Pw' }, ''] }] } };
  const MAPPED = { Mappings: { Names: { dev: { db: A, plain: 'one' } } } };
  const defaulted = (key: string): unknown => ({
    'Fn::FindInMap': ['Names', 'dev', key, { DefaultValue: REF_OTHER }],
  });

  /** `Db` is taken and `Other` is not. */
  const CASES: Record<string, [unknown, object?]> = {
    'the other branch of a condition over a NoEcho parameter': [
      { 'Fn::If': ['Has', REF_DB, REF_OTHER] },
      { Conditions: OVER_SECRET },
    ],
    'the first branch of a condition over a NoEcho parameter': [
      { 'Fn::If': ['Hasnt', REF_OTHER, REF_DB] },
      { Conditions: { Hasnt: { 'Fn::Equals': [{ Ref: 'Pw' }, ''] } } },
    ],
    'an element a literal index skips': [{ 'Fn::Select': [1, [REF_OTHER, REF_DB]] }],
    'an element an index in text skips': [{ 'Fn::Select': ['0', [REF_DB, REF_OTHER]] }],
    'an element an index parameter skips': [{ 'Fn::Select': [{ Ref: 'At' }, [REF_OTHER, REF_DB]] }],
    'a variable Fn::Sub does not name': [
      { 'Fn::Sub': ['${Used}', { Used: REF_DB, Spare: REF_OTHER }] },
    ],
    'a default beside a present entry': [join(REF_DB, defaulted('plain')), MAPPED],
  };
  const at =
    (value: unknown, extra: object = {}) =>
    (db: string, other: string, property: string): CloudFormationTemplate =>
      templateOf(join(value, API), property, {
        Parameters: {
          Db: { Type: 'String', Default: db },
          Other: { Type: 'String', Default: other },
          At: { Type: 'Number', Default: 1 },
          Pw: { ...PW.Pw, Default: 'noecho-word' },
        },
        ...extra,
      });

  describe.each(Object.entries(CASES))('%s', (_name, [value, extra]) => {
    it.each(['Value', CREATE_ONLY])('%s: pointed elsewhere, nothing is planned', async (property) => {
      const template = at(value, extra);
      const h = secretSplitHarness();
      await h.deploy(template(A, API, property));
      expect(recordOf(h).properties[property]).toBe('***');

      log.lines.length = 0;
      expect((await h.diff(template(A, B, property))).changes.get('R')!.changeType).toBe('NO_CHANGE');
      await h.deploy(template(A, B, property));
      expect(h.sent).toEqual([]);
      // Nothing proves which branch the last deploy took.
      const warned = extra !== undefined && 'Conditions' in extra;
      expect(log.lines.some((line) => line.includes('cannot be proven unchanged'))).toBe(warned);

      const { propertyChanges } = (await h.diff(template(B, B, property))).changes.get('R')!;
      expect(propertyChanges).toMatchObject([
        { path: property, requiresReplacement: property === CREATE_ONLY },
      ]);
    });
  });

  it('the entry is the same for both verdicts of a condition over a NoEcho parameter', async () => {
    const template = (word: string): CloudFormationTemplate => {
      const t = at({ 'Fn::If': ['Has', REF_DB, REF_OTHER] }, { Conditions: OVER_SECRET })(A, B, 'Value');
      (t.Parameters!['Pw'] as unknown as Record<string, unknown>)['Default'] = word;
      return t;
    };
    const entries: string[] = [];
    for (const word of ['noecho-word', '']) {
      const h = secretSplitHarness();
      await h.deploy(template(word));
      entries.push(spelledOf(recordOf(h))['Value']!);
      expect(h.live.get('R')!['Value']).toBe(
        `${store.values[word === '' ? 'dbtwo' : 'dbone']!}/${api}`
      );
    }
    expect(entries[0]).toContain(digestOf([[REF_DB, A], [REF_OTHER, B]]));
    expect(entries[1]).toBe(entries[0]);
  });

  it.each([
    ['NoValue may move the elements', { 'Fn::Select': [0, [REF_OTHER, { Ref: 'AWS::NoValue' }]] }, {}],
    ['the default is taken', defaulted('absent'), MAPPED],
  ])('%s: the input counts', async (_name, value, extra) => {
    const template = at(value, extra);
    const h = secretSplitHarness();
    await h.deploy(template(A, API, 'Value'));
    expect((await h.diff(template(A, B, 'Value'))).changes.get('R')!.changeType).toBe('UPDATE');
  });

  it('an entry beside a default that is not taken is compared', async () => {
    const template = at(defaulted('plain'), MAPPED);
    const h = secretSplitHarness();
    await h.deploy(template(A, API, 'Value'));
    const next = template(A, API, 'Value');
    next.Mappings = { Names: { dev: { db: A, plain: 'two' } } } as never;
    expect((await h.diff(next)).changes.get('R')!.changeType).toBe('UPDATE');
  });
});

describe('an older record beside a planned update', () => {
  const at = (reference: string, tier: string): CloudFormationTemplate => {
    const template = ROWS['a parameter beside a reference']!.template(reference);
    template.Resources['R']!.Properties!['Tier'] = tier;
    return template;
  };
  const warnings = (): string[] =>
    log.lines.filter((line) => line.includes('cannot be proven unchanged'));

  it('a refused update leaves no entry, so the retry still sends or warns', async () => {
    const h = secretSplitHarness();
    await h.deploy(at(A, 'Standard'));
    delete recordOf(h).maskedPropertySpelledFingerprints;

    log.lines.length = 0;
    h.refused.add('R');
    await expect(h.deploy(at(B, 'Advanced'))).rejects.toThrow();
    h.refused.clear();
    expect(spelledOf(recordOf(h))).toEqual({});
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain('the update planned for this resource sends that change too');
    expect(warnings()[0]).not.toContain('is not sent');

    await h.deploy(at(B, 'Advanced'));
    expect(h.live.get('R')!['Value']).toBe(`${store.values['dbtwo']!}/${api}`);
    expect(spelledOf(recordOf(h))['Value']).toContain(digestOf([[REF_DB, B]]));
    log.lines.length = 0;
    await h.deploy(at(B, 'Advanced'));
    expect(warnings()).toEqual([]);
  });

  it('the refused edit taken back out: the reference is sent, as the failed update may have reached AWS', async () => {
    const h = secretSplitHarness();
    await h.deploy(at(A, 'Standard'));
    delete recordOf(h).maskedPropertySpelledFingerprints;
    h.refused.add('R');
    await expect(h.deploy(at(B, 'Advanced'))).rejects.toThrow();
    h.refused.clear();
    log.lines.length = 0;
    await h.deploy(at(B, 'Standard'));
    expect(h.sent).toEqual(['update R']);
    expect(h.live.get('R')!['Value']).toBe(`${store.values['dbtwo']!}/${api}`);
    expect(warnings()).toEqual([]);
    await h.deploy(at(B, 'Standard'));
    expect(h.sent).toEqual([]);
  });
});

describe('a parameter recorded as its reference', () => {
  const NAMED = {
    'Fn::Join': ['', ['{{resolve:secretsmanager:', { Ref: 'S' }, '}}']],
  };

  // No literal reference follows the parameter, so the writer can place both references.
  it.each([
    ['before a reference built from a name', join(REF_DB, NAMED), `${A}/{{resolve:secretsmanager:p-1}}`],
    ['after a literal reference', join(API, REF_DB), `${API}/${A}`],
  ])('%s: the record differs by value and holds no entry', async (_name, value, recorded) => {
    const h = secretSplitHarness();
    const at = (text: string): CloudFormationTemplate => {
      const template = templateOf(value, 'Value', parameter(text));
      template.Resources['S'] = { Type: 'AWS::SecretsManager::Secret', Properties: {} };
      return template;
    };
    await h.deploy(at(A));
    expect(recordOf(h).properties['Value']).toBe(recorded);
    expect(spelledOf(recordOf(h))).toEqual({});
    expect((await h.diff(at(A))).changes.get('R')!.changeType).toBe('NO_CHANGE');
    expect((await h.diff(at(B))).changes.get('R')!.changeType).toBe('UPDATE');
    await h.deploy(at(B));
    expect(h.sent).toEqual(['update R']);
    await h.deploy(at(B));
    expect(h.sent).toEqual([]);
  });
});

describe('an input whose text must not be hashed', () => {
  const declared = (definition: object): CloudFormationTemplate =>
    ({ Parameters: { Db: { Type: 'String', ...definition } }, Resources: {} }) as never;
  const kindOf = (args: Partial<Parameters<typeof parameterInputsFor>[0]>): unknown =>
    parameterInputsFor({ template: declared({}), values: { Db: A }, ...args }).parameterInput('Db');

  it.each([
    ['a NoEcho parameter', { template: declared({ NoEcho: true }) }],
    ['a value the parent passed', { nestedChild: true, supplied: { Db: A } }, { passed: true }],
    ['a nested child whose supplied values are unknown', { nestedChild: true }, { passed: true }],
    ['a masked value', { values: { Db: `***` } }],
  ] as Array<[string, object, object?]>)('%s', (_name, args, more = {}) => {
    expect(kindOf(args as never)).toEqual({ kind: 'secret', ...more });
  });

  it('a public parameter and a child default are', () => {
    expect(kindOf({})).toEqual({ kind: 'secret', spelled: A });
    expect(kindOf({ nestedChild: true, supplied: {} })).toEqual({ kind: 'secret', spelled: A });
  });

  it('a value passed to a nested child: the parent row holds the entry, the child what it is written from', async () => {
    const parent = (text: string): CloudFormationTemplate =>
      ({
        ...parameter(text),
        Resources: {
          Child: {
            Type: 'AWS::CloudFormation::Stack',
            Properties: { TemplateURL: 'u', Parameters: { Passed: join(REF_DB, API) } },
          },
        },
      }) as never;
    const child = {
      ...templateOf(join({ Ref: 'Passed' }, API), 'Value'),
      Parameters: { Passed: { Type: 'String' } },
    } as CloudFormationTemplate;
    const h = secretSplitHarness();
    await h.deploy(parent(A), {}, child);
    const row = h.states.get(PARENT)!.resources['Child']!;
    expect(spelledOf(row)['Parameters']).toContain(digestOf([[REF_DB, A]]));
    expect(spelledOf(recordOf(h, CHILD))['Value']).toMatch(/^spelled-sha256:[0-9a-f]{64},v[0-9a-f]{64},p[0-9a-f]{64}\+/);
    expect((await h.diff(parent(A), child)).changes.get('Child')!.changeType).toBe('NO_CHANGE');
    expect((await h.diff(parent(B), child)).changes.get('Child')!.changeType).toBe('UPDATE');
  });

  it.each([
    ['an import recorded as a reference', { value: B }, true],
    ['an import that carries a secret value', { value: `${B} s3cr3t`, secrets: new Map([['s3cr3t', A]]) }, false],
    ['an import the save would redact', { value: B, keepAsWritten: true }, false],
    ['a masked import', { value: '***' }, false],
  ])('%s', async (_name, resolved, hashed) => {
    const read = { 'Fn::ImportValue': 'shared' };
    const spelled = await inputFingerprinter(
      { Value: join(read, API) },
      {
        template: { Resources: {} } as never,
        parameterInput: () => ({ kind: 'unknown' }),
        resolve: async () => resolved,
      }
    ).spelled('Value');
    expect(spelled!.entry).toMatch(VALUE_TEXT);
    expect(spelled!.entry.replace(VALUE_TEXT, '')).toBe(hashed ? digestOf([[read, B]]) : 'spelled-sha256:');
    // The import stands as the template node, so nothing it carries is hashed.
    expect(spelled!.value!.digest).toBe(
      valueTextDigest({ text: { 'Fn::Join': ['', [read, `/${API}`]] }, closed: false })
    );
  });
});
