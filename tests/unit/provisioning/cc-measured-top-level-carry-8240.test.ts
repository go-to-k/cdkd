import { describe, expect, it } from 'vite-plus/test';
import {
  REMOVED_TOP_LEVEL_AS_EMPTY,
  carriedLivePaths,
  nestedReadOnlyGaps,
  withCarriedCreateOnlyMembers,
  withMeasuredRemovalsAsEmpty,
} from '../../../src/provisioning/cc-nested-create-only-patch.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';

describe('measured top-level block removals (#8240)', () => {
  it('handles both playback endpoints without changing other removals or explicit settings', () => {
    const other = [
      { op: 'remove', path: '/Bumper' },
      { op: 'remove', path: '/DashConfiguration/MpdLocation' },
      { op: 'replace', path: '/DashConfiguration', value: { MpdLocation: 'DISABLED' } },
    ] as const;
    const patch = [
      { op: 'remove', path: '/DashConfiguration' },
      { op: 'remove', path: '/HlsConfiguration' },
      ...other,
    ] as const;
    expect(withMeasuredRemovalsAsEmpty(patch, 'AWS::MediaTailor::PlaybackConfiguration')).toEqual([
      { op: 'replace', path: '/DashConfiguration', value: {} },
      { op: 'replace', path: '/HlsConfiguration', value: {} },
      ...other,
    ]);
    expect(withMeasuredRemovalsAsEmpty(patch, 'AWS::Test::Other')).toEqual(patch);
  });

  for (const [type, keys] of Object.entries(REMOVED_TOP_LEVEL_AS_EMPTY)) {
    it.each(keys)(type + '.%s carries only the live read-only members', (key) => {
      const paths = READ_ONLY_PATHS_SNAPSHOT.get(type)!;
      const leaves = paths.filter(([parent]) => parent === key);
      expect(leaves.length).toBeGreaterThan(0);
      const readOnly = Object.fromEntries(leaves.map(([, leaf]) => [leaf!, 'live']));
      const previous = { [key]: { Writable: 'old' } };
      const live = { [key]: { ...readOnly, Writable: 'old' } };
      const path = '/' + key;
      const patch = [{ op: 'remove', path }] as const;
      const empty = withMeasuredRemovalsAsEmpty(patch, type);
      const gaps = nestedReadOnlyGaps(empty, paths, previous, type);
      expect(gaps).toEqual(leaves);
      const result = withCarriedCreateOnlyMembers(empty, gaps, live);
      expect(result).toEqual([{ op: 'replace', path, value: readOnly }]);
      expect(carriedLivePaths(result[0]!)).toEqual(leaves);
      expect(patch).toEqual([{ op: 'remove', path }]);
      expect(empty[0]!.value).toEqual({});
      expect(live[key]!.Writable).toBe('old');
    });
  }
});
