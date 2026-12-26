/**
 * What the first deploys after an upgrade do with a record of an earlier cdkd, generated from
 * writer x old spelling x new spelling x service x property kind x stack level.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { recordedProvenanceOf, withTokenVersionsDropped } from '../../../src/deployment/reference-provenance-record.js';
import {
  markThroughParameter,
  mergeReferenceProvenance,
  passProvenanceFor,
} from '../../../src/deployment/secret-redaction/reference-provenance.js';
import type { ReferenceProvenance, StackState } from '../../../src/types/state.js';
import {
  deployOnce,
  PUBLIC,
  SECRET,
  SECURE,
  SHORT,
  VALUE_OF,
  type Bag,
} from './_held-reference-harness.js';

const TOKENS = { secret: SECRET, short: SHORT, secure: SECURE, public: PUBLIC };
type Kind = keyof typeof TOKENS;

beforeEach(() => {
  clearRecordedSecretExpressions();
  logged.warn.length = 0;
  logged.all.length = 0;
  aws.calls = 0;
});

/** What an earlier cdkd leaves behind for a token, and whether AWS was sent its text. */
const EVIDENCE: Record<
  string,
  { entry?: ReferenceProvenance; version: number; sentText: boolean; observed?: string }
> = {
  'sent as text, beside another reference': { entry: {}, version: 19, sentText: true },
  'sent as text by a first deploy': { version: 19, sentText: true },
  'resolved': { entry: { region: 'us-east-1' }, version: 19, sentText: false },
  'resolved at two versions, in no recorded Region': {
    entry: { versions: ['1', '2'] },
    version: 19,
    sentText: false,
  },
  'resolved, before the provenance schema': { version: 11, sentText: false },
  'imported': { version: 19, sentText: false, observed: '***' },
  'written by this cdkd': {
    entry: { region: 'us-east-1', throughParameter: true },
    version: 19,
    sentText: false,
  },
};

const NOW: Record<string, (token: string) => { node: unknown; holds: boolean }> = {
  ref: () => ({ node: { Ref: 'P' }, holds: true }),
  mapping: () => ({ node: { 'Fn::FindInMap': ['M', 'a', 'b'] }, holds: true }),
  sub: () => ({ node: { 'Fn::Sub': '${P}' }, holds: true }),
  join: () => ({ node: { 'Fn::Join': ['', [{ Ref: 'P' }]] }, holds: true }),
  inline: (token) => ({ node: token, holds: true }),
  'inline, no parameter left': (token) => ({ node: token, holds: false }),
};
const DIRECT = ['ref', 'mapping'];

const KEYS: Record<string, string[]> = {
  mutable: ['Description'],
  'create-only': ['FunctionName'],
  'mixed, create-only first': ['FunctionName', 'Description'],
  'mixed, mutable first': ['Description', 'FunctionName'],
};

const templateOf = (keys: string[], node: unknown, token: string, holds: boolean): Bag => ({
  ...(holds && {
    Parameters: { P: { Type: 'String', Default: token } },
    Mappings: { M: { a: { b: token } } },
  }),
  Resources: {
    F: {
      Type: 'AWS::Lambda::Function',
      Properties: { MemorySize: 128, ...Object.fromEntries(keys.map((key) => [key, node])) },
    },
  },
});

/** A secret's version is a UUID, a parameter's a number: another spelling reads as no entry. */
const entryFor = (token: string, entry: ReferenceProvenance): ReferenceProvenance =>
  entry.versions === undefined || !token.includes(':secretsmanager:')
    ? entry
    : { ...entry, versions: entry.versions.map((v) => `${v.repeat(8)}-2222-3333-4444-555555555555`) };

const recordOf = (
  keys: string[],
  held: string,
  evidence: (typeof EVIDENCE)[string],
  token: string
): StackState['resources'] => {
  const values = Object.fromEntries(keys.map((key) => [key, held]));
  return {
    F: {
      physicalId: 'F-1',
      resourceType: 'AWS::Lambda::Function',
      properties: { MemorySize: 128, ...values },
      observedProperties: {
        MemorySize: 128,
        ...(evidence.observed === undefined
          ? values
          : Object.fromEntries(keys.map((key) => [key, evidence.observed]))),
      },
      attributes: {},
      dependencies: [],
      ...(evidence.entry && { referenceProvenance: { [token]: entryFor(token, evidence.entry) } }),
    },
  } as unknown as StackState['resources'];
};

