export const ASSET_SUPPORT_VERSION = 1;

/** Outside the `cdkd/` state prefix so markers are never listed as stacks. */
export const BOOTSTRAP_MARKER_PREFIX = 'cdkd-bootstrap/';

export function getCdkdAssetBucketName(accountId: string, region: string): string {
  return `cdkd-assets-${accountId}-${region}`;
}

export function getCdkdContainerRepoName(accountId: string, region: string): string {
  return `cdkd-container-assets-${accountId}-${region}`;
}
