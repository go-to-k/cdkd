import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as path from 'node:path';
import {
  computeOutputsDiff,
  resolveTemplateOutputs,
  templateLetsConditionsReachOutputs,
  type OutputChange,
} from '../../../src/analyzer/outputs-diff.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { readEngineFamily } from '../_engine-family.js';

/**
 * Must throw on an unresolvable GetAtt, like the real `bestEffort` resolver; `undefined` table
 * entries resolve without throwing.
 */
function resolverFor(table: Record<string, unknown>) {
  const resolve = async (value: unknown): Promise<unknown> => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const keys = Object.keys(value as Record<string, unknown>);
      if (keys.length === 1 && keys[0] === 'Fn::Join') {
        const [sep, parts] = (value as { 'Fn::Join': [string, unknown[]] })['Fn::Join'];
        const resolvedParts = [];
        for (const part of parts) resolvedParts.push(String(await resolve(part)));
        return resolvedParts.join(sep);
      }
      if (keys.length === 1 && keys[0] === 'Ref') {
        const id = (value as { Ref: string }).Ref;
        if (!(id in table)) throw new Error(`Resource not found in state: ${id}`);
        return table[id];
      }
      if (keys.length === 1 && keys[0] === 'Fn::GetAtt') {
        const [id, attr] = (value as { 'Fn::GetAtt': [string, string] })['Fn::GetAtt'];
        const key = `${id}.${attr}`;
        if (!(key in table)) throw new Error(`Resource not found in state: ${id}`);
        return table[key];
      }
    }
    return value;
  };
  return resolve;
}

function lenientResolver(value: unknown): Promise<unknown> {
  return Promise.resolve(value);
}

const ARN = 'arn:aws:s3:::bucket';
const RESOLVER = resolverFor({
  'Bucket.Arn': ARN,
  'Bucket.SecretishName': 'pre-{{resolve:secretsmanager:db:SecretString:pw}}',
  Sec: 'arn:aws:secretsmanager:us-east-1:1234:secret:db',
  'Role.RoleId': undefined,
});

function templateWithExport(): CloudFormationTemplate {
  return {
    Resources: { Bucket: { Type: 'AWS::S3::Bucket', Properties: {} } },
    Outputs: {
      BucketArn: {
        Value: { 'Fn::GetAtt': ['Bucket', 'Arn'] },
        Export: { Name: 'StackA:BucketArn' },
      },
    },
  };
}

