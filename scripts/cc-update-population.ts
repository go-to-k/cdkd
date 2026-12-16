/**
 * The population `gen-cc-update-measurements.ts --check` holds the measured
 * table to: every Cloud Control-routed resource type (go-to-k/cdkd#8241), and
 * within it the types an `aws-cdk-lib` L2 construct synthesizes, which may not
 * sit in the bulk unmeasured baseline (go-to-k/cdkd#7213).
 *
 * #6676 measured the Cloud Control types the integ fixtures happened to
 * deploy, so a type outside that sample was silently treated as clean, and
 * #7212 (`AWS::AutoScaling::ScheduledAction`, every `scaleOnSchedule` update
 * failed) was such a type. #7213 then held only the L2-synthesized types, and
 * #7798 (an L1-only Kinesis Video type) got past it. The population is read
 * mechanically, never chosen by hand:
 *
 * - Cloud Control-routed: `provider-coverage.json`'s `tier2` (no SDK provider),
 *   every region-limited `AWS::` type the registry captures hold outside the
 *   us-east-1 tiers, plus every SDK-provider type whose `PROPERTY_COVERAGE_BY_TYPE` entry has
 *   `ccRouteUnavailable: false`: such a resource auto-routes through Cloud
 *   Control when its template sets an SDK-unwired or unrecognized property
 *   (#614 / #3713), and its updates then meet the same read model;
 * - offline verdict: a type whose every top-level property but `Tags` is
 *   create-only or read-only in the committed registry captures has nothing
 *   to probe (`no-mutable-property`, read from the schema, not measured). A
 *   type with no update handler but mutable-looking properties is not
 *   derivable here (the captures hold no handlers) and stays measured;
 *
 * and, for the L2 part:
 *
 * - the L1 classes: each `*.generated.js` of the installed `aws-cdk-lib`
 *   declares `class Cfn<X> extends ...{[RTTI;]static CFN_RESOURCE_TYPE_NAME=
 *   "<Vendor>::<Service>::<Type>"`. Every declaration must parse (`unparsedL1Files`), so a module
 *   in a new compiled shape fails loudly instead of losing its types;
 * - the L2 sites: every other `.js` under a top-level `<module>/lib` (all but
 *   `core` and `cloudformation-include`, which define or import rather than
 *   synthesize) that constructs one (`new(<symbol>()).Cfn<X>(`). The symbol is
 *   resolved through the same file's `<symbol>=()=>{var tmp=require("<path>")`
 *   line to the module directory it loads (a module with no such L1, as
 *   `core`'s generic `CfnResource`, names none); a symbol with no such line
 *   falls back to EVERY module defining the class, so an unbound site
 *   over-includes.
 *
 * Only reads files; a population below the caller's floors is its error to raise.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

const SKIPPED_MODULES = new Set(['core', 'cloudformation-include']);

/** The module key (`aws_autoscaling`) of a top-level `aws-cdk-lib` directory name. */
export function moduleKey(dir: string): string {
  return dir.replace(/-/g, '_');
}

/** `<module>.Cfn<X>` -> CloudFormation type, from one generated file's text. */
export function parseL1Types(module: string, text: string): Map<string, string> {
  const out = new Map<string, string>();
  const re =
    /class (Cfn[A-Za-z0-9]+) extends [^{]*\{(?:static\[JSII_RTTI_SYMBOL_1\]=\{[^}]*\};)?static CFN_RESOURCE_TYPE_NAME="([A-Za-z0-9]+::[A-Za-z0-9]+::[A-Za-z0-9]+)"/g;
  for (const m of text.matchAll(re)) out.set(`${module}.${m[1]!}`, m[2]!);
  return out;
}

/** How many CloudFormation type declarations a generated file's text holds. */
export function countL1Declarations(text: string): number {
  return text.split('static CFN_RESOURCE_TYPE_NAME=').length - 1;
}

/** Each `new(<symbol>()).Cfn<X>(` site in one L2 file's text: [symbol, class]. */
export function parseL2Sites(text: string): [string, string][] {
  return [...text.matchAll(/new\(([A-Za-z0-9_$]+)\(\)\)\.(Cfn[A-Z][A-Za-z0-9]+)\(/g)].map(
    (m) => [m[1]!, m[2]!] as [string, string]
  );
}

/** Each lazy `<symbol>=()=>{var tmp=require("<path>")` binding in one file's text. */
export function parseRequireBindings(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of text.matchAll(
    /([A-Za-z0-9_$]+)=\(\)=>\{var tmp=(?:__importStar\()?require\("([^"]+)"\)/g
  )) {
    out.set(m[1]!, m[2]!);
  }
  return out;
}

/**
 * The module a `require` path loads from a file at `fileRel` (relative to the
 * package root, `/`-separated): its first path segment after resolving.
 */
export function requiredModule(fileRel: string, requirePath: string): string | undefined {
  if (!requirePath.startsWith('.')) return undefined;
  const target = resolve('/', dirname(fileRel), requirePath);
  const first = target.split('/').filter(Boolean)[0];
  return first === undefined ? undefined : moduleKey(first);
}

/**
 * The types a site names: the class in the module its symbol's `require`
 * loads (none when that module defines no such L1, as `core`'s generic
 * `CfnResource`), else, for a site with no binding, every module defining
 * the class.
 */
export function resolveSite(
  requiredFrom: string | undefined,
  cls: string,
  l1: ReadonlyMap<string, string>
): string[] {
  if (requiredFrom !== undefined) {
    const type = l1.get(`${requiredFrom}.${cls}`);
    return type === undefined ? [] : [type];
  }
  return [...l1.entries()].filter(([key]) => key.endsWith(`.${cls}`)).map(([, type]) => type);
}

function walkJs(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) walkJs(path, out);
    else if (entry.endsWith('.js')) out.push(path);
  }
}

