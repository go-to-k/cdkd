import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function localInvokeAgentCoreSourceFiles(): string[] {
  const dir = fileURLToPath(
    new URL('../../../src/cli/commands/local-invoke-agentcore/', import.meta.url)
  );
  return [
    fileURLToPath(new URL('../../../src/cli/commands/local-invoke-agentcore.ts', import.meta.url)),
    ...readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.ts'))
      .map((name) => name.split('\\').join('/'))
      .sort()
      .map((name) => `${dir}${name}`),
  ];
}

/** For PRESENCE checks only: the join order is not run order. */
export function readLocalInvokeAgentCoreSource(): string {
  return localInvokeAgentCoreSourceFiles()
    .map((file) => readFileSync(file, 'utf8'))
    .join('\n');
}
