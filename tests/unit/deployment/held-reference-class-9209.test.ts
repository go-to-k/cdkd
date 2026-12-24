/**
 * A `{{resolve:...}}` reference held by a parameter or a mapping behaves as the same reference
 * spelled in the template: generated over every source, position and record age, with the
 * template spelling as the oracle.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const logged = vi.hoisted(() => ({ warn: [] as string[], all: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const line = (sink?: string[]) =>
    vi.fn((...a: unknown[]) => {
      logged.all.push(a.map(String).join(' '));
      sink?.push(a.map(String).join(' '));
    });
  const fns: Record<string, unknown> = {
    setLevel: vi.fn(),
    debug: line(),
    info: line(),
    warn: line(logged.warn),
    error: line(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
const aws = vi.hoisted(() => ({
  calls: 0,
  sm: async (): Promise<unknown> => {
    aws.calls++;
    return {
      SecretString: JSON.stringify({ long: 'plain-secret-value', short: 'q7' }),
      VersionId: '11111111-2222-3333-4444-555555555555',
    };
  },
  ssm: async (command: { input?: { Name?: string } }): Promise<unknown> => {
    aws.calls++;
    const secure = command.input?.Name?.startsWith('/app/secure');
    return {
      Parameter: secure
        ? { Value: 'plain-secure-value', Type: 'SecureString', Version: 1 }
        : { Value: 'public-text', Type: 'String', Version: 1 },
    };
  },
}));
const config = { region: () => Promise.resolve('us-east-1') };
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    secretsManager: { send: aws.sm, config },
    ssm: { send: aws.ssm, config },
  }),
}));
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  CloudFormationClient: vi.fn(() => ({
    send: () => Promise.reject(new Error('DescribeType unavailable in this test')),
  })),
}));
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  SecretsManagerClient: class {
    config = config;
    send = aws.sm;
    destroy(): void {}
  },
}));
vi.mock('@aws-sdk/client-ssm', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  SSMClient: class {
    config = config;
    send = aws.ssm;
    destroy(): void {}
  },
}));
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { clearRecordedSecretExpressions } from '../../../src/deployment/secret-redaction.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { resolveImportedProperties } from '../../../src/cli/commands/import.js';
import { computeStackDiff } from '../../../src/cli/commands/diff-recursive.js';
import { findDestructiveChanges } from '../../../src/analyzer/destructive-changes.js';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import {
  recordNestedStackParameterExpressions,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import { snapshotPassProvenance } from '../../../src/deployment/secret-redaction/reference-provenance.js';
import { carriesResolvedSecret } from '../../../src/provisioning/custom-resource-secure-references.js';
import type { StackState } from '../../../src/types/state.js';
import {
  deployOnce,
  PUBLIC,
  SECRET,
  SECRETS,
  SECURE,
  SHORT,
  SSM_SECURE,
  VALUE_OF,
  type Bag,
} from './_held-reference-harness.js';

const TOKENS = {
  secret: SECRET,
  short: SHORT,
  secure: SECURE,
  'ssm-secure': SSM_SECURE,
  public: PUBLIC,
};

/** How the text reaches the property: the node that reads it, and what declares it. */
const SOURCES: Record<string, (token: string) => { node: unknown; template: Bag; options?: Bag }> =
  {
    default: (token) => ({
      node: { Ref: 'P' },
      template: { Parameters: { P: { Type: 'String', Default: token } } },
    }),
    given: (token) => ({
      node: { Ref: 'P' },
      template: { Parameters: { P: { Type: 'String' } } },
      options: { parameters: { P: token } },
    }),
    mapping: (token) => ({
      node: { 'Fn::FindInMap': ['M', 'a', 'b'] },
      template: { Mappings: { M: { a: { b: token } } } },
    }),
    'mapping default': (token) => ({
      node: { 'Fn::FindInMap': ['M', 'a', 'none', { DefaultValue: { Ref: 'P' } }] },
      template: {
        Mappings: { M: { a: { b: 'x' } } },
        Parameters: { P: { Type: 'String', Default: token } },
      },
    }),
  };

