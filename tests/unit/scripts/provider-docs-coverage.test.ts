import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const REGISTER = join(REPO_ROOT, 'src/provisioning/register-providers.ts');

const MIN_REGISTERED_TYPES = 100;

const namesType = (body: string, type: string): boolean =>
  new RegExp(`(?<![A-Za-z0-9:])${type.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9:])`).test(
    body,
  );

const registeredTypes = (): string[] => {
  const src = readFileSync(REGISTER, 'utf8');
  const out = new Set<string>();
  for (const m of src.matchAll(/registry\.register\(\s*'(AWS::[^']+)'/g)) {
    out.add(m[1]!);
  }
  return [...out].sort();
};

describe('registered provider types are documented', () => {
  const types = registeredTypes();

  it('parses a plausible number of registrations', () => {
    expect(types.length).toBeGreaterThanOrEqual(MIN_REGISTERED_TYPES);
  });

  it('docs/supported-resources.md names every registered type', () => {
    const body = readFileSync(join(REPO_ROOT, 'docs/supported-resources.md'), 'utf8');
    const missing = types.filter((t) => !namesType(body, t));
    expect(
      missing,
      `add these resource types to docs/supported-resources.md:\n  ${missing.join('\n  ')}`,
    ).toEqual([]);
  });

  it('docs/import.md names every registered type', () => {
    const body = readFileSync(join(REPO_ROOT, 'docs/import.md'), 'utf8');
    const missing = types.filter((t) => !namesType(body, t));
    expect(
      missing,
      `add these resource types to docs/import.md:\n  ${missing.join('\n  ')}`,
    ).toEqual([]);
  });
});
