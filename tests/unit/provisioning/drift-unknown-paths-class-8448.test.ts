/**
 * go-to-k/cdkd#8448: the class check over every SDK provider's declared
 * drift-unknown paths. The rule (#8433): a path may be declared drift-unknown
 * (`getDriftUnknownPaths`) only when the AWS read API does not return it,
 * never because cdkd's read mapper omits it. A declared path drift never
 * compares, so an out-of-band change to it goes unreported and
 * `drift --revert` cannot restore it.
 *
 * The population is generated, not listed: every type the real provider
 * registry routes to an SDK provider, asked for its declared paths with no
 * bag, an empty bag, a bag declaring every schema member
 * (`declaredBag`), and that bag with each member left out in turn. Each
 * declared path then needs ONE reason:
 *
 * - `DECLARED_ONLY` (derived): not declared when the bag declares it, and
 *   declared only for bags missing the path itself, an ancestor or a member
 *   beneath it.
 * - `WRITE_ONLY_NOT_RETURNED` (derived): write-only in the registry schema,
 *   and no output shape of any read command of the provider's client
 *   packages (imported or not: a read cdkd never calls still returns what it
 *   returns) declares a member at the path, under its own name or a renamed
 *   SDK spelling (`drift-unknown-paths-evidence-8448.ts`).
 * - a row of `drift-unknown-paths-reasons-8448.ts`, checked against the same
 *   evidence: its read call is one the provider imports, the read-output
 *   members the walk matches are pinned, and a row whose path is no longer
 *   declared, or that a derived reason now covers, fails.
 *
 * Bound: a path a provider declares only for one specific VALUE of another
 * member (not its absence) is seen only when the bags reach it, and a member
 * an SDK returns under another name is matched only through the evidence
 * module's rename table.
 */
import { describe, it, expect } from 'vite-plus/test';

import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import {
  bagPaths,
  declaredBag,
  editBag,
  omitPath,
  onOneLine,
  packageReadCommands,
  providerFiles,
  readCommands,
  readOutputMembers,
  schemaFacts,
  sdkSpellingsOf,
} from './drift-unknown-paths-evidence-8448.js';
import type { ReadCommand } from './drift-unknown-paths-evidence-8448.js';
import { DRIFT_UNKNOWN_REASONS, reasonKey } from './drift-unknown-paths-reasons-8448.js';

const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());

interface Declared {
  readonly type: string;
  readonly path: string;
  /** Still declared for the bag declaring every schema member. */
  readonly declaredWhenDeclared: boolean;
  /** Omitted members, not on the path's own line, whose absence declared it. */
  readonly declaredBySibling: readonly string[];
}

const SDK_TYPES: Array<[string, ResourceProvider]> = registry
  .getRegisteredTypes()
  .filter((type) => registry.getProviderType(type) === 'sdk')
  .map((type): [string, ResourceProvider] => [type, registry.getProvider(type)])
  .filter(([, p]) => typeof p.getDriftUnknownPaths === 'function')
  .sort(([a], [b]) => a.localeCompare(b));

function declaredPaths(type: string, provider: ResourceProvider): Declared[] {
  const ask = (bag?: Record<string, unknown>): string[] =>
    provider.getDriftUnknownPaths!(type, bag);
  const full = declaredBag(type);
  const whenDeclared = new Set(ask(full));
  const all = new Set([...ask(undefined), ...ask({}), ...whenDeclared]);
  const bySibling = new Map<string, string[]>();
  for (const omitted of bagPaths(full)) {
    for (const path of ask(omitPath(full, omitted))) {
      all.add(path);
      if (!whenDeclared.has(path) && !onOneLine(path, omitted)) {
        bySibling.set(path, [...(bySibling.get(path) ?? []), omitted]);
      }
    }
  }
  return [...all].sort().map((path) => ({
    type,
    path,
    declaredWhenDeclared: whenDeclared.has(path),
    declaredBySibling: bySibling.get(path) ?? [],
  }));
}

