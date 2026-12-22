import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vite-plus/test';

const PROVIDER_CLASSES_SRC = new URL(
  '../../../src/provisioning/provider-classes.ts',
  import.meta.url
);
const PROVIDER_MODULES = [
  ...readFileSync(PROVIDER_CLASSES_SRC, 'utf8').matchAll(
    /^export \{[^}]+\} from '\.\/(providers\/[a-z0-9-]+)\.js';$/gm
  ),
].map((m) => `../../../src/provisioning/${m[1] as string}.js`);
const PROVIDER_CLASSES = '../../../src/provisioning/provider-classes.js';

/**
 * Reached statically on purpose: protection-flags.ts imports a helper from it, and its SDK client
 * is on the startup path anyway.
 */
const STATICALLY_REACHED = new Set([
  '../../../src/provisioning/providers/dynamodb-globaltable-provider.js',
]);

const loaded = new Set<string>();
for (const path of [...PROVIDER_MODULES, PROVIDER_CLASSES]) {
  vi.doMock(path, async (importOriginal) => {
    loaded.add(path);
    return importOriginal();
  });
}

describe('provider classes stay off the command tree', () => {
  it('reads a plausible module list off provider-classes.ts', () => {
    expect(PROVIDER_MODULES.length).toBeGreaterThan(70);
  });

  it('building the command tree evaluates no provider module; loading the classes evaluates all', async () => {
    const { buildProgram } = await import('../../../src/cli/program.js');
    buildProgram();
    expect([...loaded].filter((p) => !STATICALLY_REACHED.has(p))).toEqual([]);
    expect([...STATICALLY_REACHED].filter((p) => !loaded.has(p))).toEqual([]);

    const { loadProviderClasses } = await import(
      '../../../src/provisioning/register-providers.js'
    );
    await loadProviderClasses();
    expect([...loaded].sort()).toEqual([...PROVIDER_MODULES, PROVIDER_CLASSES].sort());
    // Transforming the whole command tree and every provider takes a while.
  }, 180_000);
});
