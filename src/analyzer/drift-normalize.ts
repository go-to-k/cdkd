/**
 * Order-normalization helpers for the drift comparator.
 *
 * `cdkd drift` compares `resource.observedProperties ?? properties` (a
 * deploy-time AWS snapshot) against a later AWS read, and the comparator in
 * `drift-calculator.ts` compares arrays POSITIONALLY (no order normalization).
 * AWS does not guarantee element ordering across reads, so when AWS returns a
 * CFn tag list ({Key,Value}[]) or an AWS resource-id/ARN array (SubnetIds,
 * SecurityGroupIds, ...) in a different order between the deploy-time snapshot
 * and a later drift read, the reorder surfaces as PHANTOM drift even though
 * nothing actually changed.
 *
 * Both kinds are semantically UNORDERED sets, so we canonicalize (sort) them
 * on BOTH sides before the diff. These two passes were surfaced by dogfooding
 * the sibling cdk-real-drift (cdkrd) tool, which hit the same false-positive
 * classes against the same kind of AWS-snapshot baseline.
 *
 * Plain-string arrays and NON-tag object arrays are NOT canonicalized by the
 * two heuristic passes above, because either can be order-significant. But
 * several CFn inputs are semantically unordered sets of plain strings (FSx
 * `WindowsConfiguration.Aliases`) or of objects (ELBv2
 * `TargetGroup.Targets`), so
 * {@link canonicalizeUnorderedArraysAtPaths} sorts them at an explicit,
 * provider-declared path list only — an opt-in seam mirroring
 * `getDriftUnknownPaths` (see `ResourceProvider.getDriftUnorderedPaths`).
 * Doing it HERE rather than inside the provider's reverse-mapper is load-bearing:
 * the normalizer runs on BOTH comparison sides, so it stays correct for the
 * `properties`-fallback baseline (a resource deployed before observed-capture,
 * whose baseline is the user's TEMPLATE order). Sorting only the AWS read side
 * would manufacture drift on exactly that path.
 *
 * Every object arm below returns a NON-PLAIN object (a `Date` the raw SDK
 * readback carries, a `Uint8Array`) BY IDENTITY and rebuilds a plain one onto
 * a NULL-prototype record (issue
 * [#3121](https://github.com/go-to-k/cdkd/issues/3121), the analyzer-side
 * population of the class PR #3124 closed in `drift.ts`). A `{}` literal
 * rebuild had two consequences, both on the COMPARISON copies: an own
 * `__proto__` key (what `JSON.parse` yields from `state.json`) became the
 * rebuilt node's prototype and was dropped on BOTH sides, so a drift at that
 * key was invisible; and `Object.entries(new Date())` is `[]`, so a `Date`
 * member was flattened to `{}` before `calculateResourceDrift` could see it
 * (phantom drift against an ISO-string baseline, and `--accept` persisted the
 * `{}`). The identity return is what makes the second visible to the
 * comparator; the null-prototype target is what keeps the first an own key.
 * One layer LATER `secret-redaction.ts`'s value walk, which `--accept` runs
 * over a resource that RECORDS a secret, keeps a `Date` by identity too (issue
 * #2427), so the ISO string reaches the baseline on both kinds of resource.
 */

import { hasPlainPrototype, nullPrototypeRecord } from '../utils/own-keys.js';
import type { ScalarTypeTree } from '../provisioning/schema-scalar-coerce.js';
import { scalarChildNode, type ScalarNode } from './drift-scalar-text.js';

export function canonicalizeTagListsDeep(v: unknown): unknown {
  if (Array.isArray(v)) {
    const mapped = v.map(canonicalizeTagListsDeep);
    const allKeyed =
      mapped.length > 0 &&
      mapped.every(
        (t) => t && typeof t === 'object' && typeof (t as { Key?: unknown }).Key === 'string'
      );
    if (allKeyed) {
      return [...mapped].sort((a, b) => {
        const ka = (a as { Key: string }).Key;
        const kb = (b as { Key: string }).Key;
        if (ka !== kb) return ka < kb ? -1 : 1;
        return JSON.stringify(a) < JSON.stringify(b) ? -1 : 1;
      });
    }
    return mapped;
  }
  if (v && typeof v === 'object') {
    if (!hasPlainPrototype(v)) return v;
    const out = nullPrototypeRecord();
    for (const [k, val] of Object.entries(v as Record<string, unknown>))
      out[k] = canonicalizeTagListsDeep(val);
    return out;
  }
  return v;
}

