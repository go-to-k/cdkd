import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

export function deploySourceFiles(): string[] {
  const dir = `${REPO_ROOT}src/cli/commands/deploy/`;
  return [
    'src/cli/commands/deploy.ts',
    ...readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.ts'))
      .map((name) => name.split('\\').join('/'))
      .sort()
      .map((name) => `src/cli/commands/deploy/${name}`),
  ];
}

export function readDeploySource(): string {
  return deploySourceFiles()
    .map((file) => readFileSync(`${REPO_ROOT}${file}`, 'utf8'))
    .join('\n');
}

/** Use for ORDER or proximity checks: the concatenated family is not in run order. */
export function readDeployModule(name: string): string {
  return readFileSync(`${REPO_ROOT}src/cli/commands/deploy/${name}`, 'utf8');
}
