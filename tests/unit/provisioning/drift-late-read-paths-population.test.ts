import { describe, expect, it } from 'vite-plus/test';
import { loadProviderRegistries } from '../_provider-registries.js';
import {
  lateReadPathsOf,
  withLateReadPathsHealed,
} from '../../../src/provisioning/late-read-paths.js';

/**
 * Every SDK provider's `getDriftLateReadPaths` (go-to-k/cdkd#8456) declaration
 * is one the mechanism acts on: a dotted path (no `*`, which the heal never
 * crosses) under a key the provider's read reports, healing a baseline
 * captured without it and leaving a stamped one as recorded.
 */
const { realAws } = loadProviderRegistries();
const sdkTypes = realAws.getRegisteredTypes().filter((t) => t.startsWith('AWS::'));

const setAt = (path: string[], value: unknown): Record<string, unknown> =>
  path.reduceRight<unknown>((inner, key) => {
    const list = /^\[(.+)\]$/.exec(key)?.[1];
    return list === undefined ? { [key]: inner } : [{ [list]: 'id', ...(inner as object) }];
  }, value) as Record<string, unknown>;

describe('drift late-read path declarations', () => {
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
        expect(withLateReadPathsHealed({ resourceType: type, observedProperties: legacy }, provider, legacy, aws)).toStrictEqual(aws);
        const stamped = { resourceType: type, observedProperties: legacy, lateReadPathsUnsetAtCapture: [path] };
        expect(withLateReadPathsHealed(stamped, provider, legacy, aws)).toBe(legacy);
      }
    }
    expect(declared).toEqual(
      expect.arrayContaining([
        'AWS::Glue::Table TableInput.ViewDefinition',
        'AWS::Glue::Connection ConnectionInput.AuthenticationConfiguration',
        'AWS::DynamoDB::GlobalTable Replicas.[Region].ResourcePolicy',
      ])
    );
  });

  it('a template baseline takes the live value inside a list only', () => {
    const type = 'AWS::DynamoDB::GlobalTable';
    const provider = realAws.getProvider(type);
    const replica = (region: string, extra: object = {}) => ({ Region: region, ...extra });
    const policy = { ResourcePolicy: { PolicyDocument: { Statement: [] } } };
    const aws = { Replicas: [replica('b', policy), replica('a')] };
    expect(
      withLateReadPathsHealed({ resourceType: type }, provider, { Replicas: [replica('a'), replica('b')] }, aws)
    ).toEqual({ Replicas: [replica('a'), replica('b', policy)] });
    const glue = 'AWS::Glue::Table';
    const top = { TableInput: {} };
    expect(
      withLateReadPathsHealed({ resourceType: glue }, realAws.getProvider(glue), top, {
        TableInput: { ViewDefinition: { x: 1 } },
      })
    ).toBe(top);
  });
});