describe('resolveTemplateOutputs', () => {
  it('SKIPS an export alias whose name is another published output (issue #1919)', async () => {
    const template: CloudFormationTemplate = {
      Resources: { Bucket: { Type: 'AWS::S3::Bucket', Properties: {} } },
      Outputs: {
        PublicAlpha: { Value: 'alpha-public' },
        Exporter: { Value: { 'Fn::GetAtt': ['Bucket', 'Arn'] }, Export: { Name: 'PublicAlpha' } },
      },
    };

    const r = await resolveTemplateOutputs(template, RESOLVER);

    expect(r.outputs).toEqual({ PublicAlpha: 'alpha-public', Exporter: ARN });
    expect([...r.exportNames]).toEqual([]);
    expect(r.resolutionFailed).toBe(false);
  });

  it('PARITY row 1 — an INTRINSIC name still carrying a secret spelling is skipped', async () => {
    const template: CloudFormationTemplate = {
      Resources: { Bucket: { Type: 'AWS::S3::Bucket', Properties: {} } },
      Outputs: {
        Exporter: {
          Value: { 'Fn::GetAtt': ['Bucket', 'Arn'] },
          Export: { Name: { 'Fn::GetAtt': ['Bucket', 'SecretishName'] } as never },
        },
      },
    };

    const r = await resolveTemplateOutputs(template, RESOLVER);

    expect(r.outputs).toEqual({ Exporter: ARN });
    expect([...r.exportNames]).toEqual([]);
  });

  it('PARITY row 2 — a LITERAL name spelled as an expression is PUBLISHED, as deploy publishes it', async () => {
    const literalName = '{{resolve:secretsmanager:db:SecretString:pw}}';
    const template: CloudFormationTemplate = {
      Resources: { Bucket: { Type: 'AWS::S3::Bucket', Properties: {} } },
      Outputs: {
        Exporter: { Value: { 'Fn::GetAtt': ['Bucket', 'Arn'] }, Export: { Name: literalName } },
      },
    };

    const r = await resolveTemplateOutputs(template, RESOLVER);

    expect(r.outputs).toEqual({ Exporter: ARN, [literalName]: ARN });
    expect([...r.exportNames]).toEqual([literalName]);
  });

  it('PARITY row 3 — a LITERAL name in a secret-bearing stack SUPPRESSES rather than guesses', async () => {
    // The secret output is intrinsic on purpose: a shallow string scan of `output.Value` misses
    // that shape.
    const template: CloudFormationTemplate = {
      Resources: { Bucket: { Type: 'AWS::S3::Bucket', Properties: {} } },
      Outputs: {
        DbSecret: {
          Value: {
            'Fn::Join': [
              '',
              ['{{resolve:secretsmanager:', { Ref: 'Sec' }, ':SecretString:password::}}'],
            ],
          },
        },
        Exporter: {
          Value: { 'Fn::GetAtt': ['Bucket', 'Arn'] },
          Export: { Name: 'MyStack:BucketArn' },
        },
      },
    };

    const r = await resolveTemplateOutputs(template, RESOLVER);

    expect([...r.exportNames]).toEqual([]);
    expect(Object.hasOwn(r.outputs, 'MyStack:BucketArn')).toBe(false);
    expect(r.resolutionFailed).toBe(true);
    expect(r.outputs['Exporter']).toBe(ARN);
  });

  it('PARITY row 3 — the suppression RECORDS the alias key, so the warning cannot misreport', async () => {
    const template: CloudFormationTemplate = {
      Resources: { Bucket: { Type: 'AWS::S3::Bucket', Properties: {} } },
      Outputs: {
        DbSecret: {
          Value: {
            'Fn::Join': [
              '',
              ['{{resolve:secretsmanager:', { Ref: 'Sec' }, ':SecretString:password::}}'],
            ],
          },
        },
        Exporter: {
          Value: { 'Fn::GetAtt': ['Bucket', 'Arn'] },
          Export: { Name: 'MyStack:BucketArn' },
        },
      },
    };

    const r = await resolveTemplateOutputs(template, RESOLVER);

    expect(r.failedKeys.has('MyStack:BucketArn')).toBe(true);
    const wouldHaveChanged = computeOutputsDiff(
      { 'MyStack:BucketArn': 'arn:aws:s3:::previously-published' },
      r.outputs,
      r.exportNames,
      r.secretSourceKeys
    ).filter((change) => !r.failedKeys.has(change.name));
    expect(wouldHaveChanged.map((c) => c.name)).not.toContain('MyStack:BucketArn');
  });

  it('PARITY row 3 — the same literal name publishes when the stack resolves NO secret', async () => {
    const r = await resolveTemplateOutputs(templateWithExport(), RESOLVER);
    expect([...r.exportNames]).toEqual(['StackA:BucketArn']);
    expect(r.resolutionFailed).toBe(false);
  });

  it('builds the same bag shape the deploy engine persists — value key AND Export.Name alias', async () => {
    const r = await resolveTemplateOutputs(templateWithExport(), RESOLVER);
    expect(r.outputs).toEqual({ BucketArn: ARN, 'StackA:BucketArn': ARN });
    expect([...r.exportNames]).toEqual(['StackA:BucketArn']);
    expect(r.resolutionFailed).toBe(false);
  });

  it('returns an empty bag for a template with no Outputs section', async () => {
    const r = await resolveTemplateOutputs({ Resources: {} }, RESOLVER);
    expect(r.outputs).toEqual({});
    expect(r.resolutionFailed).toBe(false);
  });

  it('skips a condition-false output instead of resolving it (CFn never creates it)', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: {
        Kept: { Value: 'kept', Condition: 'IsProd' },
        Dropped: { Value: 'dropped', Condition: 'IsDev' },
      },
    };
    const r = await resolveTemplateOutputs(template, RESOLVER, { IsProd: true, IsDev: false });
    expect(r.outputs).toEqual({ Kept: 'kept' });
    expect(r.resolutionFailed).toBe(false);
  });

  it('keeps an output whose condition name is unknown (matches filterResourcesByCondition)', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: { Kept: { Value: 'kept', Condition: 'NeverEvaluated' } },
    };
    const r = await resolveTemplateOutputs(template, RESOLVER, {});
    expect(r.outputs).toEqual({ Kept: 'kept' });
  });

  it('flags an unresolvable output rather than storing the raw intrinsic', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: { Pending: { Value: { 'Fn::GetAtt': ['NotYetCreated', 'Arn'] } } },
    };
    const r = await resolveTemplateOutputs(template, RESOLVER);
    expect(r.resolutionFailed).toBe(true);
    expect(r.outputs).toEqual({});
  });

  it('flags an intrinsic buried inside a resolved container (deep, not shallow)', async () => {
    // Lenient resolver on purpose: it leaves an intrinsic nested inside a resolved structure.
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: {
        Joined: { Value: ['literal', { 'Fn::GetAtt': ['NotYetCreated', 'Arn'] }] },
      },
    };
    const r = await resolveTemplateOutputs(template, lenientResolver);
    expect(r.resolutionFailed).toBe(true);
    expect(r.outputs).toEqual({});
  });

  it('flags an attribute that resolves to undefined WITHOUT throwing', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: { RoleId: { Value: { 'Fn::GetAtt': ['Role', 'RoleId'] } } },
    };
    const r = await resolveTemplateOutputs(template, RESOLVER);
    expect(r.resolutionFailed).toBe(true);
    expect(r.outputs).toEqual({});
  });

  it('flags a symbol result (a top-level Ref: AWS::NoValue)', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: { Maybe: { Value: { 'Fn::If': ['C', 'x', { Ref: 'AWS::NoValue' }] } } },
    };
    const r = await resolveTemplateOutputs(template, async () => Symbol('AWS::NoValue'));
    expect(r.resolutionFailed).toBe(true);
    expect(r.outputs).toEqual({});
  });

  it('does NOT flag a literal ${...} in a value whose source used no Fn::Sub', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: { Policy: { Value: 'arn:aws:iam::${aws:username}:role/x' } },
    };
    const r = await resolveTemplateOutputs(template, lenientResolver);
    expect(r.resolutionFailed).toBe(false);
    expect(r.outputs).toEqual({ Policy: 'arn:aws:iam::${aws:username}:role/x' });
  });

  it('finds an Fn::Sub NESTED inside an Fn::Join and still flags its laundered placeholder', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: {
        Joined: { Value: { 'Fn::Join': ['', [{ 'Fn::Sub': 'arn:${Pending}' }, '-x']] } },
      },
    };
    const r = await resolveTemplateOutputs(template, async () => 'arn:${Pending}-x');
    expect(r.resolutionFailed).toBe(true);
  });

  it('flags a half-substituted Fn::Sub placeholder string', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: { Subbed: { Value: { 'Fn::Sub': 'arn:${NewBucket}' } } },
    };
    const r = await resolveTemplateOutputs(template, async () => 'arn:${NewBucket}');
    expect(r.resolutionFailed).toBe(true);
    expect(r.outputs).toEqual({});
  });

  it('a fully-substituted Fn::Sub result is NOT flagged', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: { Subbed: { Value: { 'Fn::Sub': 'arn:${Bucket}' } } },
    };
    const r = await resolveTemplateOutputs(template, async () => 'arn:real-bucket');
    expect(r.resolutionFailed).toBe(false);
    expect(r.outputs).toEqual({ Subbed: 'arn:real-bucket' });
  });

  it('flags an Export.Name that stays intrinsic — the alias key deploy will write is unknown', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: {
        Out: {
          Value: 'v',
          Export: { Name: { 'Fn::GetAtt': ['NotYetCreated', 'Name'] } as unknown as string },
        },
      },
    };
    const r = await resolveTemplateOutputs(template, RESOLVER);
    expect(r.resolutionFailed).toBe(true);
  });

  it('resolves an intrinsic Export.Name and stores the alias under the resolved string', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: {
        Out: {
          Value: 'v',
          Export: { Name: { 'Fn::GetAtt': ['Bucket', 'Arn'] } as unknown as string },
        },
      },
    };
    const r = await resolveTemplateOutputs(template, RESOLVER);
    expect(r.resolutionFailed).toBe(false);
    expect(r.outputs).toEqual({ Out: 'v', [ARN]: 'v' });
  });

  it('never throws when the resolver throws — a diff must not harden into an error', async () => {
    const throwing = async () => {
      throw new Error('boom');
    };
    const r = await resolveTemplateOutputs(templateWithExport(), throwing);
    expect(r.resolutionFailed).toBe(true);
    expect(r.outputs).toEqual({});
  });

  it('does not mutate the template (the resource diff shares it)', async () => {
    const template = templateWithExport();
    const before = JSON.stringify(template);
    await resolveTemplateOutputs(template, RESOLVER);
    expect(JSON.stringify(template)).toBe(before);
  });
});

