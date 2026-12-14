import { readFileSync } from 'node:fs';
import { expect, it } from 'vite-plus/test';

const { dependencies } = JSON.parse(readFileSync('package.json', 'utf8')) as {
  dependencies: Record<string, string>;
};

it('requires a patched ws even when an existing install can reuse an older release (#8301)', () => {
  // npm consumers resolve the published range independently of our pnpm lockfile.
  expect(dependencies.ws).toMatch(/^\^\d+\.\d+\.\d+$/);
  const floor = dependencies.ws.slice(1);
  expect(floor.localeCompare('8.23.2', 'en', { numeric: true }), floor).toBeGreaterThanOrEqual(0);
});