type Expected = 'nothing' | 'fix' | 'doubt';

/** `fix`: AWS holds the text for certain. `doubt`: the record cannot tell. */
function expectedOf(writer: string, now: string, kind: Kind): Expected {
  const { sentText, entry, version, observed } = EVIDENCE[writer]!;
  const direct = DIRECT.includes(now);
  const holds = NOW[now]!('').holds;
  if (kind === 'public') return sentText ? 'fix' : 'nothing';
  if (observed !== undefined) return 'nothing';
  if (entry?.region !== undefined || entry?.versions !== undefined) return 'nothing';
  // Without an entry, a direct read is one an earlier cdkd never resolved, whatever the version.
  if (direct) return 'fix';
  if (entry !== undefined) return holds ? 'fix' : 'doubt';
  return holds && version >= 12 ? 'doubt' : 'nothing';
}

const rows = Object.keys(EVIDENCE).flatMap((writer) =>
  Object.keys(NOW).flatMap((now) =>
    (Object.keys(TOKENS) as Kind[]).flatMap((kind) =>
      Object.keys(KEYS).map((keys) => [writer, now, kind, keys] as const)
    )
  )
);
/** The harness gives a create the physical id of the old resource, which stops the run after it. */
function expectReplaced(run: Awaited<ReturnType<typeof deployOnce>>): void {
  expect(run.sent.map((call) => call.op)).toEqual(['create']);
  expect(String((run.thrown as Error).cause)).toMatch(/requires replacement/);
  expect(certain()).toEqual([]);
}
const certain = () => logged.warn.filter((line) => line.includes('AWS holds the text'));
const doubtful = () => logged.warn.filter((line) => line.includes('AWS may hold the text'));

describe('a record of an earlier cdkd, read by the template of the upgrade', () => {
  it.each(rows)('%s, now %s, %s, %s', async (writer, now, kind, keysOf) => {
    const token = TOKENS[kind];
    const evidence = EVIDENCE[writer]!;
    const keys = KEYS[keysOf]!;
    const { node, holds } = NOW[now]!(token);
    const template = templateOf(keys, node, token, holds);
    // A resolved public value is recorded as the value.
    const held = kind === 'public' && !evidence.sentText ? VALUE_OF[token]! : token;
    const expected = expectedOf(writer, now, kind);
    const run = await deployOnce({
      template,
      resources: recordOf(keys, held, evidence, token),
      stateVersion: evidence.version,
    });
    const mutable = keys.includes('Description');
    const createOnly = keys.includes('FunctionName');
    const spelled = now.startsWith('inline');
    // The expression was edited too: the earlier cdkd resolved the new one, so it also replaced.
    const edited = kind === 'public' && now !== 'ref' && now !== 'mapping';
    if (evidence.sentText && createOnly && edited) return expectReplaced(run);
    expect(run.thrown).toBeUndefined();

    const sends = mutable && (expected === 'fix' || (expected === 'doubt' && !spelled));
    // Never a create or a delete: nothing else here may replace the resource.
    expect(run.sent.map((call) => call.op)).toEqual(sends ? ['update'] : []);
    if (sends) expect(run.sent[0]!.props['Description']).toBe(VALUE_OF[token]);
    expect(certain()).toHaveLength(expected === 'fix' && createOnly ? 1 : 0);
    expect(doubtful()).toHaveLength(
      expected === 'doubt' ? (createOnly ? 1 : 0) + (mutable && spelled ? 1 : 0) : 0
    );

    clearRecordedSecretExpressions();
    logged.warn.length = 0;
    const again = await deployOnce({ template, resources: run.after.resources });
    expect(again.sent).toEqual([]);
    expect([...certain(), ...doubtful()]).toEqual([]);
  });
});

