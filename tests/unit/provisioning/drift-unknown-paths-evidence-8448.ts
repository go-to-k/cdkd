/**
 * Declare drift-unknown only if the AWS read API omits the path, not cdkd's mapper. The member
 * search over-approximates on purpose.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { collectSdkInterfaces } from '../../../scripts/gen-nested-key-coverage.ts';
import type { SdkMemberType } from '../../../scripts/gen-nested-key-coverage.ts';
import { companionFiles } from '../../../scripts/provider-companion-files.ts';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const require = createRequire(import.meta.url);

export const segmentsOf = (path: string): string[] => path.split('.');

type ScalarTree = { readonly [k: string]: ScalarTree | string };

interface RegistryFixture<T> {
  readonly types: Readonly<Record<string, T>>;
}

const fixture = <T>(name: string): Readonly<Record<string, T>> =>
  (
    JSON.parse(readFileSync(join(REPO, 'tests/fixtures', name), 'utf8')) as RegistryFixture<T>
  ).types;

const TOP = fixture<string[][]>('cfn-registry-top-level-properties.json');
const SHAPES = fixture<Record<string, string>>('cfn-registry-property-shapes.json');
const SCALARS = fixture<ScalarTree>('cfn-registry-scalar-types.json');

function committedSchemaPaths(type: string): Set<string> | undefined {
  const file = join(REPO, 'tests/fixtures/cfn-schemas', `${type.replace(/::/g, '-')}.json`);
  let schema: { nestedPropertyPaths?: Record<string, string[]> };
  try {
    schema = JSON.parse(readFileSync(file, 'utf8')) as typeof schema;
  } catch {
    return undefined;
  }
  const out = new Set<string>();
  for (const [top, paths] of Object.entries(schema.nestedPropertyPaths ?? {})) {
    for (const p of paths) out.add(`${top}.${p}`);
  }
  return out;
}

export interface SchemaFacts {
  readonly member: boolean | 'unknown';
  readonly writeOnly: boolean;
}

const shapeKey = (segs: readonly string[]): string =>
  segs.reduce((acc, s) => (s === '*' ? `${acc}[]` : acc === '' ? s : `${acc}.${s}`), '');

const scalarNodeAt = (
  tree: ScalarTree | undefined,
  segs: readonly string[]
): ScalarTree | string | undefined =>
  segs.reduce<ScalarTree | string | undefined>(
    (n, s) => (n === undefined || typeof n === 'string' ? undefined : n[s === '*' ? '[]' : s]),
    tree
  );

export function schemaFacts(type: string, path: string): SchemaFacts {
  const segs = segmentsOf(path);
  const writeOnly = (WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? []).some(
    (w) => w.length <= segs.length && w.every((s, i) => s === segs[i])
  );
  const top = TOP[type];
  if (top === undefined) return { member: 'unknown', writeOnly };
  if (!top.some((p) => p[0] === segs[0])) return { member: false, writeOnly };
  if (segs.length === 1) return { member: true, writeOnly };
  const shapes = SHAPES[type] ?? {};
  const scalars = SCALARS[type];
  if (shapes[shapeKey(segs)] !== undefined || scalarNodeAt(scalars, segs) !== undefined) {
    return { member: true, writeOnly };
  }
  const committed = committedSchemaPaths(type);
  if (committed?.has(segs.filter((s) => s !== '*').join('.'))) return { member: true, writeOnly };
  for (let i = segs.length - 1; i > 0; i--) {
    const key = shapeKey(segs.slice(0, i));
    if (shapes[key] !== 'object') continue;
    const listed =
      Object.keys(shapes).some((k) => k.startsWith(`${key}.`)) ||
      typeof scalarNodeAt(scalars, segs.slice(0, i)) === 'object';
    if (!listed) return { member: true, writeOnly };
  }
  const nestedKnown =
    Object.keys(shapes).some((k) => k === segs[0] || k.startsWith(`${segs[0]}.`) || k.startsWith(`${segs[0]}[`)) ||
    scalarNodeAt(scalars, segs.slice(0, 1)) !== undefined ||
    [...(committed ?? [])].some((k) => k.startsWith(`${segs[0]}.`));
  return { member: nestedKnown ? false : 'unknown', writeOnly };
}

export function declaredBag(type: string): Record<string, unknown> {
  const shapes = SHAPES[type] ?? {};
  const scalars = SCALARS[type] ?? {};
  const scalarValue = (kind: string): unknown =>
    kind === 'i' || kind === 'n' ? 1 : kind === 'b' ? true : 'x';
  const valueAt = (key: string, node: ScalarTree | string | undefined): unknown => {
    if (typeof node === 'string') return scalarValue(node);
    const kind = shapes[key];
    if (kind === 'array' || (node !== undefined && node['[]'] !== undefined)) {
      return [valueAt(`${key}[]`, node?.['[]'])];
    }
    if (kind === 'object' || node !== undefined) {
      const out: Record<string, unknown> = {};
      const children = new Set<string>(Object.keys(node ?? {}));
      for (const k of Object.keys(shapes)) {
        if (!k.startsWith(`${key}.`)) continue;
        const child = /^[^.[]+/.exec(k.slice(key.length + 1))?.[0];
        if (child !== undefined) children.add(child);
      }
      for (const c of children) out[c] = valueAt(`${key}.${c}`, node?.[c]);
      return out;
    }
    return 'x';
  };
  const out: Record<string, unknown> = {};
  const top = new Set<string>([
    ...Object.keys(scalars),
    ...Object.keys(shapes).map((k) => /^[^.[]+/.exec(k)![0]),
  ]);
  for (const k of top) out[k] = valueAt(k, scalars[k]);
  for (const [k] of TOP[type] ?? []) if (k !== undefined && !(k in out)) out[k] = 'x';
  return out;
}

export function bagPaths(bag: unknown, prefix = ''): string[] {
  const out: string[] = [];
  const at = (p: string): string => (prefix === '' ? p : `${prefix}.${p}`);
  if (Array.isArray(bag)) {
    for (const el of bag) out.push(at('*'), ...bagPaths(el, at('*')));
  } else if (bag !== null && typeof bag === 'object') {
    for (const [k, v] of Object.entries(bag)) out.push(at(k), ...bagPaths(v, at(k)));
  }
  return [...new Set(out)];
}

export function omitPath(bag: Record<string, unknown>, path: string): Record<string, unknown> {
  const copy = structuredClone(bag);
  const drop = (node: unknown, segs: readonly string[]): void => {
    if (node === null || typeof node !== 'object') return;
    const [seg, ...rest] = segs as [string, ...string[]];
    if (Array.isArray(node)) {
      if (seg !== '*') return;
      if (rest.length === 0) node.length = 0;
      else for (const el of node) drop(el, rest);
      return;
    }
    const rec = node as Record<string, unknown>;
    if (rest.length === 0) delete rec[seg];
    else drop(rec[seg], rest);
  };
  drop(copy, segmentsOf(path));
  return copy;
}

export function editBag(
  bag: Record<string, unknown>,
  edits: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  let copy = structuredClone(bag);
  for (const [path, value] of Object.entries(edits)) {
    if (value === undefined) {
      copy = omitPath(copy, path);
      continue;
    }
    const set = (node: unknown, segs: readonly string[]): void => {
      if (node === null || typeof node !== 'object') return;
      const [seg, ...rest] = segs as [string, ...string[]];
      if (Array.isArray(node)) {
        if (seg === '*') for (const el of node) set(el, rest);
        return;
      }
      const rec = node as Record<string, unknown>;
      if (rest.length === 0) rec[seg] = value;
      else set(rec[seg], rest);
    };
    set(copy, segmentsOf(path));
  }
  return copy;
}

export const onOneLine = (a: string, b: string): boolean =>
  a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);

const READ_COMMAND = /^(?:Get|Describe|List|BatchGet|Head|Lookup)[A-Z]\w*Command$/;

export function providerFiles(className: string): string[] {
  const index = readFileSync(join(REPO, 'src/provisioning/provider-classes.ts'), 'utf8');
  const m = new RegExp(
    String.raw`export \{[^}]*\b${className}\b[^}]*\} from '\./(providers/[^']+)\.js'`
  ).exec(index);
  if (m === null) throw new Error(`${className}: not re-exported by provider-classes.ts`);
  const file = join(REPO, 'src/provisioning', `${m[1]}.ts`);
  const dir = dirname(file);
  const ownerProvider = `${dir}-provider.ts`;
  const files = new Set<string>([file, ...companionFiles(file)]);
  if (dir !== join(REPO, 'src/provisioning/providers')) {
    files.add(ownerProvider);
    for (const f of companionFiles(ownerProvider)) files.add(f);
  }
  return [...files].filter((f) => existsSync(f));
}

export interface ReadCommand {
  readonly pkg: string;
  readonly command: string;
}

export function readCommands(files: readonly string[]): ReadCommand[] {
  const out = new Map<string, ReadCommand>();
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    for (const m of text.matchAll(
      /import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+'(@aws-sdk\/client-[\w-]+)'/g
    )) {
      for (const raw of m[1]!.split(',')) {
        const name = raw.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]!.trim();
        if (READ_COMMAND.test(name)) out.set(`${m[2]}:${name}`, { pkg: m[2]!, command: name });
      }
    }
  }
  return [...out.values()].sort((a, b) =>
    `${a.pkg}:${a.command}`.localeCompare(`${b.pkg}:${b.command}`)
  );
}

/**
 * Includes read commands cdkd never imports: a member only they return is still returned by the
 * read API.
 */