const COMMANDS = new Map<string, ReadCommand[]>(
  SDK_TYPES.map(([type, p]) => [type, readCommands(providerFiles(p.constructor.name))])
);
const POPULATION: Declared[] = SDK_TYPES.flatMap(([type, p]) => declaredPaths(type, p));

type Verdict =
  | { readonly kind: 'DECLARED_ONLY' | 'WRITE_ONLY_NOT_RETURNED' }
  | { readonly kind: 'ROW' }
  | { readonly kind: 'UNCLASSIFIED'; readonly why: string };

const WIDE_COMMANDS = new Map<string, ReadCommand[]>(
  [...COMMANDS].map(([type, commands]) => [type, packageReadCommands(commands)])
);

const walk = (type: string, path: string, commands: readonly ReadCommand[]): string[] =>
  [...new Set(sdkSpellingsOf(type, path).flatMap((p) => readOutputMembers(p, commands)))].sort();

/** Members matched in the outputs of the read commands the provider imports. */
const hitsOf = (d: { type: string; path: string }): string[] =>
  walk(d.type, d.path, COMMANDS.get(d.type) ?? []);

/** Members matched in the outputs of every read command of the provider's client packages. */
const wideHitsOf = (d: { type: string; path: string }): string[] =>
  walk(d.type, d.path, WIDE_COMMANDS.get(d.type) ?? []);

/**
 * A nested path's parent is matched by some read of the client: otherwise the
 * walk never reached the object the path lives in (a parent the SDK names
 * differently, at any depth), and an empty answer below it proves nothing.
 */
const parentIsRead = (d: Declared): boolean => {
  const segs = d.path.split('.');
  return segs.length === 1 || wideHitsOf({ type: d.type, path: segs.slice(0, -1).join('.') }).length > 0;
};

function derived(d: Declared): Verdict | undefined {
  if (!d.declaredWhenDeclared && d.declaredBySibling.length === 0) return { kind: 'DECLARED_ONLY' };
  const facts = schemaFacts(d.type, d.path);
  if (
    d.declaredWhenDeclared &&
    facts.writeOnly &&
    facts.member !== false &&
    wideHitsOf(d).length === 0 &&
    parentIsRead(d)
  ) {
    return { kind: 'WRITE_ONLY_NOT_RETURNED' };
  }
  return undefined;
}

function verdict(d: Declared): Verdict {
  const auto = derived(d);
  if (auto !== undefined) return auto;
  if (DRIFT_UNKNOWN_REASONS.has(reasonKey(d.type, d.path))) return { kind: 'ROW' };
  const hits = wideHitsOf(d);
  return {
    kind: 'UNCLASSIFIED',
    why:
      (hits.length > 0 ? `the read returns it: ${hits.join(' | ')}` : 'no reason recorded') +
      (d.declaredBySibling.length > 0
        ? `; declared when another member is left out: ${d.declaredBySibling.slice(0, 3).join(', ')}`
        : ''),
  };
}