const ID_RE = /^[a-z][a-z0-9]*-[0-9a-f]{6,}$/;
const isIdLike = (s: unknown): boolean =>
  typeof s === 'string' && (s.startsWith('arn:') || ID_RE.test(s));

/**
 * Id/ARN lists whose ORDER is configuration, per resource type
 * (go-to-k/cdkd#6761). {@link canonicalizeIdArraysDeep} sorts every list of
 * two or more ids/ARNs on BOTH comparison sides, which maps two different live
 * orders to one form — right for a set (`SubnetIds`), wrong for a list whose
 * order AWS acts on, where a reorder out of band is real drift.
 *
 * - `AWS::Lambda::Function` `Layers`: Lambda extracts the layers in list order
 *   and a later layer overwrites a file an earlier one placed at the same
 *   path, so the order decides which file the function runs. `GetFunction`
 *   returns the layers in that configured order, so both baselines (the
 *   deploy-time readback and the template) already hold it.
 * - A container's argument vector (go-to-k/cdkd#6852): `Command`,
 *   `EntryPoint` and `Args` are passed to the process in list order, so two
 *   ARN arguments swapped are a different invocation. The ECS and Batch
 *   registry schemas mark these lists `insertionOrder: true`; Lambda's
 *   `ImageConfig` and EMR's step arguments are the same exec-form vectors.
 *   The services store the vector as sent, so no baseline holds another order.
 *
 * The same table keeps a list positional that its registry schema marks
 * `insertionOrder: false` (go-to-k/cdkd#7274): `registryDriftUnorderedPaths`
 * drops every schema path an entry here matches, so a list AWS acts on in
 * order is never sorted, whichever sort would reach it. CloudFormation drift
 * compares those lists as sets, so each such entry is where CloudFormation
 * PARITY GIVES WAY to "never hide a real change": a reorder of them is a
 * different resource, and sorting would report it clean.
 *
 * - A table's column lists: Glue `Columns`, `PartitionKeys`, `SortColumns`,
 *   `BucketColumns` and the paired `SkewedColumnNames` / `SkewedColumnValues`,
 *   and the Iceberg schema, partition-spec and sort-order field lists (Glue
 *   and S3 Tables): a column's position is its position in the data files, and
 *   partition-key order is the storage layout (also a Kinesis S3 Tables
 *   destination's `PartitionFields`, and a Cassandra user-defined type's
 *   `Fields`, serialized in declared order). A CSV transformer's `Columns`
 *   (CloudWatch Logs) and a Parquet schema's `Columns` (IoT Analytics) name
 *   fields by position the same way.
 * - AppSync `PipelineConfig.Functions`: the order the pipeline runs them.
 * - DNS server lists (ECS `DnsServers` / `DnsSearchDomains`, Directory
 *   Service `DnsIpAddresses`, QuickSight `DnsResolvers`, Backup external
 *   appliance `DnsServers` / `SearchDomains`): resolvers are tried
 *   in order, the reason FSx `DnsIps` is not declared unordered either.
 * - EventBridge Scheduler's ECS `PlacementStrategy`: strategies apply in order.
 * These #7274 entries are LEAF-ONLY (`X[]`): only the list itself is kept
 * ordered, and a list nested in its elements keeps its own schema answer (an
 * SSM plan's `Stages` are engaged in order, the `Targets` inside one stage
 * together).
 * - Argument vectors the schema marks unordered (Lightsail `Command`,
 *   SageMaker `ContainerArguments`), and an SSM Incident Manager plan's
 *   `Stages`, engaged one after another.
 *
 * Entries use the {@link matchesPathPrefix} rule, and an array element inherits
 * its parent's path (`ContainerDefinitions.Command` is the `Command` of every
 * container). Add a type here only for a list AWS documents (or acts on) as
 * ordered; an entry on a set brings back the phantom reorder drift the sort
 * exists to remove.
 */
