/**
 * `cdkd diff` of a stack an earlier cdkd deployed with the text of a `{{resolve:...}}` reference
 * a parameter or a mapping holds. The deploy half is `held-reference-upgrade-9209.test.ts`.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const logged = vi.hoisted(() => ({ warn: [] as string[], info: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: (line: string) => logged.info.push(line),
    warn: (line: string) => logged.warn.push(line),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
const secretSend = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  SecretsManagerClient: vi.fn(() => ({ send: secretSend, destroy: vi.fn() })),
}));
vi.mock('@aws-sdk/client-ssm', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  SSMClient: vi.fn(() => ({
    send: async () => ({
      Parameter: { Value: 'public-text', Type: 'String', Version: 1 },
    }),
    destroy: vi.fn(),
  })),
}));
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  CloudFormationClient: vi.fn(() => ({
    send: async () => {
      throw Object.assign(new Error('not in this test'), { name: 'TypeNotFoundException' });
    },
  })),
}));
vi.mock('@aws-sdk/client-sts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  STSClient: vi.fn(() => ({
    send: vi.fn().mockResolvedValue({ Account: '123456789012', Arn: 'arn:aws:iam::x:user/t' }),
    destroy: vi.fn(),
  })),
}));

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { buildDiffTree } from '../../../src/cli/commands/diff-recursive.js';
import { renderChangeLines } from '../../../src/cli/commands/diff-recursive/render.js';
import { clearRecordedSecretExpressions } from '../../../src/deployment/secret-redaction.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;
const SECRET = '{{resolve:secretsmanager:app:SecretString:long::}}';
const PUBLIC = '{{resolve:ssm:/app/public:1}}';
const MARKED = (token: string) => ({
  referenceProvenance: { [token]: { region: 'us-east-1', throughParameter: true as const } },
});
const LABEL = '[AWS may not hold this value; sent again]';

const dir = mkdtempSync(join(tmpdir(), 'cdkd-diff-held-'));
let files = 0;
const nested = (template: Bag, Parameters: Bag = {}): Bag => {
  const file = `t${files++}.json`;
  writeFileSync(join(dir, file), JSON.stringify(template));
  return {
    Type: 'AWS::CloudFormation::Stack',
    Properties: { TemplateURL: 'https://example.com/t.json', Parameters },
    Metadata: { 'aws:asset:path': file },
  };
};
const rowOf = (Parameters: Bag = {}, extra: Partial<ResourceState> = {}): ResourceState => ({
  physicalId: 'row',
  resourceType: 'AWS::CloudFormation::Stack',
  properties: { TemplateURL: 'https://example.com/t.json', Parameters },
  attributes: {},
  ...extra,
});
const leafOf = (value: unknown, extra: Partial<ResourceState> = {}): ResourceState => ({
  physicalId: 'leaf',
  resourceType: 'AWS::Lambda::Function',
  properties: { Description: value },
  attributes: {},
  ...extra,
});
const reader = { Type: 'AWS::Lambda::Function', Properties: { Description: { Ref: 'P' } } };
const holding = (token: string): Bag => ({
  Parameters: { P: { Type: 'String', Default: token } },
  Resources: { F: reader },
});

const templateFiles = (template: Bag): Record<string, string> =>
  Object.fromEntries(
    Object.entries((template['Resources'] ?? {}) as Record<string, Bag>).flatMap(([id, r]) =>
      r['Metadata'] === undefined ? [] : [[id, join(dir, (r['Metadata'] as Bag)['aws:asset:path'] as string)]]
    )
  );

async function diffOf(template: Bag, records: Record<string, Record<string, ResourceState>>) {
  const states = Object.fromEntries(
    Object.entries(records).map(([stackName, resources]) => [
      stackName,
      { version: 19, stackName, region: 'us-east-1', resources, outputs: {}, lastModified: 0 },
    ])
  ) as unknown as Record<string, StackState>;
  const reads: string[] = [];
  const root = await buildDiffTree({
    stackName: 'R',
    displayName: 'R',
    region: 'us-east-1',
    template: structuredClone(template) as unknown as CloudFormationTemplate,
    nestedTemplates: templateFiles(template),
    recursive: true,
    stateBackend: {
      getState: async (name: string) => {
        reads.push(name);
        return Object.hasOwn(states, name)
          ? { state: structuredClone(states[name]), etag: 'e' }
          : null;
      },
      listStacks: async () => Object.keys(states).map((s) => ({ stackName: s, region: 'us-east-1' })),
    } as unknown as S3StateBackend,
    diffCalculator: new DiffCalculator(),
    isNestedChild: false,
  });
  const changes: Record<string, string> = {};
  const lines: string[] = [];
  const walk = (node: typeof root): void => {
    for (const [id, change] of node.changes) {
      if (change.changeType !== 'NO_CHANGE') changes[`${node.stackName}/${id}`] = change.changeType;
    }
    renderChangeLines(node.changes, (line) => lines.push(line));
    node.children.forEach(walk);
  };
  walk(root);
  return { changes, reads, text: lines.join('\n') };
}

beforeEach(() => {
  clearRecordedSecretExpressions();
  logged.warn.length = 0;
  logged.info.length = 0;
  secretSend.mockReset();
  secretSend.mockRejectedValue(new Error('a diff reads no secret'));
});

describe('the record of a property sent as text', () => {
  it.each([
    ['a secret', SECRET],
    ['a public parameter', PUBLIC],
  ])('%s is labelled as sent again', async (_label, token) => {
    const { changes, text } = await diffOf(holding(token), { R: { F: leafOf(token) } });
    expect(changes).toEqual({ 'R/F': 'UPDATE' });
    expect(text).toContain(LABEL);
    expect(secretSend).not.toHaveBeenCalled();
  });
});

describe('a nested stack whose own default holds the reference', () => {
  it.each([
    ['a secret', SECRET],
    ['a public parameter', PUBLIC],
  ])('%s: the run its record needs is shown, and only then', async (_label, token) => {
    const template = { Resources: { C: nested(holding(token)) } };
    const before = await diffOf(template, { R: { C: rowOf() }, 'R~C': { F: leafOf(token) } });
    expect(before.changes).toEqual({ 'R/C': 'UPDATE', 'R~C/F': 'UPDATE' });
    expect(before.text).toContain(LABEL);
    expect(before.text).toContain('[nested stack deployed to correct a resource below it');
    expect(logged.info.filter((line) => line.includes('C: a resource below it'))).toHaveLength(1);
    const settled = token === PUBLIC ? leafOf('public-text') : leafOf(token, MARKED(token));
    const after = await diffOf(template, { R: { C: rowOf() }, 'R~C': { F: settled } });
    expect(after.changes).toEqual({});
    expect(secretSend).not.toHaveBeenCalled();
  });

  it('two levels down, every row above it runs', async () => {
    const template = { Resources: { C: nested({ Resources: { D: nested(holding(SECRET)) } }) } };
    const { changes } = await diffOf(template, {
      R: { C: rowOf() },
      'R~C': { D: rowOf() },
      'R~C~D': { F: leafOf(SECRET) },
    });
    expect(changes).toEqual({ 'R/C': 'UPDATE', 'R~C/D': 'UPDATE', 'R~C~D/F': 'UPDATE' });
  });

  it.each([
    ['its own parameter', { Ref: 'Own' }, { 'R/C': 'UPDATE', 'R~C/F': 'UPDATE' }, 'a'],
    ['a literal the parent gives', { Ref: 'Given' }, { 'R/C': 'UPDATE' }, 'a'],
    ['a value only the parent resolves', { Ref: 'Given' }, {}, { Ref: 'G' }],
    ['a parameter read from AWS', { Ref: 'Read' }, {}, 'a'],
    ['a reference', SECRET, {}, 'a'],
  ])('a branch on a condition over %s', async (_label, read, expected, given) => {
    const child = {
      Parameters: {
        P: { Type: 'String', Default: SECRET },
        Own: { Type: 'String', Default: 'a' },
        Given: { Type: 'String' },
        Read: { Type: 'AWS::SSM::Parameter::Value<String>', Default: 'a' },
      },
      Conditions: { On: { 'Fn::Equals': [read, 'a'] } },
      Resources: {
        F: {
          Type: 'AWS::Lambda::Function',
          Properties: { Description: { 'Fn::If': ['On', { Ref: 'P' }, 'x'] } },
        },
      },
    };
    const { changes } = await diffOf(
      {
        Parameters: { G: { Type: 'String', Default: 'a' } },
        Resources: { C: nested(child, { Given: given }) },
      },
      { R: { C: rowOf({ Given: 'a' }) }, 'R~C': { F: leafOf(SECRET) } }
    );
    expect(changes['R/C']).toBe((expected as Record<string, string>)['R/C']);
    // The child's own diff evaluates the spelled one; the check of the row above adds no read.
    expect(secretSend).toHaveBeenCalledTimes(read === SECRET ? 1 : 0);
  });

  it('a nested stack that holds no reference costs no read of its record', async () => {
    const plain = { Resources: { F: { ...reader, Properties: { Description: 'd' } } } };
    const records = { R: { C: rowOf() }, 'R~C': { F: leafOf('d') } };
    const without = await diffOf({ Resources: { C: nested(plain) } }, records);
    const other = await diffOf({ Resources: { C: nested(holding(SECRET)) } }, records);
    const count = (reads: string[]) => reads.filter((name) => name === 'R~C').length;
    expect(count(without.reads)).toBe(count(other.reads) - 1);
  });
});

describe('a condition of a nested stack over a reference its parent holds', () => {
  const child = {
    Parameters: { In: { Type: 'String' } },
    Conditions: { Text: { 'Fn::Equals': [{ Ref: 'In' }, 'public-text'] } },
    Resources: {
      G: { Type: 'AWS::Lambda::Function', Condition: 'Text', Properties: { Description: 'd' } },
    },
  };
  const parent = (token: string, row: unknown = { Ref: 'P' }) => ({
    Parameters: { P: { Type: 'String', Default: token } },
    Resources: { C: nested(child, { In: row }) },
  });
  const flips = () => logged.warn.filter((line) => line.includes('An earlier cdkd compared'));

  it('public: the resource it now creates is shown', async () => {
    const { changes } = await diffOf(parent(PUBLIC), {
      R: { C: rowOf({ In: PUBLIC }) },
      'R~C': { Other: leafOf('d') },
    });
    expect(changes).toMatchObject({ 'R~C/G': 'CREATE' });
    expect(flips()).toEqual([]);
  });
  it('secret: the resources it gates are named, and no secret is read', async () => {
    await diffOf(parent(SECRET), {
      R: { C: rowOf({ In: SECRET }) },
      'R~C': { G: leafOf('d') },
    });
    expect(flips()).toHaveLength(1);
    expect(flips()[0]).toContain('G');
    expect(secretSend).not.toHaveBeenCalled();
  });
  it.each([
    ['a reference spelled in the row was always resolved', parent(SECRET, SECRET), { G: leafOf('d') }],
    ['nothing is deployed yet', parent(SECRET), {}],
  ])('%s: nothing is said', async (_label, template, resources) => {
    await diffOf(template, { R: { C: rowOf({ In: SECRET }) }, 'R~C': resources });
    expect(flips()).toEqual([]);
  });
});

describe('a reference handed down two levels', () => {
  const grand = { Parameters: { In: { Type: 'String' } }, Resources: { F: { Type: 'AWS::Lambda::Function', Properties: { Description: { Ref: 'In' } } } } };
  const middle = (row: unknown) => ({
    Parameters: { Mid: { Type: 'String' } },
    Resources: { D: nested(grand, { In: row }) },
  });
  it.each([
    ['spelled by the root: always resolved', SECRET, {}],
    ['held by the root', { Ref: 'P' }, { 'R/C': 'UPDATE', 'R~C/D': 'UPDATE', 'R~C~D/F': 'UPDATE' }],
  ])('%s', async (_label, row, expected) => {
    const template = {
      Parameters: { P: { Type: 'String', Default: SECRET } },
      Resources: { C: nested(middle({ Ref: 'Mid' }), { Mid: row }) },
    };
    const { changes } = await diffOf(template, {
      R: { C: rowOf({ Mid: SECRET }) },
      'R~C': { D: rowOf({ In: SECRET }) },
      'R~C~D': { F: leafOf(SECRET) },
    });
    expect(changes).toEqual(expected);
  });
});