export function packageReadCommands(commands: readonly ReadCommand[]): ReadCommand[] {
  const out: ReadCommand[] = [];
  for (const pkg of [...new Set(commands.map((c) => c.pkg))].sort()) {
    for (const file of readdirSync(join(pkgRoot(pkg), 'dist-types', 'commands')).sort()) {
      const command = file.replace(/\.d\.ts$/, '');
      if (file.endsWith('.d.ts') && READ_COMMAND.test(command)) out.push({ pkg, command });
    }
  }
  return out;
}

/** The walk matches names, so a CloudFormation member the SDK renames needs a row here. */
const SDK_SPELLINGS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'AWS::DocDB::DBCluster': { MasterUserSecretKmsKeyId: 'MasterUserSecret.KmsKeyId' },
  'AWS::EC2::Instance': { LicenseSpecifications: 'Licenses' },
  'AWS::Glue::Connection': { ConnectionInput: 'Connection' },
  'AWS::KinesisFirehose::DeliveryStream': {
    HttpEndpointDestinationConfiguration: 'HttpEndpointDestinationDescription',
    RedshiftDestinationConfiguration: 'RedshiftDestinationDescription',
  },
  'AWS::S3::Bucket': { MetadataConfiguration: 'MetadataConfigurationResult' },
};

