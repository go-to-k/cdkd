import { describe, expect, it } from 'vite-plus/test';
import { loadProviderRegistries } from '../_provider-registries.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import {
  lateReadPathsOf,
  withLateReadPathsHealed,
} from '../../../src/provisioning/late-read-paths.js';

/**
 * Every SDK provider's `getDriftLateReadPaths` (go-to-k/cdkd#8456) and
 * `getDriftRevertFillPaths` (go-to-k/cdkd#8457) declaration is one the
 * mechanisms act on: a late-read path is dotted (no `*`, which the heal never
 * crosses) under a key the provider's read reports, and heals a baseline
 * captured without it; a fill path is a schema write-only path of the type,
 * the only ones `drift --revert` fills (`sdkRevertFillPaths`).
 */
const { realAws } = loadProviderRegistries();
const sdkTypes = realAws.getRegisteredTypes().filter((t) => t.startsWith('AWS::'));

const setAt = (path: string[], value: unknown): Record<string, unknown> =>
  path.reduceRight<unknown>((inner, key) => ({ [key]: inner }), value) as Record<string, unknown>;

describe('drift late-read and revert-fill path declarations', () => {
  it('each late-read path roots in a read-back key and heals a baseline captured without it', () => {
    const declared: string[] = [];
    for (const type of sdkTypes) {
      const provider = realAws.getProvider(type);
      const paths = provider.getDriftLateReadPaths?.(type) ?? [];
      expect(lateReadPathsOf(provider, type)).toEqual([...paths]);
      for (const path of paths) {
        declared.push(`${type} ${path}`);
        const segments = path.split('.');
        expect(segments.length, path).toBeGreaterThan(1);
        expect(provider.getDriftReadbackKeys?.(type) ?? [], `${type} ${path}`).toContain(segments[0]);
        const aws = setAt(segments, { live: true });
        const legacy = setAt(segments.slice(0, -1), {});
        expect(withLateReadPathsHealed({ resourceType: type }, provider, legacy, aws)).toStrictEqual(aws);
        const stamped = { resourceType: type, lateReadPathsAtCapture: [path] };
        expect(withLateReadPathsHealed(stamped, provider, legacy, aws)).toBe(legacy);
      }
    }
    expect(declared).toEqual(
      expect.arrayContaining([
        'AWS::Glue::Table TableInput.ViewDefinition',
        'AWS::Glue::Connection ConnectionInput.AuthenticationConfiguration',
      ])
    );
  });

  it('each revert-fill path is a schema write-only path of its type', () => {
    const declared: string[] = [];
    for (const type of sdkTypes) {
      const paths = realAws.getProvider(type).getDriftRevertFillPaths?.(type) ?? [];
      const writeOnly = new Set((WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? []).map((p) => p.join('.')));
      for (const path of paths) {
        declared.push(`${type} ${path}`);
        expect(writeOnly.has(path), `${type} ${path}`).toBe(true);
      }
    }
    expect(declared.length).toBeGreaterThanOrEqual(3);
  });
});
