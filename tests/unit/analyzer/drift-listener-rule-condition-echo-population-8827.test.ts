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
import { CONDITION_ECHO_MEMBERS } from '../../../src/analyzer/drift-listener-rule-condition-echo.js';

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

function drift(declared: Record<string, unknown>, read: Record<string, unknown>): string[] {
  const template = { Priority: 1, Conditions: [{ Field: 'f', ...declared }] };
  const live = { Priority: 1, Conditions: [{ Field: 'f', ...read }] };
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

  it('the module covers exactly the members of that population', () => {
    expect([...new Set(population.map((p) => p.member))].sort()).toEqual(
      [...CONDITION_ECHO_MEMBERS].sort()
    );
  });

  for (const pos of population) {
    const where = `${pos.config}.${pos.member}`;
    const a = [value(pos.element, 'a'), value(pos.element, 'b')];
    const config = { [pos.config]: { [pos.member]: a } };
    const z = [value(pos.element, 'z')];

    it(`${where}: an empty echo compares clean against the declared config`, () => {
      expect(drift(config, { ...config, [pos.member]: [] })).toEqual([]);
    });

    it(`${where}: a value changed in the config is drift, echoed or not`, () => {
      expect(drift(config, { [pos.config]: { [pos.member]: z }, [pos.member]: [] })).toEqual([
        'Conditions',
      ]);
    });

    if (!pos.sameShape) continue;
    const both = { [pos.config]: { [pos.member]: a }, [pos.member]: [...a].reverse() };

    it(`${where}: either declared spelling compares clean against a read of both`, () => {
      expect(drift(config, both)).toEqual([]);
      expect(drift({ [pos.member]: a }, both)).toEqual([]);
    });

    it(`${where}: a value changed in the declared spelling is drift`, () => {
      const moved = { [pos.config]: { [pos.member]: z }, [pos.member]: z };
      expect(drift(config, moved)).toEqual(['Conditions']);
      expect(drift({ [pos.member]: a }, moved)).toEqual(['Conditions']);
    });

    it(`${where}: a top-level value that is no echo of the config is drift`, () => {
      expect(drift(config, { ...config, [pos.member]: z })).toEqual(['Conditions']);
    });
  }
});
