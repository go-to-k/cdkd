/**
 * go-to-k/cdkd#7068: `cdkd diff` over a nested row parameter whose value MIXES
 * a secret dynamic reference with other text (`<sep>/{{resolve:ssm-secure:/app/a}}`),
 * where that other text is a sub-floor secret's plaintext (`/app/b` resolves to
 * the same `<sep>`). The diff never holds that plaintext and the value scan
 * skips a 1-3 char needle, so every displayed leaf reading the parameter is
 * masked by PROVENANCE: the parent's `Parameters` row, every child leaf
 * reading it through any intrinsic, a resource named from it and its readers,
 * the child's outputs, a grandchild fed from it, and the `--verbose`
 * replacement line. Generated over leaf shapes x 1-3 char secrets x the
 * stored side (masked, or legacy plaintext), scanning the WHOLE rendered
 * output (text, `--json`, every log line) for the plaintext.
 */
import { ChangeAllowance } from '../../../src/analyzer/allow-change.js';
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vite-plus/test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    ssm: {
      send: vi.fn(async (command: { input?: { Name?: string } }) => {
        // A PUBLIC reference: the diff resolves it, so nothing of it is masked.
        if (command.input?.Name === '/pub/host') {
          return { Parameter: { Type: 'String', Value: 'pub.example.com' } };
        }
        // A bare `ssm:` reference a SecureString answers: the diff skips it.
        if (command.input?.Name === '/sec') {
          return { Parameter: { Type: 'SecureString', Value: 'ciphertext' } };
        }
        const e = new Error('ParameterNotFound');
        e.name = 'ParameterNotFound';
        throw e;
      }),
    },
    secretsManager: { send: vi.fn().mockRejectedValue(new Error('unused')) },
    cloudFormation: { send: () => Promise.reject(new Error('DescribeType unavailable')) },
  }),
}));
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({
      send: () => Promise.reject(new Error('DescribeType unavailable')),
    })),
  };
});

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import {
  buildDiffTree,
  diffTreeToJson,
  renderDiffTree,
} from '../../../src/cli/commands/diff-recursive.js';
import { getLogger } from '../../../src/utils/logger.js';
import { MIN_NEEDLE_LENGTH } from '../../../src/deployment/secret-redaction.js';
import { maskDeletedSubtree } from '../../../src/cli/commands/diff-recursive/deleted-subtree-taint.js';
import type { DiffTreeNode } from '../../../src/cli/commands/diff-recursive/types.js';
import {
  SECURITY_TABLE_WITHHELD,
  ANY_TAG_KEY,
  TAG_KEYS_TAINTED,
  maskPassedSecretChanges,
  maskPassedSecretReasons,
  mixedSecretTagKeys,
  securityDiffWithPassedSecretWithheld,
  taintedNamesOf,
} from '../../../src/cli/commands/diff-recursive/passed-secret-display.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const A = '{{resolve:ssm-secure:/app/a}}';
const B = '{{resolve:ssm-secure:/app/b}}';
/** A sub-floor piece of `X`: the text before the `/`. */
const PIECE = { 'Fn::Select': [0, { 'Fn::Split': ['/', { Ref: 'X' }] }] };

/** Child leaf shapes reading `X`, each on its own replace-on-change `DBName`. */
const DB_NAME_SHAPES: Record<string, unknown> = {
  RefDb: { Ref: 'X' },
  SubDb: { 'Fn::Sub': '${X}-s' },
  SubVarDb: { 'Fn::Sub': ['${V}', { V: { Ref: 'X' } }] },
  JoinDb: { 'Fn::Join': ['-', [{ Ref: 'X' }, 'a']] },
  SelectDb: PIECE,
  IfDb: { 'Fn::If': ['Always', PIECE, 'b'] },
  // A name built from `X` (its physical id), read by `Ref` and `Fn::GetAtt`.
  RefReaderDb: { Ref: 'Named' },
  GetAttReaderDb: { 'Fn::GetAtt': ['Named', 'Value'] },
};

const FUNCTION_ARN = 'arn:aws:lambda:us-east-1:123456789012:function:';

function policy(resource: unknown): Record<string, unknown> {
  return {
    Version: '2012-10-17',
    Statement: [{ Effect: 'Allow', Action: 's3:GetObject', Resource: resource }],
  };
}

