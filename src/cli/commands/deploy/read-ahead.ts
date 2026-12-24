import { loadPublishableAssetManifest } from '../../../assets/asset-redirect.js';
import {
  parseBootstrapMarker,
  readBootstrapMarkerBody,
  verifyAssetStorageExists,
  type AssetStorageRead,
} from '../../../assets/asset-storage.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import type { StackInfo } from '../../../synthesis/assembly-reader.js';

function publishesAssets(stack: StackInfo): boolean {
  try {
    return (
      stack.assetManifestPath !== undefined &&
      loadPublishableAssetManifest(stack.assetManifestPath) !== null
    );
  } catch {
    // The work graph reports a malformed manifest.
    return false;
  }
}

/**
 * Starts reads the run makes anyway, so that they overlap the dependency lookups: each stack's
 * region, and the asset storage of each region that gets assets, keyed as the work graph asks.
 */
export function startReadAhead(input: {
  stacks: readonly StackInfo[];
  regionFor: (stackName: string, pinned?: string) => Promise<string>;
  stateBackend: Parameters<typeof readBootstrapMarkerBody>[0];
  accountId: () => Promise<string>;
  profile: string | undefined;
  rawNamedRegion: string | undefined;
  /** False when the run uses no cdkd asset storage. */
  readAssetStorage: boolean;
  storageReads: Map<string, AssetStorageRead>;
}): void {
  const { regionFor, stateBackend, rawNamedRegion, storageReads } = input;
  const readStorage = (rawRegion: string): void => {
    if (storageReads.has(rawRegion)) return;
    const marker = readBootstrapMarkerBody(stateBackend, rawRegion);
    const verified = marker.then(async ({ body, resolvedKey }) => {
      if (body === null) return;
      await verifyAssetStorageExists(
        parseBootstrapMarker(body, resolvedKey),
        await input.accountId(),
        canonicalizeRegion(rawRegion),
        { ...(input.profile && { profile: input.profile }) }
      );
    });
    storageReads.set(rawRegion, { marker, verified });
    // Forgotten, so that the asset mode reads again and reports what it finds.
    verified.catch(() => storageReads.delete(rawRegion));
  };
  for (const stack of input.stacks) {
    const region = regionFor(stack.stackName, stack.region);
    region.catch(() => undefined);
    if (!input.readAssetStorage || !publishesAssets(stack)) continue;
    const named = stack.region || rawNamedRegion;
    if (named) readStorage(named);
    else void region.then(readStorage, () => undefined);
  }
}