const POSITIONS: Record<string, (node: unknown) => Bag> = {
  whole: (node) => ({ Description: node }),
  member: (node) => ({ Environment: { Variables: { X: node, Y: 'plain' } } }),
  list: (node) => ({ Layers: ['first', node] }),
  'sub inline': (node) =>
    typeof node === 'object' && node !== null && 'Ref' in node
      ? { Description: { 'Fn::Sub': 'a-${P}' } }
      : { Description: { 'Fn::Join': ['', ['a-', node]] } },
  taken: (node) => ({ Description: { 'Fn::If': ['Yes', node, 'other'] } }),
  join: (node) => ({ Description: { 'Fn::Join': ['-', ['a', node, 'b']] } }),
  sub: (node) => ({ Description: { 'Fn::Sub': ['a-${V}', { V: node }] } }),
  chosen: (node) => ({ Description: { 'Fn::Select': [0, [node, 'other']] } }),
  base64: (node) => ({ Description: { 'Fn::Base64': node } }),
  pieces: (node) => ({ Description: 'd', Layers: { 'Fn::Split': ['|', node] } }),
  piece: (node) => ({ Description: { 'Fn::Select': [0, { 'Fn::Split': ['|', node] }] } }),
};
/** Positions whose property an earlier cdkd sent as the reference text, whole in the record. */
const SENT_AS_TEXT = ['whole', 'member', 'list', 'taken', 'chosen', 'piece', 'pieces'];

/** Positions where it resolved the reference, or whose record names the mask. */
const SENT_AS_VALUE = ['join', 'sub', 'sub inline'];

const templateOf = (properties: Bag, extra: Bag = {}): Bag => ({
  Conditions: { Yes: { 'Fn::Equals': ['a', 'a'] } },
  Resources: {
    F: { Type: 'AWS::Lambda::Function', Properties: { MemorySize: 128, ...properties } },
  },
  ...extra,
});

const rows = Object.keys(SOURCES).flatMap((source) =>
  Object.keys(POSITIONS).flatMap((position) =>
    Object.keys(TOKENS).map((kind) => [source, position, kind] as const)
  )
);

const caseOf = (source: string, position: string, kind: string) => {
  const token = TOKENS[kind as keyof typeof TOKENS] ?? 'plain';
  const { node, template, options } = SOURCES[source]!(token);
  return {
    token,
    held: { template: templateOf(POSITIONS[position]!(node), template), ...(options && { options }) },
    // A held text is split before its references are resolved; one written in place, after.
    spelled: {
      template: templateOf(
        position === 'piece'
          ? POSITIONS['whole']!(token)
          : position === 'pieces'
            ? { Description: 'd', Layers: [token] }
            : POSITIONS[position]!(token)
      ),
    },
  };
};

const withoutMarker = (resources: StackState['resources']): StackState['resources'] => {
  const out = structuredClone(resources);
  for (const record of Object.values(out)) {
    for (const entry of Object.values(record.referenceProvenance ?? {})) {
      delete entry.throughParameter;
    }
  }
  return out;
};
const replaceText = <T>(value: T, from: string, to: string): T =>
  JSON.parse(JSON.stringify(value).split(from).join(to)) as T;

const secretTexts = SECRETS.map((token) => VALUE_OF[token]!);
/** `q7` is looked for as a whole JSON string, being short enough to occur by chance. */
const leaks = (value: unknown): string[] => {
  const text = JSON.stringify(value);
  return secretTexts.filter((s) => text.includes(s.length < 4 ? `"${s}"` : s));
};

beforeEach(() => {
  clearRecordedSecretExpressions();
  logged.warn.length = 0;
  logged.all.length = 0;
  aws.calls = 0;
});

describe('a reference held by a parameter or a mapping', () => {
  it.each(rows)('%s, %s, %s: is sent and recorded as the template spelling', async (...row) => {
    const { held, spelled, token } = caseOf(...row);
    const oracle = await deployOnce(spelled);
    expect(oracle.thrown).toBeUndefined();
    clearRecordedSecretExpressions();
    aws.calls = 0;
    const run = await deployOnce(held);
    expect(run.thrown).toBeUndefined();
    expect(run.sent).toEqual(oracle.sent);
    // `Fn::Select` of a spelled reference is recorded masked; of a held one, as an earlier cdkd did.
    expect(run.after.resources['F']!.properties).toEqual(
      row[1] === 'chosen' && row[2] !== 'public'
        ? { MemorySize: 128, Description: token }
        : oracle.after.resources['F']!.properties
    );
    expect(leaks([run.saved, run.journal, logged.all])).toEqual([]);
    expect(aws.calls).toBe(1);

    clearRecordedSecretExpressions();
    const again = await deployOnce({ ...held, resources: run.after.resources });
    expect(again.thrown).toBeUndefined();
    expect(again.sent).toEqual([]);
  });
});

const upgrades = rows.filter(([, position]) => SENT_AS_TEXT.includes(position));
const PROVENANCES = ['no provenance', 'empty entry'];

