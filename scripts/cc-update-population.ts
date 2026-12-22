import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

const SKIPPED_MODULES = new Set(['core', 'cloudformation-include']);

export function moduleKey(dir: string): string {
  return dir.replace(/-/g, '_');
}

export function parseL1Types(module: string, text: string): Map<string, string> {
  const out = new Map<string, string>();
  const re =
    /class (Cfn[A-Za-z0-9]+) extends [^{]*\{(?:static\[JSII_RTTI_SYMBOL_1\]=\{[^}]*\};)?static CFN_RESOURCE_TYPE_NAME="([A-Za-z0-9]+::[A-Za-z0-9]+::[A-Za-z0-9]+)"/g;
  for (const m of text.matchAll(re)) out.set(`${module}.${m[1]!}`, m[2]!);
  return out;
}

export function countL1Declarations(text: string): number {
  return text.split('static CFN_RESOURCE_TYPE_NAME=').length - 1;
}

export function parseL2Sites(text: string): [string, string][] {
  return [...text.matchAll(/new\(([A-Za-z0-9_$]+)\(\)\)\.(Cfn[A-Z][A-Za-z0-9]+)\(/g)].map(
    (m) => [m[1]!, m[2]!] as [string, string]
  );
}

export function parseRequireBindings(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of text.matchAll(
    /([A-Za-z0-9_$]+)=\(\)=>\{var tmp=(?:__importStar\()?require\("([^"]+)"\)/g
  )) {
    out.set(m[1]!, m[2]!);
  }
  return out;
}

export function requiredModule(fileRel: string, requirePath: string): string | undefined {
  if (!requirePath.startsWith('.')) return undefined;
  const target = resolve('/', dirname(fileRel), requirePath);
  const first = target.split('/').filter(Boolean)[0];
  return first === undefined ? undefined : moduleKey(first);
}

/**
 * With a `require` binding, only that module's class counts (none if it defines no such L1);
 * without one, every module defining the class counts.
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
  readonly unparsedL1Files: string[];
}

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
 * CDK's construct-tree marker: the registry captures hold it, but it is never sent to any
 * provider.
 */
export const NEVER_PROVISIONED: ReadonlySet<string> = new Set(['AWS::CDK::Metadata']);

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
 * `disableCcApiFallback` types are left out on purpose: the one with write-only keys,
 * AWS::CloudFormation::Stack, is never sent to Cloud Control.
 */
export function sdkTypesWithCcRoute(
  coverage: ReadonlyMap<string, { readonly ccRouteUnavailable: boolean }>
): string[] {
  return [...coverage].filter(([, c]) => !c.ccRouteUnavailable).map(([type]) => type);
}

export type RegistryPaths = Readonly<Record<string, readonly (readonly string[])[]>>;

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
    // EFS access points tag through `AccessPointTags`; only this exact type and property pair is a
    // tag list.
    const tags = type === 'AWS::EFS::AccessPoint' ? 'AccessPointTags' : 'Tags';
    if (props.every(([key]) => key === tags || fixed.has(key!))) out.push(type);
  }
  return out.sort();
}

const CEILING_LINE = /^# Ceiling: (\d+)$/;

export interface UnmeasuredBaseline {
  /** May only go down: the writer sets min(ceiling, kept count), so a hand-added line exceeds it. */
  readonly ceiling: number;
  readonly types: string[];
}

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

export function renderUnmeasuredBaseline(types: Iterable<string>, ceiling: number): string {
  return (
    [...UNMEASURED_BASELINE_HEADER, `# Ceiling: ${ceiling}`, ...[...new Set(types)].sort()].join('\n') +
    '\n'
  );
}
