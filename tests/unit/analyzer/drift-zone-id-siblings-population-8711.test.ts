/**
 * go-to-k/cdkd#8711, the class: at EVERY nested registry position naming an
 * Availability Zone both by name and by zone id, derived here from the
 * registry capture (not from the generated table), a read holding both
 * spellings compares clean against a template declaring either one, while a
 * zone changed in the declared spelling is still drift. The generated table
 * must cover that whole population.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { ZONE_ID_SIBLING_PATHS } from '../../../src/provisioning/zone-id-sibling-paths.generated.js';

const capture = JSON.parse(
  readFileSync(resolve(__dirname, '../../fixtures/cfn-registry-scalar-types.json'), 'utf8')
) as { types: Record<string, unknown> };

/** A member spelling a zone by id: the name spelling plus `Id` / `Ids`, or `ZoneId` beside `ZoneName`. */
function idSpellingOf(name: string): string | undefined {
  if (name === 'ZoneName') return 'ZoneId';
  if (!/AvailabilityZones?$/.test(name)) return undefined;
  return name.endsWith('s') ? `${name.slice(0, -1)}Ids` : `${name}Id`;
}

interface Position {
  readonly type: string;
  readonly path: readonly string[];
  readonly name: string;
  readonly id: string;
}

/** Every nested object of the capture holding a zone name member beside its id spelling. */
const population: Position[] = Object.entries(capture.types).flatMap(([type, tree]) => {
  const out: Position[] = [];
  const walk = (node: unknown, path: string[]): void => {
    if (typeof node !== 'object' || node === null) return;
    const object = node as Record<string, unknown>;
    if (path.length > 0) {
      for (const name of Object.keys(object)) {
        const id = idSpellingOf(name);
        if (id !== undefined && Object.hasOwn(object, id)) out.push({ type, path, name, id });
      }
    }
    for (const [key, child] of Object.entries(object)) {
      walk(child, [...path, key === '[]' ? '*' : key]);
    }
  };
  walk(tree, []);
  return out;
});

/** `leaf` nested at `path` (`*`: a one-element list). */
function build(path: readonly string[], leaf: Record<string, unknown>): unknown {
  const [head, ...rest] = path;
  if (head === undefined) return leaf;
  if (head === '*') return [build(rest, leaf)];
  return { [head]: build(rest, leaf) };
}

/** One zone in the shape the member takes: a string, or a list of strings for a plural member. */
const zone = (member: string, value: string): unknown => (member.endsWith('s') ? [value] : value);

function drift(pos: Position, declared: Record<string, unknown>, read: Record<string, unknown>) {
  const template = build(pos.path, declared) as Record<string, unknown>;
  const live = build(pos.path, read) as Record<string, unknown>;
  return calculateResourceDrift(template, live, {
    resourceType: pos.type,
    declaredProperties: template,
  }).map((c) => c.path);
}

describe('every registry zone name/id pair (#8711)', () => {
  it('the capture holds the population the issue named (EC2 Volume standby and more)', () => {
    expect(population.length).toBeGreaterThanOrEqual(10);
    expect(population).toContainEqual({
      type: 'AWS::EC2::Volume',
      path: ['MultiAvailabilityZoneConfiguration', 'StandbyAvailabilityZones', '*'],
      name: 'AvailabilityZone',
      id: 'AvailabilityZoneId',
    });
  });

  it('the generated table covers exactly that population', () => {
    const generated = [...ZONE_ID_SIBLING_PATHS].flatMap(([type, rows]) =>
      rows.map(([path, name, id]) => ({ type, path: [...path], name, id }))
    );
    const key = (p: Position) => JSON.stringify([p.type, p.path, p.name, p.id]);
    expect(generated.map(key).sort()).toEqual(population.map(key).sort());
  });

  for (const pos of population) {
    const where = `${pos.type} ${pos.path.join('.')}.${pos.name}`;
    const name = zone(pos.name, 'us-east-1b');
    const id = zone(pos.id, 'use1-az2');
    const both = { [pos.name]: name, [pos.id]: id, Other: 'x' };

    it(`${where}: either declared spelling compares clean against a read of both`, () => {
      expect(drift(pos, { [pos.name]: name, Other: 'x' }, both)).toEqual([]);
      expect(drift(pos, { [pos.id]: id, Other: 'x' }, both)).toEqual([]);
    });

    it(`${where}: a zone changed in the declared spelling, or a sibling member, is drift`, () => {
      const moved = { [pos.name]: zone(pos.name, 'us-east-1c'), [pos.id]: zone(pos.id, 'use1-az4') };
      expect(drift(pos, { [pos.name]: name, Other: 'x' }, { ...moved, Other: 'x' })).not.toEqual([]);
      expect(drift(pos, { [pos.id]: id, Other: 'x' }, { ...moved, Other: 'x' })).not.toEqual([]);
      expect(drift(pos, { [pos.name]: name, Other: 'x' }, { ...both, Other: 'y' })).not.toEqual([]);
    });

    it(`${where}: with both declared, a changed zone id alone is drift`, () => {
      const declared = { [pos.name]: name, [pos.id]: id, Other: 'x' };
      expect(drift(pos, declared, { ...both, [pos.id]: zone(pos.id, 'use1-az9') })).not.toEqual([]);
    });
  }
});
