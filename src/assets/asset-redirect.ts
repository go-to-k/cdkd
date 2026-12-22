import { readFileSync } from 'node:fs';
import type {
  AssetManifest,
  DockerImageAsset,
  DockerImageAssetDestination,
  FileAsset,
  FileAssetDestination,
} from '../types/assets.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { S3StateBackend } from '../state/s3-state-backend.js';
import { AssetModeResolver, type BootstrapMarker } from './asset-storage.js';
import type { AssetMode } from './asset-storage/marker.js';
import { parseAssetManifestBody, publishableFileAssetEntries } from './asset-manifest-loader.js';
import { derivePartitionAndUrlSuffix } from '../utils/aws-partition.js';
import { escapeRegExp } from '../utils/regexp.js';
import { awsClientDefaults } from '../utils/aws-client-defaults.js';

export interface AssetRedirectEntry {
  source: string;
  target: string;
}

export interface AssetRedirectMap {
  buckets: Map<string, string>;
  repos: Map<string, string>;
  entries: AssetRedirectEntry[];
  accountId: string;
  region: string;
  partition: string;
}

export function flattenAssetPlaceholders(
  value: string,
  accountId: string,
  region: string,
  partition = 'aws'
): string {
  return value
    .replace(/\$\{AWS::AccountId\}/g, accountId)
    .replace(/\$\{AWS::Region\}/g, region)
    .replace(/\$\{AWS::Partition\}/g, partition);
}

export function isDefaultBootstrapBucketName(
  name: string,
  accountId: string,
  region: string
): boolean {
  return new RegExp(`^cdk-[a-z0-9]+-assets-${accountId}-${escapeRegExp(region)}$`).test(name);
}

export function isDefaultBootstrapRepoName(
  name: string,
  accountId: string,
  region: string
): boolean {
  return new RegExp(`^cdk-[a-z0-9]+-container-assets-${accountId}-${escapeRegExp(region)}$`).test(
    name
  );
}

/**
 * Template assets must contribute destinations even if unpublished: the parent's TemplateURL must
 * be rewritten too.
 */
export function buildAssetRedirectMap(
  manifest: AssetManifest,
  marker: BootstrapMarker,
  accountId: string,
  region: string,
  partition = 'aws'
): AssetRedirectMap {
  const buckets = new Map<string, string>();
  const repos = new Map<string, string>();
  const sources = new Map<string, string>();

  const addForms = (rawName: string, flattened: string, target: string): void => {
    sources.set(flattened, target);
    if (rawName !== flattened) sources.set(rawName, target);
    // Mixed literal/placeholder forms must be covered, or they survive the rewrite and fail the
    // post-resolution audit.
    const suffixRe = new RegExp(`-${accountId}-${escapeRegExp(region)}$`);
    for (const suffix of [
      '-${AWS::AccountId}-${AWS::Region}',
      `-\${AWS::AccountId}-${region}`,
      `-${accountId}-\${AWS::Region}`,
    ]) {
      const form = flattened.replace(suffixRe, suffix);
      if (form !== flattened) sources.set(form, target);
    }
  };

  const destTargetsDeployRegion = (dest: FileAssetDestination | DockerImageAssetDestination) => {
    if (!dest.region) return true;
    return flattenAssetPlaceholders(dest.region, accountId, region, partition) === region;
  };

  for (const asset of Object.values(manifest.files ?? {})) {
    for (const dest of Object.values(asset.destinations ?? {})) {
      if (!destTargetsDeployRegion(dest)) continue;
      const flattened = flattenAssetPlaceholders(dest.bucketName, accountId, region, partition);
      if (!isDefaultBootstrapBucketName(flattened, accountId, region)) continue;
      buckets.set(flattened, marker.assetBucket);
      addForms(dest.bucketName, flattened, marker.assetBucket);
    }
  }

  for (const asset of Object.values(manifest.dockerImages ?? {})) {
    for (const dest of Object.values(asset.destinations ?? {})) {
      if (!destTargetsDeployRegion(dest)) continue;
      const flattened = flattenAssetPlaceholders(dest.repositoryName, accountId, region, partition);
      if (!isDefaultBootstrapRepoName(flattened, accountId, region)) continue;
      repos.set(flattened, marker.containerRepo);
      addForms(dest.repositoryName, flattened, marker.containerRepo);
    }
  }

  // Longest source first so a shorter prefix name never partially eats a longer one.
  const entries = [...sources.entries()]
    .map(([source, target]) => ({ source, target }))
    .sort((a, b) => b.source.length - a.source.length);

  return { buckets, repos, entries, accountId, region, partition };
}

/**
 * A trailing `.` must count as a boundary for virtual-host URLs
 * (`<bucket>.s3.<region>.amazonaws.com`).
 */
