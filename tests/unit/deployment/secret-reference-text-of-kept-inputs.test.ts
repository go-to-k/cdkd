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
      R: {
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
  const digest = createHash('sha256')
    .update(canonicalJson({ layout: 1, pairs: pairs.map((pair) => canonicalJson(pair)).sort() }))
    .digest('hex');
  return `spelled-sha256:${digest}`;
}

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
    expect(entry).toBe(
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

  it.each(rows)('%s: an older record is sent once', async (_name, row, text) => {
    const h = secretSplitHarness();
    await h.deploy(row.template(text(A)));
    delete recordOf(h).maskedPropertySpelledFingerprints;
    const shown = (await h.diff(row.template(text(A)))).changes.get('R')!;
    expect(shown.changeType).toBe('UPDATE');
    expect(shown.propertyChanges!.some((pc) => pc.requiresReplacement)).toBe(false);
    await h.deploy(row.template(text(A)));
    expect(h.sent).toEqual(['update R']);
    expect(spelledOf(recordOf(h))).toHaveProperty('Value');
    await h.deploy(row.template(text(A)));
    expect(h.sent).toEqual([]);
  });

  it.each(rows)(
    '%s: a create-only property is replaced on proof only',
    async (_name, row, text) => {
      const h = secretSplitHarness();
      const at = (reference: string): CloudFormationTemplate =>
        row.template(text(reference), 'Name');
      await h.deploy(at(A));
      const moved = (await h.diff(at(B))).changes.get('R')!;
      expect(moved.propertyChanges).toMatchObject([{ path: 'Name', requiresReplacement: true }]);

      delete recordOf(h).maskedPropertySpelledFingerprints;
      log.lines.length = 0;
      for (const reference of [A, B]) {
        expect((await h.diff(at(reference))).changes.get('R')!.changeType).toBe('NO_CHANGE');
      }
      expect(log.lines.join('\n')).toContain('cannot be proven unchanged');
      // An update of another property proves nothing about the name, so it records nothing.
      const other = at(A);
      other.Resources['R']!.Properties!['Value'] = 'w';
      await h.deploy(other);
      expect(h.sent).toEqual(['update R']);
      expect(spelledOf(recordOf(h))).not.toHaveProperty('Name');
    }
  );

  describe.each([
    // A masked value cannot be written back, so the rollback leaves the new one and its record.
    ['its own update went through', 'Value', 'Z', 'dbtwo'],
    ['its own update failed', 'Value', 'R', 'dbone'],
    ['it was replaced', 'Name', 'Z', 'dbone'],
  ] as const)('a failed deploy, where %s', (_when, property, refused, held) => {
    it.each(rows)('%s: the entry names the secret AWS holds', async (_name, row, text) => {
      const h = secretSplitHarness();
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
      const { physicalId } = recordOf(h);
      h.refuse.add(refused);
      await expect(h.deploy(at(B, 'two'))).rejects.toThrow();
      h.refuse.clear();
      if (property === 'Name') expect(recordOf(h).physicalId).toBe(physicalId);
      expect(spelledOf(recordOf(h))[property]).toContain(
        digestOf(row.pairs(text(held === 'dbone' ? A : B)))
      );
      for (const [reference, name] of [
        [A, 'dbone'],
        [B, 'dbtwo'],
      ] as const) {
        expect((await h.diff(at(reference, 'one'))).changes.get('R')!.changeType).toBe(
          name === held ? 'NO_CHANGE' : 'UPDATE'
        );
      }
    });
  });
});

describe('an input whose text must not be hashed', () => {
  const declared = (definition: object): CloudFormationTemplate =>
    ({ Parameters: { Db: { Type: 'String', ...definition } }, Resources: {} }) as never;
  const kindOf = (args: Partial<Parameters<typeof parameterInputsFor>[0]>): unknown =>
    parameterInputsFor({ template: declared({}), values: { Db: A }, ...args }).parameterInput('Db');

  it.each([
    ['a NoEcho parameter', { template: declared({ NoEcho: true }) }],
    ['a value the parent passed', { nestedChild: true, supplied: { Db: A } }],
    ['a nested child whose supplied values are unknown', { nestedChild: true }],
    ['a masked value', { values: { Db: `***` } }],
  ])('%s', (_name, args) => {
    expect(kindOf(args)).toEqual({ kind: 'secret' });
  });

  it('a public parameter and a child default are', () => {
    expect(kindOf({})).toEqual({ kind: 'secret', spelled: A });
    expect(kindOf({ nestedChild: true, supplied: {} })).toEqual({ kind: 'secret', spelled: A });
  });

  it('a value passed to a nested child: the parent row holds the entry, the child none', async () => {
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
    expect(recordOf(h, CHILD).maskedPropertySpelledFingerprints).toBeUndefined();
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
    expect(spelled).toBe(hashed ? digestOf([[read, B]]) : undefined);
  });
});