describe('computeOutputsDiff', () => {
  const names = (changes: OutputChange[]) => changes.map((c) => `${c.changeType}:${c.name}`);

  it('reports an added export — the motivating #875 shape', () => {
    const changes = computeOutputsDiff({}, { BucketArn: ARN, 'StackA:BucketArn': ARN }, new Set(['StackA:BucketArn']));
    expect(names(changes)).toEqual(['ADD:BucketArn', 'ADD:StackA:BucketArn']);
    expect(changes[1]).toEqual({
      name: 'StackA:BucketArn',
      changeType: 'ADD',
      newValue: ARN,
      isExport: true,
    });
    expect(changes[0]!.isExport).toBe(false);
  });

  it('reports a changed value', () => {
    const changes = computeOutputsDiff({ Out: 'old' }, { Out: 'new' }, new Set());
    expect(changes).toEqual([
      { name: 'Out', changeType: 'MODIFY', oldValue: 'old', newValue: 'new', isExport: false },
    ]);
  });

  it('reports a removed export — the reverse case that can break a consumer', () => {
    const changes = computeOutputsDiff({ 'StackA:BucketArn': ARN }, {}, new Set());
    expect(changes).toEqual([
      { name: 'StackA:BucketArn', changeType: 'REMOVE', oldValue: ARN, isExport: false },
    ]);
  });

  it('reports NOTHING for an unchanged Outputs section', () => {
    const bag = { Out: 'v', 'StackA:Out': 'v' };
    expect(computeOutputsDiff({ ...bag }, { ...bag }, new Set(['StackA:Out']))).toEqual([]);
  });

  it('compares structurally, so key order and nesting do not fabricate a change', () => {
    const current = { Out: { b: [1, 2], a: 'x' } };
    const desired = { Out: { a: 'x', b: [1, 2] } };
    expect(computeOutputsDiff(current, desired, new Set())).toEqual([]);
  });

  it('treats a reordered array as a real change (order is meaningful in an output)', () => {
    expect(computeOutputsDiff({ Out: [1, 2] }, { Out: [2, 1] }, new Set())).toHaveLength(1);
  });

  it('tolerates an absent state outputs bag (pre-v2 / never-deployed record)', () => {
    expect(names(computeOutputsDiff(undefined, { Out: 'v' }, new Set()))).toEqual(['ADD:Out']);
  });

  it('distinguishes an explicit null value from an absent key', () => {
    expect(computeOutputsDiff({ Out: null }, { Out: null }, new Set())).toEqual([]);
  });
});

describe('computeOutputsDiff — a stored bag that is not a map (issue go-to-k/cdkd#3189)', () => {
  const names = (changes: OutputChange[]) => changes.map((c) => `${c.changeType}:${c.name}`);

  const FABRICATING: ReadonlyArray<readonly [string, unknown, number]> = [
    ['a string', 'abcdef', 6],
    ['a list of scalars', [1, 2, 3], 3],
    ['a list of objects (a bag serialized as an array)', [{ Out: 'v' }], 1],
  ];
  const INERT: ReadonlyArray<readonly [string, unknown]> = [
    ['a number', 42],
    ['a boolean', true],
    ['null', null],
    ['absent', undefined],
  ];

  for (const [label, value, priorRows] of FABRICATING) {
    it(`emits NO row for ${label} (it invented ${priorRows} REMOVE rows before the guard)`, () => {
      const changes = computeOutputsDiff(
        value as unknown as Record<string, unknown>,
        {},
        new Set()
      );
      expect(changes).toEqual([]);
    });
  }

  for (const [label, value] of INERT) {
    it(`CONTROL: ${label} emitted no row before the guard and still emits none`, () => {
      expect(
        computeOutputsDiff(value as unknown as Record<string, unknown>, {}, new Set())
      ).toEqual([]);
    });
  }

  it('reads the bag as EMPTY rather than refusing, so the template side still previews', () => {
    const changes = computeOutputsDiff('abcdef' as unknown as Record<string, unknown>, {
      Endpoint: 'https://x',
    }, new Set());
    expect(changes).toEqual([
      { name: 'Endpoint', changeType: 'ADD', newValue: 'https://x', isExport: false },
    ]);
  });

  it('never prints a character of the record — no row carries a stored value at all', () => {
    // Join every `oldValue`: fabricated rows split the value per character, so a substring check
    // on the rows would pass.
    const planted = 'SECRET-abcdef';
    const changes = computeOutputsDiff(
      planted as unknown as Record<string, unknown>,
      { Endpoint: 'https://x' },
      new Set()
    );
    const storedSideEmitted = changes
      .map((c) => c.oldValue)
      .filter((v) => v !== undefined)
      .join('');
    expect(storedSideEmitted).toBe('');
  });

  it('FLOOR: a healthy populated bag still diffs exactly as it did', () => {
    const changes = computeOutputsDiff(
      { Gone: 'g', Kept: 'k', Changed: 'before' },
      { Kept: 'k', Changed: 'after' },
      new Set()
    );
    expect(names(changes).sort()).toEqual(['MODIFY:Changed', 'REMOVE:Gone']);
    expect(changes.find((c) => c.name === 'Gone')?.oldValue).toBe('g');
  });

  it('an empty bag previews the template side, unchanged by the guard', () => {
    expect(names(computeOutputsDiff({}, { Out: 'v' }, new Set()))).toEqual(['ADD:Out']);
  });

  it('FLOOR: a null-prototype bag is still readable (the shape both sides build)', () => {
    const bag = Object.create(null) as Record<string, unknown>;
    bag['Out'] = 'stored';
    expect(names(computeOutputsDiff(bag, {}, new Set()))).toEqual(['REMOVE:Out']);
  });
});

describe('computeOutputsDiff — legacy secret plaintext on the stored side', () => {
  const EXPR = '{{resolve:secretsmanager:prod/db:SecretString:password}}';

  it('WITHHOLDS a stored plaintext when the desired side is still a secret expression', () => {
    const changes = computeOutputsDiff({ DbPassword: 'hunter2' }, { DbPassword: EXPR }, new Set());
    expect(changes).toHaveLength(1);
    expect(changes[0]!.changeType).toBe('MODIFY');
    expect(changes[0]!.oldValueRedacted).toBe(true);
    expect(changes[0]).not.toHaveProperty('oldValue');
    expect(JSON.stringify(changes)).not.toContain('hunter2');
  });

  it('withholds a legacy plaintext when the DESIRED side is an intrinsic-wrapped secret', () => {
    const desired = {
      DbPassword: {
        'Fn::Join': ['', ['{{resolve:secretsmanager:', { Ref: 'Sec' }, ':SecretString:pw::}}']],
      },
    };
    const changes = computeOutputsDiff({ DbPassword: 'hunter2-plaintext' }, desired, new Set());
    expect(changes[0]!.oldValueRedacted).toBe(true);
    expect(changes[0]).not.toHaveProperty('oldValue');
    expect(JSON.stringify(changes)).not.toContain('hunter2');
  });

  it('a PARTIALLY-redacted stored list still counts as legacy (veto stays at LEAF granularity)', () => {
    const current = {
      Endpoints: ['{{resolve:secretsmanager:A:SecretString:pw}}', 'prod-hunter2-plaintext'],
    };
    const desired = { Endpoints: ['{{resolve:secretsmanager:A:SecretString:pw}}', 'prod-new'] };

    const changes = computeOutputsDiff(current, desired, new Set());

    expect(changes[0]!.oldValueRedacted).toBe(true);
    expect(changes[0]).not.toHaveProperty('oldValue');
    expect(JSON.stringify(changes)).not.toContain('hunter2');
  });

  it('does NOT withhold when both sides are expressions (already-redacted state)', () => {
    const other = '{{resolve:secretsmanager:prod/db:SecretString:username}}';
    const changes = computeOutputsDiff({ DbPassword: other }, { DbPassword: EXPR }, new Set());
    expect(changes[0]!.oldValueRedacted).toBeUndefined();
    expect(changes[0]!.oldValue).toBe(other);
  });

  it('does NOT withhold an ordinary non-secret change', () => {
    const changes = computeOutputsDiff({ Out: 'old' }, { Out: 'new' }, new Set());
    expect(changes[0]!.oldValueRedacted).toBeUndefined();
    expect(changes[0]!.oldValue).toBe('old');
  });
});

