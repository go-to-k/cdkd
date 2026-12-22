import { readFile } from 'fs/promises';
import { basename, dirname, isAbsolute, normalize, resolve } from 'path';
import type { AssetManifest, DockerImageAsset, FileAsset } from '../types/assets.js';
import { displayStackName, safeMsg } from '../utils/display-safe.js';
import {
  absoluteAssemblyPathEscape,
  displayAssemblyPath,
  namesTheSameDirectory,
  renderAssemblyPathEscape,
  resolveAssemblyPath,
} from '../utils/assembly-path.js';
import { warnAbsoluteAssetPath, warnWholeAssemblyAsSource } from './absolute-asset-path-warning.js';
import { getLogger } from '../utils/logger.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import {
  describeJsonParseFailure,
  parseFailureDebugDetail,
  utf8ByteLength,
} from '../utils/json-parse-failure.js';

export interface FileAssetResolveOptions {
  /**
   * Stage assets are staged in the app outdir, not the Stage manifest dir, so source.path is
   * `../asset.<hash>`; bound to the app outdir.
   */
  assetOutdir: string;
  sink: string;
}

/**
 * Absolute source.path must be honoured (`cdk synth --no-staging` emits it); the warning is its
 * only guard. Relative paths stay contained.
 */
export function resolveFileAssetSourcePath(
  manifestDir: string,
  asset: FileAsset,
  opts: FileAssetResolveOptions
): string {
  const { assetOutdir, sink } = opts;
  if (isAbsolute(asset.source.path)) {
    const absolute = resolve(asset.source.path);
    const escape = absoluteAssemblyPathEscape(assetOutdir, absolute);
    if (escape !== undefined) {
      warnAbsoluteAssetPath({
        subject: `File asset ${displayAssemblyPath(asset.displayName)}`,
        field: 'source.path',
        absolute,
        escape,
        sink,
      });
    } else if (namesTheSameDirectory(assetOutdir, absolute)) {
      // namesTheSameDirectory, never `===`: the escape check treats a second spelling of the bound
      // as inside.
      warnWholeAssemblyAsSource({
        subject: `File asset ${displayAssemblyPath(asset.displayName)}`,
        field: 'source.path',
        outdir: absolute,
        sink,
      });
    }
    return absolute;
  }
  const resolved = resolveAssemblyPath(manifestDir, asset.source.path, {
    containWithin: assetOutdir,
  });
  // A file asset's source is a directory, so naming the bound itself (`.`) is accepted here, but
  // must warn: the whole cdk.out gets uploaded.
  if (!resolved.contained && namesTheSameDirectory(assetOutdir, resolved.path)) {
    warnWholeAssemblyAsSource({
      subject: `File asset ${displayAssemblyPath(asset.displayName)}`,
      field: 'source.path',
      outdir: resolved.path,
      sink,
    });
    return resolved.path;
  }
  if (!resolved.contained) {
    throw new Error(
      `File asset ${displayAssemblyPath(asset.displayName)} has ` +
        `source.path=${displayAssemblyPath(asset.source.path)} which ` +
        `${renderAssemblyPathEscape(resolved, assetOutdir, 'publish it')}`
    );
  }
  return resolved.path;
}

const ASSET_MANIFEST_SUFFIX = '.assets.json';

export function stackTemplateFileBeside(manifestPath: string): string | undefined {
  const name = basename(manifestPath);
  if (!name.endsWith(ASSET_MANIFEST_SUFFIX) || name === ASSET_MANIFEST_SUFFIX) return undefined;
  return `${name.slice(0, -ASSET_MANIFEST_SUFFIX.length)}.template.json`;
}

/**
 * Only the stack's own and nested templates go unpublished; Service Catalog product templates and
 * ASL .json must still be uploaded.
 */
export function isTemplateCdkdDeploysItself(
  sourcePath: string,
  manifestPath: string | undefined
): boolean {
  if (sourcePath.endsWith('.nested.template.json')) return true;
  if (manifestPath === undefined) return false;
  const own = stackTemplateFileBeside(manifestPath);
  return own !== undefined && normalize(sourcePath) === own;
}

export function publishableFileAssetEntries(
  manifest: AssetManifest,
  manifestPath: string | undefined
): Array<[string, FileAsset]> {
  return Object.entries(manifest.files ?? {}).filter(
    ([, asset]) => !isTemplateCdkdDeploysItself(asset.source.path, manifestPath)
  );
}

