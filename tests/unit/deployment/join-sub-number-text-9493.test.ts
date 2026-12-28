/** `Fn::Join` and `Fn::Sub` write a Number / List<Number> parameter as the text it was given. */
import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn() };
  return { getLogger: () => ({ ...fns, child: () => fns }) };
});

import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { coerceParameterTypedValue } from '../../../src/deployment/intrinsic-resolver/support.js';
import { buildResolverContext } from '../../../src/deployment/deploy-engine/resolver-context.js';
import type { ResolverContextDeps } from '../../../src/deployment/deploy-engine/resolver-context.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const NUMBERS = ['1.50', '007', '+1', '1e3', '-0.0', '1.5', '7'];
const LISTS = ['1.50,007', '1.50, 007', '+1,1e3', '1.5,7'];

/** [label, node over a Number parameter N, or over the List<Number> L at index 1]. */
const SCALAR_NODES: ReadonlyArray<readonly [string, (text: string) => unknown]> = [
  ['Fn::Join part Ref', () => ({ 'Fn::Join': ['', ['<', { Ref: 'N' }, '>']] })],
  ['Fn::Join part Fn::If', () => ({ 'Fn::Join': ['', ['<', { 'Fn::If': ['On', { Ref: 'N' }, 'x'] }, '>']] })],
  ['Fn::Sub ${N}', () => ({ 'Fn::Sub': '<${N}>' })],
  ['Fn::Sub variable map', () => ({ 'Fn::Sub': ['<${V}>', { V: { Ref: 'N' } }] })],
];
const LIST_NODES: ReadonlyArray<readonly [string, unknown, (texts: string[]) => string]> = [
  ['Fn::Join over Ref', { 'Fn::Join': [',', { Ref: 'L' }] }, (t) => t.join(',')],
  [
    'Fn::Join part Fn::Select',
    { 'Fn::Join': ['', ['<', { 'Fn::Select': [1, { Ref: 'L' }] }, '>']] },
    (t) => `<${t[1]}>`,
  ],
  [
    'Fn::Sub variable map Fn::Select',
    { 'Fn::Sub': ['<${V}>', { V: { 'Fn::Select': ['1', { Ref: 'L' }] } }] },
    (t) => `<${t[1]}>`,
  ],
];

function template(noEcho: boolean): CloudFormationTemplate {
  return {
    Parameters: {
      N: { Type: 'Number', ...(noEcho && { NoEcho: true }) },
      L: { Type: 'List<Number>', ...(noEcho && { NoEcho: true }) },
      I: { Type: 'Number' },
    },
    Resources: {},
  } as CloudFormationTemplate;
}

async function resolve(
  node: unknown,
  given: Record<string, string>,
  {
    noEcho = false,
    asBound = false,
    on = true,
    passedNoEcho,
    inheritedSecrets,
  }: {
    noEcho?: boolean;
    asBound?: boolean;
    on?: boolean;
    passedNoEcho?: ReadonlySet<string>;
    inheritedSecrets?: Map<string, string>;
  } = {}
): Promise<unknown> {
  const resolver = new IntrinsicFunctionResolver('us-east-1');
  const t = template(noEcho);
  const parameters = {
    N: coerceParameterTypedValue(given['N'] ?? '0', 'Number'),
    L: coerceParameterTypedValue(given['L'] ?? '0,0', 'List<Number>'),
    I: 1,
  };
  const noop = () => undefined;
  const deps = {
    options: {
      parameters: given,
      ...(asBound && { numbersAsBound: true }),
      ...(passedNoEcho && { passedNoEchoParameters: passedNoEcho }),
      ...(inheritedSecrets && { inheritedSecrets }),
    },
    stateBackend: undefined,
    exportIndexStore: undefined,
    resolver,
    secretsRun: () => ({ perResourceSecrets: new Map() }),
    noEchoRun: () => ({ heldReferences: { own: new Map() } }),
    healBaseline: () => ({}),
    attributeHealer: noop,
    recordedImports: () => [],
    recordedOutputReads: () => [],
    runProducerRegionEvidence: noop,
    runStackIdTail: noop,
    runResolvedStackName: noop,
    signalReceiverStackId: noop,
  } as unknown as ResolverContextDeps;
  const context = buildResolverContext(
    deps,
    { template: t, resources: {}, parameters, conditions: { On: on } },
    'Stack'
  );
  return resolver.resolve(node, context);
}