describe('Export.Name scoping + alias failure keys (issue #1921 review round 3)', () => {
  it('scopes the ${...} test to Export.Name OWN source, not the value\'s', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: {
        Out: {
          Value: 'plain-literal',
          Export: { Name: { 'Fn::Sub': 'stack-${Pending}' } as unknown as string },
        },
      },
    };
    const r = await resolveTemplateOutputs(template, async (v) =>
      typeof v === 'string' ? v : 'stack-${Pending}'
    );
    expect(r.resolutionFailed).toBe(true);
    expect([...r.exportNames]).toEqual([]);
  });

  it('does NOT suppress an export name containing a literal ${...} with no Fn::Sub source', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: { Out: { Value: 'v', Export: { Name: 'literal-${not-a-sub}' } } },
    };
    const r = await resolveTemplateOutputs(template, lenientResolver);
    expect(r.resolutionFailed).toBe(false);
    expect([...r.exportNames]).toEqual(['literal-${not-a-sub}']);
  });

  it('records the literal Export.Name alias as a failed key when the VALUE fails', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: {
        Pending: {
          Value: { 'Fn::GetAtt': ['NotYetCreated', 'Arn'] },
          Export: { Name: 'S:Pending' },
        },
      },
    };
    const r = await resolveTemplateOutputs(template, RESOLVER);
    expect([...r.failedKeys].sort()).toEqual(['Pending', 'S:Pending']);
  });
});

describe('secretSourceKeys + record-level withholding (issue #1921 review round 2)', () => {
  const EXPR = '{{resolve:secretsmanager:prod/db:SecretString:password}}';

  it('records a secret-sourced key even when its output is condition-SKIPPED', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: {
        DbPassword: { Value: EXPR, Condition: 'IsProd', Export: { Name: 'S:DbPassword' } },
      },
    };
    const r = await resolveTemplateOutputs(template, RESOLVER, { IsProd: false });
    expect(r.outputs).toEqual({});
    expect([...r.secretSourceKeys].sort()).toEqual(['DbPassword', 'S:DbPassword']);
  });

  it('WITHHOLDS a condition-skipped secret output on the REMOVE row', () => {
    const changes = computeOutputsDiff(
      { DbPassword: 'hunter2' },
      {},
      new Set(),
      new Set(['DbPassword'])
    );
    expect(changes).toHaveLength(1);
    expect(changes[0]!.changeType).toBe('REMOVE');
    expect(changes[0]!.oldValueRedacted).toBe(true);
    expect(changes[0]).not.toHaveProperty('oldValue');
    expect(JSON.stringify(changes)).not.toContain('hunter2');
  });

  it('withholds RECORD-wide: one legacy key makes every other stored value suspect', () => {
    const changes = computeOutputsDiff(
      { DbPassword: 'hunter2', 'S:OldExport': 'also-secret', Plain: 'a' },
      { DbPassword: EXPR, Plain: 'b' },
      new Set(),
      new Set()
    );
    for (const change of changes) {
      expect(change.oldValueRedacted).toBe(true);
      expect(change).not.toHaveProperty('oldValue');
    }
    expect(JSON.stringify(changes)).not.toContain('hunter2');
    expect(JSON.stringify(changes)).not.toContain('also-secret');
  });

  it('leaves an ADD alone — it has no stored side to withhold', () => {
    const changes = computeOutputsDiff({ DbPassword: 'hunter2' }, { DbPassword: EXPR, New: 'n' }, new Set(), new Set());
    const added = changes.find((c) => c.name === 'New')!;
    expect(added.changeType).toBe('ADD');
    expect(added.oldValueRedacted).toBeUndefined();
    expect(added.newValue).toBe('n');
  });

  it('does NOT treat a PUBLIC ssm output as a legacy record: the diff resolves it', () => {
    const changes = computeOutputsDiff(
      { PublicParam: 'us-east-1a', Other: 'old' },
      { PublicParam: 'us-east-1b', Other: 'new' },
      new Set(),
      new Set()
    );
    for (const change of changes) {
      expect(change.oldValueRedacted).toBeUndefined();
    }
    expect(changes.find((c) => c.name === 'Other')!.oldValue).toBe('old');
  });

  it('DOES treat a surviving plain ssm token as secret-bearing (a SecureString, issue #4056)', () => {
    const changes = computeOutputsDiff(
      { Secret: 'plaintext', Other: 'old' },
      { Secret: '{{resolve:ssm:/my/secure/param}}', Other: 'new' },
      new Set(),
      new Set()
    );
    for (const change of changes) {
      expect(change.oldValueRedacted).toBe(true);
    }
    expect(JSON.stringify(changes)).not.toContain('plaintext');
  });

  it('a stored plain ssm token vetoes like any stored secret expression (issue #4056)', () => {
    const changes = computeOutputsDiff(
      { Secret: '{{resolve:ssm:/my/secure/param}}', Other: 'old' },
      { Secret: '{{resolve:ssm:/my/secure/param}}', Other: 'new' },
      new Set(),
      new Set()
    );
    expect(changes).toEqual([
      { name: 'Other', changeType: 'MODIFY', oldValue: 'old', newValue: 'new', isExport: false },
    ]);
  });

  it('DOES treat an ssm-secure reference as secret-bearing', () => {
    const changes = computeOutputsDiff(
      { Secret: 'plaintext' },
      { Secret: '{{resolve:ssm-secure:/my/secret}}' },
      new Set(),
      new Set()
    );
    expect(changes[0]!.oldValueRedacted).toBe(true);
    expect(JSON.stringify(changes)).not.toContain('plaintext');
  });

  it('a fully post-GHSA record withholds NOTHING', () => {
    const changes = computeOutputsDiff({ Plain: 'a' }, { Plain: 'b' }, new Set(), new Set());
    expect(changes[0]!.oldValueRedacted).toBeUndefined();
    expect(changes[0]!.oldValue).toBe('a');
  });
});

describe('failedKeys (issue #1921 review round 2)', () => {
  it('names the keys that were DROPPED, so a caller can tell them from real REMOVEs', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: {
        Pending: { Value: { 'Fn::GetAtt': ['NotYetCreated', 'Arn'] } },
        Fine: { Value: 'ok' },
      },
    };
    const r = await resolveTemplateOutputs(template, RESOLVER);
    expect(r.resolutionFailed).toBe(true);
    expect([...r.failedKeys]).toEqual(['Pending']);
    expect(r.outputs).toEqual({ Fine: 'ok' });
  });

  it('a condition-skipped output is NOT a failed key (CFn really does not create it)', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: { Gone: { Value: 'x', Condition: 'IsDev' } },
    };
    const r = await resolveTemplateOutputs(template, RESOLVER, { IsDev: false });
    expect(r.resolutionFailed).toBe(false);
    expect([...r.failedKeys]).toEqual([]);
  });
});

