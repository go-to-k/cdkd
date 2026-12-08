import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { CreateTrailCommand, PutEventSelectorsCommand } from '@aws-sdk/client-cloudtrail';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-cloudtrail', async () => {
  const actual = await vi.importActual('@aws-sdk/client-cloudtrail');
  return {
    ...actual,
    CloudTrailClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { CloudTrailProvider } from '../../../src/provisioning/providers/cloudtrail-provider.js';
import {
  ADVANCED_SELECTOR_WIRE_EMPTY_LISTS,
  BASIC_SELECTOR_WIRE_EMPTY_LISTS,
} from '../../../src/provisioning/providers/cloudtrail/shared.js';

/**
 * Issue #7867: `PutEventSelectors` refuses some OPTIONAL template members when
 * they are omitted (`DataResources.*.Values`: "Value null for
 * DataResources.Values is invalid."), where CloudFormation sends `[]`.
 *
 * The population is every optional member the schema fixture declares below
 * `EventSelectors` and `AdvancedEventSelectors`, the two lists one
 * `PutEventSelectors` call carries. Each is classified here by a raw-API
 * measurement (us-west-2, issue #7867): `omit` = AWS accepts the member
 * omitted, `empty-list` = AWS refuses the omission and accepts `[]`. A member
 * the schema gains fails the population test until it is measured and added.
 */
const MEASURED: Record<string, 'omit' | 'empty-list'> = {
  'EventSelectors.DataResources': 'omit',
  'EventSelectors.DataResources.Values': 'empty-list',
  'EventSelectors.ExcludeManagementEventSources': 'omit',
  'EventSelectors.IncludeManagementEvents': 'omit',
  'EventSelectors.ReadWriteType': 'omit',
  'AdvancedEventSelectors.Name': 'omit',
  // An EMPTY operator list is refused (length minimum 1), so these must stay omitted.
  'AdvancedEventSelectors.FieldSelectors.Equals': 'omit',
  'AdvancedEventSelectors.FieldSelectors.StartsWith': 'omit',
  'AdvancedEventSelectors.FieldSelectors.EndsWith': 'omit',
  'AdvancedEventSelectors.FieldSelectors.NotEquals': 'omit',
  'AdvancedEventSelectors.FieldSelectors.NotStartsWith': 'omit',
  'AdvancedEventSelectors.FieldSelectors.NotEndsWith': 'omit',
};

const TOPS = ['EventSelectors', 'AdvancedEventSelectors'] as const;

interface SchemaFixture {
  nestedPropertyPaths: Record<string, string[]>;
  nestedRequired: Record<string, string[]>;
  definitionShapes: Record<string, Record<string, string>>;
}
const SCHEMA = JSON.parse(
  readFileSync(
    new URL('../../fixtures/cfn-schemas/AWS-CloudTrail-Trail.json', import.meta.url),
    'utf8'
  )
) as SchemaFixture;

/** Every optional member path below the two selector lists, `<Top>.<path>`. */
function optionalSchemaPaths(): string[] {
  const out: string[] = [];
  for (const top of TOPS) {
    for (const path of SCHEMA.nestedPropertyPaths[top] ?? []) {
      const segments = path.split('.');
      const member = segments.pop()!;
      const parentKey = [top, ...segments].join('.');
      if ((SCHEMA.nestedRequired[parentKey] ?? []).includes(member)) continue;
      out.push(`${top}.${path}`);
    }
  }
  return out.sort();
}

/** Whether `name` is an array-shaped member in some schema definition. */
function isArrayMember(name: string): boolean {
  return Object.values(SCHEMA.definitionShapes).some((shape) => shape[name] === 'array');
}

/** `<Top>.<a>.<b>` → the wire path below one top-level element, `a.*.b`. */
function wirePath(schemaPath: string): string {
  const segments = schemaPath.split('.').slice(1);
  const last = segments.pop()!;
  return [...segments.flatMap((s) => [s, '*']), last].join('.');
}

const BASIC_FULL = [
  {
    ReadWriteType: 'WriteOnly',
    IncludeManagementEvents: true,
    ExcludeManagementEventSources: ['kms.amazonaws.com'],
    DataResources: [
      { Type: 'AWS::S3::Object', Values: ['arn:aws:s3:::b/'] },
      { Type: 'AWS::Lambda::Function', Values: ['arn:aws:lambda'] },
    ],
  },
];
const ADVANCED_FULL = [
  {
    Name: 'all-operators',
    FieldSelectors: [
      { Field: 'eventCategory', Equals: ['Data'] },
      {
        Field: 'resources.ARN',
        Equals: ['arn:aws:s3:::b/x'],
        StartsWith: ['arn:aws:s3:::b/'],
        EndsWith: ['.log'],
        NotEquals: ['arn:aws:s3:::b/y'],
        NotStartsWith: ['arn:aws:s3:::b/z'],
        NotEndsWith: ['.tmp'],
      },
    ],
  },
];

/** A deep copy of `node` with the member at `segments` deleted (`*` = each element). */
function without(node: unknown, segments: readonly string[]): unknown {
  if (Array.isArray(node)) return node.map((e) => without(e, segments));
  if (typeof node !== 'object' || node === null) return node;
  const [head, ...rest] = segments;
  const copy: Record<string, unknown> = { ...(node as Record<string, unknown>) };
  if (rest.length === 0) delete copy[head!];
  else copy[head!] = without(copy[head!], rest[0] === '*' ? rest.slice(1) : rest);
  return copy;
}

/** A deep copy of `node` with the member at `segments` set to `[]`. */
function emptied(node: unknown, segments: readonly string[]): unknown {
  if (Array.isArray(node)) return node.map((e) => emptied(e, segments));
  if (typeof node !== 'object' || node === null) return node;
  const [head, ...rest] = segments;
  const copy: Record<string, unknown> = { ...(node as Record<string, unknown>) };
  if (rest.length === 0) copy[head!] = [];
  else copy[head!] = emptied(copy[head!], rest[0] === '*' ? rest.slice(1) : rest);
  return copy;
}

const TRAIL_ARN = 'arn:aws:cloudtrail:us-east-1:0:trail/t';
const TYPE = 'AWS::CloudTrail::Trail';
const BASE = { S3BucketName: 'bucket', IsLogging: false };

function putInputs(): Record<string, unknown>[] {
  return mockSend.mock.calls
    .filter((c) => c[0] instanceof PutEventSelectorsCommand)
    .map((c) => (c[0] as { input: Record<string, unknown> }).input);
}

const CASES = optionalSchemaPaths().map((schemaPath) => {
  const top = schemaPath.split('.')[0] as (typeof TOPS)[number];
  const segments = wirePath(schemaPath).split('.');
  const full = top === 'EventSelectors' ? BASIC_FULL : ADVANCED_FULL;
  const removed = without(full, segments);
  const expected = MEASURED[schemaPath] === 'empty-list' ? emptied(removed, segments) : removed;
  return { schemaPath, top, removed, expected };
});

describe('CloudTrail selector members omitted from the template (#7867)', () => {
  let provider: CloudTrailProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockImplementation((command: unknown) =>
      Promise.resolve(command instanceof CreateTrailCommand ? { TrailARN: TRAIL_ARN } : {})
    );
    provider = new CloudTrailProvider();
  });

  it('classifies every optional selector member the schema declares', () => {
    const paths = optionalSchemaPaths();
    // Floor: the population is read from the fixture, so an empty read must fail.
    expect(paths.length).toBeGreaterThanOrEqual(12);
    expect(paths).toEqual(Object.keys(MEASURED).sort());
    // Every intermediate segment is a list, so the wire path's `*` is right.
    for (const p of paths) {
      for (const s of p.split('.').slice(1, -1)) expect(isArrayMember(s), `${p}: ${s}`).toBe(true);
    }
  });

  it('fills exactly the members measured as refused when omitted', () => {
    const expected = (top: string): string[] =>
      Object.entries(MEASURED)
        .filter(([p, v]) => v === 'empty-list' && p.startsWith(`${top}.`))
        .map(([p]) => wirePath(p))
        .sort();
    expect([...BASIC_SELECTOR_WIRE_EMPTY_LISTS].sort()).toEqual(expected('EventSelectors'));
    expect([...ADVANCED_SELECTOR_WIRE_EMPTY_LISTS].sort()).toEqual(
      expected('AdvancedEventSelectors')
    );
  });

  it.each(CASES)('create: $schemaPath omitted', async ({ top, removed, expected }) => {
    await provider.create('T', TYPE, { ...BASE, [top]: removed });
    expect(putInputs()).toEqual([{ TrailName: TRAIL_ARN, [top]: expected }]);
  });

  it.each(CASES)('update: $schemaPath removed', async ({ top, removed, expected }) => {
    const full = top === 'EventSelectors' ? BASIC_FULL : ADVANCED_FULL;
    await provider.update(
      'T',
      TRAIL_ARN,
      TYPE,
      { ...BASE, [top]: removed },
      { ...BASE, [top]: full }
    );
    expect(putInputs()).toEqual([{ TrailName: TRAIL_ARN, [top]: expected }]);
  });

  it('does not alter the desired bag it was handed', async () => {
    const desired = { ...BASE, EventSelectors: [{ DataResources: [{ Type: 'AWS::S3::Object' }] }] };
    const before = structuredClone(desired);
    await provider.create('T', TYPE, desired);
    expect(desired).toEqual(before);
  });

  it('fills the basic list sent beside an advanced one', async () => {
    const basic = [{ DataResources: [{ Type: 'AWS::S3::Object' }] }];
    await provider.create('T', TYPE, {
      ...BASE,
      EventSelectors: basic,
      AdvancedEventSelectors: ADVANCED_FULL,
    });
    expect(putInputs()).toEqual([
      {
        TrailName: TRAIL_ARN,
        AdvancedEventSelectors: ADVANCED_FULL,
        EventSelectors: [{ DataResources: [{ Type: 'AWS::S3::Object', Values: [] }] }],
      },
    ]);
  });

  it('leaves an explicit Values list as given', async () => {
    await provider.create('T', TYPE, { ...BASE, EventSelectors: BASIC_FULL });
    expect(putInputs()).toEqual([{ TrailName: TRAIL_ARN, EventSelectors: BASIC_FULL }]);
  });

});
