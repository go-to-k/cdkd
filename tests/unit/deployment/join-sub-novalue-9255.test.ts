/**
 * An AWS::NoValue part of a literal Fn::Join list drops out with its delimiter, and Fn::Sub refuses
 * to substitute AWS::NoValue; neither ever renders the symbol as text (#9255). The cases are
 * generated from every way a part can resolve to AWS::NoValue x every position in the list x the
 * resolver passes (deploy, diff, a pass that records secrets).
 */
import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { intrinsicLeafResolutionOf } from '../../../src/deployment/secret-redaction.js';
import { IntrinsicResolutionRefusalError } from '../../../src/utils/error-handler.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const NO_VALUE_SHAPES: ReadonlyArray<{ name: string; part: unknown }> = [
  { name: 'a bare Ref', part: { Ref: 'AWS::NoValue' } },
  { name: 'Fn::If on a false condition', part: { 'Fn::If': ['Off', 'x', { Ref: 'AWS::NoValue' }] } },
  { name: 'Fn::If on a true condition', part: { 'Fn::If': ['On', { Ref: 'AWS::NoValue' }, 'x'] } },
  {
    name: 'a nested Fn::If',
    part: { 'Fn::If': ['On', { 'Fn::If': ['Off', 'x', { Ref: 'AWS::NoValue' }] }, 'y'] },
  },
];

const PASSES: ReadonlyArray<{ name: string; extra: Partial<ResolverContext> }> = [
  { name: 'deploy', extra: {} },
  { name: 'diff', extra: { skipDynamicReferences: true } },
  { name: 'recording secrets', extra: { recordedSecretValues: new Map() } },
];

const DELIMITERS = [',', '', '::'];

/** Lists of plain parts with the NoValue part placed at each position, and lists of only it. */
function listsFor(noValue: unknown): Array<{ list: unknown[]; kept: string[] }> {
  const plain = ['a', { Ref: 'P' }, 'c'];
  const plainText = ['a', 'pval', 'c'];
  const out: Array<{ list: unknown[]; kept: string[] }> = [];
  for (let at = 0; at <= plain.length; at++) {
    out.push({ list: [...plain.slice(0, at), noValue, ...plain.slice(at)], kept: plainText });
  }
  out.push({ list: [noValue], kept: [] });
  out.push({ list: [noValue, noValue], kept: [] });
  out.push({ list: [noValue, 'a', noValue], kept: ['a'] });
  return out;
}

function contextFor(extra: Partial<ResolverContext>): ResolverContext {
  const template: CloudFormationTemplate = {
    Resources: {},
    Parameters: { P: { Type: 'String' } },
    Conditions: {},
  };
  return {
    template,
    resources: {},
    parameters: { P: 'pval' },
    conditions: { On: true, Off: false },
    ...extra,
    ...(extra.recordedSecretValues ? { recordedSecretValues: new Map() } : {}),
  };
}

describe('Fn::Join drops an AWS::NoValue part with its delimiter (#9255)', () => {
  const resolver = new IntrinsicFunctionResolver('us-east-1');
  for (const pass of PASSES) {
    for (const shape of NO_VALUE_SHAPES) {
      for (const delimiter of DELIMITERS) {
        for (const { list, kept } of listsFor(shape.part)) {
          it(`${pass.name}: ${shape.name}, delimiter ${JSON.stringify(delimiter)}, ${list.length} parts -> ${JSON.stringify(kept.join(delimiter))}`, async () => {
            const context = contextFor(pass.extra);
            const join = { 'Fn::Join': [delimiter, list] };
            const result = await resolver.resolve(join, context);
            expect(result).toBe(kept.join(delimiter));
            expect(String(result)).not.toContain('Symbol(');

            const asProperty = await resolver.resolve({ Value: join }, context);
            expect(asProperty).toEqual({ Value: kept.join(delimiter) });

            if (context.recordedSecretValues) {
              const leaf = intrinsicLeafResolutionOf(context.recordedSecretValues, join);
              if (leaf !== undefined) {
                expect(leaf.output).toBe(kept.join(delimiter));
                expect(leaf.input).not.toContain('Symbol(');
              }
            }
          });
        }
      }
    }
  }
});

describe('Fn::Sub refuses to substitute AWS::NoValue (#9255)', () => {
  const resolver = new IntrinsicFunctionResolver('us-east-1');

  async function refusalOf(sub: unknown, context: ResolverContext): Promise<unknown> {
    try {
      const result = await resolver.resolve(sub, context);
      return { resolvedTo: result };
    } catch (error) {
      return error;
    }
  }

  for (const pass of PASSES) {
    it(`${pass.name}: \${AWS::NoValue} in the template string`, async () => {
      const error = await refusalOf({ 'Fn::Sub': 'a-${AWS::NoValue}-b' }, contextFor(pass.extra));
      expect(error).toBeInstanceOf(IntrinsicResolutionRefusalError);
      expect(isMarkedNonRetryable(error)).toBe(true);
      expect((error as Error).message).toContain('the variable ${AWS::NoValue}');
      expect((error as Error).message).toContain('resolves to AWS::NoValue');
      expect((error as Error).message).not.toContain('Symbol(');
    });

    for (const shape of NO_VALUE_SHAPES) {
      it(`${pass.name}: a variable-map value from ${shape.name}, substituted`, async () => {
        const error = await refusalOf(
          { 'Fn::Sub': ['a-${V}-b', { V: shape.part }] },
          contextFor(pass.extra)
        );
        expect(error).toBeInstanceOf(IntrinsicResolutionRefusalError);
        expect(isMarkedNonRetryable(error)).toBe(true);
        expect((error as Error).message).toContain('the variable-map value V');
        expect((error as Error).message).toContain('resolves to AWS::NoValue');
      });

      it(`${pass.name}: a variable-map value from ${shape.name}, never substituted`, async () => {
        const result = await resolver.resolve(
          { 'Fn::Sub': ['a-${W}-b', { V: shape.part, W: 'w' }] },
          contextFor(pass.extra)
        );
        expect(result).toBe('a-w-b');
      });
    }
  }
});
