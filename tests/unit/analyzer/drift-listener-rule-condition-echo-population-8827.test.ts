/**
 * go-to-k/cdkd#8827, the class: at EVERY listener-rule condition member the
 * registry capture spells both at the condition's top level and inside a
 * `*Config` member (derived here from the capture, not from the module's
 * list), a read holding both spellings compares clean against a template
 * declaring either one, while a value changed in the declared spelling is
 * still drift. The module's member list must cover that whole population.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import {
  CONDITION_ECHO_MEMBERS,
  LEGACY_VALUES_CONFIG,
} from '../../../src/analyzer/drift-listener-rule-condition-echo.js';

const TYPE = 'AWS::ElasticLoadBalancingV2::ListenerRule';

const capture = JSON.parse(
  readFileSync(resolve(__dirname, '../../fixtures/cfn-registry-scalar-types.json'), 'utf8')
) as { types: Record<string, Record<string, unknown>> };

interface Position {
  readonly config: string;
  readonly member: string;
  /** The shape of one value of the member (`s` a string, else an object of strings). */
  readonly element: unknown;
  /**
   * Whether the top-level member has the config member's element shape. When
   * not (`QueryStringConfig.Values` holds key/value objects, the top-level
   * `Values` strings), AWS can echo it only as an empty list.
   */
  readonly sameShape: boolean;
}

const condition = (
  capture.types[TYPE]?.['Conditions'] as Record<string, Record<string, unknown>> | undefined
)?.['[]'];

/** Every `<config>.<member>` the condition also holds at its top level. */
const population: Position[] = Object.entries(condition ?? {}).flatMap(([config, shape]) => {
  if (!config.endsWith('Config') || typeof shape !== 'object' || shape === null) return [];
  return Object.keys(shape as Record<string, unknown>)
    .filter((member) => Object.hasOwn(condition!, member))
    .map((member) => {
      const element = ((shape as Record<string, Record<string, unknown>>)[member] ?? {})['[]'];
      const top = ((condition![member] ?? {}) as Record<string, unknown>)['[]'];
      return {
        config,
        member,
        element,
        sameShape: JSON.stringify(top) === JSON.stringify(element),
      };
    });
});

/** A value of the member's element shape, distinct per `tag`. */
function value(element: unknown, tag: string): unknown {
  if (element === 's') return `/${tag}`;
  if (typeof element === 'object' && element !== null) {
    return Object.fromEntries(Object.keys(element).map((k) => [k, `${k}-${tag}`]));
  }
  return tag;
}

/** The condition `Field` whose legacy `Values` means `config`, else a field that has none. */
const fieldOf = (config: string): string =>
  Object.entries(LEGACY_VALUES_CONFIG).find(([, c]) => c === config)?.[0] ?? 'other';

function drift(
  field: string,
  declared: Record<string, unknown>,
  read: Record<string, unknown>
): string[] {
  const template = { Priority: 1, Conditions: [{ Field: field, ...declared }] };
  const live = { Priority: 1, Conditions: [{ Field: field, ...read }] };
  return calculateResourceDrift(template, live, {
    resourceType: TYPE,
    declaredProperties: template,
  }).map((c) => c.path);
}

describe('every listener-rule condition member spelled twice (#8827)', () => {
  it('the capture holds the population the issue named (PathPatternConfig.Values and more)', () => {
    expect(population.length).toBeGreaterThanOrEqual(8);
    expect(population).toContainEqual({
      config: 'PathPatternConfig',
      member: 'Values',
      element: 's',
      sameShape: true,
    });
    // Both arms of the shape split are exercised.
    expect(population.some((p) => !p.sameShape)).toBe(true);
  });

  it('every legacy Values mapping names a config of that population', () => {
    for (const config of Object.values(LEGACY_VALUES_CONFIG)) {
      expect(population).toContainEqual(
        expect.objectContaining({ config, member: 'Values', element: 's', sameShape: true })
      );
      expect(population).toContainEqual(
        expect.objectContaining({ config, member: 'RegexValues', element: 's', sameShape: true })
      );
    }
  });

  it('the module covers exactly the members of that population', () => {
    expect([...new Set(population.map((p) => p.member))].sort()).toEqual(
      [...CONDITION_ECHO_MEMBERS].sort()
    );
  });

  for (const pos of population) {
    const where = `${pos.config}.${pos.member}`;
    const field = fieldOf(pos.config);
    // A top-level spelling moves into a mapped field's config (both members).
    const legacyMapped = field !== 'other' && pos.sameShape;
    const a = [value(pos.element, 'a'), value(pos.element, 'b')];
    const config = { [pos.config]: { [pos.member]: a } };
    const z = [value(pos.element, 'z')];

    it(`${where}: an empty echo compares clean against the declared config`, () => {
      expect(drift(field, config, { ...config, [pos.member]: [] })).toEqual([]);
    });

    it(`${where}: a value changed in the config is drift, echoed or not`, () => {
      expect(drift(field, config, { [pos.config]: { [pos.member]: z }, [pos.member]: [] })).toEqual([
        'Conditions',
      ]);
    });

    if (!pos.sameShape) continue;
    const both = { [pos.config]: { [pos.member]: a }, [pos.member]: [...a].reverse() };

    it(`${where}: the config spelling (and a mapped legacy one) compares clean against a read of both`, () => {
      expect(drift(field, config, both)).toEqual([]);
      if (legacyMapped) {
        expect(drift(field, { [pos.member]: a }, both)).toEqual([]);
        expect(drift(field, { [pos.member]: a }, config)).toEqual([]);
        expect(drift(field, { [pos.member]: a }, { ...config, [pos.member]: [] })).toEqual([]);
      }
    });

    it(`${where}: a value changed in the declared spelling is drift`, () => {
      const moved = { [pos.config]: { [pos.member]: z }, [pos.member]: z };
      expect(drift(field, config, moved)).toEqual(['Conditions']);
      if (legacyMapped) expect(drift(field, { [pos.member]: a }, moved)).toEqual(['Conditions']);
    });

    it(`${where}: a top-level value that is no echo of the config is drift`, () => {
      expect(drift(field, config, { ...config, [pos.member]: z })).toEqual(['Conditions']);
    });
  }
});
