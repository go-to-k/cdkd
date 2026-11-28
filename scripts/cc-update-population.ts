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
 *   declares `fqn:"aws-cdk-lib.<module>.Cfn<X>"` beside
 *   `CFN_RESOURCE_TYPE_NAME="AWS::..."`;
 * - the L2 sites: every other `.js` under `aws-<service>/lib` that constructs
 *   one (`new(<symbol>()).Cfn<X>(`). A class name is resolved through the
 *   symbol when it names a module (`<x>_generated_1` / `index_1`: the same
 *   module; `aws_<m>_1` or a bare service name: that module), and otherwise to
 *   EVERY module defining the class, so an ambiguous site over-includes;
 * - Cloud Control-routed: the type is in `provider-coverage.json`'s `tier2`
 *   (no SDK provider). A type auto-routed only by an SDK-unwired property is
 *   outside it: whether a resource takes that route depends on what it sets.
 *
 * Only reads files; a parse that finds nothing is the caller's error to raise.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** `fqn` key (`<module>.Cfn<X>`) -> CloudFormation type, from one generated file's text. */
export function parseL1Types(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const re =
    /fqn:"aws-cdk-lib\.([a-z0-9_]+)\.(Cfn[A-Za-z0-9]+)"[^}]*\};static CFN_RESOURCE_TYPE_NAME="(AWS::[A-Za-z0-9]+::[A-Za-z0-9]+)"/g;
  for (const m of text.matchAll(re)) out.set(`${m[1]!}.${m[2]!}`, m[3]!);
  return out;
}

/** Each `new(<symbol>()).Cfn<X>(` site in one L2 file's text: [symbol, class]. */
export function parseL2Sites(text: string): [string, string][] {
  return [...text.matchAll(/new\(([A-Za-z0-9_$]+)\(\)\)\.(Cfn[A-Z][A-Za-z0-9]+)\(/g)].map(
    (m) => [m[1]!, m[2]!] as [string, string]
  );
}

/**
 * The types an L2 site in module `module` (`aws_autoscaling`) names, given every
 * L1 class (`fqn` key -> type).
 */
export function resolveSite(
  module: string,
  symbol: string,
  cls: string,
  l1: ReadonlyMap<string, string>
): string[] {
  const candidates = [...l1.entries()].filter(([key]) => key.endsWith(`.${cls}`));
  const pick = (mod: string): string[] =>
    candidates.filter(([key]) => key === `${mod}.${cls}`).map(([, type]) => type);
  if (/_generated_1$/.test(symbol) || symbol === 'index_1') {
    const own = pick(module);
    if (own.length > 0) return own;
  }
  const named = /^aws_([a-z0-9_]+?)_1$/.exec(symbol)?.[1] ?? symbol.toLowerCase();
  const viaSymbol = pick(`aws_${named}`);
  if (viaSymbol.length > 0) return viaSymbol;
  return candidates.map(([, type]) => type);
}

function walkJs(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) walkJs(path, out);
    else if (entry.endsWith('.js')) out.push(path);
  }
}

/** Every CloudFormation type an `aws-cdk-lib` L2 construct synthesizes. */
export function l2SynthesizedTypes(cdkLibRoot: string): Set<string> {
  const services = readdirSync(cdkLibRoot).filter(
    (d) => d.startsWith('aws-') && existsSync(join(cdkLibRoot, d, 'lib'))
  );
  const l1 = new Map<string, string>();
  const l2Files: [string, string][] = [];
  for (const service of services) {
    const files: string[] = [];
    walkJs(join(cdkLibRoot, service, 'lib'), files);
    const module = service.replace(/-/g, '_');
    for (const file of files) {
      if (file.endsWith('.generated.js')) {
        for (const [key, type] of parseL1Types(readFileSync(file, 'utf-8'))) l1.set(key, type);
      } else {
        l2Files.push([module, file]);
      }
    }
  }
  const types = new Set<string>();
  for (const [module, file] of l2Files) {
    for (const [symbol, cls] of parseL2Sites(readFileSync(file, 'utf-8'))) {
      for (const type of resolveSite(module, symbol, cls, l1)) types.add(type);
    }
  }
  return types;
}

/** The population: L2-synthesized types with no SDK provider (`tier2`). */
export function ccUpdatePopulation(l2Types: ReadonlySet<string>, tier2: readonly string[]): string[] {
  const routed = new Set(tier2);
  return [...l2Types].filter((t) => routed.has(t)).sort();
}