export interface L2Read {
  readonly types: Set<string>;
  /** Generated files with a type declaration the L1 parse did not read. */
  readonly unparsedL1Files: string[];
}

/** Every CloudFormation type an `aws-cdk-lib` L2 construct synthesizes. */
export function l2SynthesizedTypes(cdkLibRoot: string): L2Read {
  const modules = readdirSync(cdkLibRoot).filter((d) => existsSync(join(cdkLibRoot, d, 'lib')));
  const l1 = new Map<string, string>();
  const unparsedL1Files: string[] = [];
  const l2Files: string[] = [];
  for (const dir of modules) {
    const files: string[] = [];
    walkJs(join(cdkLibRoot, dir, 'lib'), files);
    for (const file of files) {
      if (file.endsWith('.generated.js')) {
        const text = readFileSync(file, 'utf-8');
        const parsed = parseL1Types(moduleKey(dir), text);
        for (const [key, type] of parsed) l1.set(key, type);
        if (parsed.size !== countL1Declarations(text)) {
          unparsedL1Files.push(relative(cdkLibRoot, file).split(sep).join('/'));
        }
      } else if (!SKIPPED_MODULES.has(dir)) {
        l2Files.push(file);
      }
    }
  }
  const types = new Set<string>();
  for (const file of l2Files) {
    const text = readFileSync(file, 'utf-8');
    const bindings = parseRequireBindings(text);
    const rel = relative(cdkLibRoot, file).split(sep).join('/');
    for (const [symbol, cls] of parseL2Sites(text)) {
      const path = bindings.get(symbol);
      const from = path === undefined ? undefined : requiredModule(rel, path);
      for (const type of resolveSite(from, cls, l1)) types.add(type);
    }
  }
  return { types, unparsedL1Files: unparsedL1Files.sort() };
}

/**
 * Registry types cdkd never sends to any provider: `AWS::CDK::Metadata`, the
 * CDK construct-tree marker the deploy, diff, synth, import and export all
 * filter (`hasNoRegistrySchema` in src/provisioning/describe-type.ts). The
 * registry captures hold it since the 2026-12-16 refresh; it has no route.
 */
export const NEVER_PROVISIONED: ReadonlySet<string> = new Set(['AWS::CDK::Metadata']);

/**
 * The population: every Cloud Control-routed type — `tier2` (no SDK provider),
 * every `AWS::` type the multi-region registry captures hold that the
 * us-east-1 coverage audit did not see (a region-limited type such as
 * `AWS::DeviceFarm::Project`: with no SDK provider and outside Tier 3, the
 * Cloud Control provider takes it), plus the SDK-provider types Cloud
 * Control can still serve. {@link NEVER_PROVISIONED} types are left out.
 */
export function ccRoutedTypes(
  coverage: {
    readonly tier1: readonly string[];
    readonly tier2: readonly string[];
    readonly tier3: readonly string[];
  },
  capturedTypes: readonly string[],
  sdkTypesWithCcRoute: readonly string[]
): string[] {
  const audited = new Set([...coverage.tier1, ...coverage.tier2, ...coverage.tier3]);
  const regionLimited = capturedTypes.filter((t) => t.startsWith('AWS::') && !audited.has(t));
  return [...new Set([...coverage.tier2, ...regionLimited, ...sdkTypesWithCcRoute])]
    .filter((t) => !NEVER_PROVISIONED.has(t))
    .sort();
}

/**
 * {@link ccRoutedTypes} read from a checkout's committed inputs
 * (`docs/_generated/provider-coverage.json` and the top-level-properties
 * registry capture), the one reader every Cloud Control population check
 * shares (go-to-k/cdkd#8241): the measured update table and the removal
 * populations of `cc-write-only-removals.ts`, `cc-readback-omitted-removals.ts`
 * and `update-absent-declared-keys.ts`.
 */