const ORDER_SIGNIFICANT_ID_ARRAY_PATHS: Readonly<Record<string, readonly string[]>> = {
  'AWS::Lambda::Function': ['Layers', 'ImageConfig.Command', 'ImageConfig.EntryPoint'],
  'AWS::ECS::TaskDefinition': [
    'ContainerDefinitions.Command',
    'ContainerDefinitions.EntryPoint',
    'ContainerDefinitions.HealthCheck.Command',
    'ContainerDefinitions.DnsServers[]',
    'ContainerDefinitions.DnsSearchDomains[]',
  ],
  'AWS::Batch::JobDefinition': [
    'ContainerProperties.Command',
    'EcsProperties.TaskProperties.Containers.Command',
    'EksProperties.PodProperties.Containers.Command',
    'EksProperties.PodProperties.Containers.Args',
    'EksProperties.PodProperties.InitContainers.Command',
    'EksProperties.PodProperties.InitContainers.Args',
    'NodeProperties.NodeRangeProperties.Container.Command',
    'NodeProperties.NodeRangeProperties.EcsProperties.TaskProperties.Containers.Command',
    'NodeProperties.NodeRangeProperties.EksProperties.PodProperties.Containers.Command',
    'NodeProperties.NodeRangeProperties.EksProperties.PodProperties.Containers.Args',
    'NodeProperties.NodeRangeProperties.EksProperties.PodProperties.InitContainers.Command',
    'NodeProperties.NodeRangeProperties.EksProperties.PodProperties.InitContainers.Args',
  ],
  'AWS::EMR::Step': ['HadoopJarStep.Args'],
  // go-to-k/cdkd#7274: schema `insertionOrder: false` lists whose order AWS acts on.
  'AWS::Glue::Table': [
    'TableInput.StorageDescriptor.Columns[]',
    'TableInput.PartitionKeys[]',
    'TableInput.StorageDescriptor.SortColumns[]',
    'TableInput.StorageDescriptor.BucketColumns[]',
    'TableInput.StorageDescriptor.SkewedInfo.SkewedColumnNames[]',
    'TableInput.StorageDescriptor.SkewedInfo.SkewedColumnValues[]',
    'OpenTableFormatInput.IcebergInput.IcebergTableInput.Schema.Fields[]',
    'OpenTableFormatInput.IcebergInput.IcebergTableInput.PartitionSpec.Fields[]',
    'OpenTableFormatInput.IcebergInput.IcebergTableInput.WriteOrder.Fields[]',
  ],
  'AWS::S3Tables::Table': [
    'IcebergMetadata.IcebergSchema.SchemaFieldList[]',
    'IcebergMetadata.IcebergSchemaV2.SchemaV2FieldList[]',
    'IcebergMetadata.IcebergPartitionSpec.Fields[]',
    'IcebergMetadata.IcebergSortOrder.Fields[]',
  ],
  'AWS::Logs::Transformer': ['TransformerConfig.Csv.Columns[]'],
  'AWS::Cassandra::Type': ['Fields[]'],
  'AWS::Kinesis::Channel': [
    'S3TablesDestinationConfiguration.S3TablesConfigurationList.PartitionSpec.PartitionFields[]',
  ],
  'AWS::IoTAnalytics::Datastore': [
    'FileFormatConfiguration.ParquetConfiguration.SchemaDefinition.Columns[]',
  ],
  'AWS::AppSync::Resolver': ['PipelineConfig.Functions[]'],
  'AWS::DirectoryService::MicrosoftAD': ['DnsIpAddresses[]'],
  'AWS::DirectoryService::SimpleAD': ['DnsIpAddresses[]'],
  'AWS::QuickSight::VPCConnection': ['DnsResolvers[]'],
  'AWS::BackupExternal::Appliance': [
    'NetworkConfiguration.DnsServers[]',
    'NetworkConfiguration.SearchDomains[]',
  ],
  'AWS::Scheduler::Schedule': ['Target.EcsParameters.PlacementStrategy[]'],
  'AWS::Lightsail::Container': ['ContainerServiceDeployment.Containers.Command[]'],
  'AWS::SageMaker::ProcessingJob': ['AppSpecification.ContainerArguments[]'],
  'AWS::SSMContacts::Plan': ['Stages[]'],
  'AWS::EMR::Cluster': [
    'Steps.HadoopJarStep.Args',
    'BootstrapActions.ScriptBootstrapAction.Args',
    'Applications.Args',
  ],
};