describe('an encoded reference sent as text', () => {
  const encode = (text: string) => Buffer.from(text).toString('base64');
  it.each(
    ['ref', 'mapping', 'sub', 'inline'].flatMap((now) =>
      (Object.keys(TOKENS) as Kind[]).flatMap((kind) =>
        ['AWS::Lambda::Function.FunctionName', 'AWS::Lambda::Function.Description', 'AWS::AutoScaling::LaunchConfiguration.UserData'].map(
          (at) => [now, kind, at] as const
        )
      )
    )
  )('%s, %s, %s: is sent in place, or kept and reported', async (now, kind, at) => {
    const token = TOKENS[kind];
    const [type, key] = at.split('.') as [string, string];
    const template = {
      Parameters: { P: { Type: 'String', Default: token } },
      Mappings: { M: { a: { b: token } } },
      Resources: {
        F: { Type: type, Properties: { [key]: { 'Fn::Base64': NOW[now]!(token).node } } },
      },
    };
    const held = { [key]: encode(token) };
    const resources = {
      F: {
        physicalId: 'F-1',
        resourceType: type,
        properties: held,
        observedProperties: held,
        attributes: {},
        dependencies: [],
      },
    } as unknown as StackState['resources'];
    const run = await deployOnce({ template, resources });
    const mutable = key === 'Description';
    if (!mutable && (now === 'sub' || now === 'inline')) return expectReplaced(run);
    expect(run.thrown).toBeUndefined();
    expect(run.sent.map((call) => call.op)).toEqual(mutable ? ['update'] : []);
    expect(certain()).toHaveLength(mutable ? 0 : 1);
    // `cdkd drift` must still see that AWS holds something else.
    if (!mutable) {
      expect(run.after.resources['F']!.observedProperties![key]).not.toBe(encode(token));
    }
    clearRecordedSecretExpressions();
    logged.warn.length = 0;
    const again = await deployOnce({ template, resources: run.after.resources });
    expect(again.sent).toEqual([]);
    expect(certain()).toEqual([]);
  });
});

describe('an encoded text the template itself spells', () => {
  it.each(Object.values(TOKENS))('does not keep the reference beside it from being sent (%s)', async (token) => {
    const encoded = Buffer.from(token).toString('base64');
    const run = await deployOnce({
      template: {
        Parameters: { P: { Type: 'String', Default: token } },
        Resources: {
          F: {
            Type: 'AWS::Lambda::Function',
            Properties: { Environment: { Variables: { A: encoded, B: { Ref: 'P' } } } },
          },
        },
      },
      resources: {
        F: {
          physicalId: 'F-1',
          resourceType: 'AWS::Lambda::Function',
          properties: { Environment: { Variables: { A: encoded, B: token } } },
          attributes: {},
          dependencies: [],
        },
      } as unknown as StackState['resources'],
    });
    expect(run.thrown).toBeUndefined();
    expect(run.sent.map((call) => call.props)).toEqual([
      { Environment: { Variables: { A: encoded, B: VALUE_OF[token] } } },
    ]);
  });
});

describe('a resource whose update can stop it', () => {
  it.each([
    ['ref', {}, ['update']],
    ['sub', {}, ['update']],
    ['sub', undefined, []],
    ['inline', undefined, []],
  ] as const)('%s with entry %j: a doubt sends nothing', async (now, entry, sent) => {
    const properties = { ImageId: 'ami-1', UserData: SECRET };
    const run = await deployOnce({
      template: {
        Parameters: { P: { Type: 'String', Default: SECRET } },
        Resources: {
          F: {
            Type: 'AWS::EC2::Instance',
            Properties: { ...properties, UserData: NOW[now]!(SECRET).node },
          },
        },
      },
      resources: {
        F: {
          physicalId: 'i-1',
          resourceType: 'AWS::EC2::Instance',
          properties,
          attributes: {},
          dependencies: [],
          ...(entry && { referenceProvenance: { [SECRET]: entryFor(SECRET, entry) } }),
        },
      } as unknown as StackState['resources'],
    });
    expect(String(run.thrown)).toBe('undefined');
    expect(run.sent.map((call) => call.op)).toEqual(sent);
    expect(doubtful()).toHaveLength(sent.length === 0 ? 1 : 0);
  });
});

