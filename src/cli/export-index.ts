import type { S3Client } from '@aws-sdk/client-s3';
import { ExportIndexStore } from '../state/export-index-store.js';
import type { S3StateBackend } from '../state/s3-state-backend.js';
import { type EffectiveRegion, reconcileExportIndexRegion } from './region-options.js';

/**
 * The exports index of one command. A command names its index file after its own region, not the
 * stack's, so any region's file can hold a stack's entries: `removeStack` covers them all.
 */
export async function commandExportIndex(input: {
  effective: EffectiveRegion;
  s3: S3Client;
  bucket: string;
  prefix: string;
  profile: string | undefined;
  stateBackend: S3StateBackend;
  logger: { debug: (message: string) => void; warn: (message: string) => void };
}): Promise<ExportIndexStore> {
  const { effective, s3, bucket, prefix, profile, stateBackend, logger } = input;
  const runIndexRegion = await reconcileExportIndexRegion({
    effective,
    probe: stateBackend,
    statePrefix: prefix,
    logger,
  });
  const base = `${prefix}/_index/`;
  const listOthers = async (): Promise<ExportIndexStore[]> =>
    (await stateBackend.listRawKeys(base))
      .map((key) => key.slice(base.length).split('/'))
      .filter((parts) => parts.length === 2 && parts[1] === 'exports.json')
      .map((parts) => parts[0]!)
      .filter((region) => region !== '' && region !== runIndexRegion)
      .map((region) => new ExportIndexStore(s3, bucket, prefix, region, stateBackend, { profile }));
  let listed: Promise<ExportIndexStore[]> | undefined;
  const others = async (): Promise<ExportIndexStore[]> => {
    try {
      return await (listed ??= listOthers());
    } catch (error) {
      listed = undefined;
      throw error;
    }
  };
  return new ExportIndexStore(s3, bucket, prefix, runIndexRegion, stateBackend, {
    profile,
    others,
  });
}