export function sdkSpellingsOf(type: string, path: string): string[] {
  const [first, ...rest] = segmentsOf(path) as [string, ...string[]];
  const renamed = SDK_SPELLINGS[type]?.[first];
  return renamed === undefined ? [path] : [path, [renamed, ...rest].join('.')];
}

type Interfaces = Map<string, Map<string, SdkMemberType>>;
const interfacesCache = new Map<string, Interfaces>();

const pkgRoot = (pkg: string): string => dirname(require.resolve(`${pkg}/package.json`));

export function clientInterfaces(pkg: string): Interfaces {
  let hit = interfacesCache.get(pkg);
  if (hit === undefined) {
    hit = collectSdkInterfaces(join(pkgRoot(pkg), 'dist-types', 'models'));
    interfacesCache.set(pkg, hit);
  }
  return hit;
}

export function outputRoot(cmd: ReadCommand): string | undefined {
  const text = readFileSync(
    join(pkgRoot(cmd.pkg), 'dist-types', 'commands', `${cmd.command}.d.ts`),
    'utf8'
  );
  const m = new RegExp(String.raw`export interface ${cmd.command}Output extends ([^{]+)\{`).exec(
    text
  );
  if (m === null) throw new Error(`${cmd.pkg} ${cmd.command}: no CommandOutput declaration`);
  const bases = m[1]!
    .replace(/Omit<\s*(\w+)\s*,[^>]*>/g, '$1')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '' && s !== '__MetadataBearer');
  if (bases.length > 1) throw new Error(`${cmd.command}Output: more than one base (${bases})`);
  return bases[0];
}

const memberOf = (
  members: ReadonlyMap<string, SdkMemberType> | undefined,
  seg: string
): [string, SdkMemberType] | undefined => {
  if (members === undefined) return undefined;
  const exact = members.get(seg);
  if (exact !== undefined) return [seg, exact];
  const lower = seg.toLowerCase();
  for (const [name, type] of members) if (name.toLowerCase() === lower) return [name, type];
  return undefined;
};

function walkRest(
  ifaces: Interfaces,
  type: SdkMemberType,
  rest: readonly string[],
  trail: string
): string | undefined {
  if (rest.length === 0) return trail;
  const [seg, ...tail] = rest as [string, ...string[]];
  if (seg === '*') {
    if (type.kind !== 'array') return undefined;
    if (tail.length === 0) return `${trail}[]`;
    if (type.refName === undefined) return undefined;
    return walkRest(ifaces, { kind: 'ref', refName: type.refName }, tail, `${trail}[]`);
  }
  if (type.kind !== 'ref' || type.refName === undefined) return undefined;
  if (type.refName === 'Record' || type.refName === 'Map') return `${trail}{${seg}}`;
  const m = memberOf(ifaces.get(type.refName), seg);
  return m === undefined ? undefined : walkRest(ifaces, m[1], tail, `${trail}.${m[0]}`);
}

const reachCache = new Map<string, readonly string[]>();

function reachableShapes(cmd: ReadCommand): readonly string[] {
  const key = `${cmd.pkg}:${cmd.command}`;
  const cached = reachCache.get(key);
  if (cached !== undefined) return cached;
  const root = outputRoot(cmd);
  const ifaces = clientInterfaces(cmd.pkg);
  const reach: string[] = [];
  const seen = new Set<string>();
  const queue = root === undefined ? [] : [root];
  while (queue.length > 0) {
    const name = queue.shift()!;
    if (seen.has(name)) continue;
    seen.add(name);
    const members = ifaces.get(name);
    if (members === undefined) continue;
    reach.push(name);
    for (const t of members.values()) {
      if (t.refName !== undefined) queue.push(t.refName);
      if (t.valueRefName !== undefined) queue.push(t.valueRefName);
    }
  }
  reachCache.set(key, reach);
  return reach;
}

export function readOutputMembers(path: string, commands: readonly ReadCommand[]): string[] {
  const segs = segmentsOf(path);
  const hits = new Set<string>();
  for (const cmd of commands) {
    const reach = reachableShapes(cmd);
    const ifaces = clientInterfaces(cmd.pkg);
    for (const name of reach) {
      const m = memberOf(ifaces.get(name), segs[0]!);
      if (m === undefined) continue;
      const trail = walkRest(ifaces, m[1], segs.slice(1), `${name}.${m[0]}`);
      if (trail !== undefined) hits.add(`${cmd.command}: ${trail}`);
    }
  }
  return [...hits].sort();
}
