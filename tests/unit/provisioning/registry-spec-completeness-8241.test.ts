/**
 * go-to-k/cdkd#8241: the registry captures every registry-derived population
 * reads (`tests/fixtures/cfn-registry-*.json`) hold every type, top-level
 * property and closed nested member of `@aws-cdk/aws-service-spec`, or each
 * missing entry has a reason (`SPEC_ONLY`, a SAM transform) or a line of the
 * shrink-only `scripts/registry-spec-gap-baseline.txt`
 * (`scripts/registry-spec-gap.ts`). #8250's review found three spec entries
 * the captures lacked, so every population built on them lacked them too.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import {
  BASELINE_FILE,
  computeGaps,
  loadCaptures,
  loadSpecView,
  parseBaseline,
  problems,
  pruneBaseline,
  serializeBaseline,
  SPEC_ONLY,
  type Captures,
  type SpecView,
} from '../../../scripts/registry-spec-gap.ts';
import { REFRESH_CAPTURES } from '../../../scripts/refresh-registry-captures.ts';
import { FALLBACK_REGIONS } from '../../../scripts/refresh-registry-create-only-paths.ts';
import { FALLBACK_REGIONS as SECRET_REGIONS } from '../../../scripts/refresh-registry-secret-paths.ts';
import { FALLBACK_REGIONS as UNORDERED_REGIONS } from '../../../scripts/refresh-registry-unordered-paths.ts';
import { FALLBACK_REGIONS as SCALAR_REGIONS } from '../../../scripts/refresh-registry-scalar-types.ts';

/**
 * Fewer closed-object paths compared than this means the spec walk broke on
 * part of the population (a spec bump reshaping its type references) while
 * every path it still follows stays green.
 */
const MIN_WALKED_PATHS = 31000;

/** The sparse captures that record each listed type's home region. */
const RECORDS_HOME_REGIONS = new Set([
  'tests/fixtures/cfn-registry-secret-paths.json',
  'tests/fixtures/cfn-registry-unordered-paths.json',
]);

describe('the committed registry captures against the pinned spec', () => {
  const gaps = computeGaps(loadSpecView(), loadCaptures());
  const baselineText = readFileSync(BASELINE_FILE, 'utf8');
  const baseline = parseBaseline(baselineText);

  it('miss no spec entry outside a reason or the baseline', () => {
    expect(problems(gaps, baseline)).toEqual([]);
  });

  it('hold the baseline to exactly its ceiling', () => {
    expect(baseline.lines).toHaveLength(baseline.ceiling);
  });

  it('compare the closed-object paths, not a shrinking part of them', () => {
    expect(gaps.walked).toBeGreaterThanOrEqual(MIN_WALKED_PATHS);
    expect(gaps.unwalked).toBeLessThan(gaps.walked / 20);
  });

  it('keep the baseline in its generated form, so a prune of a clean tree writes nothing', () => {
    expect(serializeBaseline(baseline.lines)).toBe(baselineText);
  });

  it('report the registry types the spec lacks (a spec bump closes them)', () => {
    // Not held: the registry leads the pinned spec. Logged so the count is visible.
    console.info(`registry types the pinned spec lacks: ${gaps.reverse.join(', ') || 'none'}`);
    expect(gaps.reverse.every((type) => type.includes('::'))).toBe(true);
  });
});

describe('the registry captures agree with one another', () => {
  const read = (path: string): { homeRegions?: Record<string, string>; types: Record<string, unknown> } =>
    JSON.parse(readFileSync(join(process.cwd(), path), 'utf8'));
  const registry = REFRESH_CAPTURES.filter((c) => c.path.startsWith('tests/fixtures/cfn-registry-'));
  const anchor = read('tests/fixtures/cfn-registry-top-level-properties.json');
  const anchorTypes = Object.keys(anchor.types).sort();

  it('every capture the create-only run writes holds the same types and home regions', () => {
    const whole = registry.filter((c) => c.script === 'scripts/refresh-registry-create-only-paths.ts');
    expect(whole.length).toBeGreaterThanOrEqual(9);
    for (const capture of whole) {
      const data = read(capture.path);
      expect(Object.keys(data.types).sort(), capture.path).toEqual(anchorTypes);
      expect(data.homeRegions, capture.path).toEqual(anchor.homeRegions);
    }
  });

  it('every other capture lists only those types, each from the same home region', () => {
    const others = registry.filter((c) => c.script !== 'scripts/refresh-registry-create-only-paths.ts');
    expect(others.length).toBeGreaterThanOrEqual(5);
    const known = new Set(anchorTypes);
    for (const capture of others) {
      const data = read(capture.path);
      for (const type of Object.keys(data.types)) expect(known.has(type), `${capture.path}: ${type}`).toBe(true);
      // These two record home regions, each listed type's being the anchor's.
      // scalar-types and positional-set-paths record none and read the same
      // list (the identity check below); optional-names reads us-east-1 only.
      if (!RECORDS_HOME_REGIONS.has(capture.path)) {
        expect(data.homeRegions, capture.path).toBeUndefined();
        continue;
      }
      expect(data.homeRegions, `${capture.path} lost its homeRegions`).toBeDefined();
      if (data.homeRegions === undefined) continue;
      for (const type of new Set([...Object.keys(data.types), ...Object.keys(data.homeRegions)])) {
        expect(data.homeRegions[type], `${capture.path}: ${type}`).toBe(anchor.homeRegions?.[type]);
      }
    }
  });

  it('the schema refresh prunes the baseline after regenerating, before the suite holds it', () => {
    const workflow = readFileSync(join(process.cwd(), '.github/workflows/cfn-schema-refresh.yml'), 'utf8');
    const matrices = workflow.indexOf('vp run gen:all-matrices\n');
    const prune = workflow.indexOf('vp run gen:registry-spec-gap\n');
    const suite = workflow.indexOf('registry-spec-completeness-8241\n');
    expect(matrices).toBeGreaterThan(-1);
    expect(prune).toBeGreaterThan(matrices);
    expect(suite).toBeGreaterThan(prune);
    expect(workflow).toMatch(/git add[^\n]*\n(?:\s+\S+ \\\n)*\s+scripts\/registry-spec-gap-baseline\.txt \\/);
  });

  it('every refresh script reads the one fallback region list', () => {
    expect(SECRET_REGIONS).toBe(FALLBACK_REGIONS);
    expect(UNORDERED_REGIONS).toBe(FALLBACK_REGIONS);
    expect(SCALAR_REGIONS).toBe(FALLBACK_REGIONS);
  });
});

