import type { S3Client } from '@aws-sdk/client-s3';
import { ExportIndexStore, type IndexRemoval } from '../state/export-index-store.js';
import type { S3StateBackend } from '../state/s3-state-backend.js';
import {
  indexRemovalFailedWarning,
  type StackExportsRemover,
} from '../state/stack-record-removal.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { safeMsg } from '../utils/display-safe.js';
import { type EffectiveRegion, reconcileExportIndexRegion } from './region-options.js';

/** The exports index of one command; its `removeStack` covers every region's index file. */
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
  const createStore = (indexRegion: string): ExportIndexStore =>
    new ExportIndexStore(s3, bucket, prefix, indexRegion, stateBackend, { profile });
  return withEveryIndexRemoval(createStore(runIndexRegion), {
    runIndexRegion,
    statePrefix: prefix,
    probe: stateBackend,
    createStore,
    warnFailed: (stackName, region, error) => {
      logger.warn(
        safeMsg`Could not list the exports index files (${describeAwsFailure(error).summary}).`
      );
      logger.warn(
        indexRemovalFailedWarning(stackName, region, {
          profile,
          stateBucket: bucket,
          statePrefix: prefix,
        })
      );
    },
  });
}

/**
 * A command names its index file after its own region, not the stack's, so any region's file can
 * hold the stack's entries.
 */
export function withEveryIndexRemoval<T extends StackExportsRemover>(
  runStore: T,
  input: {
    runIndexRegion: string;
    statePrefix: string;
    probe: { listRawKeys(prefix: string): Promise<string[]> };
    createStore: (indexRegion: string) => Pick<ExportIndexStore, 'removeStack'>;
    warnFailed: (stackName: string, region: string | undefined, error: unknown) => void;
  }
): T {
  const { runIndexRegion, statePrefix, probe, createStore, warnFailed } = input;
  let otherStores: Promise<Array<ReturnType<typeof createStore>>> | undefined;
  const listOthers = async (): Promise<Array<ReturnType<typeof createStore>>> => {
    const base = `${statePrefix}/_index/`;
    return (await probe.listRawKeys(base))
      .map((key) => key.slice(base.length).split('/'))
      .filter((parts) => parts.length === 2 && parts[1] === 'exports.json')
      .map((parts) => parts[0]!)
      .filter((indexRegion) => indexRegion !== '' && indexRegion !== runIndexRegion)
      .map(createStore);
  };
  const removeFromOthers = async (
    ...args: Parameters<ExportIndexStore['removeStack']>
  ): Promise<IndexRemoval[]> => {
    try {
      otherStores ??= listOthers();
      return await Promise.all((await otherStores).map((store) => store.removeStack(...args)));
    } catch (error) {
      otherStores = undefined;
      if (args[2]?.recordDeleted === true) warnFailed(args[0], args[1], error);
      return [{ ok: false, removed: [] }];
    }
  };
  return new Proxy(runStore, {
    get(target, prop, receiver) {
      if (prop === 'removeStack') {
        return async (
          ...args: Parameters<ExportIndexStore['removeStack']>
        ): Promise<IndexRemoval> => {
          const [own, others] = await Promise.all([
            target.removeStack(...args) as Promise<IndexRemoval>,
            removeFromOthers(...args),
          ]);
          const all = [own, ...others];
          return {
            ok: all.every((one) => one.ok),
            removed: [...new Set(all.flatMap((one) => one.removed))],
          };
        };
      }
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}