/** The record an earlier cdkd left: the text in `properties`, and in AWS. */
const olderRecord = (
  resources: StackState['resources'],
  token: string,
  provenance: string,
  observed: boolean
): StackState['resources'] => {
  const out = replaceText(resources, VALUE_OF[token]!, token);
  const record = out['F']!;
  delete record.referenceProvenance;
  if (provenance === 'empty entry') record.referenceProvenance = { [token]: {} };
  if (observed) record.observedProperties = structuredClone(record.properties);
  return out;
};

describe('a record of an earlier cdkd', () => {
  it.each(
    upgrades.flatMap((row) => PROVENANCES.map((p, i) => [...row, p, i % 2 === 0] as const))
  )('%s, %s, %s, %s: the value is sent once, in place', async (...row) => {
    const [source, position, kind, provenance, observed] = row;
    const { held, token } = caseOf(source, position, kind);
    const fresh = await deployOnce(held);
    clearRecordedSecretExpressions();
    const run = await deployOnce({
      ...held,
      resources: olderRecord(fresh.after.resources, token, provenance, observed),
    });
    expect(run.thrown).toBeUndefined();
    expect(run.sent).toEqual([{ op: 'update', id: 'F', props: fresh.sent[0]!.props }]);
    expect(leaks([run.saved, run.journal, logged.all])).toEqual([]);
    expect(run.after.resources['F']!.unsettledProperties).toBeUndefined();
    clearRecordedSecretExpressions();
    const again = await deployOnce({ ...held, resources: run.after.resources });
    expect(again.sent).toEqual([]);
  });

  it.each(rows.filter(([, position]) => SENT_AS_VALUE.includes(position)))(
    '%s, %s, %s: what already held the value is not sent again',
    async (...row) => {
      const { held } = caseOf(...row);
      const fresh = await deployOnce(held);
      for (const resources of [
        withoutMarker(fresh.after.resources),
        olderRecord(fresh.after.resources, 'none', 'no provenance', true),
      ]) {
        clearRecordedSecretExpressions();
        const run = await deployOnce({ ...held, resources });
        expect(run.thrown).toBeUndefined();
        expect(run.sent).toEqual([]);
      }
    }
  );

  it.each(Object.keys(SOURCES))('%s: an encoded reference is sent once', async (source) => {
    const { held } = caseOf(source, 'base64', 'secret');
    const fresh = await deployOnce(held);
    const resources = structuredClone(fresh.after.resources);
    resources['F']!.properties['Description'] = Buffer.from(SECRET).toString('base64');
    clearRecordedSecretExpressions();
    const run = await deployOnce({ ...held, resources });
    expect(run.sent).toEqual([{ op: 'update', id: 'F', props: fresh.sent[0]!.props }]);
    clearRecordedSecretExpressions();
    expect((await deployOnce({ ...held, resources: run.after.resources })).sent).toEqual([]);
  });

  it.each(Object.keys(TOKENS))('imported, %s: AWS never held the text, so nothing is sent', async (kind) => {
    const { held, token } = caseOf('default', 'whole', kind);
    const fresh = await deployOnce(held);
    const resources = olderRecord(fresh.after.resources, token, 'no provenance', false);
    resources['F']!.observedProperties = { Description: '***', MemorySize: 128 };
    clearRecordedSecretExpressions();
    const run = await deployOnce({ ...held, resources });
    expect(run.thrown).toBeUndefined();
    expect(run.sent).toEqual([]);
    expect(logged.warn.join()).not.toContain('AWS holds the text');
  });

  it.each(Object.keys(TOKENS))('create-only, %s: is kept, and reported once', async (kind) => {
    const token = TOKENS[kind as keyof typeof TOKENS];
    const template = templateOf(
      { FunctionName: { Ref: 'P' } },
      { Parameters: { P: { Type: 'String', Default: token } } }
    );
    const record = {
      F: {
        physicalId: 'F-1',
        resourceType: 'AWS::Lambda::Function',
        properties: { MemorySize: 128, FunctionName: token },
        observedProperties: { MemorySize: 128, FunctionName: token },
        attributes: {},
        dependencies: [],
      },
    } as unknown as StackState['resources'];
    const run = await deployOnce({ template, resources: record });
    expect(run.thrown).toBeUndefined();
    expect(run.sent).toEqual([]);
    const reports = () => logged.warn.filter((line) => line.includes('AWS holds the text'));
    expect(reports()).toHaveLength(1);
    expect(reports()[0]).toContain('F.FunctionName');
    // `cdkd drift` compares what this holds with the text AWS still has.
    const kept = kind === 'public' ? VALUE_OF[token] : token;
    expect(run.after.resources['F']!.properties['FunctionName']).toBe(kept);
    expect(run.after.resources['F']!.observedProperties!['FunctionName']).toBe(kept);
    clearRecordedSecretExpressions();
    const again = await deployOnce({ template, resources: run.after.resources });
    expect(again.sent).toEqual([]);
    expect(reports()).toHaveLength(1);
  });

  it('a custom resource is not sent again', async () => {
    const template = {
      Parameters: { P: { Type: 'String', Default: SECRET } },
      Resources: {
        F: { Type: 'Custom::Thing', Properties: { ServiceToken: 'arn:x', Given: { Ref: 'P' } } },
      },
    };
    const resources = {
      F: {
        physicalId: 'F-1',
        resourceType: 'Custom::Thing',
        properties: { ServiceToken: 'arn:x', Given: SECRET },
        attributes: {},
        dependencies: [],
      },
    } as unknown as StackState['resources'];
    expect((await deployOnce({ template, resources })).sent).toEqual([]);
  });
});

