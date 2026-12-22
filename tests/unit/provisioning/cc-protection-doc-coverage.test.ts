import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import { ccProtectionRegistryTypes } from '../../../src/provisioning/cc-protection-properties.js';
import { PROTECTION_PROPERTY_BY_TYPE } from '../../../src/provisioning/protection-flags.js';
import {
  destroyRemoveProtectionHelp,
  stateDestroyRemoveProtectionHelp,
} from './remove-protection-help.js';

const ROOT = join(import.meta.dirname, '../../..');
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

describe('CC protection registry cross-site consistency', () => {
  const types = ccProtectionRegistryTypes();

  it('registry is non-empty (guards the sweep below from passing vacuously)', () => {
    expect(types.length).toBeGreaterThanOrEqual(7);
  });

  it('every registry type is counted in the destroy confirm prompt', () => {
    const missing = types.filter((t) => !(t in PROTECTION_PROPERTY_BY_TYPE));
    expect(missing).toEqual([]);
  });

  for (const [label, content] of [
    ['cdkd destroy --remove-protection help', destroyRemoveProtectionHelp()],
    ['cdkd state destroy --remove-protection help', stateDestroyRemoveProtectionHelp()],
    ['docs/cli-destroy.md type table', read('docs/cli-destroy.md')],
  ] as const) {
    it(`every registry type appears in ${label}`, () => {
      const missing = types.filter((t) => !content.includes(t));
      expect(missing).toEqual([]);
    });
  }
});
