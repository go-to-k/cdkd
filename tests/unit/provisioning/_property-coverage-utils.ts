import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const FIXTURES_DIR = join(__dirname, '..', '..', 'fixtures', 'cfn-schemas');
const BACKFILL_PATH = join(FIXTURES_DIR, '_todo-backfill.json');

export interface SchemaFixture {
  resourceType: string;
  generatedAt: string;
  properties: string[];
  readOnlyProperties: string[];
  createOnlyProperties: string[];
}

export type BackfillMap = Record<string, string[]>;

export type BogusToleranceMap = Record<string, Record<string, string>>;

/** Must stay in sync with `fixtureFilename` in `scripts/refresh-cfn-schemas.mjs`. */
export function fixtureFilename(resourceType: string): string {
  return resourceType.replace(/::/g, '-') + '.json';
}

export function loadSchemaFixture(resourceType: string): SchemaFixture | undefined {
  const path = join(FIXTURES_DIR, fixtureFilename(resourceType));
  if (!existsSync(path)) {
    return undefined;
  }
  const raw = readFileSync(path, 'utf8');
  return JSON.parse(raw) as SchemaFixture;
}

export function loadBackfillMap(): BackfillMap {
  if (!existsSync(BACKFILL_PATH)) {
    return {};
  }
  const raw = readFileSync(BACKFILL_PATH, 'utf8');
  const parsed = JSON.parse(raw) as { _comment?: unknown; types?: BackfillMap };
  return parsed.types ?? {};
}

export function loadBogusToleranceMap(): BogusToleranceMap {
  if (!existsSync(BACKFILL_PATH)) {
    return {};
  }
  const raw = readFileSync(BACKFILL_PATH, 'utf8');
  const parsed = JSON.parse(raw) as { bogusTolerated?: BogusToleranceMap };
  return parsed.bogusTolerated ?? {};
}

export interface CoverageClassification {
  resourceType: string;
  handled: string[];
  byDesign: string[];
  backfill: string[];
  readOnly: string[];
  unaccounted: string[];
  bogus: string[];
}

export function classifyCoverage(args: {
  resourceType: string;
  schemaProperties: string[];
  readOnlyProperties: string[];
  handledProperties: ReadonlySet<string> | undefined;
  unhandledByDesign: ReadonlyMap<string, string> | undefined;
  backfillProperties: string[] | undefined;
  bogusTolerated: Record<string, string> | undefined;
}): CoverageClassification {
  const {
    resourceType,
    schemaProperties,
    readOnlyProperties,
    handledProperties,
    unhandledByDesign,
    backfillProperties,
    bogusTolerated,
  } = args;

  const schemaSet = new Set(schemaProperties);
  const readOnlySet = new Set(readOnlyProperties);
  const backfillSet = new Set(backfillProperties ?? []);
  const toleratedBogusSet = new Set(Object.keys(bogusTolerated ?? {}));

  const handled: string[] = [];
  const byDesign: string[] = [];
  const backfill: string[] = [];
  const readOnly: string[] = [];
  const unaccounted: string[] = [];

  for (const prop of schemaProperties) {
    if (handledProperties?.has(prop)) {
      handled.push(prop);
    } else if (unhandledByDesign?.has(prop)) {
      byDesign.push(prop);
    } else if (backfillSet.has(prop)) {
      backfill.push(prop);
    } else if (readOnlySet.has(prop)) {
      readOnly.push(prop);
    } else {
      unaccounted.push(prop);
    }
  }

  const bogus: string[] = [];
  if (handledProperties) {
    for (const p of handledProperties) {
      if (!schemaSet.has(p) && !toleratedBogusSet.has(p)) {
        bogus.push(`handledProperties:${p}`);
      }
    }
  }
  if (unhandledByDesign) {
    for (const p of unhandledByDesign.keys()) {
      if (!schemaSet.has(p) && !toleratedBogusSet.has(p)) {
        bogus.push(`unhandledByDesign:${p}`);
      }
    }
  }
  for (const p of backfillSet) {
    if (!schemaSet.has(p) && !toleratedBogusSet.has(p)) {
      bogus.push(`backfill:${p}`);
    }
  }

  return {
    resourceType,
    handled,
    byDesign,
    backfill,
    readOnly,
    unaccounted,
    bogus,
  };
}

export function listFixtureFilenames(): string[] {
  if (!existsSync(FIXTURES_DIR)) return [];
  return readdirSync(FIXTURES_DIR)
    .filter((f) => f.endsWith('.json') && !f.startsWith('_'))
    .sort();
}

export function formatClassification(c: CoverageClassification): string {
  const lines: string[] = [];
  lines.push(`Coverage gap on ${c.resourceType}:`);
  if (c.unaccounted.length > 0) {
    lines.push(`  unaccounted (${c.unaccounted.length}): ${c.unaccounted.join(', ')}`);
    lines.push(
      `    Add each to either:`,
      `      (a) provider.handledProperties (if create/update actually wires the field), or`,
      `      (b) provider.unhandledByDesign (with a one-line rationale), or`,
      `      (c) tests/fixtures/cfn-schemas/_todo-backfill.json under "${c.resourceType}"`,
      `          (allowed only for incremental backfill — must be migrated to (a) or (b) eventually)`
    );
  }
  if (c.bogus.length > 0) {
    lines.push(`  bogus (${c.bogus.length}): ${c.bogus.join(', ')}`);
    lines.push(`    Each entry was declared by the provider/backfill but is NOT in the CFn schema.`);
    lines.push(`    Either fix the typo or remove the stale entry.`);
  }
  return lines.join('\n');
}