function childTemplate(): Record<string, unknown> {
  const resources: Record<string, unknown> = {};
  for (const [id, dbName] of Object.entries(DB_NAME_SHAPES)) {
    resources[id] = {
      Type: 'AWS::RDS::DBInstance',
      Properties: { Engine: 'mysql', DBName: dbName },
    };
  }
  // A nested (non-replacement) leaf.
  resources['TagDb'] = {
    Type: 'AWS::RDS::DBInstance',
    Properties: { Engine: 'mysql', DBName: 'static', Tags: [{ Key: 'k', Value: PIECE }] },
  };
  resources['Named'] = {
    Type: 'AWS::SSM::Parameter',
    Properties: { Type: 'String', Name: { 'Fn::Sub': '/n/${X}' }, Value: PIECE },
  };
  // A statement built from `X`: the security table prints resolved values.
  resources['Pol'] = {
    Type: 'AWS::IAM::Policy',
    Properties: {
      PolicyName: 'p',
      Roles: ['r'],
      PolicyDocument: policy({ 'Fn::Sub': 'arn:aws:s3:::${X}' }),
    },
  };
  // A custom resource whose handler ARN is built from `X`: the deploy refuses
  // the changed token, and that refusal names the desired token.
  resources['Cr'] = {
    Type: 'Custom::Thing',
    Properties: {
      ServiceToken: { 'Fn::Join': ['', [`${FUNCTION_ARN}h-`, PIECE]] },
    },
  };
  resources['Grand'] = {
    Type: 'AWS::CloudFormation::Stack',
    Metadata: { 'aws:asset:path': 'grand.json' },
    Properties: {
      TemplateURL: 'https://s3.amazonaws.com/b/grand.json',
      Parameters: { Y: PIECE },
      // A stack tag from `X`: merged into every taggable grandchild resource.
      // Distinct from every value a needle holds, so only the tag KEY masks it.
      Tags: [{ Key: 't', Value: { 'Fn::Join': ['', [PIECE, '-t']] } }],
    },
  };
  return {
    Parameters: { X: { Type: 'String' }, W: { Type: 'String' }, Url: { Type: 'String' } },
    Conditions: { Always: { 'Fn::Equals': ['a', 'a'] } },
    Resources: resources,
    Outputs: {
      Piece: { Value: PIECE },
      Whole: { Value: { Ref: 'X' }, Export: { Name: 'exported-whole' } },
      // A sub-floor piece exported: its alias row carries the value too.
      PieceExport: { Value: PIECE, Export: { Name: 'exported-piece' } },
      // An export NAME built from `X`: its alias row's name is withheld.
      NameOut: { Value: 'v', Export: { Name: { 'Fn::Select': [0, { 'Fn::Split': ['/', { Ref: 'X' }] }] } } },
    },
  };
}

const GRAND_TEMPLATE = {
  Parameters: { Y: { Type: 'String' } },
  Resources: {
    GrandDb: { Type: 'AWS::RDS::DBInstance', Properties: { Engine: 'mysql', DBName: { Ref: 'Y' } } },
  },
};

const PUBLIC = 'https://{{resolve:ssm:/pub/host}}/x';

const PARENT_TEMPLATE = {
  Parameters: { Sep: { Type: 'String' }, TagParam: { Type: 'String' } },
  Resources: {
    Child: {
      Type: 'AWS::CloudFormation::Stack',
      Metadata: { 'aws:asset:path': 'child.json' },
      Properties: {
        TemplateURL: 'https://s3.amazonaws.com/b/child.json',
        Parameters: { X: { 'Fn::Join': ['', [{ Ref: 'Sep' }, '/', A]] }, W: B, Url: PUBLIC },
        // A stack tag mixing the reference, handed to the whole subtree.
        Tags: [
          { Key: 'pt', Value: { 'Fn::Join': ['', [{ Ref: 'Sep' }, '#', A]] } },
          // Mixed only once resolved: the template spells no reference.
          { Key: 'pp', Value: { Ref: 'TagParam' } },
        ],
      },
    },
    // A reader of the row's output: the child holding the plaintext answers it.
    Reader: {
      Type: 'AWS::SSM::Parameter',
      Properties: { Type: 'String', Value: { 'Fn::GetAtt': ['Child', 'Outputs.Piece'] } },
    },
  },
};