describe('templateLetsConditionsReachOutputs (issue #3101 review, B1)', () => {
  const base = (): CloudFormationTemplate => ({
    Resources: { A: { Type: 'AWS::SSM::Parameter', Properties: { Value: 'x' } } },
    Outputs: { Out: { Value: 'v' } },
    Conditions: { IsOn: { 'Fn::Equals': ['a', 'a'] } },
  });

  it.each([
    {
      route: "an output's own Condition",
      edit: (t: CloudFormationTemplate): void => {
        (t.Outputs ??= {})['Out'] = { Value: 'v', Condition: 'IsOn' };
      },
    },
    {
      route: "an Fn::If in an output's value",
      edit: (t: CloudFormationTemplate): void => {
        (t.Outputs ??= {})['Out'] = { Value: { 'Fn::Join': ['', [{ 'Fn::If': ['IsOn', 'a', 'b'] }]] } };
      },
    },
    {
      route: 'an Fn::If in a mapping',
      edit: (t: CloudFormationTemplate): void => {
        t.Mappings = { M: { k: { V: { 'Fn::If': ['IsOn', 'a', 'b'] } } } };
      },
    },
    {
      route: 'a { Condition } reference outside Resources and Conditions',
      edit: (t: CloudFormationTemplate): void => {
        (t as unknown as Record<string, unknown>)['Metadata'] = { Note: { 'Fn::Not': [{ Condition: 'IsOn' }] } };
      },
    },
  ])('is true for $route', ({ edit }) => {
    const t = base();
    edit(t);
    expect(templateLetsConditionsReachOutputs(t)).toBe(true);
  });

  it.each([
    { shape: 'no route at all', edit: (_t: CloudFormationTemplate): void => {} },
    {
      shape: 'a multi-key object whose first key is Condition, outside Resources and Conditions',
      edit: (t: CloudFormationTemplate): void => {
        (t as unknown as Record<string, unknown>)['Metadata'] = {
          Note: { Condition: 'IsOn', Other: 'not a condition reference' },
        };
      },
    },
    {
      shape: "a resource's own Condition (the CDKMetadataAvailable shape; a regression example only, since a multi-key resource object is inert here, and the property Fn::If case pins the Resources exclusion)",
      edit: (t: CloudFormationTemplate): void => {
        t.Resources['CDKMetadata'] = {
          Type: 'AWS::CDK::Metadata',
          Properties: {},
          Condition: 'IsOn',
        };
      },
    },
    {
      shape: "an Fn::If in a resource property",
      edit: (t: CloudFormationTemplate): void => {
        t.Resources['A'] = {
          Type: 'AWS::SSM::Parameter',
          Properties: { Value: { 'Fn::If': ['IsOn', 'a', 'b'] } },
        };
      },
    },
    {
      shape: 'a { Condition } reference inside Conditions',
      edit: (t: CloudFormationTemplate): void => {
        t.Conditions = { IsOn: { 'Fn::Equals': ['a', 'a'] }, Both: { 'Fn::And': [{ Condition: 'IsOn' }, { Condition: 'IsOn' }] } };
      },
    },
    {
      shape: 'a template with no Outputs section',
      edit: (t: CloudFormationTemplate): void => {
        delete t.Outputs;
      },
    },
  ])('is false for $shape', ({ edit }) => {
    const t = base();
    edit(t);
    expect(templateLetsConditionsReachOutputs(t)).toBe(false);
  });
});

