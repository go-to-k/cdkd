/**
 * Return non-plain objects by identity and rebuild on null prototypes, or `Date` flattens to `{}`
 * and `__proto__` drops.
 */

import { hasPlainPrototype, nullPrototypeRecord } from '../utils/own-keys.js';
import {
  scalarChildNode,
  scalarItemNode,
  schemaTypeOf,
  type ScalarNode,
  type ScalarNodeTree,
} from './drift-scalar-text.js';

export function canonicalizeTagListsDeep(
  v: unknown,
  orderedPaths: readonly string[] = [],
  path = ''
): unknown {
  if (Array.isArray(v)) {
    const mapped = v.map((el) => canonicalizeTagListsDeep(el, orderedPaths, path));
    const allKeyed =
      !matchesPathPrefix(path, orderedPaths) &&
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
      out[k] = canonicalizeTagListsDeep(val, orderedPaths, path === '' ? k : `${path}.${k}`);
    return out;
  }
  return v;
}

const ID_RE = /^[a-z][a-z0-9]*-[0-9a-f]{6,}$/;
const isIdLike = (s: unknown): boolean =>
  typeof s === 'string' && (s.startsWith('arn:') || ID_RE.test(s));

/**
 * Lists AWS acts on in order, never sorted even if the schema says unordered. Adding a set here
 * causes phantom reorder drift.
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
    'RetryStrategy.EvaluateOnExit[]',
  ],
  'AWS::EMR::Step': ['HadoopJarStep.Args'],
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
  'AWS::Cognito::IdentityPoolRoleAttachment': ['RoleMappings.<key>.RulesConfiguration.Rules[]'],
  'AWS::EntityResolution::IdMappingWorkflow': ['IdMappingTechniques.RuleBasedProperties.Rules[]'],
  'AWS::EntityResolution::IdNamespace': ['IdMappingWorkflowProperties.RuleBasedProperties.Rules[]'],
  'AWS::EntityResolution::MatchingWorkflow': [
    'ResolutionTechniques.RuleBasedProperties.Rules[]',
    'ResolutionTechniques.RuleConditionProperties.Rules[]',
  ],
  'AWS::FraudDetector::Detector': ['Rules[]'],
  'AWS::Lightsail::Distribution': ['CacheBehaviors[]'],
  'AWS::CloudFront::Distribution': [
    'DistributionConfig.CacheBehaviors[]',
    'DistributionConfig.OriginGroups.Items.Members.Items[]',
  ],
  'AWS::ECS::Service': ['PlacementStrategies[]'],
  'AWS::Logs::Transformer': [
    'TransformerConfig[]',
    'TransformerConfig.Csv.Columns[]',
    'TransformerConfig.AddKeys.Entries[]',
    'TransformerConfig.DateTimeConverter.MatchPatterns[]',
    'TransformerConfig.CopyValue.Entries[]',
    'TransformerConfig.MoveKeys.Entries[]',
    'TransformerConfig.RenameKeys.Entries[]',
    'TransformerConfig.SplitString.Entries[]',
    'TransformerConfig.SubstituteString.Entries[]',
    'TransformerConfig.TypeConverter.Entries[]',
  ],
  'AWS::ObservabilityAdmin::OrganizationTelemetryRule': [
    'Rule.DestinationConfiguration.WAFLoggingParameters.LoggingFilter.Filters[]',
  ],
  'AWS::ObservabilityAdmin::TelemetryRule': [
    'Rule.DestinationConfiguration.WAFLoggingParameters.LoggingFilter.Filters[]',
  ],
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
  'AWS::SageMaker::Model': ['Containers[]'],
  'AWS::SageMaker::ProcessingJob': [
    'AppSpecification.ContainerArguments[]',
    'AppSpecification.ContainerEntrypoint[]',
  ],
  'AWS::SSMContacts::Plan': ['Stages[]'],
  // AWS returns the definition text as it was sent.
  'AWS::StepFunctions::StateMachine': ['Definition'],
  'AWS::EMR::Cluster': [
    'Steps.HadoopJarStep.Args',
    'BootstrapActions.ScriptBootstrapAction.Args',
    'Applications.Args',
  ],
};

export function orderSignificantIdArrayPaths(resourceType: string | undefined): readonly string[] {
  if (resourceType === undefined || !Object.hasOwn(ORDER_SIGNIFICANT_ID_ARRAY_PATHS, resourceType))
    return [];
  return ORDER_SIGNIFICANT_ID_ARRAY_PATHS[resourceType]!;
}

export function canonicalizeIdArraysDeep(
  v: unknown,
  orderedPaths: readonly string[] = []
): unknown {
  return walkIdArrays(v, '', orderedPaths);
}

export function isSortedIdArray(
  list: readonly unknown[],
  path: string,
  orderedPaths: readonly string[]
): boolean {
  return list.length > 1 && list.every(isIdLike) && !matchesPathPrefix(path, orderedPaths);
}

function walkIdArrays(v: unknown, path: string, orderedPaths: readonly string[]): unknown {
  if (Array.isArray(v)) {
    const mapped = v.map((el) => walkIdArrays(el, path, orderedPaths));
    if (isSortedIdArray(mapped, path, orderedPaths))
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

export const LEAF_ONLY_PATH_SUFFIX = '[]';

/**
 * A plain entry covers the whole subtree; a `[]` suffix matches that path only, leaving lists
 * inside its elements unsorted.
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

export function canonicalizeUnorderedArraysAtPaths(
  v: unknown,
  paths: readonly string[],
  scalarTypes?: ScalarNodeTree
): unknown {
  if (paths.length === 0) return v;
  return walkUnordered(v, '', paths, scalarTypes);
}

function canonicalJson(v: unknown, textScalars: boolean, emptyLists = true): string {
  if (Array.isArray(v))
    return `[${v.map((el) => canonicalJson(el, textScalars, emptyLists)).join(',')}]`;
  if (v && typeof v === 'object') {
    const bag = v as Record<string, unknown>;
    const entries = Object.keys(bag)
      .filter((k) => bag[k] !== undefined && (emptyLists || !isEmptyList(bag[k])))
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(bag[k], textScalars, emptyLists)}`);
    return `{${entries.join(',')}}`;
  }
  if (textScalars && (typeof v === 'number' || typeof v === 'boolean')) {
    return JSON.stringify(String(v));
  }
  return JSON.stringify(v) ?? 'null';
}

const isEmptyList = (v: unknown): boolean => Array.isArray(v) && v.length === 0;

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const isPlainObjectElement = (el: unknown): boolean =>
  el !== null && typeof el === 'object' && !Array.isArray(el);

export const MAP_KEY_SEGMENT = '<key>';
export const NESTED_ARRAY_SEGMENT = '<item>';

interface UnorderedMatcher {
  readonly scalarTypes?: ScalarNodeTree | undefined;
  readonly plain: readonly string[];
  readonly tokened: ReadonlyArray<{
    readonly segments: readonly string[];
    readonly leafOnly: boolean;
  }>;
}

export function unorderedMatcher(
  paths: readonly string[],
  scalarTypes?: ScalarNodeTree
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

export function matchesUnordered(
  path: string,
  segments: readonly string[],
  nested: boolean,
  m: UnorderedMatcher
): boolean {
  if (!nested && matchesPathPrefix(path, m.plain)) return true;
  for (const entry of m.tokened) {
    const n = entry.segments.length;
    if (entry.leafOnly ? segments.length !== n : segments.length < n) continue;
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
  scalarTypes?: ScalarNodeTree
): unknown {
  return walkUnorderedAt(
    v,
    path,
    path === '' ? [] : path.split('.'),
    false,
    unorderedMatcher(paths, scalarTypes)
  );
}

function typedScalarList(tree: ScalarNodeTree | undefined, segments: readonly string[]): boolean {
  let node: ScalarNode = tree;
  for (const segment of segments) {
    if (segment === NESTED_ARRAY_SEGMENT) {
      node = scalarItemNode(node);
      if (node === undefined) return false;
      continue;
    }
    const direct = scalarChildNode(node, segment);
    node = direct !== undefined ? direct : scalarChildNode(scalarItemNode(node), segment);
    if (node === undefined) return false;
  }
  return schemaTypeOf(scalarItemNode(node)) !== undefined;
}

function walkUnorderedAt(
  v: unknown,
  path: string,
  segments: readonly string[],
  nested: boolean,
  m: UnorderedMatcher
): unknown {
  if (Array.isArray(v)) {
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
      if (mapped.every((el) => typeof el === 'number' && Number.isFinite(el)))
        return [...(mapped as number[])].sort((a, b) => compareText(String(a), String(b)) || a - b);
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
        const keyed = mapped.map((el) => ({
          el,
          // First without the empty lists AWS fills into some elements, so both sides pair up.
          filled: canonicalJson(el, true, false),
          key: canonicalJson(el, true),
          tie: canonicalJson(el, false),
        }));
        keyed.sort(
          (a, b) =>
            compareText(a.filled, b.filled) ||
            compareText(a.key, b.key) ||
            compareText(a.tie, b.tie)
        );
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