function buildBoundaryRegex(source: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9_.-])${escapeRegExp(source)}(?![A-Za-z0-9_-])`, 'g');
}

function rewriteString(value: string, map: AssetRedirectMap, counter: { n: number }): string {
  let result = value;
  for (const { source, target } of map.entries) {
    if (!result.includes(source)) continue;
    const re = buildBoundaryRegex(source);
    result = result.replace(re, () => {
      counter.n++;
      return target;
    });
  }
  return result;
}

function containsAnySource(value: string, map: AssetRedirectMap): boolean {
  for (const { source } of map.entries) {
    if (!value.includes(source)) continue;
    if (buildBoundaryRegex(source).test(value)) return true;
  }
  return false;
}

const FOLDABLE_PSEUDO_PARAMS = new Set([
  'AWS::AccountId',
  'AWS::Region',
  'AWS::Partition',
  'AWS::URLSuffix',
]);

function evaluatePseudoParam(name: string, map: AssetRedirectMap): string {
  switch (name) {
    case 'AWS::AccountId':
      return map.accountId;
    case 'AWS::Region':
      return map.region;
    case 'AWS::Partition':
      // Derive from region: map.partition is always 'aws'.
      return derivePartitionAndUrlSuffix(map.region).partition;
    case 'AWS::URLSuffix':
      return derivePartitionAndUrlSuffix(map.region).urlSuffix;
    default:
      throw new Error(`Not a foldable pseudo parameter: ${name}`);
  }
}

function foldablePartValue(part: unknown, map: AssetRedirectMap): string | undefined {
  if (typeof part === 'string') return part;
  if (part !== null && typeof part === 'object' && !Array.isArray(part)) {
    const keys = Object.keys(part as Record<string, unknown>);
    if (keys.length === 1 && keys[0] === 'Ref') {
      const ref = (part as Record<string, unknown>)['Ref'];
      if (typeof ref === 'string' && FOLDABLE_PSEUDO_PARAMS.has(ref)) {
        return evaluatePseudoParam(ref, map);
      }
    }
  }
  return undefined;
}

function foldAndRewriteJoinParts(
  delimiter: string,
  parts: unknown[],
  map: AssetRedirectMap,
  counter: { n: number }
): unknown[] {
  const out: unknown[] = [];
  let changed = false;
  let i = 0;
  while (i < parts.length) {
    const folded = foldablePartValue(parts[i], map);
    if (folded === undefined) {
      out.push(parts[i]);
      i++;
      continue;
    }
    const runValues: string[] = [folded];
    let j = i + 1;
    for (; j < parts.length; j++) {
      const v = foldablePartValue(parts[j], map);
      if (v === undefined) break;
      runValues.push(v);
    }
    const literal = runValues.join(delimiter);
    if (j - i > 1 && containsAnySource(literal, map)) {
      out.push(rewriteString(literal, map, counter));
      changed = true;
    } else {
      for (let k = i; k < j; k++) out.push(parts[k]);
    }
    i = j;
  }
  return changed ? out : parts;
}

function rewriteNode(node: unknown, map: AssetRedirectMap, counter: { n: number }): unknown {
  if (typeof node === 'string') {
    return rewriteString(node, map, counter);
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      node[i] = rewriteNode(node[i], map, counter);
    }
    return node;
  }
  if (node !== null && typeof node === 'object') {
    const obj = node as Record<string, unknown>;
    const joinArgs = obj['Fn::Join'];
    if (
      Object.keys(obj).length === 1 &&
      Array.isArray(joinArgs) &&
      joinArgs.length === 2 &&
      typeof joinArgs[0] === 'string' &&
      Array.isArray(joinArgs[1])
    ) {
      const foldedParts = foldAndRewriteJoinParts(
        joinArgs[0],
        joinArgs[1] as unknown[],
        map,
        counter
      );
      obj['Fn::Join'] = [joinArgs[0], rewriteNode(foldedParts, map, counter)];
      return obj;
    }
    for (const key of Object.keys(obj)) {
      obj[key] = rewriteNode(obj[key], map, counter);
    }
    return obj;
  }
  return node;
}

export function rewriteTemplateAssetReferences(
  template: CloudFormationTemplate,
  map: AssetRedirectMap
): number {
  if (map.entries.length === 0) return 0;
  const counter = { n: 0 };
  rewriteNode(template, map, counter);
  return counter.n;
}

export interface UnrewrittenAssetReference {
  path: string;
  source: string;
}

function auditNode(
  node: unknown,
  map: AssetRedirectMap,
  path: string,
  findings: UnrewrittenAssetReference[]
): void {
  if (typeof node === 'string') {
    for (const { source } of map.entries) {
      if (!node.includes(source)) continue;
      if (buildBoundaryRegex(source).test(node)) {
        findings.push({ path, source });
        return;
      }
    }
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((item, i) => auditNode(item, map, `${path}[${i}]`, findings));
    return;
  }
  if (node !== null && typeof node === 'object') {
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      auditNode(value, map, path ? `${path}.${key}` : key, findings);
    }
  }
}

export function findUnrewrittenAssetReferences(
  resolvedProperties: Record<string, unknown>,
  map: AssetRedirectMap
): UnrewrittenAssetReference[] {
  const findings: UnrewrittenAssetReference[] = [];
  auditNode(resolvedProperties, map, '', findings);
  return findings;
}

export function redirectFileAsset(asset: FileAsset, map: AssetRedirectMap): FileAsset {
  let changed = false;
  const destinations: Record<string, FileAssetDestination> = {};
  for (const [id, dest] of Object.entries(asset.destinations ?? {})) {
    const flattened = flattenAssetPlaceholders(
      dest.bucketName,
      map.accountId,
      map.region,
      map.partition
    );
    const target = map.buckets.get(flattened);
    if (target && destRegionMatches(dest, map)) {
      destinations[id] = { ...dest, bucketName: target };
      changed = true;
    } else {
      destinations[id] = dest;
    }
  }
  return changed ? { ...asset, destinations } : asset;
}

export function redirectDockerAsset(
  asset: DockerImageAsset,
  map: AssetRedirectMap
): DockerImageAsset {
  let changed = false;
  const destinations: Record<string, DockerImageAssetDestination> = {};
  for (const [id, dest] of Object.entries(asset.destinations ?? {})) {
    const flattened = flattenAssetPlaceholders(
      dest.repositoryName,
      map.accountId,
      map.region,
      map.partition
    );
    const target = map.repos.get(flattened);
    if (target && destRegionMatches(dest, map)) {
      destinations[id] = { ...dest, repositoryName: target };
      changed = true;
    } else {
      destinations[id] = dest;
    }
  }
  return changed ? { ...asset, destinations } : asset;
}

function destRegionMatches(
  dest: FileAssetDestination | DockerImageAssetDestination,
  map: AssetRedirectMap
): boolean {
  if (!dest.region) return true;
  return (
    flattenAssetPlaceholders(dest.region, map.accountId, map.region, map.partition) === map.region
  );
}

/** Non-ENOENT errors must propagate: a corrupt manifest is not "no assets". */
export function loadPublishableAssetManifest(manifestPath: string): AssetManifest | null {
  let raw: string;
  try {
    raw = readFileSync(manifestPath, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const manifest = parseAssetManifestBody(raw, manifestPath);
  const publishableFiles = publishableFileAssetEntries(manifest, manifestPath).length;
  const dockerImages = Object.keys(manifest.dockerImages ?? {}).length;
  if (publishableFiles + dockerImages === 0) return null;
  return manifest;
}

export function createAssetRedirectResolver(
  opts: LazyAssetModeOptions,
  context: LazyAssetModeContext = createLazyAssetModeContext(opts)
): (manifestPath: string | undefined, region: string) => Promise<AssetRedirectMap | undefined> {
  return async (manifestPath, region) => {
    if (opts.useCdkBootstrapAssets || !manifestPath) return undefined;
    const manifest = loadPublishableAssetManifest(manifestPath);
    if (!manifest) return undefined;
    const accountId = await context.accountId();
    const mode = await context.resolveMode(region);
    if (mode.mode !== 'cdkd-assets') return undefined;
    const map = buildAssetRedirectMap(manifest, mode.marker, accountId, region);
    return map.entries.length > 0 ? map : undefined;
  };
}

export interface LazyAssetModeOptions {
  stateBackend: S3StateBackend;
  stsRegion: string;
  profile?: string;
  useCdkBootstrapAssets?: boolean;
  suppressLegacyNotice?: boolean;
}

export interface LazyAssetModeContext {
  accountId: () => Promise<string>;
  resolveMode: (region: string) => Promise<AssetMode>;
}

export function createLazyAssetModeContext(opts: LazyAssetModeOptions): LazyAssetModeContext {
  let accountIdPromise: Promise<string> | undefined;
  let modeResolver: AssetModeResolver | undefined;

  const accountId = (): Promise<string> => {
    accountIdPromise ??= (async () => {
      const { STSClient, GetCallerIdentityCommand } = await import('@aws-sdk/client-sts');
      const stsClient = new STSClient({
        ...awsClientDefaults({ profile: opts.profile }),
        region: opts.stsRegion,
        ...(opts.profile && { profile: opts.profile }),
      });
      try {
        const identity = await stsClient.send(new GetCallerIdentityCommand({}));
        return identity.Account!;
      } finally {
        stsClient.destroy();
      }
    })();
    return accountIdPromise;
  };

  const resolveMode = async (region: string): Promise<AssetMode> => {
    if (opts.useCdkBootstrapAssets) return { mode: 'legacy' };
    modeResolver ??= new AssetModeResolver(opts.stateBackend, await accountId(), {
      ...(opts.profile && { profile: opts.profile }),
      ...(opts.suppressLegacyNotice && { suppressLegacyNotice: true }),
    });
    return modeResolver.resolve(region);
  };

  return { accountId, resolveMode };
}
