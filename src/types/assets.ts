export interface AssetManifest {
  version: string;
  files: Record<string, FileAsset>;
  dockerImages: Record<string, DockerImageAsset>;
}

export interface FileAsset {
  displayName: string;
  source: FileAssetSource;
  destinations: Record<string, FileAssetDestination>;
}

export interface FileAssetSource {
  path: string;
  packaging: 'file' | 'zip';
  /** Not read today. Any future code that runs it must call `warnManifestExecutable` first. */
  executable?: string[];
}

export interface FileAssetDestination {
  bucketName: string;
  objectKey: string;
  assumeRoleArn?: string;
  region?: string;
}

export interface DockerImageAsset {
  displayName: string;
  source: DockerImageAssetSource;
  destinations: Record<string, DockerImageAssetDestination>;
}

export interface DockerImageAssetSource {
  directory?: string;
  /** cdkd gives `executable` precedence over `directory` when both are set. */
  executable?: string[];
  dockerFile?: string;
  dockerBuildTarget?: string;
  dockerBuildArgs?: Record<string, string>;
  dockerBuildContexts?: Record<string, string>;
  dockerBuildSsh?: string;
  dockerBuildSecrets?: Record<string, string>;
  networkMode?: string;
  platform?: string;
  dockerOutputs?: string[];
  cacheFrom?: DockerCacheOption[];
  cacheTo?: DockerCacheOption;
  cacheDisabled?: boolean;
}

export interface DockerCacheOption {
  type: string;
  params?: Record<string, string>;
}

export interface DockerImageAssetDestination {
  repositoryName: string;
  imageTag: string;
  assumeRoleArn?: string;
  region?: string;
}

export interface AssetPublishResult {
  assetHash: string;
  type: 'file' | 'docker';
  location: string;
}