describe('a list that holds references', () => {
  const list = ['a', SECRET, 'c'];
  it.each([
    ['mapping', { 'Fn::FindInMap': ['M', 'a', 'b'] }, { Mappings: { M: { a: { b: [...list, SHORT, PUBLIC] } } } }],
    ['list parameter', { Ref: 'P' }, { Parameters: { P: { Type: 'CommaDelimitedList', Default: list.join(',') } } }],
  ])('%s: each member is sent as its value and recorded as its reference', async (_name, node, extra) => {
    for (const layers of [node, { 'Fn::If': ['Yes', node, []] }]) {
      clearRecordedSecretExpressions();
      const template = templateOf({ Layers: layers }, extra as Bag);
      const run = await deployOnce({ template });
      expect(run.thrown).toBeUndefined();
      const members = _name === 'mapping' ? [...list, SHORT, PUBLIC] : list;
      expect(run.sent[0]!.props['Layers']).toEqual(members.map((m) => VALUE_OF[m] ?? m));
      expect(run.after.resources['F']!.properties['Layers']).toEqual(
        members.map((m) => (m === PUBLIC ? VALUE_OF[m] : m))
      );
      expect(leaks([run.saved, run.journal, logged.all])).toEqual([]);
      clearRecordedSecretExpressions();
      expect((await deployOnce({ template, resources: run.after.resources })).sent).toEqual([]);
      clearRecordedSecretExpressions();
      const older = olderRecord(run.after.resources, PUBLIC, 'no provenance', true);
      const upgraded = await deployOnce({ template, resources: older });
      expect(upgraded.sent).toEqual([{ op: 'update', id: 'F', props: run.sent[0]!.props }]);
    }
  });
});

describe('a list read by another function', () => {
  const list = ['a', SECRET, SHORT, PUBLIC];
  const template = (description: unknown): Bag =>
    templateOf(
      { Description: description },
      { Mappings: { M: { a: { b: list } } }, Parameters: { P: { Type: 'CommaDelimitedList', Default: list.join(',') } } }
    );
  const nodes = [{ 'Fn::FindInMap': ['M', 'a', 'b'] }, { Ref: 'P' }];
  it.each(nodes.flatMap((node) => list.map((member, i) => [member, i, node] as const)))(
    'Fn::Select of %s (%i)',
    async (member, i, node) => {
      const chosen = template({ 'Fn::Select': [i, node] });
      const run = await deployOnce({ template: chosen });
      expect(run.sent[0]!.props['Description']).toBe(VALUE_OF[member] ?? member);
      const stored = member === PUBLIC ? VALUE_OF[PUBLIC] : member;
      expect(run.after.resources['F']!.properties['Description']).toBe(stored);
      expect(leaks([run.saved, run.journal, logged.all])).toEqual([]);
      clearRecordedSecretExpressions();
      expect((await deployOnce({ template: chosen, resources: run.after.resources })).sent).toEqual([]);
      clearRecordedSecretExpressions();
      const older = olderRecord(run.after.resources, PUBLIC, 'no provenance', true);
      expect((await deployOnce({ template: chosen, resources: older })).sent).toHaveLength(member === 'a' ? 0 : 1);
    }
  );
  it.each(nodes)('Fn::Join is recorded as before, so nothing is sent again', async (node) => {
    const joined = template({ 'Fn::Join': ['+', node] });
    const run = await deployOnce({ template: joined });
    expect(run.sent[0]!.props['Description']).toBe(`a+plain-secret-value+q7+public-text`);
    expect(run.after.resources['F']!.properties['Description']).toBe(`a+${SECRET}+${SHORT}+public-text`);
    clearRecordedSecretExpressions();
    const older = withoutMarker(run.after.resources);
    expect((await deployOnce({ template: joined, resources: older })).sent).toEqual([]);
  });
});

