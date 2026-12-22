/** Only `docs/` is published, so links to anything outside it must be absolute GitHub URLs. */

const REPO = 'https://github.com/go-to-k/cdkd';

export const githubTree = (repoRelativePath: string): string =>
  `${REPO}/tree/main/${repoRelativePath}`;

export const githubBlob = (repoRelativePath: string): string =>
  `${REPO}/blob/main/${repoRelativePath}`;