describe('every declared drift-unknown path has a reason (go-to-k/cdkd#8448)', () => {
  it('reaches the population it guards', () => {
    // Literal floors, not counts of the pool: an enumeration that stops
    // reaching providers, bags or schema data fails here, not silently.
    expect(SDK_TYPES.length).toBeGreaterThanOrEqual(80);
    expect(new Set(POPULATION.map((d) => d.type)).size).toBeGreaterThanOrEqual(40);
    expect(POPULATION.length).toBeGreaterThanOrEqual(150);
    const kinds = POPULATION.map((d) => verdict(d).kind);
    expect(kinds.filter((k) => k === 'WRITE_ONLY_NOT_RETURNED').length).toBeGreaterThanOrEqual(60);
    expect(kinds.filter((k) => k === 'DECLARED_ONLY').length).toBeGreaterThanOrEqual(10);
  });

  it('each type with a declared path names the read commands its evidence walks', () => {
    const blind = [...new Set(POPULATION.map((d) => d.type))].filter(
      (type) => (COMMANDS.get(type) ?? []).length === 0
    );
    expect(blind).toEqual([]);
  });

  it('a declared path is derived or carries a row', () => {
    const unclassified = POPULATION.flatMap((d) => {
      const v = verdict(d);
      return v.kind === 'UNCLASSIFIED' ? [`${d.type} ${d.path}: ${v.why}`] : [];
    });
    expect(
      unclassified,
      'Map the member in readCurrentState and drop the declaration (the #8448 recipe), or add ' +
        'its reason to drift-unknown-paths-reasons-8448.ts with the evidence it names'
    ).toEqual([]);
  });

  it('no row outlives its declaration, or restates a derived reason', () => {
    const declared = new Map(POPULATION.map((d) => [reasonKey(d.type, d.path), d]));
    const stale = [...DRIFT_UNKNOWN_REASONS.keys()].filter((k) => !declared.has(k));
    expect(stale, 'the path is no longer declared: delete its row').toEqual([]);
    const redundant = [...declared.values()].flatMap((d) => {
      const auto = derived(d);
      return auto !== undefined && DRIFT_UNKNOWN_REASONS.has(reasonKey(d.type, d.path))
        ? [`${d.type} ${d.path}: ${auto.kind}`]
        : [];
    });
    expect(redundant, 'a derived reason covers the path: delete its row').toEqual([]);
  });

  it("each row's evidence still holds", () => {
    const wrong: string[] = [];
    for (const d of POPULATION) {
      const row = DRIFT_UNKNOWN_REASONS.get(reasonKey(d.type, d.path));
      if (row === undefined) continue;
      const at = `${d.type} ${d.path} (${row.kind})`;
      const facts = schemaFacts(d.type, d.path);
      switch (row.kind) {
        case 'NOT_RETURNED_BY_READ':
        case 'MASKED_BY_SERVICE':
        case 'SET_BY_SERVICE':
        case 'SECRET_NOT_READ': {
          const commands = (COMMANDS.get(d.type) ?? []).map((c) => c.command);
          if (!commands.includes(`${row.read}Command`)) {
            wrong.push(`${at}: the provider imports no ${row.read}Command`);
          }
          if (row.evidence.issue === undefined && row.evidence.measured !== true) {
            wrong.push(`${at}: evidence names no issue, PR or measurement`);
          }
          if (facts.member === false) wrong.push(`${at}: no schema member: NON_CFN_MEMBER`);
          const hits = hitsOf(d);
          if (row.kind !== 'MASKED_BY_SERVICE' || row.hits !== undefined) {
            if (JSON.stringify(hits) !== JSON.stringify([...(row.hits ?? [])].sort())) {
              wrong.push(`${at}: the read outputs now match ${JSON.stringify(hits)}`);
            }
          }
          if (row.kind === 'NOT_RETURNED_BY_READ' && wideHitsOf(d).length > 0 && !row.hitsAre) {
            wrong.push(
              `${at}: say in hitsAre why these are not this property: ${wideHitsOf(d).join(' | ')}`
            );
          }
          break;
        }
        case 'COMPARED_AT_ANOTHER_PATH': {
          const peer = POPULATION.find((p) => p.type === d.type && onOneLine(p.path, row.at));
          if (peer !== undefined) wrong.push(`${at}: ${row.at} is declared too (${peer.path})`);
          if (schemaFacts(d.type, row.at).member !== true) {
            wrong.push(`${at}: ${row.at} is no schema member`);
          }
          if (hitsOf({ type: d.type, path: row.at }).length === 0) {
            wrong.push(`${at}: no read the provider imports returns ${row.at}`);
          }
          if (row.evidence.issue === undefined && row.evidence.measured !== true) {
            wrong.push(`${at}: evidence names no issue, PR or measurement`);
          }
          break;
        }
        case 'NON_CFN_MEMBER':
          if (facts.member !== false) wrong.push(`${at}: the schema has it (${String(facts.member)})`);
          break;
        case 'DECLARED_FOR_VALUE': {
          const provider = registry.getProvider(d.type);
          const full = declaredBag(d.type);
          const fullPaths = bagPaths(full);
          const missing = Object.keys(row.comparedWith).filter((k) => !fullPaths.includes(k));
          if (missing.length > 0) wrong.push(`${at}: the bag has no ${missing.join(', ')} to edit`);
          const bag = editBag(full, row.comparedWith);
          if (provider.getDriftUnknownPaths!(d.type, bag).includes(d.path)) {
            const edits = JSON.stringify(row.comparedWith, (_k, v: unknown) =>
              v === undefined ? '(dropped)' : v
            );
            wrong.push(`${at}: still declared for ${edits}`);
          }
          // Only the named siblings may declare it, from the full bag or the edited one.
          const unexplained = d.declaredBySibling.filter((m) => !row.siblings.includes(m));
          for (const omitted of bagPaths(bag)) {
            if (onOneLine(d.path, omitted) || row.siblings.includes(omitted)) continue;
            if (provider.getDriftUnknownPaths!(d.type, omitPath(bag, omitted)).includes(d.path)) {
              unexplained.push(omitted);
            }
          }
          if (unexplained.length > 0) {
            wrong.push(`${at}: declared when ${[...new Set(unexplained)].join(', ')} is left out`);
          }
          if (hitsOf(d).length === 0) wrong.push(`${at}: no read the provider imports returns it`);
          if (row.evidence.issue === undefined && row.evidence.measured !== true) {
            wrong.push(`${at}: evidence names no issue, PR or measurement`);
          }
          break;
        }
        case 'OPEN_INSTANCE':
          break;
      }
    }
    expect(wrong).toEqual([]);
  });
});

