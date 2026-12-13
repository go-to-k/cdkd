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
 * The most lines the baseline may hold. `gen:registry-spec-gap` lowers the
 * file's own ceiling as lines clear, and `problems` holds the line count EQUAL
 * to that ceiling, so this cap only bounds the file's ceiling: raising it is
 * a reviewed edit here. Lower it when the baseline shrinks.
 */
const BASELINE_CAP = 8;

describe('the committed registry captures against the pinned spec', () => {
  const gaps = computeGaps(loadSpecView(), loadCaptures());
  const baselineText = readFileSync(BASELINE_FILE, 'utf8');
  const baseline = parseBaseline(baselineText);

  it('miss no spec entry outside a reason or the baseline', () => {
    expect(problems(gaps, baseline)).toEqual([]);
  });

  it('keep the baseline at or below its reviewed cap', () => {
    expect(baseline.ceiling).toBeLessThanOrEqual(BASELINE_CAP);
    expect(baseline.lines).toHaveLength(baseline.ceiling);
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
      for (const [type, region] of Object.entries(data.homeRegions ?? {})) {
        expect(anchor.homeRegions?.[type], `${capture.path}: ${type}`).toBe(region);
      }
    }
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
      'AWS::A::Kept': [['Name'], ['Rules'], ['Either'], ['Arn']],
      'AWS::A::RegistryOnly': [['Name']],
    },
    closedObjects: { 'AWS::A::Kept': { Rules: ['Kind'], Either: [], Unwalkable: ['X'] } },
  };
  const gaps = computeGaps(spec, captures);

  it('names a missing type, property and member (through an array and a union), and the reverse', () => {
    expect(gaps.forward).toEqual([
      'member AWS::A::Kept Either.Arm',
      'member AWS::A::Kept Rules.New',
      'property AWS::A::Kept Extra',
      'type AWS::A::Gone',
      'type AWS::Serverless::Function',
    ]);
    expect(gaps.reverse).toEqual(['AWS::A::RegistryOnly']);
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