it('a read in the branch not taken does not send the taken one again', async () => {
  const template = templateOf(
    {
      Description: {
        'Fn::If': ['Never', { Ref: 'P' }, { 'Fn::Join': ['', ['a-', { Ref: 'P' }]] }],
      },
    },
    {
      Parameters: { P: { Type: 'String', Default: SECRET } },
      Conditions: { Never: { 'Fn::Equals': ['a', 'b'] } },
    }
  );
  const run = await deployOnce({ template });
  expect(run.sent[0]!.props['Description']).toBe(`a-${VALUE_OF[SECRET]}`);
  clearRecordedSecretExpressions();
  const older = withoutMarker(run.after.resources);
  expect((await deployOnce({ template, resources: older })).sent).toEqual([]);
});

it('a delimiter inside the reference cuts its text, as before', async () => {
  const run = await deployOnce({
    template: templateOf(
      {
        Description: { 'Fn::Select': [1, { 'Fn::Split': [',', { Ref: 'P' }] }] },
        Runtime: { 'Fn::Select': [0, { 'Fn::Split': [':', { Ref: 'P' }] }] },
        Layers: { 'Fn::Split': [',', { Ref: 'P' }] },
      },
      { Parameters: { P: { Type: 'String', Default: `${SECRET},b${SHORT},c` } } }
    ),
  });
  expect(run.sent[0]!.props).toMatchObject({
    Description: `b${VALUE_OF[SHORT]}`,
    Runtime: '{{resolve',
    Layers: [VALUE_OF[SECRET], `b${VALUE_OF[SHORT]}`, 'c'],
  });
  expect(run.after.resources['F']!.properties).toMatchObject({
    Description: `b${SHORT}`,
    Layers: [SECRET, `b${SHORT}`, 'c'],
  });
  expect(leaks([run.saved, run.journal, logged.all])).toEqual([]);
});

describe('what stays as it was', () => {
  it.each(Object.values(TOKENS))('a condition compares the text of %s', async (token) => {
    const gated = (against: string): Bag => ({
      Parameters: { P: { Type: 'String', Default: token } },
      Conditions: { Is: { 'Fn::Equals': [{ Ref: 'P' }, against] } },
      Resources: {
        F: { Type: 'AWS::Lambda::Function', Properties: { MemorySize: 128 }, Condition: 'Is' },
      },
    });
    const parameter = { 'Fn::Equals': [{ Ref: 'P' }, { 'Fn::FindInMap': ['M', 'a', 'b'] }] };
    const twoReads = { ...gated(''), Conditions: { Is: parameter }, Mappings: { M: { a: { b: token } } } };
    expect((await deployOnce({ template: gated(VALUE_OF[token]!) })).sent).toEqual([]);
    expect((await deployOnce({ template: twoReads })).sent).toHaveLength(1);
    expect(aws.calls).toBe(0);
  });

  it('a template whose parameters hold no reference makes no call', async () => {
    const run = await deployOnce(caseOf('default', 'whole', 'none').held);
    expect(run.sent).toHaveLength(1);
    expect(aws.calls).toBe(0);
  });

  it('a NoEcho parameter is sent as before', async () => {
    const template = templateOf(
      { Description: { Ref: 'P' } },
      { Parameters: { P: { Type: 'String', NoEcho: true, Default: SECRET } } }
    );
    const run = await deployOnce({ template });
    expect(run.sent[0]?.props['Description'] ?? SECRET).toBe(SECRET);
    expect(aws.calls).toBe(0);
  });

  it('a value the parent stack resolved is not read as a reference again', async () => {
    const template = templateOf(
      { Description: { Ref: 'P' } },
      { Parameters: { P: { Type: 'String' } } }
    );
    const run = await deployOnce({
      template,
      options: { parameters: { P: PUBLIC }, inheritedSecrets: new Map([[PUBLIC, SECRET]]) },
    });
    expect(run.sent[0]!.props['Description']).toBe(PUBLIC);
    expect(aws.calls).toBe(0);
  });
});