function record(type: string, properties: Record<string, unknown>, physicalId = 'p'): ResourceState {
  return {
    physicalId,
    resourceType: type,
    properties,
    attributes: {},
    dependencies: [],
  } as unknown as ResourceState;
}

function stack(name: string, resources: Record<string, ResourceState>, outputs = {}): StackState {
  return {
    stackName: name,
    region: 'us-east-1',
    version: 17,
    lastModified: 0,
    outputs,
    resources,
  } as unknown as StackState;
}

/** The deployed states: each stored leaf `old` (the deploy's mask, or legacy plaintext). */
function states(old: string): Record<string, StackState> {
  const child: Record<string, ResourceState> = {};
  for (const id of Object.keys(DB_NAME_SHAPES)) {
    child[id] = record('AWS::RDS::DBInstance', { Engine: 'mysql', DBName: old });
  }
  child['TagDb'] = record('AWS::RDS::DBInstance', {
    Engine: 'mysql',
    DBName: 'static',
    Tags: [{ Key: 'k', Value: old }],
  });
  child['Named'] = record('AWS::SSM::Parameter', { Type: 'String', Name: old, Value: old }, old);
  child['Named']!.attributes = { Value: old };
  child['Pol'] = record('AWS::IAM::Policy', {
    PolicyName: 'p',
    Roles: ['r'],
    PolicyDocument: policy(`arn:aws:s3:::${old}`),
  });
  child['Cr'] = record('Custom::Thing', { ServiceToken: `${FUNCTION_ARN}h-old` });
  child['Grand'] = record('AWS::CloudFormation::Stack', {
    TemplateURL: 'https://s3.amazonaws.com/b/grand.json',
    Parameters: { Y: old },
    Tags: [{ Key: 't', Value: old }],
  });
  return {
    Parent: stack('Parent', {
      Child: {
        ...record('AWS::CloudFormation::Stack', {
          TemplateURL: 'https://s3.amazonaws.com/b/child.json',
          Parameters: { X: old, W: B, Url: 'https://old.example.com/x' },
          Tags: [
            { Key: 'pt', Value: old },
            { Key: 'pp', Value: old },
          ],
        }),
        attributes: { 'Outputs.Piece': old },
      },
      Reader: record('AWS::SSM::Parameter', { Type: 'String', Value: 'reader-old' }),
    }),
    'Parent~Child': stack('Parent~Child', child, { Piece: old, Whole: old, 'exported-whole': old }),
    'Parent~Child~Grand': stack('Parent~Child~Grand', {
      GrandDb: record('AWS::RDS::DBInstance', { Engine: 'mysql', DBName: old }),
    }),
  };
}

let dir: string;
const captured: string[] = [];
const consoleMethods = ['log', 'info', 'warn', 'error', 'debug'] as const;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cdkd-diff-7068-'));
  writeFileSync(join(dir, 'child.json'), JSON.stringify(childTemplate()));
  writeFileSync(join(dir, 'grand.json'), JSON.stringify(GRAND_TEMPLATE));
});
// Per test: the suite's config restores spies after each one.
beforeEach(() => {
  for (const method of consoleMethods) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      captured.push(args.map(String).join(' '));
    });
  }
  getLogger().setLevel('debug');
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  captured.length = 0;
  getLogger().setLevel('info');
  vi.restoreAllMocks();
});

async function diff(sep: string, old: string, recursive: boolean): Promise<DiffTreeNode> {
  const stored = states(old);
  return buildDiffTree({
    stackName: 'Parent',
    displayName: 'Parent',
    region: 'us-east-1',
    template: structuredClone(PARENT_TEMPLATE),
    parameters: { Sep: sep, TagParam: `${sep}%${A}` },
    nestedTemplates: { Child: join(dir, 'child.json') },
    recursive,
    stateBackend: {
      getState: async (name: string) =>
        stored[name] ? { state: structuredClone(stored[name]), etag: 'e' } : null,
    },
    diffCalculator: new DiffCalculator(),
    isNestedChild: false,
  } as never);
}