export function readCcRoutedTypes(
  repoRoot: string,
  coverageByType: ReadonlyMap<string, { readonly ccRouteUnavailable: boolean }>
): string[] {
  const read = (path: string): unknown => JSON.parse(readFileSync(join(repoRoot, path), 'utf-8'));
  const coverage = read('docs/_generated/provider-coverage.json') as {
    tier1: string[];
    tier2: string[];
    tier3: string[];
  };
  const captured = (
    read('tests/fixtures/cfn-registry-top-level-properties.json') as { types: RegistryPaths }
  ).types;
  return ccRoutedTypes(coverage, Object.keys(captured), sdkTypesWithCcRoute(coverageByType));
}

/**
 * The SDK-provider types whose resources can auto-route through Cloud Control.
 * A `disableCcApiFallback` provider's type is left out on purpose although a
 * record already marked `provisionedBy: 'cc-api'` stays on Cloud Control: its
 * one type with write-only keys is `AWS::CloudFormation::Stack`, which the
 * nested-stack provider never sends there.
 */
export function sdkTypesWithCcRoute(
  coverage: ReadonlyMap<string, { readonly ccRouteUnavailable: boolean }>
): string[] {
  return [...coverage].filter(([, c]) => !c.ccRouteUnavailable).map(([type]) => type);
}

/** `types` of a committed `tests/fixtures/cfn-registry-*-paths.json` / `-properties.json` capture. */
export type RegistryPaths = Readonly<Record<string, readonly (readonly string[])[]>>;

/**
 * The types with nothing but `Tags` to update, read from the registry
 * captures: every top-level property is create-only, read-only or the tag list. A
 * type absent from `topLevel` is never derived (no schema, no verdict).
 */
export function schemaNoMutableTypes(
  types: readonly string[],
  topLevel: RegistryPaths,
  createOnly: RegistryPaths,
  readOnly: RegistryPaths
): string[] {
  const out: string[] = [];
  for (const type of types) {
    const props = topLevel[type];
    if (props === undefined) continue;
    const fixed = new Set(
      [...(createOnly[type] ?? []), ...(readOnly[type] ?? [])]
        .filter((path) => path.length === 1)
        .map((path) => path[0]!)
    );
    // The registry's tagging.tagProperty for an EFS access point is
    // /properties/AccessPointTags (#8310). Only this exact pair is a tag list.
    const tags = type === 'AWS::EFS::AccessPoint' ? 'AccessPointTags' : 'Tags';
    if (props.every(([key]) => key === tags || fixed.has(key!))) out.push(type);
  }
  return out.sort();
}

const CEILING_LINE = /^# Ceiling: (\d+)$/;

export interface UnmeasuredBaseline {
  /**
   * The most types the file may hold. The writer sets it to the lower of
   * itself and the kept count, so it only goes down: a line dropped frees no
   * room for another, and a hand-added line exceeds it.
   */
  readonly ceiling: number;
  readonly types: string[];
}

/** The baseline file: its `# Ceiling: N` line and its types (one per line). */
export function parseUnmeasuredBaseline(text: string): UnmeasuredBaseline {
  const types: string[] = [];
  let ceiling: number | undefined;
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    const cap = CEILING_LINE.exec(line);
    if (cap) ceiling = Number(cap[1]);
    if (line === '' || line.startsWith('#')) continue;
    if (!/^[A-Za-z0-9]+::[A-Za-z0-9]+::[A-Za-z0-9]+$/.test(line)) {
      throw new Error(`cc-update unmeasured baseline line ${index + 1}: not a resource type: ${line}`);
    }
    types.push(line);
  }
  if (ceiling === undefined) throw new Error('cc-update unmeasured baseline: no `# Ceiling: N` line');
  return { ceiling, types };
}

export const UNMEASURED_BASELINE_HEADER = [
  '# GENERATED by scripts/gen-cc-update-measurements.ts (go-to-k/cdkd#8241). Never add a line.',
  '# Cloud Control-routed types with no measurement row, frozen when the population widened from',
  '# the L2-synthesized types to every Cloud Control-routed one. Regenerating only removes lines',
  '# (a type measured, derived from its schema, or gone) and lowers the ceiling with them; a type',
  '# a registry or coverage refresh adds is measured into scripts/cc-update-measurements.ts.',
];

/** Render the baseline file (sorted, unique) under `ceiling`. */
export function renderUnmeasuredBaseline(types: Iterable<string>, ceiling: number): string {
  return (
    [...UNMEASURED_BASELINE_HEADER, `# Ceiling: ${ceiling}`, ...[...new Set(types)].sort()].join('\n') +
    '\n'
  );
}
