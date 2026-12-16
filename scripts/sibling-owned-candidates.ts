/**
 * Sibling writer candidates for the #8241 population check and #8310 revert guard.
 *
 * A CANDIDATE pair (child C, parent P) is one where C names P — a
 * `relationshipRefs` entry at any depth, or, within P's service, a property spelled
 * `<P>`/`<P>s`/`<P>Id`/`<P>Name`/`<P>Arn`... or P's one primary identifier —
 * or C shares P's service, and one of these says C sets what P models:
 *  - shape: a struct reached from P's properties has at least two members,
 *    and at least half its members, that are C's own top-level properties
 *    (an `AWS::SNS::Subscription` against the topic's `Subscription[]`);
 *  - top (C names P): a top-level property of both, other than a create-only
 *    scalar of P, which nothing writes after P exists (`EIPAssociation`
 *    `InstanceId`);
 *  - name (C names P): a P property containing C's type name, less a
 *    trailing `Association` / `Attachment` / `Config` ... (`NetworkInterfaces`
 *    for `NetworkInterfaceAttachment`), or the rest of C's name after P's
 *    (`EventBusPolicy` -> `Policy`).
 * Generic members (`Tags`, `Name`, `Description` ...) never count.
 */
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = fileURLToPath(new URL('../', import.meta.url));
export const BASELINE_FILE = 'scripts/sibling-owned-unreviewed-baseline.txt';
export const ASG = 'AWS::AutoScaling::AutoScalingGroup';

/** Member names too common to say one type sets another's property. */
const GENERIC = new Set([
  'Tags',
  'Tag',
  'TagSpecifications',
  'Name',
  'Description',
  'Id',
  'Arn',
  'Type',
  'Status',
  'Enabled',
  'Region',
  'Mode',
  'Version',
]);

interface SpecProperty {
  readonly type: SpecType;
  readonly causesReplacement?: string;
  readonly relationshipRefs?: ReadonlyArray<{ readonly cloudFormationType: string }>;
}
type SpecType =
  | { readonly type: 'array' | 'map'; readonly element: SpecType }
  | { readonly type: 'union'; readonly types: readonly SpecType[] }
  | { readonly type: 'ref'; readonly reference: { readonly $ref: string } }
  | { readonly type: string };
interface SpecResource {
  readonly cloudFormationType: string;
  readonly primaryIdentifier?: readonly string[];
  readonly properties: Record<string, SpecProperty>;
}
interface SpecDb {
  all(kind: 'resource'): readonly SpecResource[];
  get(kind: 'typeDefinition', id: string): { readonly properties: Record<string, SpecProperty> };
}

export function loadSpec(): SpecDb {
  const require = createRequire(import.meta.url);
  const { loadAwsServiceSpecSync } = require('@aws-cdk/aws-service-spec') as {
    loadAwsServiceSpecSync: () => SpecDb;
  };
  return loadAwsServiceSpecSync();
}

const service = (type: string): string => type.split('::').slice(0, 2).join('::');
const shortName = (type: string): string => type.split('::')[2] ?? '';
const SCALAR = new Set(['string', 'number', 'integer', 'boolean', 'json', 'date-time']);
const REFERENCE_SUFFIX = /^(Ids?|Names?|Arns?|ARNs?|Identifiers?)?$/;
const CHILD_SUFFIX = /(Associations?|Attachment|Configuration|Config|Addition|Specification)$/;
/**
 * Writers no spec signal shows: a service acting for the child rewrites the
 * parent's member. Each is a candidate like any other, open until reviewed.
 */
const KNOWN_WRITERS: ReadonlyArray<{ child: string; parent: string; path: string; why: string }> = [
  {
    child: 'AWS::Glue::TableOptimizer',
    parent: 'AWS::Glue::Table',
    path: 'TableInput.Parameters',
    // go-to-k/cdkd#8457: the read records every live parameter.
    why: "an optimizer commits new Iceberg metadata, rewriting the table's metadata_location parameter",
  },
];

/** Members that place a resource rather than configure it, beside its own primary identifier. */
const SCOPE_KEYS = new Set(['CatalogId', 'Region', 'AccountId']);

/** A parent struct C's members may fill: its property path (`[]` an array item) and member names. */
interface Shape {
  readonly path: string;
  readonly names: ReadonlySet<string>;
}

function shapesOf(spec: SpecDb, resource: SpecResource): Shape[] {
  const out: Shape[] = [];
  const visit = (props: Record<string, SpecProperty>, prefix: string, seen: ReadonlySet<string>): void => {
    for (const [key, prop] of Object.entries(props)) {
      const leaf = (t: SpecType, path: string): void => {
        if ('element' in t) leaf(t.element, `${path}${t.type === 'array' ? '[]' : '{}'}`);
        else if ('types' in t) for (const member of t.types) leaf(member, path);
        else if ('reference' in t) {
          const id = t.reference.$ref;
          if (seen.has(id) || seen.size > 4) return;
          const def = spec.get('typeDefinition', id).properties;
          out.push({ path, names: new Set(Object.keys(def)) });
          visit(def, path, new Set([...seen, id]));
        }
      };
      leaf(prop.type, prefix ? `${prefix}.${key}` : key);
    }
  };
  visit(resource.properties, '', new Set());
  return out;
}