/** V8's SyntaxError quotes the manifest: no cause on the rethrow, V8 text to debug only. */
export function parseAssetManifestBody(content: string, manifestPath: string): AssetManifest {
  try {
    return JSON.parse(content) as AssetManifest;
  } catch (err) {
    getLogger()
      .child('AssetManifestLoader')
      .debug(
        safeMsg`Asset manifest ${manifestPath} failed to parse: ${parseFailureDebugDetail(err)}`
      );
    throw new Error(
      `Failed to load asset manifest from ${manifestPath}: ` +
        `${describeJsonParseFailure(err, utf8ByteLength(content))}`
    );
  }
}

export class AssetManifestLoader {
  private logger = getLogger().child('AssetManifestLoader');

  /** Under a cdk.Stage the manifest is named after the artifact id, not the stack name. */
  async loadStackManifest(
    stack: { stackName: string; assetManifestPath?: string | undefined },
    fallbackDir: string
  ): Promise<AssetManifest | null> {
    if (stack.assetManifestPath) {
      return this.loadManifest(
        dirname(stack.assetManifestPath),
        stack.stackName,
        basename(stack.assetManifestPath)
      );
    }
    return this.loadManifest(fallbackDir, stack.stackName);
  }

  async loadManifest(
    cdkOutputDir: string,
    stackName: string,
    fileName = `${stackName}.assets.json`
  ): Promise<AssetManifest | null> {
    // stackName is assembly-supplied and becomes a filename, so it must be contained.
    const resolved = resolveAssemblyPath(cdkOutputDir, fileName);
    if (!resolved.contained) {
      throw new Error(
        `Asset manifest for stack ${displayStackName(stackName)} ` +
          `${renderAssemblyPathEscape(resolved, cdkOutputDir)}`
      );
    }
    const manifestPath = resolved.path;

    let content: string | undefined;
    try {
      this.logger.debug(`Loading asset manifest from: ${manifestPath}`);
      content = await readFile(manifestPath, 'utf-8');
      const manifest = JSON.parse(content) as AssetManifest;

      this.logger.debug(
        `Loaded asset manifest: ${Object.keys(manifest.files).length} file assets, ` +
          `${Object.keys(manifest.dockerImages).length} docker image assets`
      );

      return manifest;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.logger.debug(`Asset manifest not found: ${manifestPath}`);
        return null;
      }

      // V8's SyntaxError quotes the manifest: keep its text out of the message, debug only.
      if (error instanceof SyntaxError && content !== undefined) {
        this.logger.debug(
          safeMsg`Asset manifest ${manifestPath} failed to parse: ${parseFailureDebugDetail(error)}`
        );
        throw new Error(
          `Failed to load asset manifest from ${manifestPath}: ` +
            `${describeJsonParseFailure(error, utf8ByteLength(content))}`
        );
      }
      throw new Error(
        `Failed to load asset manifest from ${manifestPath}: ${describeAwsFailure(error).detail}`
      );
    }
  }

  getFileAssets(manifest: AssetManifest, manifestPath: string | undefined): Map<string, FileAsset> {
    const fileAssets = new Map(publishableFileAssetEntries(manifest, manifestPath));
    this.logger.debug(`Found ${fileAssets.size} file assets (excluding templates)`);
    return fileAssets;
  }

  getAssetSourcePath(
    cdkOutputDir: string,
    asset: FileAsset,
    opts: FileAssetResolveOptions
  ): string {
    return resolveFileAssetSourcePath(cdkOutputDir, asset, opts);
  }

  resolveAssetDestinationValue(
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
}

export function getDockerImageBySourceHash(
  manifest: AssetManifest,
  imageUri: string
): { hash: string; asset: DockerImageAsset } | undefined {
  const dockerImages = manifest.dockerImages ?? {};
  const entries = Object.entries(dockerImages);
  if (entries.length === 0) return undefined;

  const hash = extractHashFromImageUri(imageUri);
  if (hash !== undefined) {
    const asset = dockerImages[hash];
    if (asset) {
      return { hash, asset };
    }
  }

  if (entries.length === 1) {
    const [singleHash, singleAsset] = entries[0]!;
    return { hash: singleHash, asset: singleAsset };
  }

  return undefined;
}

function extractHashFromImageUri(imageUri: string): string | undefined {
  if (imageUri.includes('@sha256:')) return undefined;

  const match = /:([a-f0-9]{8,})$/.exec(imageUri);
  return match?.[1];
}
