/**
 * The population `gen-cc-update-measurements.ts --check` holds the measured
 * table to (go-to-k/cdkd#7213): every Cloud Control-routed resource type an
 * `aws-cdk-lib` L2 construct synthesizes.
 *
 * #6676 measured the Cloud Control types the integ fixtures happened to
 * deploy, so a type outside that sample was silently treated as clean, and
 * #7212 (`AWS::AutoScaling::ScheduledAction`, every `scaleOnSchedule` update
 * failed) was such a type. The population is read mechanically, never chosen
 * by hand:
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
 *   over-includes;
 * - Cloud Control-routed: the type is in `provider-coverage.json`'s `tier2`
 *   (no SDK provider). A type auto-routed only by an SDK-unwired property is
 *   outside it: whether a resource takes that route depends on what it sets.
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

/** The population: L2-synthesized types with no SDK provider (`tier2`). */
export function ccUpdatePopulation(l2Types: ReadonlySet<string>, tier2: readonly string[]): string[] {
  const routed = new Set(tier2);
  return [...l2Types].filter((t) => routed.has(t)).sort();
}