async function securityTables(node: DiffTreeNode): Promise<string[]> {
  const own = (await node.securityDiff?.())?.rendered ?? '';
  const below = await Promise.all(node.children.map(securityTables));
  return [own, ...below.flat()];
}

/**
 * Everything the command prints: the text tree, `--json`, and every log line
 * but the resolver's own. Those print each resolution's value, a sub-floor
 * piece of the mixed value included, which only a resolver-side mask can
 * close (go-to-k/cdkd#7077); `resolverLines` holds them for the whole-value
 * check below.
 */
function everythingPrinted(root: DiffTreeNode): string {
  const lines: string[] = [];
  renderDiffTree(root, true, (line) => lines.push(line));
  return [
    ...lines,
    JSON.stringify(diffTreeToJson(root)),
    ...captured.filter((line) => !line.includes('[IntrinsicFunctionResolver]')),
  ].join('\n');
}

function resolverLines(): string {
  return captured.filter((line) => line.includes('[IntrinsicFunctionResolver]')).join('\n');
}

function findNode(root: DiffTreeNode, name: string): DiffTreeNode | undefined {
  if (root.stackName === name) return root;
  for (const child of root.children) {
    const hit = findNode(child, name);
    if (hit) return hit;
  }
  return undefined;
}

/** 1-3 char secrets; ASCII and non-ASCII, none spelled by the rest of the output. */
const SECRETS = ['ж', 'жщ', 'жщю', 'Q7', 'Q7Z'];

describe('cdkd diff: a nested row parameter mixing a secret reference (#7068)', () => {
  for (const sep of SECRETS) {
    for (const [label, old] of [
      ['masked state', '***'],
      ['legacy plaintext state', `${sep}/${sep}`],
    ] as const) {
      it(`never prints "${sep}" (${label}), recursive`, async () => {
        const root = await diff(sep, old, true);
        const tables = await securityTables(root);
        const printed = [everythingPrinted(root), ...tables].join('\n');
        expect(printed.includes(sep), printed).toBe(false);
        // The resolver's lines never carry the value WHOLE, nor a stored
        // physical id built from it once that clears the masker's floor.
        const resolved = resolverLines();
        expect(resolved.includes(`${sep}/{{`), resolved).toBe(false);
        if (old.length >= MIN_NEEDLE_LENGTH) expect(resolved.includes(old), resolved).toBe(false);

        // Nothing is hidden: every reading row is still a change.
        const child = findNode(root, 'Parent~Child')!;
        for (const id of [...Object.keys(DB_NAME_SHAPES), 'TagDb', 'Named', 'Pol', 'Grand']) {
          expect(child.changes.get(id)?.changeType, id).not.toBe('NO_CHANGE');
        }
        expect(root.changes.get('Child')?.changeType).toBe('UPDATE');
        expect(root.changes.get('Reader')?.changeType).not.toBe('NO_CHANGE');
        expect(findNode(root, 'Parent~Child~Grand')?.changes.get('GrandDb')?.changeType).not.toBe(
          'NO_CHANGE'
        );
        // The shown values are the mask, and the unrelated row key stays readable.
        const parameters = root.changes.get('Child')?.propertyChanges?.find(
          (change) => change.path === 'Parameters'
        );
        expect((parameters?.newValue as Record<string, unknown>)['X']).toBe('***');
        // A public reference the diff resolved is no mixed secret: shown as is.
        expect(parameters?.newValue).toMatchObject({ Url: 'https://pub.example.com/x' });
        expect(parameters?.oldValue).toMatchObject({ Url: 'https://old.example.com/x' });
        // The grandchild's merged stack tags from the secret are masked.
        const grandTags = findNode(root, 'Parent~Child~Grand')
          ?.changes.get('GrandDb')
          ?.propertyChanges?.find((change) => change.path === 'Tags');
        expect(grandTags?.newValue).toEqual(
          expect.arrayContaining([
            { Key: 'pt', Value: '***' },
            { Key: 't', Value: '***' },
            { Key: 'pp', Value: '***' },
          ])
        );
        // The ServiceToken refusal still blocks, naming no token built from X.
        expect(child.blocking.some((reason) => reason.startsWith('Cr: ServiceToken changes to ***, away'))).toBe(true);
        // The child's IAM change is still reported, its table withheld.
        expect(tables).toContain(SECURITY_TABLE_WITHHELD);
        // The replacement line is still logged, masked.
        const maskedLine =
          /Property DBName of AWS::RDS::DBInstance requires replacement \(from \*\*\* to \*\*\*\)/;
        expect(captured.some((line) => maskedLine.test(line))).toBe(true);
      });
    }

    for (const old of ['***', `${sep}/${sep}`]) {
      const stored = old === '***' ? 'masked' : 'legacy plaintext';
      it(`never prints "${sep}" on the parent row, non-recursive (stored ${stored})`, async () => {
        const root = await diff(sep, old, false);
        expect(root.changes.get('Child')?.changeType).toBe('UPDATE');
        const printed = everythingPrinted(root);
        expect(printed.includes(sep), printed).toBe(false);
      });
    }
  }
});

