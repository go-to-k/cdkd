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

/** Every AWS call's input; each one fails, as a missing parameter would. */
const aws = vi.hoisted(() => ({ inputs: [] as string[] }));
vi.mock('../../../src/utils/aws-clients.js', () => {
  const failing = {
    send: async (command: { input?: unknown }) => {
      aws.inputs.push(JSON.stringify(command.input ?? null));
      throw Object.assign(new Error('ParameterNotFound'), { name: 'ParameterNotFound' });
    },
  };
  const clients = new Proxy({} as Record<string, unknown>, {
    get: (_target, prop) => {
      if (prop === 'sts') return { send: async () => ({ Account: '123456789012' }) };
      if (prop === 'withRegion' || prop === 'then' || typeof prop === 'symbol') return undefined;
      return failing;
    },
  });
  return { getAwsClients: () => clients };
});

import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { intrinsicLeafResolutionOf } from '../../../src/deployment/secret-redaction.js';
import { droppedArrayElementsOf } from '../../../src/deployment/secret-redaction/resolver-outcomes.js';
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
              expect(leaf?.output).toBe(kept.join(delimiter));
              expect(leaf?.input).not.toContain('Symbol(');
              // Secret redaction reads which parts dropped to rebuild the joined text.
              const dropped = list.flatMap((part, index) => (part === shape.part ? [index] : []));
              expect(droppedArrayElementsOf(context.recordedSecretValues, list)).toEqual(dropped);
            }
          });
        }
      }
    }
  }
});

describe('a secret part beside a dropped AWS::NoValue part keeps its recorded span (#9255)', () => {
  const resolver = new IntrinsicFunctionResolver('us-east-1');
  const secret = 's3cret-value';
  const pw = { Ref: 'Pw' };
  const lists: ReadonlyArray<{ list: unknown[]; text: string }> = [
    { list: [{ Ref: 'AWS::NoValue' }, 'user', pw], text: `user:${secret}` },
    { list: ['user', { Ref: 'AWS::NoValue' }, pw], text: `user:${secret}` },
    { list: ['user', pw, { Ref: 'AWS::NoValue' }], text: `user:${secret}` },
    { list: [pw, { Ref: 'AWS::NoValue' }, 'tail'], text: `${secret}:tail` },
  ];
  for (const { list, text } of lists) {
    it(`${JSON.stringify(list)} -> spans cover the secret in ${JSON.stringify(text.replace(secret, '<secret>'))}`, async () => {
      const recordedSecretValues = new Map();
      const join = { 'Fn::Join': [':', list] };
      const result = await resolver.resolve(join, {
        template: {
          Resources: {},
          Parameters: { Pw: { Type: 'String', NoEcho: true } },
        } as CloudFormationTemplate,
        resources: {},
        parameters: { Pw: secret },
        recordedSecretValues,
      });
      expect(result).toBe(text);
      const leaf = intrinsicLeafResolutionOf(recordedSecretValues, join);
      expect(leaf?.output).toBe(text);
      const spans = leaf?.parameterSpans ?? [];
      expect(spans.length).toBeGreaterThan(0);
      for (const span of spans) {
        expect(text.slice(span.start, span.start + span.length)).toBe(secret);
      }
    });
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

      for (const template of ['{{resolve:ssm:/app/${V}/value}}', '{{resolve:ssm:/app/${V}}}']) {
        it(`${pass.name}: a variable-map value from ${shape.name}, inside ${template}`, async () => {
          aws.inputs.length = 0;
          const error = await refusalOf(
            { 'Fn::Sub': [template, { V: shape.part }] },
            contextFor(pass.extra)
          );
          // The lookup through the kept placeholder can fail first, as for a list (#3809); either
          // way the deploy stops and no `Symbol(...)` text reaches AWS.
          expect(error).toBeInstanceOf(Error);
          expect(aws.inputs.join('\n')).not.toContain('Symbol(');
        });
      }

      // CloudFormation validates every map value: an unused one is refused too.
      it(`${pass.name}: a variable-map value from ${shape.name}, never substituted`, async () => {
        const error = await refusalOf(
          { 'Fn::Sub': ['a-${W}-b', { V: shape.part, W: 'w' }] },
          contextFor(pass.extra)
        );
        expect(error).toBeInstanceOf(IntrinsicResolutionRefusalError);
        expect((error as Error).message).toContain('the variable-map value V');
        expect((error as Error).message).toContain('resolves to AWS::NoValue');
      });
    }
  }
});
