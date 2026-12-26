import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';

import { derivePseudoParametersFromRegion } from '../../../src/local/intrinsic-image.js';
import { derivePartitionAndUrlSuffix } from '../../../src/utils/aws-partition.js';

describe('derivePseudoParametersFromRegion (issue #1814 canonicalizing boundary)', () => {
  describe('non-commercial partitions: case must not change the verdict', () => {
    it.each([
      ['cn-north-1', 'aws-cn', 'amazonaws.com.cn'],
      ['us-gov-west-1', 'aws-us-gov', 'amazonaws.com'],
      ['us-iso-east-1', 'aws-iso', 'c2s.ic.gov'],
      ['us-isob-east-1', 'aws-iso-b', 'sc2s.sgov.gov'],
    ])(
      '%s resolves %s / %s however it is cased',
      (region: string, partition: string, urlSuffix: string) => {
      const canonical = derivePseudoParametersFromRegion(region, '111122223333');

      expect(canonical).toEqual({
        accountId: '111122223333',
        region,
        partition,
        urlSuffix,
      });

      for (const raw of [region.toUpperCase(), toMixedCase(region)]) {
        expect(derivePseudoParametersFromRegion(raw, '111122223333')).toEqual(canonical);
      }
    });

    it('folds the region VALUE too, not just the derived suffix', () => {
      expect(derivePseudoParametersFromRegion('CN-NORTH-1')?.region).toBe('cn-north-1');
    });

    it('is the exact defect the issue describes: an upper-cased cn- region is no longer commercial', () => {
      const pseudo = derivePseudoParametersFromRegion('CN-NORTH-1', '111122223333');

      expect(pseudo?.urlSuffix).not.toBe('amazonaws.com');
      expect(`${pseudo?.accountId}.dkr.ecr.${pseudo?.region}.${pseudo?.urlSuffix}`).toBe(
        '111122223333.dkr.ecr.cn-north-1.amazonaws.com.cn',
      );
    });
  });

  describe('commercial partition: byte-identical to the pre-fix behavior', () => {
    it('us-east-1 is unchanged', () => {
      expect(derivePseudoParametersFromRegion('us-east-1', '123456789012')).toEqual({
        accountId: '123456789012',
        region: 'us-east-1',
        partition: 'aws',
        urlSuffix: 'amazonaws.com',
      });
    });

    it('an upper-cased commercial region resolves commercial, as it always did', () => {
      expect(derivePseudoParametersFromRegion('US-EAST-1', '123456789012')).toEqual(
        derivePseudoParametersFromRegion('us-east-1', '123456789012'),
      );
    });

    it.each([
      ['us-isof-south-1', 'aws-iso-f', 'csp.hci.ic.gov'],
      ['eu-isoe-west-1', 'aws-iso-e', 'cloud.adc-e.uk'],
      ['eusc-de-east-1', 'aws-eusc', 'amazonaws.eu'],
    ])(
      '%s resolves %s / %s — cdk-local now carries the issue #1764 rows (closes #1821)',
      (region: string, partition: string, urlSuffix: string) => {
        expect(derivePseudoParametersFromRegion(region)).toEqual({
          accountId: undefined,
          region,
          partition,
          urlSuffix,
        });

        expect(derivePartitionAndUrlSuffix(region)).toEqual({ partition, urlSuffix });

        expect(derivePseudoParametersFromRegion(region.toUpperCase())?.region).toBe(region);
      },
    );

    it('an unknown region still falls back to commercial rather than throwing', () => {
      const pseudo = derivePseudoParametersFromRegion('xx-somewhere-9');

      expect(pseudo?.partition).toBe('aws');
      expect(pseudo?.urlSuffix).toBe('amazonaws.com');
    });
  });

  describe('pass-through semantics the wrapper must not change', () => {
    it('leaves an undefined region to upstream to answer', () => {
      expect(derivePseudoParametersFromRegion(undefined)).toBeUndefined();
    });

    it('omits accountId when the caller passes none', () => {
      expect(derivePseudoParametersFromRegion('CN-NORTH-1')?.accountId).toBeUndefined();
    });

    it('forwards the accountId argument verbatim', () => {
      expect(derivePseudoParametersFromRegion('us-east-1', '999988887777')?.accountId).toBe(
        '999988887777',
      );
    });

    it('is idempotent under a second fold, so an upstream fix cannot double-apply', () => {
      const once = derivePseudoParametersFromRegion('CN-NORTH-1');
      expect(derivePseudoParametersFromRegion(once?.region)).toEqual(once);
    });
  });

  describe('the shim is the only route to the upstream symbol', () => {
    const SYMBOL = 'derivePseudoParametersFromRegion';
    const SHIM = 'src/local/intrinsic-image.ts';
    const srcRoot = new URL('../../../src/', import.meta.url);

    const stripComments = (source: string): string =>
      source
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');

    const sourcesSymbolFromCdkLocal = (rawSource: string): boolean => {
      const source = stripComments(rawSource);
      const named = /(?:import|export)\s*(?:type\s+)?\{([^}]*)\}\s*from\s*['"]cdk-local\/internal['"]/g;
      const namespace = /(?:import|export)\s*\*\s*(?:as\s+\w+\s*)?from\s*['"]cdk-local\/internal['"]/;
      const dynamic = /\{([^}]*)\}\s*=\s*await\s+import\(\s*['"]cdk-local\/internal['"]\s*\)/g;

      if (namespace.test(source)) return true;

      return [...source.matchAll(named), ...source.matchAll(dynamic)].some((match) =>
        match[1]!
          .split(',')
          .some((binding) => binding.trim().split(/\s+as\s+/)[0]?.trim() === SYMBOL),
      );
    };

    it('the predicate sees every shape it claims to, and no others', () => {
      for (const positive of [
        `import { ${SYMBOL}, tryResolveImageFnJoin } from 'cdk-local/internal';`,
        `import { ${SYMBOL} as x } from 'cdk-local/internal';`,
        `export { ${SYMBOL} } from 'cdk-local/internal';`,
        `export {\n  ${SYMBOL},\n  substituteImagePlaceholders,\n} from 'cdk-local/internal';`,
        `import type { ${SYMBOL} } from 'cdk-local/internal';`,
        `import * as ns from 'cdk-local/internal';`,
        `export * from 'cdk-local/internal';`,
        `export * as ns from 'cdk-local/internal';`,
        `const { ${SYMBOL} } = await import('cdk-local/internal');`,
      ]) {
        expect(sourcesSymbolFromCdkLocal(positive)).toBe(true);
      }

      for (const negative of [
        `import { tryResolveImageFnJoin } from 'cdk-local/internal';`,
        `export { substituteImagePlaceholders } from 'cdk-local/internal';`,
        `import { ${SYMBOL} } from '../../local/intrinsic-image.js';`,
        `import { ${SYMBOL}Upstream } from 'cdk-local/internal';`,
        `// ${SYMBOL} is re-exported from 'cdk-local/internal' by the shim`,
        `  // do NOT write: import { ${SYMBOL} } from 'cdk-local/internal';`,
        `/**\n * Never: import { ${SYMBOL} } from 'cdk-local/internal';\n */`,
      ]) {
        expect(sourcesSymbolFromCdkLocal(negative)).toBe(false);
      }
    });

    it('no src file sources it from cdk-local', () => {
      const files = readdirSync(srcRoot, { recursive: true, encoding: 'utf8' }).filter((f) =>
        f.endsWith('.ts'),
      );
      expect(files.length).toBeGreaterThan(100);

      const offenders = files.filter((f) =>
        sourcesSymbolFromCdkLocal(readFileSync(new URL(f, srcRoot), 'utf8')),
      );

      expect(offenders.map((f) => `src/${f}`)).toEqual([]);
    });

    it(`and ${SHIM} builds the bag from the pseudo parameter entry point (#9324)`, () => {
      const shim = stripComments(readFileSync(new URL('local/intrinsic-image.ts', srcRoot), 'utf8'));

      expect(shim).toMatch(/export function derivePseudoParametersFromRegion\s*\(/);
      expect(shim).toMatch(/return pseudoParameterBag\(\{ region, accountId \}\)/);
    });
  });
});

function toMixedCase(region: string): string {
  return region
    .split('-')
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join('-');
}