/** C's top-level properties that name P. */
function linkProperties(child: SpecResource, parent: SpecResource): string[] {
  const p = parent.cloudFormationType;
  const s = shortName(p);
  const ids = parent.primaryIdentifier ?? [];
  return Object.entries(child.properties)
    .filter(([key, prop]) => {
      if ((prop.relationshipRefs ?? []).some((r) => r.cloudFormationType === p)) return true;
      if (service(p) !== service(child.cloudFormationType)) return false;
      return (
        (key.startsWith(s) && REFERENCE_SUFFIX.test(key.slice(s.length))) ||
        key === `${s}s` ||
        (ids.length === 1 && ids[0] === key && !GENERIC.has(key))
      );
    })
    .map(([key]) => key);
}

/** The types C names below its top level (a `relationshipRefs` entry inside a struct). */
function nestedReferences(spec: SpecDb, resource: SpecResource): Set<string> {
  const out = new Set<string>();
  const visit = (props: Record<string, SpecProperty>, seen: ReadonlySet<string>, depth: number): void => {
    for (const prop of Object.values(props)) {
      if (depth > 0) for (const ref of prop.relationshipRefs ?? []) out.add(ref.cloudFormationType);
      const leaf = (t: SpecType): void => {
        if ('element' in t) leaf(t.element);
        else if ('types' in t) t.types.forEach(leaf);
        else if ('reference' in t && !seen.has(t.reference.$ref)) {
          visit(spec.get('typeDefinition', t.reference.$ref).properties, new Set([...seen, t.reference.$ref]), depth + 1);
        }
      };
      leaf(prop.type);
    }
  };
  visit(resource.properties, new Set(), 0);
  return out;
}

/** One candidate: its signals, and the parent paths they point at. */
export interface Candidate {
  readonly signals: string[];
  readonly parentPaths: string[];
}

export function deriveCandidates(spec: SpecDb): Map<string, Candidate> {
  const resources = spec.all('resource').filter((r) => !r.cloudFormationType.startsWith('AWS::Serverless::'));
  const byType = new Map(resources.map((r) => [r.cloudFormationType, r]));
  const byService = new Map<string, string[]>();
  for (const r of resources) {
    const list = byService.get(service(r.cloudFormationType)) ?? [];
    list.push(r.cloudFormationType);
    byService.set(service(r.cloudFormationType), list);
  }
  const shapeCache = new Map<string, Shape[]>();
  const shapes = (type: string): Shape[] => {
    let s = shapeCache.get(type);
    if (s === undefined) shapeCache.set(type, (s = shapesOf(spec, byType.get(type)!)));
    return s;
  };
  const out = new Map<string, Candidate>();
  for (const child of resources) {
    const c = child.cloudFormationType;
    const parents = new Set(byService.get(service(c)) ?? []);
    for (const prop of Object.values(child.properties)) {
      for (const ref of prop.relationshipRefs ?? []) parents.add(ref.cloudFormationType);
    }
    const nested = nestedReferences(spec, child);
    for (const t of nested) parents.add(t);
    parents.delete(c);
    for (const p of [...parents].sort()) {
      const parent = byType.get(p);
      if (parent === undefined) continue;
      const links = linkProperties(child, parent);
      const own = Object.keys(child.properties).filter((k) => !GENERIC.has(k) && !links.includes(k));
      const signals: string[] = [];
      const parentPaths: string[] = [];
      for (const shape of shapes(p)) {
        const overlap = own.filter((k) => shape.names.has(k));
        // go-to-k/cdkd#8457: a struct matched only by the child's own primary
        // identifier (and its catalog, region or account) is a reference that
        // NAMES the child (a Glue table's `TargetTable` beside a database's
        // `CatalogId` / `DatabaseName`), not configuration the child sets.
        if (overlap.every((k) => SCOPE_KEYS.has(k) || (child.primaryIdentifier ?? []).includes(k))) {
          continue;
        }
        if (overlap.length >= 2 && overlap.length * 2 >= shape.names.size) {
          signals.push(`shape:${shape.path}`);
          parentPaths.push(shape.path);
        }
      }
      if (links.length > 0 || nested.has(p)) {
        const pProps = parent.properties;
        const mutable = (k: string): boolean =>
          !(pProps[k]!.causesReplacement === 'yes' && SCALAR.has(pProps[k]!.type.type));
        for (const k of own.filter((n) => n in pProps && mutable(n))) {
          signals.push(`top:${k}`);
          parentPaths.push(k);
        }
        const stem = shortName(c).replace(CHILD_SUFFIX, '').toLowerCase();
        const rest = shortName(c).startsWith(shortName(p)) ? shortName(c).slice(shortName(p).length) : '';
        for (const k of Object.keys(pProps)) {
          const lower = k.toLowerCase();
          if ((stem.length >= 4 && lower.includes(stem)) || (rest.length >= 4 && lower.startsWith(rest.toLowerCase()))) {
            signals.push(`name:${k}`);
            parentPaths.push(k);
          }
        }
      }
      if (signals.length > 0) out.set(`${c} ${p}`, { signals, parentPaths: [...new Set(parentPaths)] });
    }
  }
  for (const w of KNOWN_WRITERS) {
    // A renamed type must fail loudly: skipping would let a regenerated
    // baseline drop the writer without a review.
    if (!byType.has(w.child) || !byType.has(w.parent)) {
      throw new Error(`KNOWN_WRITERS names a type the spec lacks: ${w.child} -> ${w.parent}`);
    }
    const id = `${w.child} ${w.parent}`;
    const prev = out.get(id) ?? { signals: [], parentPaths: [] };
    out.set(id, {
      signals: [...prev.signals, `known:${w.path}`],
      parentPaths: [...new Set([...prev.parentPaths, w.path])],
    });
  }
  return out;
}