describe('the evidence the class check decides on', () => {
  const commandsOf = (type: string): ReadCommand[] =>
    readCommands(providerFiles(registry.getProvider(type).constructor.name));

  it('finds a member a read returns (#8492, #8497)', () => {
    expect(readOutputMembers('StorageClassConfiguration', commandsOf('AWS::S3Tables::Table'))).toContain(
      'GetTableStorageClassCommand: GetTableStorageClassResponse.storageClassConfiguration'
    );
    expect(readOutputMembers('SourceParameters', commandsOf('AWS::Pipes::Pipe'))).not.toEqual([]);
    expect(
      readOutputMembers(
        'DefaultActions.*.AuthenticateOidcConfig.ClientSecret',
        commandsOf('AWS::ElasticLoadBalancingV2::Listener')
      )
    ).toEqual([
      'DescribeListenersCommand: Listener.DefaultActions[].AuthenticateOidcConfig.ClientSecret',
    ]);
  });

  it('finds no member a read does not return', () => {
    expect(readOutputMembers('Code.S3Bucket', commandsOf('AWS::Lambda::Function'))).toEqual([]);
  });

  it('reads the registry schema', () => {
    expect(schemaFacts('AWS::S3Tables::Table', 'StorageClassConfiguration')).toEqual({
      member: true,
      writeOnly: false,
    });
    expect(schemaFacts('AWS::Lambda::Function', 'Code.S3Bucket')).toEqual({
      member: true,
      writeOnly: true,
    });
    expect(schemaFacts('AWS::EC2::Route', 'Tags').member).toBe(false);
    // A type the registry captures miss falls back to tests/fixtures/cfn-schemas.
    expect(schemaFacts('AWS::FSx::FileSystem', 'OntapConfiguration.FsxAdminPassword').member).toBe(
      true
    );
  });

  it('a template declaring a member does not hide it (DECLARED_ONLY)', () => {
    const bag = declaredBag('AWS::DLM::LifecyclePolicy');
    expect(bagPaths(bag)).toContain('PolicyDetails');
    expect(registry.getProvider('AWS::DLM::LifecyclePolicy').getDriftUnknownPaths!(
      'AWS::DLM::LifecyclePolicy',
      bag
    )).not.toContain('PolicyDetails');
  });
});