describe('an output', () => {
  const nodes: Record<string, { held: unknown; spelled: (text: string) => string }> = {
    ref: { held: { Ref: 'P' }, spelled: (text) => text },
    mapping: { held: { 'Fn::FindInMap': ['M', 'a', 'b'] }, spelled: (text) => text },
    taken: { held: { 'Fn::If': ['Yes', { Ref: 'P' }, 'x'] }, spelled: (text) => text },
    chosen: { held: { 'Fn::Select': [0, [{ Ref: 'P' }, 'x']] }, spelled: (text) => text },
    member: { held: { 'Fn::Select': [1, { Ref: 'L' }] }, spelled: (text) => text },
    join: { held: { 'Fn::Join': ['-', ['a', { Ref: 'P' }]] }, spelled: (text) => `a-${text}` },
    'joined list': { held: { 'Fn::Join': ['-', { Ref: 'L' }] }, spelled: (text) => `x-${text}` },
    sub: { held: { 'Fn::Sub': 'a-${P}' }, spelled: (text) => `a-${text}` },
    'sub variable': {
      held: { 'Fn::Sub': ['a-${V}', { V: { Ref: 'P' } }] },
      spelled: (text) => `a-${text}`,
    },
  };
  it.each(
    Object.keys(nodes).flatMap((node) =>
      Object.keys(TOKENS).flatMap((kind) => [
        [node, kind, ''] as const,
        [node, kind, 'around'] as const,
      ])
    )
  )('%s, %s %s: is stored as the template spelling, and so is its export', async (node, kind, around) => {
    const token = TOKENS[kind as keyof typeof TOKENS];
    const text = around === '' ? token : `pre-${token}-post`;
    const outputs = async (value: unknown) => {
      clearRecordedSecretExpressions();
      const template = {
        ...templateOf(
          {},
          {
            Parameters: {
              P: { Type: 'String', Default: text },
              L: { Type: 'CommaDelimitedList', Default: `x,${text}` },
            },
            Mappings: { M: { a: { b: text } } },
          }
        ),
        Outputs: { O: { Value: value, Export: { Name: 'x' } } },
      };
      const run = await deployOnce({ template });
      expect(run.thrown).toBeUndefined();
      expect(JSON.stringify([run.saved, run.journal, logged.all])).not.toMatch(
        /pre-(q7|plain-)|"q7"|plain-sec/
      );
      return run.after.outputs;
    };
    const { held, spelled } = nodes[node]!;
    expect(await outputs(held)).toEqual(await outputs(spelled(text)));
  });
});

describe('what is not held by a parameter or a mapping', () => {
  it.each([
    ['a physical id', { Ref: 'R' }],
    ['an attribute', { 'Fn::GetAtt': ['R', 'Arn'] }],
    ['an attribute as a default', { 'Fn::FindInMap': ['M', 'a', 'none', { DefaultValue: { 'Fn::GetAtt': ['R', 'Arn'] } }] }],
  ])('%s that reads like a reference is cut without a lookup', async (_label, read) => {
    const id = `x-{{resolve:secretsmanager:app}}`;
    const context = {
      template: {
        Resources: { R: { Type: 'AWS::SNS::Topic', Properties: {} } },
        Mappings: { M: { a: { b: 'x' } } },
      },
      resources: {
        R: { physicalId: id, resourceType: 'AWS::SNS::Topic', properties: {}, attributes: { Arn: id } },
      },
      parameters: {},
      recordedSecretValues: new Map(),
    } as never;
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const whole = await resolver.resolve(read, context).catch(() => undefined);
    aws.calls = 0;
    clearRecordedSecretExpressions();
    await resolver.resolve({ 'Fn::Split': ['-', read] }, context).catch(() => undefined);
    expect(aws.calls).toBe(0);
    expect(whole === undefined || typeof whole === 'string').toBe(true);
  });
});

