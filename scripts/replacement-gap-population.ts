/**
 * Properties whose change or removal CloudFormation may answer with a replacement: the registry
 * schema's conditionally create-only paths and the spec-replacement candidates (go-to-k/cdkd#8875).
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MEASURED_REMOVAL_REPLACEMENTS } from '../src/analyzer/replacement-rules/removal-arm.ts';
import { PROPERTY_SCALAR_TYPES } from '../src/provisioning/property-scalar-types.generated.ts';
import {
  loadSpecReplacementCandidates,
  readRegistryCreateOnlySnapshot,
  type SpecReplacementCandidate,
} from './spec-replacement-candidates.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONDITIONAL = resolve(
  repoRoot,
  'tests/fixtures/cfn-registry-conditional-create-only-paths.json'
);
export const REPLACEMENT_GAP_BASELINE = 'scripts/replacement-gap-unmeasured-baseline.txt';

/** `switch-off`: a flag set from true to false, which a verdict measured on true does not cover. */
export type GapArm = 'change' | 'removal' | 'switch-off';

export interface ReplacementGapRow {
  readonly arm: GapArm;
  readonly type: string;
  /** A dotted path for a change or a switch-off, a top-level property for a removal. */
  readonly path: string;
}

/** Every flag at or below a path, so a source that names only a block still lists its flags. */
type FlagsUnder = (type: string, path: readonly string[]) => string[][];

export const schemaFlagsUnder: FlagsUnder = (type, path) => {
  // Some registry paths carry the schema's own `properties` keyword as a segment.
  const base = path.filter((segment) => segment !== 'properties');
  let node: unknown = JSON.parse(PROPERTY_SCALAR_TYPES.get(type) ?? '{}');
  for (const segment of base) {
    if (typeof node !== 'object' || node === null) return [];
    const at = node as Record<string, unknown>;
    node = segment === '*' ? (at['[]'] ?? at['{}']) : at[segment];
  }
  const walk = (at: unknown, trail: string[]): string[][] => {
    if (at === 'b') return [trail];
    if (typeof at !== 'object' || at === null) return [];
    return Object.entries(at).flatMap(([k, v]) =>
      walk(v, [...trail, k === '[]' || k === '{}' ? '*' : k])
    );
  };
  return walk(node, base);
};

/** Properties whose removal was measured to replace. */
export function removalReplacingPaths(): Array<{ type: string; path: string[] }> {
  return [...MEASURED_REMOVAL_REPLACEMENTS.keys()].map((key) => {
    const [type, prop] = key.split('#') as [string, string];
    return { type, path: [prop] };
  });
}

type PathsByType = ReadonlyMap<string, readonly (readonly string[])[]>;

export function readConditionalCreateOnlySnapshot(): PathsByType {
  const { types } = JSON.parse(readFileSync(CONDITIONAL, 'utf8')) as {
    types: Record<string, string[][]>;
  };
  return new Map(Object.entries(types));
}

/**
 * A removal is judged per whole top-level property. Spec candidates' changes are not repeated
 * here: replacement-evidence.test.ts already requires a verdict for each.
 */
export function deriveReplacementGapRows(
  conditional: PathsByType,
  specCandidates: Iterable<Pick<SpecReplacementCandidate, 'type' | 'path' | 'flag'>>,
  createOnly: PathsByType,
  flagsUnder: FlagsUnder = () => [],
  removalPaths: Iterable<{ readonly type: string; readonly path: readonly string[] }> = []
): ReplacementGapRow[] {
  const rows = new Map<string, ReplacementGapRow>();
  const covered = (type: string, path: readonly string[]): boolean =>
    (createOnly.get(type) ?? []).some(
      (co) => co.length <= path.length && co.every((segment, i) => segment === path[i])
    );
  const add = (arm: GapArm, type: string, path: readonly string[]): void => {
    if (covered(type, path)) return;
    const row = { arm, type, path: path.join('.') };
    rows.set(renderGapRow(row), row);
  };
  const addSwitchOff = (type: string, path: readonly string[]): void => {
    for (const flag of flagsUnder(type, path)) add('switch-off', type, flag);
  };
  for (const [type, paths] of conditional) {
    for (const path of paths) {
      add('change', type, path);
      add('removal', type, path.slice(0, 1));
      addSwitchOff(type, path);
    }
  }
  for (const { type, path, flag } of specCandidates) {
    // The schema's type table lacks some paths the spec has.
    if (flag) add('switch-off', type, path);
    add('removal', type, path.slice(0, 1));
    addSwitchOff(type, path);
  }
  for (const { type, path } of removalPaths) addSwitchOff(type, path);
  return [...rows.keys()].sort().map((key) => rows.get(key)!);
}

export function replacementGapRows(): ReplacementGapRow[] {
  return deriveReplacementGapRows(
    readConditionalCreateOnlySnapshot(),
    loadSpecReplacementCandidates().candidates,
    readRegistryCreateOnlySnapshot(),
    schemaFlagsUnder,
    removalReplacingPaths()
  );
}

export const renderGapRow = ({ arm, type, path }: ReplacementGapRow): string =>
  `${arm} ${type} ${path}`;

export function readReplacementGapBaseline(): string[] {
  return readFileSync(resolve(repoRoot, REPLACEMENT_GAP_BASELINE), 'utf8')
    .split('\n')
    .filter((line) => line !== '' && !line.startsWith('#'));
}