describe('maskPassedSecretChanges: a nested row Parameters side that is no plain object (#7068)', () => {
  const row = (oldValue: unknown, newValue: unknown) =>
    new Map([
      [
        'Child',
        {
          logicalId: 'Child',
          changeType: 'UPDATE' as const,
          resourceType: 'AWS::CloudFormation::Stack',
          propertyChanges: [{ path: 'Parameters', oldValue, newValue, requiresReplacement: false }],
        },
      ],
    ]);
  const shown = (changes: ReturnType<typeof row>, template: unknown, tainted: string[]) =>
    maskPassedSecretChanges(changes, template as never, new Set(tainted)).get('Child')
      ?.propertyChanges?.[0];

  it('masks every side whole when one side is a string holding a mixed value', () => {
    const pc = shown(row(`Q7/${A}`, { X: 'plain' }), { Resources: {} }, []);
    expect([pc?.oldValue, pc?.newValue]).toEqual(['***', '***']);
  });

  it('masks every side whole when the template Parameters is an intrinsic reading a tainted name', () => {
    const template = {
      Resources: {
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: { Parameters: { 'Fn::If': ['C', { Y: { Ref: 'X' } }, { Y: 'b' }] } },
        },
      },
    };
    const pc = shown(row({ Y: 'old' }, { Y: 'Q7' }), template, ['X']);
    expect([pc?.oldValue, pc?.newValue]).toEqual(['***', '***']);
  });

  it('leaves a row that holds and reads nothing of the kind as it is', () => {
    const changes = row({ X: 'a' }, { X: 'b', W: B });
    expect(maskPassedSecretChanges(changes, { Resources: {} } as never, new Set())).toBe(changes);
  });
});

describe('taintedNamesOf (#7068)', () => {
  it('taints a reader declared BEFORE the resource it reads, to a fixed point', () => {
    const template = {
      Resources: {
        Early: { Type: 'T', Properties: { V: { 'Fn::GetAtt': ['Late', 'Value'] } } },
        Late: { Type: 'T', Properties: { V: { Ref: 'X' } } },
        Plain: { Type: 'T', Properties: { V: 'x' } },
      },
    };
    expect([...taintedNamesOf(template as never, new Set(['X']))].sort()).toEqual([
      'Early',
      'Late',
      'X',
    ]);
  });

  it('seeds a nested row composing a dynamic reference, never one passing a whole token', () => {
    const row = (parameters: unknown) => ({
      Type: 'AWS::CloudFormation::Stack',
      Properties: { Parameters: parameters },
    });
    const template = {
      Resources: {
        Mixed: row({ X: { 'Fn::Join': ['', [{ Ref: 'Sep' }, '/', A]] } }),
        Whole: row({ W: B }),
        Sub: row({ X: { 'Fn::Sub': '${Sep}/{{resolve:ssm-secure:/a}}' } }),
        IfWhole: row({ W: { 'Fn::If': ['C', B, 'b'] } }),
        // Compositions the walk must not need to model (#7068 review).
        JoinIf: row({ X: { 'Fn::Join': ['', [{ Ref: 'Sep' }, { 'Fn::If': ['C', A, 'x'] }]] } }),
        SubVars: row({ X: { 'Fn::Sub': ['${Sep}/${P}', { P: A }] } }),
        JoinSelect: row({ X: { 'Fn::Join': ['/', [{ Ref: 'Sep' }, { 'Fn::Select': [0, [A]] }]] } }),
        SelectJoin: row({
          X: { 'Fn::Select': [0, [{ 'Fn::Join': ['', [{ Ref: 'Sep' }, '/', A]] }, 'z']] },
        }),
        Literal: row({ X: `q7/${A}` }),
        IfMixed: row({ X: { 'Fn::If': ['C', { 'Fn::Join': ['', [{ Ref: 'Sep' }, A]] }, B] } }),
        Reader: { Type: 'T', Properties: { V: { 'Fn::GetAtt': ['Mixed', 'Outputs.O'] } } },
      },
    };
    expect([...taintedNamesOf(template as never, undefined)].sort()).toEqual([
      'IfMixed',
      'JoinIf',
      'JoinSelect',
      'Literal',
      'Mixed',
      'Reader',
      'SelectJoin',
      'Sub',
      'SubVars',
    ]);
  });
});