describe('the plan of a record of an earlier cdkd', () => {
  const diffOf = async (template: Bag, resources: StackState['resources']) => {
    const state = {
      version: 19,
      stackName: 's',
      region: 'us-east-1',
      resources,
      outputs: {},
      lastModified: 0,
    } as unknown as StackState;
    const before = structuredClone(state);
    const result = await computeStackDiff(
      state,
      template as never,
      'us-east-1',
      's',
      { getState: async () => ({ state, etag: 'e' }) } as never,
      new DiffCalculator(),
      {} as never
    );
    expect(state).toEqual(before);
    return result;
  };

  it.each(['secret', 'short', 'secure', 'public'])(
    '%s: is an ordinary in-place update in cdkd diff and to an approval',
    async (kind) => {
      const { held, token } = caseOf('default', 'whole', kind);
      const fresh = await deployOnce(held);
      const older = olderRecord(fresh.after.resources, token, 'no provenance', true);
      clearRecordedSecretExpressions();
      const plan = await diffOf(held.template, older);
      const change = plan.changes.get('F')!;
      expect(change.changeType).toBe('UPDATE');
      expect(change.propertyChanges).toHaveLength(1);
      expect(change.propertyChanges![0]).toMatchObject({
        path: 'Description',
        requiresReplacement: false,
      });
      expect(
findDestructiveChanges('s', plan.changes.values(), older, held.template as never)
      ).toEqual([]);
      expect(leaks([...plan.changes.values()])).toEqual([]);

      for (const [level, asked] of [
        ['destructive', 0],
        ['any-change', 1],
      ] as const) {
        clearRecordedSecretExpressions();
        const approveDeployment = vi.fn().mockResolvedValue(true);
        const run = await deployOnce({
          ...held,
          resources: older,
          options: { requireApproval: level, approveDeployment },
        });
        expect(run.thrown).toBeUndefined();
        expect(approveDeployment).toHaveBeenCalledTimes(asked);
        expect(run.sent).toHaveLength(1);
      }

      clearRecordedSecretExpressions();
      const now = await diffOf(held.template, fresh.after.resources);
      expect(now.changes.get('F')!.changeType).toBe('NO_CHANGE');
    }
  );
});

describe('an import', () => {
  it.each(rows.filter(([source]) => source !== 'given'))(
    '%s, %s, %s: the next deploy sends nothing',
    async (...row) => {
      const { held } = caseOf(...row);
      const template = held.template as { Resources: { F: { Properties: Bag } } };
      const state = {
        version: 19,
        stackName: 's',
        region: 'us-east-1',
        outputs: {},
        lastModified: 0,
        resources: {
          F: {
            physicalId: 'F-1',
            resourceType: 'AWS::Lambda::Function',
            properties: structuredClone(template.Resources.F.Properties),
            attributes: {},
            dependencies: [],
          },
        },
      } as unknown as StackState;
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const refused = await resolveImportedProperties(
        state,
        template as never,
        'us-east-1',
        {} as never,
        logger as never
      );
      // A masked property gives a live read no position to redact at.
      if (JSON.stringify(state.resources).includes('***')) expect(refused.has('F')).toBe(true);
      expect(leaks(state)).toEqual([]);
      clearRecordedSecretExpressions();
      const run = await deployOnce({ ...held, resources: state.resources });
      expect(run.thrown).toBeUndefined();
      expect(run.sent).toEqual([]);
    }
  );
});