/**
 * Every type that names an Auto Scaling group at any depth: a
 * `relationshipRefs` entry, or a key containing `AutoScalingGroup` (any
 * case), or `Asg` / `Asgs`. Each is an EC2 Auto Scaling writer, a table row,
 * a reviewed non-writer, or a baseline line.
 */
export function asgReferrers(spec: SpecDb): string[] {
  const out: string[] = [];
  for (const resource of spec.all('resource')) {
    const type = resource.cloudFormationType;
    if (type === ASG || type.startsWith('AWS::Serverless::')) continue;
    let hit = false;
    const visit = (props: Record<string, SpecProperty>, seen: ReadonlySet<string>): void => {
      for (const [key, prop] of Object.entries(props)) {
        if (hit) return;
        if (
          (prop.relationshipRefs ?? []).some((r) => r.cloudFormationType === ASG) ||
          /AutoScalingGroup|^Asgs?$/i.test(key)
        ) {
          hit = true;
          return;
        }
        const leaf = (t: SpecType): void => {
          if ('element' in t) leaf(t.element);
          else if ('types' in t) t.types.forEach(leaf);
          else if ('reference' in t && !seen.has(t.reference.$ref)) {
            visit(spec.get('typeDefinition', t.reference.$ref).properties, new Set([...seen, t.reference.$ref]));
          }
        };
        leaf(prop.type);
      }
    };
    visit(resource.properties, new Set());
    if (hit) out.push(type);
  }
  return out.sort();
}

export function readBaseline(): string[] {
  return readFileSync(resolve(REPO, BASELINE_FILE), 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
}

/**
 * Use the top-level write boundary: both SDK updates and Cloud Control patches
 * can replace a complete list or object when just one nested member changes.
 * An ASG referrer can write on the service's behalf with no shape signal.
 */
function generate(): string {
  const candidates = deriveCandidates(loadSpec());
  const byParent = new Map<string, Map<string, Set<string>>>();
  for (const line of readBaseline()) {
    const [child, parent, path] = line.split(' ') as [string, string, string?];
    const paths = path ? [path] : candidates.get(line)?.parentPaths;
    const writers = byParent.get(parent) ?? new Map<string, Set<string>>();
    const keys = writers.get(child) ?? new Set<string>();
    if (parent === ASG && !path) keys.add('*');
    else if (paths?.length) {
      for (const p of paths) keys.add(p.split(/[.\[{]/, 1)[0]!);
    } else throw new Error(`No sibling candidate paths for ${line}`);
    writers.set(child, keys);
    byParent.set(parent, writers);
  }
  const lines = [
    '// Generated by scripts/sibling-owned-candidates.ts from the #8241 baseline. Run vp run gen:unreviewed-safety.',
    '// A wildcard protects every property of a parent with an unclassified ASG referrer.',
    'export const UNREVIEWED_SIBLING_WRITERS: ReadonlyMap<',
    '  string,',
    '  readonly { child: string; keys: readonly string[] }[]',
    '> = new Map([',
  ];
  for (const parent of [...byParent.keys()].sort()) {
    lines.push(`  ['${parent}', [`);
    for (const [child, keys] of byParent.get(parent)!) {
      lines.push(`    { child: '${child}', keys: ['${[...keys].sort().join("', '")}'] },`);
    }
    lines.push('  ]],');
  }
  return [...lines, ']);', ''].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  writeFileSync(resolve(REPO, 'src/provisioning/unreviewed-sibling-writers.generated.ts'), generate());
}