describe('mixedSecretTagKeys (#7068)', () => {
  it('hands on every inherited key, whatever the row spells', () => {
    expect([...mixedSecretTagKeys({ Tags: [] }, { a: 'plain' }, new Set(), new Set(['up']))]).toEqual([
      'up',
    ]);
  });

  it('stands for every key when a tainted tag spells no literal key', () => {
    const row = { Tags: [{ Key: { Ref: 'K' }, Value: { Ref: 'X' } }] };
    expect([...mixedSecretTagKeys(row, undefined, new Set(['X']), undefined)]).toEqual([ANY_TAG_KEY]);
  });
});

describe('readers of a nested row output, by what the row passes (#7068 review)', () => {
  const rowTemplate = (url: unknown) => ({
    Parameters: { Sep: { Type: 'String' } },
    Resources: {
      Row: {
        Type: 'AWS::CloudFormation::Stack',
        Metadata: { 'aws:asset:path': 'child.json' },
        Properties: { TemplateURL: 'https://s3.amazonaws.com/b/child.json', Parameters: { X: url } },
      },
      Reader: {
        Type: 'AWS::SSM::Parameter',
        Properties: { Type: 'String', Value: { 'Fn::GetAtt': ['Row', 'Outputs.Piece'] } },
      },
    },
  });
  const run = async (url: unknown, piece: string, recursive = true) => {
    const states: Record<string, StackState> = {
      Parent: stack('Parent', {
        Row: {
          ...record('AWS::CloudFormation::Stack', {
            TemplateURL: 'https://s3.amazonaws.com/b/child.json',
            Parameters: { X: 'old' },
          }),
          attributes: { 'Outputs.Piece': piece },
        },
        Reader: record('AWS::SSM::Parameter', { Type: 'String', Value: 'reader-old' }),
      }),
    };
    return buildDiffTree({
      stackName: 'Parent',
      displayName: 'Parent',
      region: 'us-east-1',
      template: rowTemplate(url),
      parameters: { Sep: 'Q7' },
      nestedTemplates: { Row: join(dir, 'child.json') },
      recursive,
      stateBackend: {
        getState: async (name: string) =>
          states[name] ? { state: structuredClone(states[name]), etag: 'e' } : null,
      },
      diffCalculator: new DiffCalculator(),
      isNestedChild: false,
    } as never);
  };
  const readerValue = (root: DiffTreeNode) =>
    root.changes.get('Reader')?.propertyChanges?.find((change) => change.path === 'Value')
      ?.newValue;

  it('shows a reader of a row passing a whole token, or no reference at all', async () => {
    expect(readerValue(await run('{{resolve:ssm:/pub/host}}', 'new-bucket'))).toBe('new-bucket');
    expect(readerValue(await run({ 'Fn::Join': ['', ['a', 'b']] }, 'new-bucket'))).toBe(
      'new-bucket'
    );
  });

  // A bare `ssm:` reference is judged before resolution: SecureString,
  // failed lookup and public String alike (the last is the safe over-mask).
  for (const name of ['/sec', '/sec/a', '/pub/host']) {
    for (const recursive of [true, false]) {
      it(`masks a reader of a row mixing {{resolve:ssm:${name}}} (recursive: ${recursive})`, async () => {
        const url = { 'Fn::Join': ['', [{ Ref: 'Sep' }, '/', `{{resolve:ssm:${name}}}`]] };
        expect(readerValue(await run(url, 'Q7', recursive))).toBe('***');
      });
    }
  }
});

