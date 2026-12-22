import {
  ECRClient,
  GetAuthorizationTokenCommand,
  DescribeImagesCommand,
  DescribeRepositoriesCommand,
  CreateRepositoryCommand,
} from '@aws-sdk/client-ecr';
import type { DockerImageAsset } from '../types/assets.js';
import {
  describeDockerFailure,
  redactedDockerCause,
  formatDockerLoginError,
  runDockerStreaming,
} from '../utils/docker-cmd.js';
import { getLogger } from '../utils/logger.js';
import { safeStringify } from '../utils/aws-failure-text.js';
import { AssetError } from '../utils/error-handler.js';
import { displayIdent, safeMsg } from '../utils/display-safe.js';
import { buildDockerImage } from './docker-build.js';
import { derivePartitionAndUrlSuffix } from '../utils/aws-partition.js';
import { ambientClientDefaults } from '../utils/ambient-client-defaults.js';
import { refuseDockerAssetUnderAwsEmulator } from './docker-asset-emulator-refusal.js';

function ecrUrlSuffix(region: string): string {
  return derivePartitionAndUrlSuffix(region).urlSuffix;
}

const ACCOUNT_ID = /^\d{12}$/;

const REGION_LABEL = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

/**
 * The ECR password is sent to this host and region is from the manifest, so charset-gate both
 * parts; no known-region allowlist.
 */
function ecrRegistryHost(accountId: string, region: string): string {
  if (typeof accountId !== 'string' || !ACCOUNT_ID.test(accountId)) {
    throw new AssetError(
      `Refusing to publish a Docker image asset: ${displayIdent(accountId)} is not a 12-digit AWS account id`
    );
  }
  if (typeof region !== 'string' || region.length > 63 || !REGION_LABEL.test(region)) {
    throw new AssetError(
      `Refusing to publish a Docker image asset: the destination region ${displayIdent(region)} is not a valid AWS region id`
    );
  }
  return `${accountId}.dkr.ecr.${region}.${ecrUrlSuffix(region)}`;
}

export function isDockerAuthFailure(errText: string): boolean {
  // The containerd image store drops ECR's `denied:` prefix, hence `is not authorized to perform`.
  return /no basic auth credentials|unauthorized|authentication required|denied|authorization token has expired|is not authorized to perform|\b401\b|\b403\b/i.test(
    errText
  );
}

export class DockerAssetPublisher {
  private logger = getLogger().child('DockerAssetPublisher');

  async publish(
    assetHash: string,
    asset: DockerImageAsset,
    cdkOutputDir: string,
    accountId: string,
    region: string
  ): Promise<void> {
    refuseDockerAssetUnderAwsEmulator(asset.displayName || assetHash);
    for (const [, dest] of Object.entries(asset.destinations)) {
      const repositoryName = this.resolvePlaceholders(dest.repositoryName, accountId, region);
      const imageTag = this.resolvePlaceholders(dest.imageTag, accountId, region);
      const destRegion = dest.region
        ? this.resolvePlaceholders(dest.region, accountId, region)
        : region;

      const registryHost = ecrRegistryHost(accountId, destRegion);
      const ecrUri = `${registryHost}/${repositoryName}:${imageTag}`;

      this.logger.debug(`Publishing Docker image ${asset.displayName || assetHash} → ${ecrUri}`);

      const client = new ECRClient({ ...ambientClientDefaults(), region: destRegion });

      try {
        if (await this.imageExists(client, repositoryName, imageTag)) {
          this.logger.debug(`Image already exists, skipping: ${ecrUri}`);
          continue;
        }

        const localTag = `cdkd-asset-${assetHash}`;
        await this.buildImage(asset, cdkOutputDir, localTag, cdkOutputDir);

        await this.tagAndPushWithLazyLogin(client, localTag, ecrUri, registryHost);

        this.logger.debug(`✅ Published: ${ecrUri}`);
      } finally {
        client.destroy();
      }
    }
  }

  async build(
    asset: DockerImageAsset,
    cdkOutputDir: string,
    localTag: string,
    assetOutdir: string
  ): Promise<void> {
    refuseDockerAssetUnderAwsEmulator(asset.displayName || localTag);
    await this.buildImage(asset, cdkOutputDir, localTag, assetOutdir);
  }

  async push(
    asset: DockerImageAsset,
    accountId: string,
    region: string,
    localTag: string,
    ensureRepository = false,
    onReused?: (found: { repositoryName: string; imageTag: string; region: string }) => void
  ): Promise<void> {
    refuseDockerAssetUnderAwsEmulator(asset.displayName || localTag);
    for (const [, dest] of Object.entries(asset.destinations)) {
      const repositoryName = this.resolvePlaceholders(dest.repositoryName, accountId, region);
      const imageTag = this.resolvePlaceholders(dest.imageTag, accountId, region);
      const destRegion = dest.region
        ? this.resolvePlaceholders(dest.region, accountId, region)
        : region;

      const registryHost = ecrRegistryHost(accountId, destRegion);
      const ecrUri = `${registryHost}/${repositoryName}:${imageTag}`;

      const client = new ECRClient({ ...ambientClientDefaults(), region: destRegion });

      try {
        if (ensureRepository) {
          await this.ensureRepositoryExists(client, repositoryName);
        }
        if (await this.imageExists(client, repositoryName, imageTag)) {
          this.logger.debug(`Image already exists, skipping: ${ecrUri}`);
          onReused?.({ repositoryName, imageTag, region: destRegion });
          continue;
        }

        await this.tagAndPushWithLazyLogin(client, localTag, ecrUri, registryHost);

        this.logger.debug(`✅ Published: ${ecrUri}`);
      } finally {
        client.destroy();
      }
    }
  }