describe('a resource that also reads the reference in a resolved way', () => {
  it('sends the direct read once, though the shared entry names a Region', async () => {
    const template = {
      Parameters: { P: { Type: 'String', Default: SECRET } },
      Resources: {
        F: {
          Type: 'AWS::Lambda::Function',
          Properties: { Description: { Ref: 'P' }, Handler: { 'Fn::Sub': 'a-${P}' } },
        },
      },
    };
    const run = await deployOnce({
      template,
      resources: {
        F: {
          physicalId: 'F-1',
          resourceType: 'AWS::Lambda::Function',
          properties: { Description: SECRET, Handler: `a-${SECRET}` },
          attributes: {},
          dependencies: [],
          referenceProvenance: { [SECRET]: { region: 'us-east-1' } },
        },
      } as unknown as StackState['resources'],
    });
    expect(run.sent.map((call) => call.op)).toEqual(['update']);
    expect((await deployOnce({ template, resources: run.after.resources })).sent).toEqual([]);
  });
});

describe('a nested stack whose own text holds the reference', () => {
  const dir = mkdtempSync(join(tmpdir(), 'held-reference-'));
  const write = (name: string, template: unknown): string => {
    const file = join(dir, `${name}.json`);
    writeFileSync(file, JSON.stringify(template));
    return file;
  };
  const rowTemplate = (parameters?: Bag): Bag => ({
    Resources: {
      Child: {
        Type: 'AWS::CloudFormation::Stack',
        Properties: { TemplateURL: 'x', ...(parameters && { Parameters: parameters }) },
        Metadata: { 'aws:asset:path': 'child.json' },
      },
    },
  });
  const stateOf = (resources: StackState['resources']): StackState =>
    ({ version: 19, stackName: 'c', region: 'us-east-1', resources, outputs: {}, lastModified: 0 }) as never;
  const rowRecord = (parameters?: Bag): StackState['resources'] =>
    ({
      Child: {
        physicalId: 'arn:child',
        resourceType: 'AWS::CloudFormation::Stack',
        properties: { TemplateURL: 'x', ...(parameters && { Parameters: parameters }) },
        attributes: {},
        dependencies: [],
      },
    }) as never;

  it.each(
    Object.keys(EVIDENCE).flatMap((writer) =>
      ['ref', 'mapping', 'sub', 'inline'].flatMap((now) =>
        (Object.keys(TOKENS) as Kind[]).map((kind) => [writer, now, kind] as const)
      )
    )
  )('%s, now %s, %s: the unchanged row runs only for a correction', async (writer, now, kind) => {
    const token = TOKENS[kind];
    const evidence = EVIDENCE[writer]!;
    const held = kind === 'public' && !evidence.sentText ? VALUE_OF[token]! : token;
    const child = templateOf(['Description'], NOW[now]!(token).node, token, true);
    const run = await deployOnce({
      template: rowTemplate(),
      resources: rowRecord(),
      nestedTemplates: { Child: write(`${writer}-${now}-${kind}`.replaceAll(/\W+/g, '-'), child) },
      children: {
        's~Child': {
          ...stateOf(recordOf(['Description'], held, evidence, token)),
          version: evidence.version,
        } as never,
      },
    });
    expect(run.thrown).toBeUndefined();
    expect(run.sent.map((call) => call.op)).toEqual(
      expectedOf(writer, now, kind) === 'nothing' ? [] : ['update']
    );
  });

  it('a child handed the parameter, or holding no reference, is not read', async () => {
    for (const [parameters, text] of [
      [{ P: 'plain' }, SECRET],
      [undefined, 'plain'],
    ] as const) {
      const child = {
        Parameters: { P: { Type: 'String', Default: text } },
        Resources: { F: { Type: 'AWS::Lambda::Function', Properties: { Description: { Ref: 'P' } } } },
      };
      const evidence = EVIDENCE['sent as text by a first deploy']!;
      const run = await deployOnce({
        template: rowTemplate(parameters),
        resources: rowRecord(parameters),
        nestedTemplates: { Child: write('given', child) },
        children: { 's~Child': stateOf(recordOf(['Description'], SECRET, evidence, SECRET)) },
      });
      expect(run.sent).toEqual([]);
    }
  });
});

