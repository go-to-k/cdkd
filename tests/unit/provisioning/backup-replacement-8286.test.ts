import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';
import {
  isStatefulRecreateTargetForReplace,
  isStatefulRecreateTargetSync,
} from '../../../src/provisioning/stateful-types.js';

// The registry includes backups with no property that signals data storage.
const registry = JSON.parse(
  readFileSync(new URL('../../fixtures/cfn-registry-top-level-properties.json', import.meta.url), 'utf8')
) as { types: Record<string, unknown> };
const copies = Object.keys(registry.types).filter((type) => /(?:Backup|Snapshot)$/.test(type));

describe('replacing a backup or snapshot loses its recovery point (#8286)', () => {
  it('covers the backup and snapshot families in the registry', () => {
    expect(copies.filter((type) => type.endsWith('Backup')).length).toBeGreaterThanOrEqual(3);
    expect(copies.filter((type) => type.endsWith('Snapshot')).length).toBeGreaterThanOrEqual(15);
  });

  it.each(copies)('guards %s on explicit recreation and property replacement', (type) => {
    expect(isStatefulRecreateTargetSync(type, {}, undefined)).toBe('always');
    expect(isStatefulRecreateTargetForReplace(type, {}, undefined)).toBe('always');
  });
});
