/**
 * Properties whose change or removal CloudFormation may answer with a replacement: the registry
 * schema's conditionally create-only paths and the spec-replacement candidates (go-to-k/cdkd#8875).
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadSpecReplacementCandidates,
  readRegistryCreateOnlySnapshot,
} from './spec-replacement-candidates.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONDITIONAL = resolve(
  repoRoot,
  'tests/fixtures/cfn-registry-conditional-create-only-paths.json'
);
export const REPLACEMENT_GAP_BASELINE = 'scripts/replacement-gap-unmeasured-baseline.txt';

export type GapArm = 'change' | 'removal';

export interface ReplacementGapRow {
  readonly arm: GapArm;
  readonly type: string;
  /** A dotted path for a change, a top-level property for a removal. */
  readonly path: string;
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
  specCandidates: Iterable<{ readonly type: string; readonly path: readonly string[] }>,
  createOnly: PathsByType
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
  for (const [type, paths] of conditional) {
    for (const path of paths) {
      add('change', type, path);
      add('removal', type, path.slice(0, 1));
    }
  }
  for (const { type, path } of specCandidates) add('removal', type, path.slice(0, 1));
  return [...rows.keys()].sort().map((key) => rows.get(key)!);
}

export function replacementGapRows(): ReplacementGapRow[] {
  return deriveReplacementGapRows(
    readConditionalCreateOnlySnapshot(),
    loadSpecReplacementCandidates().candidates,
    readRegistryCreateOnlySnapshot()
  );
}

export const renderGapRow = ({ arm, type, path }: ReplacementGapRow): string =>
  `${arm} ${type} ${path}`;

export function readReplacementGapBaseline(): string[] {
  return readFileSync(resolve(repoRoot, REPLACEMENT_GAP_BASELINE), 'utf8')
    .split('\n')
    .filter((line) => line !== '' && !line.startsWith('#'));
}