describe('failedOutputKeys / failuresMirrorDeploy (issue #3101)', () => {
  it('names a thrown and an undefined value by output key, never by alias', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: {
        Threw: { Value: { 'Fn::GetAtt': ['Missing', 'Arn'] }, Export: { Name: 'S:Threw' } },
        RoleId: { Value: { 'Fn::GetAtt': ['Role', 'RoleId'] } },
        Fine: { Value: 'v' },
      },
    };
    const r = await resolveTemplateOutputs(template, RESOLVER);
    expect([...r.failedOutputKeys].sort()).toEqual(['RoleId', 'Threw']);
    expect(r.failedKeys.has('S:Threw')).toBe(true);
    expect(r.failuresMirrorDeploy).toBe(true);
  });

  it('is true with nothing named for a fully resolved bag and for no Outputs', async () => {
    const resolvedFully = await resolveTemplateOutputs(templateWithExport(), RESOLVER);
    expect(resolvedFully.resolutionFailed).toBe(false);
    expect([...resolvedFully.failedOutputKeys]).toEqual([]);
    expect(resolvedFully.failuresMirrorDeploy).toBe(true);
    const none = await resolveTemplateOutputs({ Resources: {} }, RESOLVER);
    expect([...none.failedOutputKeys]).toEqual([]);
    expect(none.failuresMirrorDeploy).toBe(true);
  });

  it('is false for a surviving intrinsic, which the deploy does not record as failed', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: { Pending: { Value: { 'Fn::GetAtt': ['New', 'Arn'] } } },
    };
    const r = await resolveTemplateOutputs(template, lenientResolver);
    expect(r.resolutionFailed).toBe(true);
    expect([...r.failedOutputKeys]).toEqual([]);
    expect(r.failuresMirrorDeploy).toBe(false);
  });

  it('is false for a NESTED undefined, since the deploy keys on a top-level one', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: { Listed: { Value: ['x', { 'Fn::GetAtt': ['Role', 'RoleId'] }] } },
    };
    const r = await resolveTemplateOutputs(template, async () => ['x', undefined]);
    expect(r.resolutionFailed).toBe(true);
    expect([...r.failedOutputKeys]).toEqual([]);
    expect(r.failuresMirrorDeploy).toBe(false);
  });

  it('is false for a symbol, which is not the deploy failure signal (a top-level undefined)', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: { NoValue: { Value: { 'Fn::If': ['C', { Ref: 'AWS::NoValue' }, 'x'] } } },
    };
    const r = await resolveTemplateOutputs(template, async () => Symbol('AWS::NoValue'));
    expect(r.resolutionFailed).toBe(true);
    expect([...r.failedOutputKeys]).toEqual([]);
    expect(r.failuresMirrorDeploy).toBe(false);
  });

  it.each([
    { later: 'a top-level undefined', fail: async (): Promise<unknown> => undefined },
    {
      later: 'a throw',
      fail: async (): Promise<unknown> => {
        throw new Error('refused');
      },
    },
  ])('stays false once cleared when a later output fails with $later', async ({ fail }) => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: {
        Pending: { Value: { 'Fn::GetAtt': ['New', 'Arn'] } },
        Later: { Value: { 'Fn::GetAtt': ['Role', 'RoleId'] } },
      },
    };
    const resolver = async (value: unknown): Promise<unknown> =>
      JSON.stringify(value).includes('RoleId') ? fail() : value;
    const r = await resolveTemplateOutputs(template, resolver);
    expect([...r.failedOutputKeys]).toEqual(['Later']);
    expect(r.failuresMirrorDeploy).toBe(false);
  });

  it('strips control characters from the output key and error text on its debug lines', async () => {
    const { getLogger } = await import('../../../src/utils/logger.js');
    const debug = vi.mocked(getLogger().debug);
    debug.mockClear();
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: {
        'Threw\u001b[31m': { Value: { 'Fn::GetAtt': ['Missing\u001b[31m', 'Arn'] } },
        'RoleId\u001b[31m': { Value: { 'Fn::GetAtt': ['Role', 'RoleId'] } },
        'Named\u001b[31m': {
          Value: 'v',
          Export: { Name: { 'Fn::GetAtt': ['Missing\u001b[31m', 'Name'] } as unknown as string },
        },
      },
    };
    await resolveTemplateOutputs(template, RESOLVER);
    const lines = debug.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.startsWith('Diff could not resolve output Threw[31m: '))).toBe(true);
    expect(lines.some((l) => l.startsWith('Diff left output RoleId[31m unresolved'))).toBe(true);
    expect(lines.some((l) => l.startsWith('Diff could not resolve Export.Name of Named[31m: '))).toBe(
      true
    );
    expect(lines.filter((l) => l.includes('\u001b'))).toEqual([]);
  });

  it('strips control characters from a condition-false output on its skip line', async () => {
    const { getLogger } = await import('../../../src/utils/logger.js');
    const debug = vi.mocked(getLogger().debug);
    debug.mockClear();
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: { 'Skip\u001b[31m': { Value: 'v', Condition: 'Off\u001b[31m' } },
    };
    await resolveTemplateOutputs(template, RESOLVER, { 'Off\u001b[31m': false });
    const lines = debug.mock.calls.map((c) => String(c[0]));
    expect(lines).toContain('Skipping output Skip[31m — condition Off[31m is false');
    expect(lines.filter((l) => l.includes('\u001b'))).toEqual([]);
  });

  it('turns U+2028 / U+2029 into a space on its debug lines (go-to-k/cdkd#2888)', async () => {
    const { getLogger } = await import('../../../src/utils/logger.js');
    const debug = vi.mocked(getLogger().debug);
    debug.mockClear();
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: {
        'Threw\u2028Key': { Value: { 'Fn::GetAtt': ['Missing\u2029Res', 'Arn'] } },
        'RoleId\u2029Key': { Value: { 'Fn::GetAtt': ['Role', 'RoleId'] } },
        'Named\u2028Key': {
          Value: 'v',
          Export: { Name: { 'Fn::GetAtt': ['Missing\u2028Res', 'Name'] } as unknown as string },
        },
        'Skip\u2029Key': { Value: 'v', Condition: 'Off\u2028Cond' },
        'Col\u2028Key': { Value: 'v' },
        'Other\u2029Out': { Value: 'v', Export: { Name: 'Col\u2028Key' } },
      },
    };
    await resolveTemplateOutputs(template, RESOLVER, { 'Off\u2028Cond': false });
    const lines = debug.mock.calls.map((c) => String(c[0]));
    expect(lines.filter((l) => /[\u2028\u2029]/.test(l))).toEqual([]);
    expect(
      lines.some((l) => l.startsWith('Diff could not resolve output Threw Key: ') && l.includes('Missing Res'))
    ).toBe(true);
    expect(lines.some((l) => l.startsWith('Diff left output RoleId Key unresolved'))).toBe(true);
    expect(
      lines.some(
        (l) => l.startsWith('Diff could not resolve Export.Name of Named Key: ') && l.includes('Missing Res')
      )
    ).toBe(true);
    expect(lines).toContain('Skipping output Skip Key — condition Off Cond is false');
    expect(lines).toContain(
      'Diff skipping export alias Col Key of Other Out — collides with an output name'
    );
  });

  it('turns U+2028 / U+2029 into a space on its absent-preview and undecidable-alias lines (go-to-k/cdkd#2888)', async () => {
    const { getLogger } = await import('../../../src/utils/logger.js');
    const debug = vi.mocked(getLogger().debug);
    debug.mockClear();
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: {
        Secret: { Value: '{{resolve:secretsmanager:db:SecretString:pw}}' },
        'Named\u2028Key': { Value: 'v', Export: { Name: 'literal-name' } },
        'Absent\u2029Key': { Value: 'v' },
        'Token\u2028Key': {
          Value: 'v',
          Export: {
            Name: {
              'Fn::Join': ['-', ['x', '{{resolve:secretsmanager:db:SecretString:pw}}']],
            } as unknown as string,
          },
        },
      },
    };
    await resolveTemplateOutputs(template, RESOLVER, undefined, {}, new Set(['Absent\u2029Key']));
    const lines = debug.mock.calls.map((c) => String(c[0]));
    expect(lines.filter((l) => /[\u2028\u2029]/.test(l))).toEqual([]);
    expect(lines.some((l) => l.startsWith('Diff previewing output Absent Key as absent'))).toBe(true);
    expect(lines.some((l) => l.startsWith('Diff cannot decide the export alias of Named Key'))).toBe(
      true
    );
    expect(lines).toContain(
      'Diff skipping export alias of Token Key — the name carries a secret reference'
    );
  });

  it('is false when an Export.Name throws', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: {
        Named: {
          Value: 'v',
          Export: { Name: { 'Fn::GetAtt': ['Missing', 'Name'] } as unknown as string },
        },
      },
    };
    const r = await resolveTemplateOutputs(template, RESOLVER);
    expect(r.resolutionFailed).toBe(true);
    expect(r.failuresMirrorDeploy).toBe(false);
  });

  it('is false when an Export.Name stays intrinsic', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: {
        Named: { Value: 'v', Export: { Name: { Ref: 'Unresolved' } as unknown as string } },
      },
    };
    const r = await resolveTemplateOutputs(template, lenientResolver);
    expect(r.resolutionFailed).toBe(true);
    expect(r.failuresMirrorDeploy).toBe(false);
  });

  it('is false when a literal Export.Name cannot be decided in a secret-bearing stack', async () => {
    const template: CloudFormationTemplate = {
      Resources: {},
      Outputs: {
        Secret: { Value: '{{resolve:secretsmanager:db:SecretString:pw}}' },
        Named: { Value: 'v', Export: { Name: 'literal-name' } },
      },
    };
    const r = await resolveTemplateOutputs(template, RESOLVER);
    expect(r.resolutionFailed).toBe(true);
    expect(r.failedKeys.has('literal-name')).toBe(true);
    expect(r.failuresMirrorDeploy).toBe(false);
  });
});