  private async ensureRepositoryExists(client: ECRClient, repositoryName: string): Promise<void> {
    try {
      const response = await client.send(
        new DescribeRepositoriesCommand({ repositoryNames: [repositoryName] })
      );
      if ((response.repositories?.length ?? 0) > 0) return;
    } catch (error) {
      if ((error as { name?: string }).name !== 'RepositoryNotFoundException') throw error;
    }
    this.logger.debug(safeMsg`Creating ECR repository ${repositoryName}`);
    try {
      await client.send(
        new CreateRepositoryCommand({
          repositoryName,
          tags: [{ Key: 'awscdk:asset', Value: 'true' }],
          imageScanningConfiguration: { scanOnPush: true },
        })
      );
    } catch (error) {
      if ((error as { name?: string }).name !== 'RepositoryAlreadyExistsException') throw error;
    }
  }

  private async imageExists(
    client: ECRClient,
    repositoryName: string,
    imageTag: string
  ): Promise<boolean> {
    try {
      const response = await client.send(
        new DescribeImagesCommand({
          repositoryName,
          imageIds: [{ imageTag }],
        })
      );
      return (response.imageDetails?.length ?? 0) > 0;
    } catch (error) {
      const err = error as { name?: string };
      if (err.name === 'ImageNotFoundException' || err.name === 'RepositoryNotFoundException') {
        return false;
      }
      throw error;
    }
  }

  private async buildImage(
    asset: DockerImageAsset,
    cdkOutputDir: string,
    tag: string,
    assetOutdir: string
  ): Promise<void> {
    const actualTag = await buildDockerImage(asset, cdkOutputDir, {
      tag,
      assetOutdir,
      wrapError: (stderr) => new AssetError(`Docker build failed: ${stderr}`),
    });
    if (actualTag !== tag) {
      this.logger.debug(`Re-tagging executable-built image '${actualTag}' → '${tag}'`);
      const retagArgs = ['tag', actualTag, tag];
      try {
        await runDockerStreaming(retagArgs);
      } catch (err) {
        throw new AssetError(
          `Docker tag failed re-tagging '${actualTag}' → '${tag}': ${describeDockerFailure(err, retagArgs)}`,
          redactedDockerCause(err, retagArgs)
        );
      }
    }
  }

  private async tagAndPushWithLazyLogin(
    client: ECRClient,
    localTag: string,
    fullUri: string,
    registryHost: string
  ): Promise<void> {
    await this.tagImage(localTag, fullUri);

    try {
      await this.pushImage(fullUri);
      return;
    } catch (err) {
      const e = err as { stderr?: string; message?: string } | null | undefined;
      const errText = e?.stderr || e?.message || safeStringify(err);
      if (!isDockerAuthFailure(errText)) {
        throw err;
      }
      this.logger.debug(
        `Docker push to ${fullUri} failed with an auth error; logging in to ECR and retrying`
      );
    }

    await this.ecrLogin(client, registryHost);
    await this.pushImage(fullUri);
  }

  private async ecrLogin(client: ECRClient, registryHost: string): Promise<void> {
    const response = await client.send(new GetAuthorizationTokenCommand({}));
    const authData = response.authorizationData?.[0];

    if (!authData?.authorizationToken) {
      throw new AssetError('Failed to get ECR authorization token');
    }

    const token = Buffer.from(authData.authorizationToken, 'base64').toString();
    const [username, password] = token.split(':');
    if (!username || password === undefined) {
      throw new AssetError(
        'ECR authorization token has unexpected shape (missing username/password)'
      );
    }
    // Do not use authData.proxyEndpoint: it names the caller's default registry, not necessarily
    // the push host.
    const endpoint = `https://${registryHost}`;

    const loginArgs = ['login', '--username', username, '--password-stdin', endpoint];
    try {
      await runDockerStreaming(loginArgs, { input: password });
    } catch (err) {
      throw new AssetError(
        `ECR login failed: ${formatDockerLoginError(describeDockerFailure(err, loginArgs), endpoint)}`,
        redactedDockerCause(err, loginArgs)
      );
    }
  }

  private async tagImage(source: string, target: string): Promise<void> {
    const tagArgs = ['tag', source, target];
    try {
      await runDockerStreaming(tagArgs);
    } catch (err) {
      throw new AssetError(
        `Docker tag failed: ${describeDockerFailure(err, tagArgs)}`,
        redactedDockerCause(err, tagArgs)
      );
    }
  }

  private async pushImage(uri: string): Promise<void> {
    this.logger.debug(`Pushing: ${uri}`);
    const pushArgs = ['push', uri];
    try {
      await runDockerStreaming(pushArgs);
    } catch (err) {
      throw new AssetError(
        `Docker push failed: ${describeDockerFailure(err, pushArgs)}`,
        redactedDockerCause(err, pushArgs)
      );
    }
  }

  private resolvePlaceholders(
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