/**
 * The paths of `resourceType` that {@link canonicalizeIdArraysDeep} must not
 * sort. An unknown or absent type has none.
 */
export function orderSignificantIdArrayPaths(resourceType: string | undefined): readonly string[] {
  if (resourceType === undefined || !Object.hasOwn(ORDER_SIGNIFICANT_ID_ARRAY_PATHS, resourceType))
    return [];
  return ORDER_SIGNIFICANT_ID_ARRAY_PATHS[resourceType]!;
}

/**
 * Sort every array of two or more AWS ids/ARNs, except at a path in
 * `orderedPaths` (matched by {@link matchesPathPrefix}; array elements inherit
 * their parent's path, as in {@link canonicalizeUnorderedArraysAtPaths}).
 * Callers pass {@link orderSignificantIdArrayPaths} for the resource type.
 */
export function canonicalizeIdArraysDeep(
  v: unknown,
  orderedPaths: readonly string[] = []
): unknown {
  return walkIdArrays(v, '', orderedPaths);
}

function walkIdArrays(v: unknown, path: string, orderedPaths: readonly string[]): unknown {
  if (Array.isArray(v)) {
    const mapped = v.map((el) => walkIdArrays(el, path, orderedPaths));
    if (mapped.length > 1 && mapped.every(isIdLike) && !matchesPathPrefix(path, orderedPaths))
      return [...(mapped as string[])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return mapped;
  }
  if (v && typeof v === 'object') {
    if (!hasPlainPrototype(v)) return v;
    const out = nullPrototypeRecord();
    for (const [k, val] of Object.entries(v as Record<string, unknown>))
      out[k] = walkIdArrays(val, path === '' ? k : `${path}.${k}`, orderedPaths);
    return out;
  }
  return v;
}

/**
 * Suffix marking a provider-declared path entry as LEAF-ONLY — the path
 * itself, and nothing beneath it (issue
 * [#1783](https://github.com/go-to-k/cdkd/issues/1783)).
 *
 * Spelled `[]` because every real consumer is an ARRAY at the declared path
 * whose ELEMENTS must be left alone: `'GlobalSecondaryIndexes[]'` reads as
 * "the index list is an unordered set", which is exactly the claim being
 * made, while `'GlobalSecondaryIndexes'` would additionally claim it about
 * every array inside each element.
 */
export const LEAF_ONLY_PATH_SUFFIX = '[]';

/**
 * Match a dotted property path against a provider-declared path list.
 *
 * An entry matches when the path is exactly equal to it, OR when the entry is
 * a prefix followed by `.` — so a plain entry is a SUBTREE declaration:
 * `'VpcConfig'` matches `VpcConfig`, `VpcConfig.SubnetIds`, and anything
 * deeper.
 *
 * An entry ending in {@link LEAF_ONLY_PATH_SUFFIX} is LEAF-ONLY and matches
 * that one path exactly. It exists because a subtree declaration is the wrong
 * unit whenever a declared array's ELEMENTS contain a member the claim must
 * not extend to (issue [#1783](https://github.com/go-to-k/cdkd/issues/1783)):
 * `AWS::DynamoDB::Table.GlobalSecondaryIndexes` is an unordered set keyed by
 * `IndexName`, but each element carries a `KeySchema` that is order-SIGNIFICANT
 * (HASH before RANGE), and the unordered walk descends into array elements
 * giving them their parent's path — so `'GlobalSecondaryIndexes'` would sort
 * the per-index key schema too and HIDE a real key change. Declaring
 * `'GlobalSecondaryIndexes[]'` sorts the list and stops there.
 *
 * The marker is understood by BOTH provider-declared lists rather than only by
 * the one that needed it, so their spellings cannot diverge — which is the
 * whole reason this matcher is shared: `getDriftUnknownPaths` (via
 * `isIgnoredPath` in `drift-calculator.ts`) and `getDriftUnorderedPaths` (via
 * {@link canonicalizeUnorderedArraysAtPaths} below).
 *
 * A bare `'[]'` entry (empty base path) matches NOTHING. It would otherwise
 * name the root bag, which no caller can mean, and silently sorting a root
 * array is a worse answer than ignoring a malformed declaration.
 *
 * NOTE not every entry is a hand-written declaration: `drift.ts` also feeds
 * `undeclaredEmptyObservedKeys`' output (raw top-level STATE keys, issue
 * #1498) into the ignore-path list. Those are data-derived, so the marker
 * would be a misreading if a key could end in `[]` — it cannot, because a
 * CloudFormation property name is alphanumeric, so no state key reaches this
 * matcher carrying the suffix. Keep that true if the ignore-path list ever
 * gains a source with freer key syntax.
 */
export function matchesPathPrefix(path: string, entries: readonly string[]): boolean {
  for (const entry of entries) {
    if (entry.endsWith(LEAF_ONLY_PATH_SUFFIX)) {
      const leaf = entry.slice(0, -LEAF_ONLY_PATH_SUFFIX.length);
      if (leaf !== '' && path === leaf) return true;
      continue;
    }
    if (path === entry) return true;
    if (path.startsWith(`${entry}.`)) return true;
  }
  return false;
}

/**
 * Sort plain-string arrays AND object arrays found at one of the
 * provider-declared `paths`, and ONLY there. Unlike the two heuristic passes
 * above, this one is opt-in per resource type via
 * `ResourceProvider.getDriftUnorderedPaths` — a list is order-significant
 * unless the provider says otherwise.
 *
 * Paths use dot-notation for nested keys and are matched by the shared
 * {@link matchesPathPrefix} rule, the same one `getDriftUnknownPaths` uses. So
 * `'WindowsConfiguration'` covers every plain-string array in that subtree, and
 * `'WindowsConfiguration.Aliases'` covers that path and everything beneath it.
 * Append {@link LEAF_ONLY_PATH_SUFFIX} to claim the path ALONE —
 * `'GlobalSecondaryIndexes[]'` sorts that list without reaching the arrays
 * inside its elements.
 *
 * One semantic DIVERGENCE from `getDriftUnknownPaths`, required for this pass
 * to work: `isIgnoredPath` never sees a path that crosses an array, because the
 * comparator's `diffAt` compares arrays wholesale via `deepEqual` and never
 * descends into elements. This walk DOES descend into array elements, giving
 * each element its parent's path (array indices never appear in paths). So
 * `'Items.Aliases'` is meaningful here — it reaches an `Aliases` array inside
 * each element of `Items` — while being inert as an ignore-path. The divergence
 * is strictly more permissive; nothing that matches for ignore-paths fails to
 * match here.
 *
 * FOUR element shapes are sorted, each only when the array is HOMOGENEOUS in it:
 *
 * 1. every element a plain string — sorted lexically;
 * 2. every element a finite number — sorted by its text, then numerically (a registry schema's
 *    `insertionOrder: false` list of ids or ports, go-to-k/cdkd#7271);
 * 3. every element a plain object — sorted by {@link canonicalJson}, a
 *    key-order-independent serialization (issue
 *    [#1620](https://github.com/go-to-k/cdkd/issues/1620)). Key order must not
 *    participate: AWS's readback order for an object's own keys is no more
 *    guaranteed than its order for the list, so sorting on raw
 *    `JSON.stringify` would make the comparison depend on it and reintroduce
 *    the phantom drift this pass exists to remove. `ElasticLoadBalancingV2::
 *    TargetGroup.Targets` is the first consumer.
 *
 * 4. every element itself an array — an array of arrays, sorted by
 *    {@link canonicalJson} of each inner list as it stands (go-to-k/cdkd#7279).
 *
 * A MIXED array (strings and objects, or anything else) is left untouched, so
 * a mis-declared path can never reorder a heterogeneous list.
 *
 * Two path SEGMENT TOKENS name what a dotted property path cannot
 * (go-to-k/cdkd#7279), each matched one segment at a time and never by the
 * prefix rule's string compare:
 *
 * - {@link MAP_KEY_SEGMENT} (`<key>`) matches any map key, so
 *   `'Filter.<key>.Eq[]'` names the `Eq` list under every key of a
 *   `Filter` map. A key is matched as ONE segment even when it holds a `.`
 *   (a Cognito role-mapping key is a provider URL).
 * - {@link NESTED_ARRAY_SEGMENT} (`<item>`) names the elements of an array of
 *   arrays: `'Matrix.<item>[]'` is every inner list of `Matrix`. A plain entry
 *   never reaches an inner list: `'Matrix'` (subtree) or `'Matrix[]'` sorts
 *   the outer list only, so `{P: [['b','a']]}` keeps its INNER order unless an
 *   `<item>` entry declares it — the inner list's order is a separate question
 *   from its container's, and the schema answers each on its own.
 */
export function canonicalizeUnorderedArraysAtPaths(
  v: unknown,
  paths: readonly string[],
  scalarTypes?: ScalarTypeTree
): unknown {
  if (paths.length === 0) return v;
  return walkUnordered(v, '', paths, scalarTypes);
}

/**
 * Serialize a value with every object's keys emitted in sorted order, so two
 * structurally equal objects produce the same string regardless of the key
 * order they were built in. Used ONLY as a sort key — the returned string is
 * never compared for equality by the drift comparator, which keeps its own
 * `deepEqual`.
 *
 * Keys are emitted `JSON.stringify`-quoted so a key containing `:` or `,`
 * cannot forge a different object's serialization, and `undefined`-valued
 * keys are SKIPPED exactly as `JSON.stringify` drops them — one side of the
 * comparison arrives via a raw SDK response (where an absent member is
 * `undefined`) and the other via JSON round-tripped state (where it is simply
 * gone), so without the skip the same target would key two different ways.
 */
function canonicalJson(v: unknown, textScalars: boolean): string {
  if (Array.isArray(v)) return `[${v.map((el) => canonicalJson(el, textScalars)).join(',')}]`;
  if (v && typeof v === 'object') {
    const bag = v as Record<string, unknown>;
    const entries = Object.keys(bag)
      .filter((k) => bag[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(bag[k], textScalars)}`);
    return `{${entries.join(',')}}`;
  }
  // go-to-k/cdkd#8430: with `textScalars`, a number or boolean keys as its
  // text, so an element holding `"604800"` sorts where its `604800` twin does.
  if (textScalars && (typeof v === 'number' || typeof v === 'boolean')) {
    return JSON.stringify(String(v));
  }
  return JSON.stringify(v) ?? 'null';
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const isPlainObjectElement = (el: unknown): boolean =>
  el !== null && typeof el === 'object' && !Array.isArray(el);

/** A path segment matching any map key (go-to-k/cdkd#7279). */
export const MAP_KEY_SEGMENT = '<key>';
/** A path segment naming an element of an array of arrays (go-to-k/cdkd#7279). */
export const NESTED_ARRAY_SEGMENT = '<item>';

/** The declared paths split for the walk: plain ones, and token ones as segments. */
interface UnorderedMatcher {
  /** A sent side's schema scalar tree: a typed list of mixed spellings sorts too. */
  readonly scalarTypes?: ScalarTypeTree | undefined;
  readonly plain: readonly string[];
  readonly tokened: ReadonlyArray<{
    readonly segments: readonly string[];
    readonly leafOnly: boolean;
  }>;
}

function unorderedMatcher(
  paths: readonly string[],
  scalarTypes?: ScalarTypeTree
): UnorderedMatcher {
  const plain: string[] = [];
  const tokened: Array<{ segments: string[]; leafOnly: boolean }> = [];
  for (const entry of paths) {
    const leafOnly = entry.endsWith(LEAF_ONLY_PATH_SUFFIX);
    const base = leafOnly ? entry.slice(0, -LEAF_ONLY_PATH_SUFFIX.length) : entry;
    const segments = base.split('.');
    if (segments.includes(MAP_KEY_SEGMENT) || segments.includes(NESTED_ARRAY_SEGMENT)) {
      tokened.push({ segments, leafOnly });
    } else plain.push(entry);
  }
  return { plain, tokened, scalarTypes };
}

/**
 * Whether the walk position matches a declared path. `nested` is true inside
 * an array of arrays, where only `<item>` entries reach (see the docstring).
 */
function matchesUnordered(
  path: string,
  segments: readonly string[],
  nested: boolean,
  m: UnorderedMatcher
): boolean {
  if (!nested && matchesPathPrefix(path, m.plain)) return true;
  for (const entry of m.tokened) {
    const n = entry.segments.length;
    if (entry.leafOnly ? segments.length !== n : segments.length < n) continue;
    // A subtree entry, like a plain one, never reaches an inner list below it.
    if (!entry.leafOnly && segments.slice(n).includes(NESTED_ARRAY_SEGMENT)) continue;
    let ok = true;
    for (let i = 0; i < n && ok; i++) {
      const want = entry.segments[i]!;
      const got = segments[i]!;
      ok = want === MAP_KEY_SEGMENT ? got !== NESTED_ARRAY_SEGMENT : want === got;
    }
    if (ok) return true;
  }
  return false;
}

function walkUnordered(
  v: unknown,
  path: string,
  paths: readonly string[],
  scalarTypes?: ScalarTypeTree
): unknown {
  return walkUnorderedAt(
    v,
    path,
    path === '' ? [] : path.split('.'),
    false,
    unorderedMatcher(paths, scalarTypes)
  );
}

/**
 * Whether the type's schema types the elements of the list at `segments`
 * (property names, list levels implied) as ONE scalar (go-to-k/cdkd#8430).
 */
function typedScalarList(tree: ScalarTypeTree | undefined, segments: readonly string[]): boolean {
  let node: ScalarNode = tree;
  for (const segment of segments) {
    if (segment === NESTED_ARRAY_SEGMENT) {
      // An element of an array of arrays: one list level down.
      node = scalarChildNode(node, '[]');
      if (node === undefined) return false;
      continue;
    }
    const direct = scalarChildNode(node, segment);
    node = direct !== undefined ? direct : scalarChildNode(scalarChildNode(node, '[]'), segment);
    if (node === undefined) return false;
  }
  return typeof scalarChildNode(node, '[]') === 'string';
}

function walkUnorderedAt(
  v: unknown,
  path: string,
  segments: readonly string[],
  nested: boolean,
  m: UnorderedMatcher
): unknown {
  if (Array.isArray(v)) {
    // Array elements inherit the parent path (indices never appear in paths);
    // an element that is itself an array is an `<item>` (see the docstring).
    const mapped = v.map((el) =>
      Array.isArray(el)
        ? m.tokened.length === 0
          ? el
          : walkUnorderedAt(el, path, [...segments, NESTED_ARRAY_SEGMENT], true, m)
        : walkUnorderedAt(el, path, segments, nested, m)
    );
    if (mapped.length > 1 && matchesUnordered(path, segments, nested, m)) {
      if (mapped.every((el) => typeof el === 'string'))
        return [...(mapped as string[])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      // go-to-k/cdkd#8430: numbers by their text, as a string list is, so
      // `["2", "10"]` and `[2, 10]` pair alike.
      if (mapped.every((el) => typeof el === 'number' && Number.isFinite(el)))
        return [...(mapped as number[])].sort((a, b) => compareText(String(a), String(b)) || a - b);
      // A list the schema types as one scalar, spelled partly as strings on
      // a sent side (`[2, "10"]` against the read's `[2, 10]`): by text, then
      // type. Off the tree a mixed list keeps its order.
      if (
        mapped.every(
          (el) => typeof el === 'string' || (typeof el === 'number' && Number.isFinite(el))
        ) &&
        typedScalarList(m.scalarTypes, segments)
      ) {
        return [...(mapped as Array<string | number>)].sort(
          (a, b) => compareText(String(a), String(b)) || compareText(typeof a, typeof b)
        );
      }
      if (mapped.every(isPlainObjectElement) || mapped.every((el) => Array.isArray(el))) {
        // Scalars keyed by their text first (go-to-k/cdkd#8430), then by type,
        // so twins differing only in a scalar's type still sort apart.
        const keyed = mapped.map((el) => ({
          el,
          key: canonicalJson(el, true),
          tie: canonicalJson(el, false),
        }));
        keyed.sort((a, b) => compareText(a.key, b.key) || compareText(a.tie, b.tie));
        return keyed.map((k) => k.el);
      }
    }
    return mapped;
  }
  if (v && typeof v === 'object') {
    if (!hasPlainPrototype(v)) return v;
    const out = nullPrototypeRecord();
    for (const [k, val] of Object.entries(v as Record<string, unknown>))
      out[k] = walkUnorderedAt(val, path === '' ? k : `${path}.${k}`, [...segments, k], nested, m);
    return out;
  }
  return v;
}