describe('stack-tag keys and tag maps (#7068 review)', () => {
  const tagChange = (path: string, newValue: unknown) =>
    new Map([
      [
        'R',
        {
          logicalId: 'R',
          changeType: 'UPDATE' as const,
          resourceType: 'T',
          propertyChanges: [{ path, oldValue: undefined, newValue, requiresReplacement: false }],
        },
      ],
    ]);
  const shownValue = (changes: ReturnType<typeof tagChange>, keys: string[]) =>
    maskPassedSecretChanges(changes, { Resources: {} } as never, new Set(), new Set(keys)).get('R')
      ?.propertyChanges?.[0]?.newValue;

  it('taints every key when a row tag KEY is built from the secret', () => {
    const row = { Tags: [{ Key: PIECE, Value: 'keyed' }] };
    const keys = mixedSecretTagKeys(row, undefined, new Set(['X']), undefined);
    expect([...keys].sort()).toEqual([ANY_TAG_KEY, TAG_KEYS_TAINTED].sort());
    expect(shownValue(tagChange('Tags', [{ Key: 'Q7', Value: 'keyed' }]), [...keys])).toEqual([
      { Key: '***', Value: '***' },
    ]);
    expect(shownValue(tagChange('Tags', { Q7: 'keyed' }), [...keys])).toBe('***');
  });

  it('masks a tag MAP property not named Tags', () => {
    expect(shownValue(tagChange('UserPoolTags', { t: 'Q7', u: 'plain' }), ['t'])).toEqual({
      t: '***',
      u: 'plain',
    });
  });
});

describe('securityDiffWithPassedSecretWithheld (#7068 review)', () => {
  const securityDiff = async () => ({ broadening: true, rendered: 'TABLE' });
  const change = (logicalId: string, resourceType: string, path: string) => ({
    logicalId,
    changeType: 'UPDATE' as const,
    resourceType,
    propertyChanges: [{ path, oldValue: 'a', newValue: 'b', requiresReplacement: false }],
  });
  const template = (statementResource: unknown) => ({
    Resources: {
      Child: { Type: 'AWS::CloudFormation::Stack', Properties: { Parameters: {} } },
      Reader: {
        Type: 'AWS::SSM::Parameter',
        Properties: { Value: { 'Fn::GetAtt': ['Child', 'Outputs.O'] } },
      },
      Pol: { Type: 'AWS::IAM::Policy', Properties: { PolicyDocument: policy(statementResource) } },
    },
  });
  const changes = new Map([
    ['Child', change('Child', 'AWS::CloudFormation::Stack', 'Parameters')],
    ['Reader', change('Reader', 'AWS::SSM::Parameter', 'Value')],
    ['Pol', change('Pol', 'AWS::IAM::Policy', 'PolicyDocument')],
  ]);
  const tainted = new Set(['Child', 'Reader']);

  it('keeps the table when no IAM property reads a tainted name', async () => {
    const shown = securityDiffWithPassedSecretWithheld(
      securityDiff,
      changes,
      template('arn:aws:s3:::unrelated') as never,
      tainted
    );
    expect((await shown()).rendered).toBe('TABLE');
  });

  it('keeps it when a tainted policy changed only a property reading nothing tainted', async () => {
    const withRoles = template('arn:aws:s3:::unrelated') as {
      Resources: Record<string, { Properties: Record<string, unknown> }>;
    };
    withRoles.Resources['Pol']!.Properties['Roles'] = [{ 'Fn::GetAtt': ['Child', 'Outputs.R'] }];
    const shown = securityDiffWithPassedSecretWithheld(
      securityDiff,
      changes,
      withRoles as never,
      new Set([...tainted, 'Pol'])
    );
    expect((await shown()).rendered).toBe('TABLE');
  });

  it('also forwards the allowance when withholding a deleted subtree', async () => {
    const node: DiffTreeNode = {
      stackName: 'Parent~Deleted',
      displayName: 'Parent~Deleted',
      region: 'us-east-1',
      changes: new Map(),
      ccApiRoutes: new Map(),
      children: [],
      outputChanges: [],
      adoptedOrphans: [],
      blocking: [],
      unreadable: [],
      unreadableContainers: [],
      unreadableOrphans: [],
      destructiveChanges: [],
      securityDiff: async (rules) => ({ broadening: !rules, rendered: 'TABLE' }),
    };
    maskDeletedSubtree(node);
    expect(await node.securityDiff!()).toEqual({ broadening: true, rendered: SECURITY_TABLE_WITHHELD });
    expect(await node.securityDiff!(new ChangeAllowance(['AWS::IAM::Policy']))).toEqual({
      broadening: false,
      rendered: SECURITY_TABLE_WITHHELD,
    });
  });

  it('withholds both tables, keeping each verdict when a tainted property changes', async () => {
    const shown = securityDiffWithPassedSecretWithheld(
      async (rules) => ({ broadening: rules === undefined, rendered: 'TABLE' }),
      changes,
      template({ 'Fn::GetAtt': ['Child', 'Outputs.O'] }) as never,
      new Set([...tainted, 'Pol'])
    );
    expect(await shown()).toEqual({ broadening: true, rendered: SECURITY_TABLE_WITHHELD });
    expect(await shown(new ChangeAllowance(['AWS::IAM::Policy']))).toEqual({
      broadening: false,
      rendered: SECURITY_TABLE_WITHHELD,
    });
  });
});