describe('computeGaps / problems', () => {
  const ref = (id: string) => ({ type: 'ref', reference: { $ref: id } });
  const spec: SpecView = {
    resources: [
      {
        cloudFormationType: 'AWS::A::Kept',
        properties: {
          Name: { type: { type: 'string' } },
          Extra: { type: { type: 'string' } },
          Rules: { type: { type: 'array', element: ref('rule') } },
          Either: { type: { type: 'union', types: [{ type: 'string' }, ref('either')] } },
          Tags: { type: { type: 'array', element: { type: 'tag' } } },
          Policy: { type: { type: 'map', element: ref('rule') } },
        },
      },
      { cloudFormationType: 'AWS::A::Gone', properties: {} },
      { cloudFormationType: 'AWS::Serverless::Function', properties: {} },
    ],
    typeDefinition: (id) => {
      const definitions: Record<string, ReturnType<SpecView['typeDefinition']>> = {
        rule: { properties: { Kind: { type: { type: 'string' } }, New: { type: { type: 'string' } } } },
        either: { properties: { Arm: { type: { type: 'string' } } } },
      };
      return definitions[id];
    },
  };
  const captures: Captures = {
    topLevelProperties: {
      'AWS::A::Kept': [['Name'], ['Rules'], ['Either'], ['Tags'], ['Policy'], ['Arn']],
      'AWS::A::RegistryOnly': [['Name']],
    },
    closedObjects: {
      'AWS::A::Kept': {
        Rules: ['Kind'],
        Either: [],
        Tags: ['Key'],
        Policy: ['AZ'],
        'Policy.AZ': ['Kind', 'New'],
        Unwalkable: ['X'],
      },
    },
  };
  const gaps = computeGaps(spec, captures);

  it('names a missing type, property and member (through an array, a union, a tag and a map), and the reverse', () => {
    expect(gaps.forward).toEqual([
      'member AWS::A::Kept Either.Arm',
      'member AWS::A::Kept Rules.New',
      'member AWS::A::Kept Tags.Value',
      'property AWS::A::Kept Extra',
      'type AWS::A::Gone',
      'type AWS::Serverless::Function',
    ]);
    expect(gaps.reverse).toEqual(['AWS::A::RegistryOnly']);
    // `Policy` lists map keys (no spec member to compare); `Policy.AZ` walks the map element.
    expect(gaps.walked).toBe(5);
    expect(gaps.unwalked).toBe(1);
  });

  it('prunes cleared lines and never raises the ceiling over a hand-added line', () => {
    const pruned = pruneBaseline(
      { ceiling: 1, lines: ['type AWS::A::Gone', 'type AWS::A::Cleared', 'property AWS::A::Kept Extra'] },
      gaps
    );
    expect(pruned).toEqual({ ceiling: 1, lines: ['type AWS::A::Gone', 'property AWS::A::Kept Extra'] });
    expect(problems(gaps, pruned).some((p) => p.includes('Ceiling: 1'))).toBe(true);
  });

  it('fails an unclassified gap, passes a SAM type, and fails a stale line or ceiling', () => {
    const listed = { ceiling: 2, lines: ['type AWS::A::Gone', 'type AWS::A::Cleared'] };
    const found = problems(gaps, listed).filter((p) => !Object.keys(SPEC_ONLY).some((e) => p.startsWith(e)));
    expect(found.some((p) => p.startsWith('member AWS::A::Kept Rules.New:'))).toBe(true);
    expect(found.some((p) => p.startsWith('property AWS::A::Kept Extra:'))).toBe(true);
    expect(found.some((p) => p.startsWith('type AWS::A::Cleared: stale line'))).toBe(true);
    expect(found.some((p) => p.includes('AWS::Serverless::Function'))).toBe(false);
    expect(found.some((p) => p.startsWith('type AWS::A::Gone'))).toBe(false);
    expect(problems(gaps, { ceiling: 3, lines: listed.lines }).some((p) => p.includes('Ceiling: 3'))).toBe(true);
  });

  it('fails a SPEC_ONLY entry that is no longer a gap', () => {
    const [entry] = Object.keys(SPEC_ONLY);
    expect(problems(gaps, { ceiling: 0, lines: [] })).toContain(
      `${entry}: SPEC_ONLY entry no longer a gap — remove it`
    );
  });
});