describe('where the record is read', () => {
  const run = (properties: Bag, stored: Bag) =>
    deployOnce({
      template: {
        Parameters: { P: { Type: 'String', Default: `a/${SECRET}` } },
        Resources: { F: { Type: 'AWS::Lambda::Function', Properties: properties } },
      },
      resources: {
        F: {
          physicalId: 'F-1',
          resourceType: 'AWS::Lambda::Function',
          properties: stored,
          attributes: {},
          dependencies: [],
        },
      } as unknown as StackState['resources'],
      stateVersion: 11,
    });
  const piece = { 'Fn::Select': [1, { 'Fn::Split': ['/', { Ref: 'P' }] }] };
  it.each([
    ['a list', { Layers: [piece, SECRET] }, { Layers: ['***', SECRET] }],
    [
      'a map',
      { Environment: { Variables: { A: piece, B: SECRET } } },
      { Environment: { Variables: { A: '***', B: SECRET } } },
    ],
  ])('the same token at another place of %s says nothing', async (_label, properties, stored) => {
    expect((await run(properties, stored)).sent).toEqual([]);
  });
});

describe('the marker', () => {
  it('stays on a create-only property through an unrelated update', async () => {
    const token = SECRET;
    const template = (memory: number): Bag => ({
      Parameters: { P: { Type: 'String', Default: token } },
      Resources: {
        F: {
          Type: 'AWS::Lambda::Function',
          Properties: { MemorySize: memory, FunctionName: { Ref: 'P' } },
        },
      },
    });
    const first = await deployOnce({ template: template(128) });
    const second = await deployOnce({ template: template(256), resources: first.after.resources });
    expect(second.sent.map((call) => call.op)).toEqual(['update']);
    expect(recordedProvenanceOf(second.after.resources['F'], token)?.throughParameter).toBe(true);
    const third = await deployOnce({ template: template(256), resources: second.after.resources });
    expect(third.sent).toEqual([]);
    expect(certain()).toEqual([]);
  });

  it('stays when the versions are dropped before another one is sent', () => {
    const record = {
      referenceProvenance: { [SECRET]: { region: 'us-east-1', versions: ['a'.repeat(32)], throughParameter: true } },
    } as never;
    expect(recordedProvenanceOf(withTokenVersionsDropped(record, new Set([SECRET])), SECRET)).toEqual({
      region: 'us-east-1',
      throughParameter: true,
    });
  });

  it('is carried from one recording to another', () => {
    const from = new Map<string, string>();
    const to = new Map<string, string>();
    markThroughParameter(from, SECRET);
    mergeReferenceProvenance(from, to);
    expect(passProvenanceFor(to, SECRET)?.throughParameter).toBe(true);
  });
});

describe('a custom resource', () => {
  const template = (node: unknown, held: string): Bag => ({
    Parameters: { P: { Type: 'String', Default: held } },
    Resources: { F: { Type: 'Custom::Thing', Properties: { ServiceToken: 'arn:x', Given: node } } },
  });
  it.each(
    ['ref', 'sub', 'join'].flatMap((now) =>
      [SECRET, '{{resolve:ssm-secure:/app/secure:1}}'].map((token) => [now, token] as const)
    )
  )('%s of %s is refused before anything changes', async (now, token) => {
    const run = await deployOnce({ template: template(NOW[now]!(token).node, token) });
    expect(String(run.thrown)).toContain('F: Given');
    expect(run.sent).toEqual([]);
    expect(run.saved).toEqual([]);
  });
  it('that an earlier cdkd gave the text is left as it is, and named once', async () => {
    const resources = {
      F: {
        physicalId: 'F-1',
        resourceType: 'Custom::Thing',
        properties: { ServiceToken: 'arn:x', Given: SECRET },
        attributes: {},
        dependencies: [],
      },
    } as unknown as StackState['resources'];
    const named = () => logged.warn.filter((line) => line.includes('gave this custom resource'));
    const run = await deployOnce({ template: template({ Ref: 'P' }, SECRET), resources });
    expect(run.thrown).toBeUndefined();
    expect(run.sent).toEqual([]);
    expect(named()).toHaveLength(1);
    const again = await deployOnce({
      template: template({ Ref: 'P' }, SECRET),
      resources: run.after.resources,
    });
    expect(again.sent).toEqual([]);
    expect(named()).toHaveLength(1);
  });
});