describe('maskPassedSecretReasons (#7068 review)', () => {
  const template = {
    Resources: {
      Cr: { Type: 'Custom::Thing', Properties: { ServiceToken: { Ref: 'X' } } },
      Plain: { Type: 'Custom::Thing', Properties: { ServiceToken: 'arn:plain' } },
      // Tainted through another property: its token is no value of the secret.
      OtherProp: {
        Type: 'Custom::Thing',
        Properties: { ServiceToken: 'arn:other', Name: { Ref: 'X' } },
      },
    },
  };
  const token = (id: string, desired: string) =>
    `${id}: ServiceToken changes to ${desired}, away from the handler its record names. cdkd deploy refuses.`;

  it('masks the desired token of a tainted ServiceToken only', () => {
    const shown = maskPassedSecretReasons(
      [token('Cr', 'arn:h-Q7'), token('Plain', 'arn:plain2'), token('OtherProp', 'arn:other2')],
      template as never,
      new Set(['X', 'Cr', 'OtherProp']),
      undefined
    );
    expect(shown).toEqual([
      token('Cr', '***'),
      token('Plain', 'arn:plain2'),
      token('OtherProp', 'arn:other2'),
    ]);
  });

  it('masks a tainted orphan record physical id, never an untainted one', () => {
    const orphans = [
      { logicalId: 'Cr', orphanedAt: 0, state: { resourceType: 'Custom::Thing', physicalId: 'name-Q7' } },
      { logicalId: 'Plain', orphanedAt: 0, state: { resourceType: 'Custom::Thing', physicalId: 'plain-id' } },
    ];
    const shown = maskPassedSecretReasons(
      ['Cr (Custom::Thing) is still in AWS as name-Q7 from an', 'Plain is still in AWS as plain-id'],
      template as never,
      new Set(['X', 'Cr']),
      orphans
    );
    expect(shown).toEqual(['Cr (Custom::Thing) is still in AWS as *** from an', 'Plain is still in AWS as plain-id']);
  });
});

describe('a fully masked change keeps saying it is one (#7068 review)', () => {
  it('labels sides the mask made alike', () => {
    const changes = new Map([
      [
        'R',
        {
          logicalId: 'R',
          changeType: 'UPDATE' as const,
          resourceType: 'T',
          propertyChanges: [{ path: 'V', oldValue: 'a', newValue: 'b', requiresReplacement: false }],
        },
      ],
    ]);
    const template = { Resources: { R: { Type: 'T', Properties: { V: { Ref: 'X' } } } } };
    const pc = maskPassedSecretChanges(changes, template as never, new Set(['X'])).get('R')
      ?.propertyChanges?.[0];
    expect(pc).toMatchObject({ oldValue: '***', newValue: '***', maskedExpressionChanged: true });
  });
});
