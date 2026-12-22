import { KMSClient } from '@aws-sdk/client-kms';
import { awsClientDefaults } from '../../../utils/aws-client-defaults.js';
import { cdkdCacheHome } from '../../../utils/cache-home.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { noEchoMacKeyCheck } from '../../../deployment/noecho-mac-key-notice.js';
import { getBootstrapMarkerKey, type AssetMode } from '../../../assets/asset-storage.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';

export async function printNoEchoMacKeyNotices(args: {
  regions: ReadonlySet<string>;
  assetMode: (region: string) => Promise<AssetMode> | undefined;
  bucket: string;
  prefix: string;
  stateBackend: S3StateBackend;
  profile: string | undefined;
  logger: { info(message: string): void; debug(message: string): void };
}): Promise<void> {
  const { regions, assetMode, bucket, prefix, stateBackend, profile, logger } = args;
  const cacheDir = cdkdCacheHome(process.env);
  const source = {
    list: () => stateBackend.listStacks(),
    read: async (stackName: string, region: string) =>
      (await stateBackend.getState(stackName, region, { readOnly: true }))?.state,
  };
  for (const region of regions) {
    const resolved = assetMode(region);
    if (resolved === undefined) continue;
    let mode: AssetMode;
    try {
      mode = await resolved;
    } catch {
      continue;
    }
    if (mode.mode !== 'cdkd-assets' || mode.marker.noEchoMacKeyChecked === true) continue;
    const kms = new KMSClient({
      ...awsClientDefaults({ profile }),
      region,
      ...(profile && { profile }),
    });
    try {
      const found = await noEchoMacKeyCheck({
        kms,
        region,
        bucket,
        prefix,
        source,
        cacheDir,
        debug: (message) => logger.debug(message),
      });
      if (found.notice !== undefined) logger.info(found.notice);
      if (found.settled) {
        const used = mode.marker;
        await stateBackend
          .rewriteRawObjectIfUnchanged(mode.markerKey ?? getBootstrapMarkerKey(region), (body) => {
            let parsed: unknown;
            try {
              parsed = JSON.parse(body);
            } catch {
              return undefined;
            }
            if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
              return undefined;
            const now = parsed as Record<string, unknown>;
            if (
              now['assetBucket'] !== used.assetBucket ||
              now['containerRepo'] !== used.containerRepo ||
              now['assetSupportVersion'] !== used.assetSupportVersion ||
              now['noEchoMacKeyChecked'] === true
            ) {
              return undefined;
            }
            return JSON.stringify({ ...now, noEchoMacKeyChecked: true }, null, 2);
          })
          .catch((error: unknown) =>
            logger.debug(
              safeMsg`NoEcho value MAC key check not recorded on the bootstrap marker (${errorName(error)})`
            )
          );
      }
    } finally {
      kms.destroy();
    }
  }
}

/** Return only the AWS error name: the message can quote account and role. */
function errorName(error: unknown): string {
  const raw = (error as { name?: unknown } | null)?.name;
  return typeof raw === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(raw) ? raw : 'Error';
}