describe('Fn::Join / Fn::Sub over a Number parameter (#9493)', () => {
  for (const text of NUMBERS) {
    for (const [label, build] of SCALAR_NODES) {
      it(`${label} writes ${JSON.stringify(text)} as given`, async () => {
        expect(await resolve(build(text), { N: text })).toBe(`<${text.trim()}>`);
      });
      it(`${label} writes ${JSON.stringify(text)} as its number in a comparison run`, async () => {
        expect(await resolve(build(text), { N: text }, { asBound: true })).toBe(
          `<${String(Number(text))}>`
        );
      });
    }
  }

  for (const text of LISTS) {
    const items = text.split(',').map((item) => item.trim());
    for (const [label, node, expected] of LIST_NODES) {
      it(`${label} over List<Number> ${JSON.stringify(text)} writes the given items`, async () => {
        expect(await resolve(node, { L: text })).toBe(expected(items));
      });
      it(`${label} over List<Number> ${JSON.stringify(text)} writes numbers in a comparison run`, async () => {
        expect(await resolve(node, { L: text }, { asBound: true })).toBe(
          expected(items.map((item) => String(Number(item))))
        );
      });
    }
  }

  it('a Default is written as its text too', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const t = {
      Parameters: { N: { Type: 'Number', Default: '2.50' } },
      Resources: {},
    } as CloudFormationTemplate;
    const noop = () => undefined;
    const deps = {
      options: {},
      resolver,
      secretsRun: () => ({ perResourceSecrets: new Map() }),
      noEchoRun: () => ({ heldReferences: { own: new Map() } }),
      healBaseline: () => ({}),
      attributeHealer: noop,
      recordedImports: () => [],
      recordedOutputReads: () => [],
      runProducerRegionEvidence: noop,
      runStackIdTail: noop,
      runResolvedStackName: noop,
      signalReceiverStackId: noop,
    } as unknown as ResolverContextDeps;
    const context = buildResolverContext(
      deps,
      { template: t, resources: {}, parameters: { N: 2.5 } },
      'Stack'
    );
    expect(await resolver.resolve({ 'Fn::Sub': 'v${N}' }, context)).toBe('v2.50');
  });

  it('a NoEcho Number keeps its number: masking keys on the bound value', async () => {
    expect(await resolve({ 'Fn::Sub': '<${N}>' }, { N: '1.50' }, { noEcho: true })).toBe('<1.5>');
    expect(
      await resolve({ 'Fn::Join': [',', { Ref: 'L' }] }, { L: '1.50,007' }, { noEcho: true })
    ).toBe('1.5,7');
  });

  it('an Fn::Select index read from a parameter picks the given item', async () => {
    const node = { 'Fn::Join': ['', ['<', { 'Fn::Select': [{ Ref: 'I' }, { Ref: 'L' }] }, '>']] };
    expect(await resolve(node, { L: '1.50,007' })).toBe('<007>');
  });

  it("an Fn::If's other branch reads the given text too", async () => {
    const node = { 'Fn::Join': ['', ['<', { 'Fn::If': ['On', 'x', { Ref: 'N' }] }, '>']] };
    expect(await resolve(node, { N: '1.50' }, { on: false })).toBe('<1.50>');
  });

  it('a Number a parent passed from a secret keeps its number', async () => {
    const node = { 'Fn::Sub': '<${N}>' };
    expect(await resolve(node, { N: '1e3' }, { passedNoEcho: new Set(['N']) })).toBe('<1000>');
    expect(
      await resolve(node, { N: '1e3' }, { inheritedSecrets: new Map([['1e3', '{{resolve:x}}']]) })
    ).toBe('<1000>');
    expect(await resolve(node, { N: '1e3' })).toBe('<1e3>');
  });
});
