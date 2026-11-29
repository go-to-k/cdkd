import { KMSClient } from '@aws-sdk/client-kms';
import { awsClientDefaults } from '../../../utils/aws-client-defaults.js';
import { cdkdCacheHome } from '../../../utils/cache-home.js';
import { noEchoMacKeyNotice } from '../../../deployment/noecho-mac-key-notice.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';

/**
 * go-to-k/cdkd#7270: after a deploy whose stacks all deployed, the notice for
 * each region (of the caller's own account) holding a NoEcho value MAC key no
 * stack of the state bucket uses. Never throws; a `--dry-run` prints none.
 */
export async function printNoEchoMacKeyNotices(args: {
  regions: ReadonlySet<string>;
  bucket: string;
  prefix: string;
  stateBackend: S3StateBackend;
  profile: string | undefined;
  logger: { info(message: string): void; debug(message: string): void };
}): Promise<void> {
  const { regions, bucket, prefix, stateBackend, profile, logger } = args;
  const cacheDir = cdkdCacheHome(process.env);
  const source = {
    list: () => stateBackend.listStacks(),
    read: async (stackName: string, region: string) =>
      (await stateBackend.getState(stackName, region, { readOnly: true }))?.state,
  };
  for (const region of regions) {
    const kms = new KMSClient({
      ...awsClientDefaults({ profile }),
      region,
      ...(profile && { profile }),
    });
    try {
      const notice = await noEchoMacKeyNotice({
        kms,
        region,
        bucket,
        prefix,
        source,
        cacheDir,
        debug: (message) => logger.debug(message),
      });
      if (notice !== undefined) logger.info(`\n${notice}`);
    } catch {
      // noEchoMacKeyNotice never throws; a client that cannot be built says nothing.
    } finally {
      kms.destroy();
    }
  }
}