describe('anti-drift fence vs resolveOutputs (issue #1921)', () => {
  const source = readEngineFamily();
  function readOutputsDiffFamily(): string {
    const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../..');
    const dir = 'src/analyzer/outputs-diff';
    const modules = readdirSync(path.join(root, dir), { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.ts'))
      .map((name) => `${dir}/${name.split('\\').join('/')}`);
    expect(modules.length, `${dir}/ holds no modules`).toBeGreaterThan(0);
    return ['src/analyzer/outputs-diff.ts', ...modules]
      .map((rel) => {
        const text = readFileSync(path.join(root, rel), 'utf8')
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/(^|[^:])\/\/.*$/gm, '$1');
        expect(text.trim(), `${rel} is empty`).not.toBe('');
        return text;
      })
      .join('\n');
  }

  it('deploy still writes the Export.Name alias as a second bag key, and GUARDS it', () => {
    expect(source).toContain('outputs[exportName] = value;');
    expect(source).toContain('isExportAliasCollision(exportName, outputKey, publishedOutputNames)');
    const twin = readOutputsDiffFamily();
    expect(twin).toContain('isExportAliasCollision(exportName, outputKey, publishedOutputNames)');
  });

  it('both writers still guard the SECRET-bearing export name', () => {
    const twin = readOutputsDiffFamily();
    expect(source).toContain('exportNameSecretExposure(');
    // Only fence on these arguments: a callee ignoring `context.recordedSecretValues` is invisible
    // to behavior tests.
    const callArgs = /secretBearingExportNameWarning\(([^)]*)\)/.exec(source)?.[1] ?? '';
    expect(callArgs).not.toBe('');
    for (const arg of ['outputKey', 'exportName', 'exposure', 'context.recordedSecretValues']) {
      expect(callArgs).toContain(arg);
    }
    expect(twin).toContain('declaredExportIsIntrinsic && keepsSecretReferenceToken(exportName)');
    expect(twin).toContain('secretSourceKeys.size > 0 || passResolvesSecret');
  });

  it('deploy still skips a condition-false output', () => {
    const rules = readFileSync(
      path.join(
        path.dirname(fileURLToPath(import.meta.url)),
        '../../../src/deployment/outputs-export-alias/names.ts'
      ),
      'utf8'
    );
    expect(rules).toMatch(
      /output\.Condition !== undefined && conditions\?\.\[output\.Condition\] === false/
    );
    expect(source).toContain('isOutputSuppressedByCondition(output, conditions)');
  });

  it('deploy still DEFINES its failure signal as an undefined bag value', () => {
    expect(source).toMatch(/some\(\(v\) => v === undefined\)/);
  });

  it('deploy routes a failure through the merge and persists the MERGED bag (source spelling)', () => {
    expect(source).toContain('mergeNoChangeOutputs({');
    expect(source).toMatch(/merge\.kind === 'merged'\s*\?\s*merge\.outputs\s*:\s*persistedOutputs/);
    expect(source).toContain('const settled = settleOutputsMerge(');
    expect(source).toContain('compare(settled.outputsToPersist, settled.exportNamesToPersist)');
    expect(source).toMatch(/const compare = \(bag:.*?outputsChanged: !outputMapsEqual\(persistedOutputs, bag\)/s);
    expect(source).not.toMatch(/!resolutionFailed && !outputMapsEqual\(/);
  });
});

/**
 * Secrets here must be `Fn::Join` around a `Ref`; a plain-string secret passes via the shallow
 * scan for the wrong reason.
 */
describe('literal Export.Name decided from the stored bag (issue #1942)', () => {
  function secretStackWithLiteralAlias(): CloudFormationTemplate {
    return {
      Resources: { Bucket: { Type: 'AWS::S3::Bucket', Properties: {} } },
      Outputs: {
        DbSecret: {
          Value: {
            'Fn::Join': [
              '',
              ['{{resolve:secretsmanager:', { Ref: 'Sec' }, ':SecretString:password::}}'],
            ],
          },
        },
        Exporter: {
          Value: { 'Fn::GetAtt': ['Bucket', 'Arn'] },
          Export: { Name: 'MyStack:BucketArn' },
        },
      },
    };
  }

  it('PUBLISHES the alias when state holds that key — the previous deploy already decided', async () => {
    const r = await resolveTemplateOutputs(secretStackWithLiteralAlias(), RESOLVER, undefined, {
      'MyStack:BucketArn': ARN,
      Exporter: ARN,
    });

    expect(r.outputs['MyStack:BucketArn']).toBe(ARN);
    expect([...r.exportNames]).toEqual(['MyStack:BucketArn']);
    expect(r.resolutionFailed).toBe(false);
    expect(r.failedKeys.has('MyStack:BucketArn')).toBe(false);
  });

  it('publishes on a DIFFERENT stored value too, so a real export change is SHOWN (#875)', async () => {
    const stored = { 'MyStack:BucketArn': 'arn:aws:s3:::previously-published', Exporter: ARN };
    const r = await resolveTemplateOutputs(secretStackWithLiteralAlias(), RESOLVER, undefined, stored);

    expect(r.resolutionFailed).toBe(false);
    const changes = computeOutputsDiff(stored, r.outputs, r.exportNames, r.secretSourceKeys, {
      declaredKeys: r.declaredKeys,
      templateHasSecretReference: r.templateHasSecretReference,
    });
    const aliasRow = changes.find((c) => c.name === 'MyStack:BucketArn');
    expect(aliasRow?.changeType).toBe('MODIFY');
    expect(aliasRow?.isExport).toBe(true);
    expect(aliasRow?.newValue).toBe(ARN);
    expect(aliasRow?.oldValueRedacted).toBeUndefined();
  });

  it('SUPPRESSES when the stored bag lacks the key — absence records no verdict', async () => {
    const r = await resolveTemplateOutputs(secretStackWithLiteralAlias(), RESOLVER, undefined, {
      Exporter: ARN,
    });

    expect(Object.hasOwn(r.outputs, 'MyStack:BucketArn')).toBe(false);
    expect([...r.exportNames]).toEqual([]);
    expect(r.resolutionFailed).toBe(true);
    expect(r.failedKeys.has('MyStack:BucketArn')).toBe(true);
  });

  it('SUPPRESSES with no stored bag at all — a never-deployed stack, or a caller with none', async () => {
    const empty = await resolveTemplateOutputs(
      secretStackWithLiteralAlias(),
      RESOLVER,
      undefined,
      {}
    );
    expect(empty.resolutionFailed).toBe(true);
    expect(empty.failedKeys.has('MyStack:BucketArn')).toBe(true);

    const absent = await resolveTemplateOutputs(secretStackWithLiteralAlias(), RESOLVER);
    expect(absent.resolutionFailed).toBe(true);
    expect(absent.failedKeys.has('MyStack:BucketArn')).toBe(true);
  });

  it('does NOT widen to an INTRINSIC name carrying a secret spelling, even when state holds the key', async () => {
    const template: CloudFormationTemplate = {
      Resources: { Bucket: { Type: 'AWS::S3::Bucket', Properties: {} } },
      Outputs: {
        Exporter: {
          Value: { 'Fn::GetAtt': ['Bucket', 'Arn'] },
          Export: { Name: { 'Fn::GetAtt': ['Bucket', 'SecretishName'] } as never },
        },
      },
    };

    const r = await resolveTemplateOutputs(template, RESOLVER, undefined, {
      'pre-{{resolve:secretsmanager:db:SecretString:pw}}': ARN,
    });

    expect([...r.exportNames]).toEqual([]);
    expect(Object.hasOwn(r.outputs, 'pre-{{resolve:secretsmanager:db:SecretString:pw}}')).toBe(
      false
    );
  });

  it('does NOT widen to a COLLIDING alias, even when state holds the key', async () => {
    const template: CloudFormationTemplate = {
      Resources: { Bucket: { Type: 'AWS::S3::Bucket', Properties: {} } },
      Outputs: {
        DbSecret: {
          Value: {
            'Fn::Join': [
              '',
              ['{{resolve:secretsmanager:', { Ref: 'Sec' }, ':SecretString:password::}}'],
            ],
          },
        },
        Other: { Value: { 'Fn::GetAtt': ['Bucket', 'Arn'] } },
        Exporter: {
          Value: { 'Fn::GetAtt': ['Bucket', 'Arn'] },
          Export: { Name: 'Other' },
        },
      },
    };

    const r = await resolveTemplateOutputs(template, RESOLVER, undefined, { Other: ARN });
    expect([...r.exportNames]).toEqual([]);
  });
});

describe('prototype-polluting Export.Name (issue #1943 class)', () => {
  it('stores a literal __proto__ export alias as DATA, not on the prototype', async () => {
    const template: CloudFormationTemplate = {
      Resources: { Bucket: { Type: 'AWS::S3::Bucket', Properties: {} } },
      Outputs: {
        Exporter: { Value: { 'Fn::GetAtt': ['Bucket', 'Arn'] }, Export: { Name: '__proto__' } },
      },
    };

    const r = await resolveTemplateOutputs(template, RESOLVER);

    expect(Object.hasOwn(r.outputs, '__proto__')).toBe(true);
    expect(r.outputs['__proto__']).toBe(ARN);
    expect([...r.exportNames]).toContain('__proto__');
    expect(Object.getPrototypeOf({}) as unknown).toBe(Object.prototype);
    expect(({} as Record<string, unknown>)['Fn::GetAtt']).toBeUndefined();
    const changes = computeOutputsDiff({}, r.outputs, r.exportNames);
    expect(changes.map((c) => c.name)).toContain('__proto__');
  });
});

describe('unaccountable stored key withholding (issue #1948)', () => {
  const PLAINTEXT = 'hunter2';
  const SECRET_EXPR = '{{resolve:secretsmanager:prod/db:SecretString:password}}';

  it('WITHHOLDS the REMOVE value of a secret output deleted from the template', () => {
    const changes = computeOutputsDiff(
      { DbPassword: PLAINTEXT, ApiUrl: 'https://old.example.com' },
      { ApiUrl: 'https://new.example.com' },
      new Set(),
      new Set(),
      { declaredKeys: new Set(['ApiUrl']), templateHasSecretReference: true }
    );

    const removed = changes.find((c) => c.name === 'DbPassword');
    expect(removed?.changeType).toBe('REMOVE');
    expect(removed?.oldValueRedacted).toBe(true);
    expect(removed?.oldValue).toBeUndefined();
  });

  it('withholds PER KEY, not record-wide — the accountable rows keep their values', () => {
    const changes = computeOutputsDiff(
      { DbPassword: PLAINTEXT, ApiUrl: 'https://old.example.com' },
      { ApiUrl: 'https://new.example.com' },
      new Set(),
      new Set(),
      { declaredKeys: new Set(['ApiUrl']), templateHasSecretReference: true }
    );

    const modified = changes.find((c) => c.name === 'ApiUrl');
    expect(modified?.changeType).toBe('MODIFY');
    expect(modified?.oldValue).toBe('https://old.example.com');
    expect(modified?.oldValueRedacted).toBeUndefined();
  });

  it('does NOTHING when the template proves no secret reference anywhere', () => {
    const changes = computeOutputsDiff(
      { Removed: 'arn:aws:s3:::gone', ApiUrl: 'https://old.example.com' },
      { ApiUrl: 'https://old.example.com' },
      new Set(),
      new Set(),
      { declaredKeys: new Set(['ApiUrl']), templateHasSecretReference: false }
    );

    const removed = changes.find((c) => c.name === 'Removed');
    expect(removed?.oldValue).toBe('arn:aws:s3:::gone');
    expect(removed?.oldValueRedacted).toBeUndefined();
  });

  it('is EXONERATED when a stored value is a plain ssm expression (the last write redacted)', () => {
    const SSM_EXPR = '{{resolve:ssm:/prod/db/password}}';
    const changes = computeOutputsDiff(
      { Removed: 'arn:aws:s3:::gone', DbPassword: SSM_EXPR },
      { DbPassword: SSM_EXPR },
      new Set(),
      new Set(),
      { declaredKeys: new Set(['DbPassword']), templateHasSecretReference: true }
    );

    const removed = changes.find((c) => c.name === 'Removed');
    expect(removed?.oldValue).toBe('arn:aws:s3:::gone');
    expect(removed?.oldValueRedacted).toBeUndefined();
  });

  it('is NOT exonerated by a secretsmanager expression alone (issue #4108)', () => {
    const changes = computeOutputsDiff(
      { Removed: 'HUNTERSECURE', DbPassword: SECRET_EXPR },
      { DbPassword: SECRET_EXPR },
      new Set(),
      new Set(),
      { declaredKeys: new Set(['DbPassword']), templateHasSecretReference: true }
    );

    expect(JSON.stringify(changes)).not.toContain('HUNTERSECURE');
    expect(changes.find((c) => c.name === 'Removed')?.oldValueRedacted).toBe(true);
  });

  it('leaves a DECLARED-but-condition-skipped key alone — the template accounts for it', () => {
    const changes = computeOutputsDiff(
      { MaybeOut: 'arn:aws:s3:::conditional' },
      {},
      new Set(),
      new Set(),
      { declaredKeys: new Set(['MaybeOut']), templateHasSecretReference: true }
    );

    expect(changes[0]?.changeType).toBe('REMOVE');
    expect(changes[0]?.oldValue).toBe('arn:aws:s3:::conditional');
    expect(changes[0]?.oldValueRedacted).toBeUndefined();
  });

  it('withholds nothing when the caller passes no scan at all (default arg)', () => {
    const changes = computeOutputsDiff({ Removed: PLAINTEXT }, {}, new Set());
    expect(changes[0]?.oldValue).toBe(PLAINTEXT);
    expect(changes[0]?.oldValueRedacted).toBeUndefined();
  });

  it('an ADD is never withheld — it has no stored side to withhold', () => {
    const changes = computeOutputsDiff({}, { Fresh: 'v' }, new Set(), new Set(), {
      declaredKeys: new Set(),
      templateHasSecretReference: true,
    });
    expect(changes[0]?.changeType).toBe('ADD');
    expect(changes[0]?.newValue).toBe('v');
    expect(changes[0]?.oldValueRedacted).toBeUndefined();
  });
});

describe('declaredKeys + templateHasSecretReference (issue #1948 inputs)', () => {
  it('declares every output name AND every literal Export.Name, condition-skipped included', async () => {
    const template: CloudFormationTemplate = {
      Resources: { Bucket: { Type: 'AWS::S3::Bucket', Properties: {} } },
      Conditions: {},
      Outputs: {
        Skipped: { Value: 'x', Condition: 'Never', Export: { Name: 'Skipped:Alias' } },
        Exporter: {
          Value: { 'Fn::GetAtt': ['Bucket', 'Arn'] },
          Export: { Name: 'MyStack:BucketArn' },
        },
      },
    };

    const r = await resolveTemplateOutputs(template, RESOLVER, { Never: false });

    expect([...r.declaredKeys].sort()).toEqual(
      ['Exporter', 'MyStack:BucketArn', 'Skipped', 'Skipped:Alias'].sort()
    );
  });

  it('sees a secret reference in RESOURCES, not just in Outputs', async () => {
    const template: CloudFormationTemplate = {
      Resources: {
        Fn: {
          Type: 'AWS::Lambda::Function',
          Properties: {
            Environment: {
              Variables: { PW: '{{resolve:secretsmanager:prod/db:SecretString:password}}' },
            },
          },
        },
      },
      Outputs: { ApiUrl: { Value: 'https://example.com' } },
    };

    const r = await resolveTemplateOutputs(template, RESOLVER);
    expect(r.templateHasSecretReference).toBe(true);
    expect(r.secretSourceKeys.size).toBe(0);
  });

  it('answers false for a stack with no secret reference anywhere', async () => {
    const r = await resolveTemplateOutputs(templateWithExport(), RESOLVER);
    expect(r.templateHasSecretReference).toBe(false);
  });
});