describe('a nested stack', () => {
  const child = templateOf(
    { Description: { Ref: 'P' } },
    { Parameters: { P: { Type: 'String' } } }
  );
  const passed = async (token: string, from?: Bag): Promise<Bag> => {
    const bag: RecordedSecretValues = new Map();
    const row = { TemplateURL: 'x', Parameters: { P: { Ref: 'Q' } } };
    const resolved = (await new IntrinsicFunctionResolver('us-east-1').resolve(row, {
      template: { Parameters: { Q: { Type: 'String', Default: token } }, Resources: {} },
      resources: {},
      parameters: { Q: from === undefined ? token : (from['parameters'] as Bag)['P'] },
      recordedSecretValues: bag,
      ...(from !== undefined && {
        inheritedSecrets: from['inheritedSecrets'],
        inheritedReferenceProvenance: from['inheritedReferenceProvenance'],
      }),
    } as never)) as { Parameters: Bag };
    recordNestedStackParameterExpressions(bag, 'AWS::CloudFormation::Stack', resolved, row);
    return {
      parameters: resolved.Parameters,
      inheritedSecrets: bag,
      inheritedReferenceProvenance: snapshotPassProvenance(bag),
    };
  };
  it.each([SECRET, SHORT, SECURE])('%s spelled in the row of the parent was always resolved', async (token) => {
    const bag: RecordedSecretValues = new Map();
    const row = { TemplateURL: 'x', Parameters: { P: token } };
    const resolved = (await new IntrinsicFunctionResolver('us-east-1').resolve(row, {
      template: { Resources: {} },
      resources: {},
      parameters: {},
      recordedSecretValues: bag,
    } as never)) as { Parameters: Bag };
    recordNestedStackParameterExpressions(bag, 'AWS::CloudFormation::Stack', resolved, row);
    const options = {
      parameters: resolved.Parameters,
      inheritedSecrets: bag,
      inheritedReferenceProvenance: snapshotPassProvenance(bag),
    };
    const fresh = await deployOnce({ template: child, options });
    const older = olderRecord(fresh.after.resources, token, 'empty entry', true);
    expect((await deployOnce({ template: child, options, resources: older })).sent).toEqual([]);
    // The parent now reads the same reference out of its own parameter: the child held the value.
    const moved = await deployOnce({
      template: child,
      options: await passed(token),
      resources: fresh.after.resources,
    });
    expect(moved.sent).toEqual([]);
  });
  it.each(
    [SECRET, SHORT, SECURE].flatMap((token) =>
      (['empty entry', 'no provenance'] as const).flatMap((left) =>
        (['Description', 'FunctionName'] as const).map((key) => [token, left, key] as const)
      )
    )
  )('%s, %s, %s: a child that now joins the text it was given', async (token, left, key) => {
    const childOf = (node: unknown): Bag => ({
      Parameters: { P: { Type: 'String' } },
      Resources: { F: { Type: 'AWS::Lambda::Function', Properties: { [key]: node } } },
    });
    const options = await passed(token);
    const fresh = await deployOnce({ template: childOf({ Ref: 'P' }), options });
    const older = olderRecord(fresh.after.resources, token, left, true);
    logged.warn.length = 0;
    const template = childOf({ 'Fn::Join': ['', [{ Ref: 'P' }]] });
    const run = await deployOnce({ template, options, resources: older });
    const said = logged.warn.filter((line) => line.includes(`F.${key}: AWS `));
    if (key === 'Description') {
      expect(run.sent).toEqual([{ op: 'update', id: 'F', props: { [key]: VALUE_OF[token] } }]);
      expect(said).toEqual([]);
    } else {
      expect(run.sent).toEqual([]);
      expect(said).toHaveLength(1);
    }
    const again = await deployOnce({ template, options, resources: run.after.resources });
    expect(again.sent).toEqual([]);
    expect(logged.warn.filter((line) => line.includes(`F.${key}: AWS `))).toEqual(said);
  });
  it('a condition compares the value, and an approval sees what it removes', async () => {
    const conditional = (gate: string): Bag => ({
      Parameters: { P: { Type: 'String' } },
      Conditions: { IsText: { 'Fn::Equals': [{ Ref: 'P' }, gate] } },
      Resources: {
        F: { Type: 'AWS::Lambda::Function', Properties: { MemorySize: 128 } },
        G: { Type: 'AWS::DynamoDB::Table', Condition: 'IsText', Properties: { TableName: 't' } },
      },
    });
    const options = await passed(SECRET);
    const kept = await deployOnce({ template: conditional(VALUE_OF[SECRET]!), options });
    expect(kept.sent.map((call) => call.id).sort()).toEqual(['F', 'G']);
    const approveDeployment = vi.fn().mockResolvedValue(true);
    const run = await deployOnce({
      template: conditional('another value'),
      options: { ...options, requireApproval: 'destructive', approveDeployment },
      resources: kept.after.resources,
    });
    expect(run.thrown).toBeUndefined();
    expect(JSON.stringify(approveDeployment.mock.calls)).toContain('"G"');
    expect(run.sent.map((call) => [call.op, call.id])).toEqual([['delete', 'G']]);
  });
  it.each(
    [SECRET, SHORT, SECURE].flatMap((token) => [1, 2].map((depth) => [token, depth] as const))
  )('%s, %i deep: the child gets the value, and an older child gets it once', async (token, depth) => {
    const options = depth === 1 ? await passed(token) : await passed(token, await passed(token));
    const fresh = await deployOnce({ template: child, options });
    expect(fresh.thrown).toBeUndefined();
    expect(fresh.sent[0]!.props['Description']).toBe(VALUE_OF[token]);
    expect(leaks([fresh.saved, fresh.journal])).toEqual([]);
    expect((await deployOnce({ template: child, options, resources: fresh.after.resources })).sent).toEqual([]);
    const older = olderRecord(fresh.after.resources, token, 'empty entry', true);
    const run = await deployOnce({ template: child, options, resources: older });
    expect(run.thrown).toBeUndefined();
    expect(run.sent).toHaveLength(1);
    expect((await deployOnce({ template: child, options, resources: run.after.resources })).sent).toEqual([]);
  });
});

it.each([SECRET, SHORT, SECURE])('a custom resource given %s is recognised as holding a secret', async (token) => {
  const bag: RecordedSecretValues = new Map();
  await new IntrinsicFunctionResolver('us-east-1').resolve(
    { Given: { Ref: 'P' } },
    {
      template: { Parameters: { P: { Type: 'String', Default: token } }, Resources: {} },
      resources: {},
      parameters: { P: token },
      recordedSecretValues: bag,
    } as never
  );
  expect(carriesResolvedSecret(bag)).toBe(true);
});
