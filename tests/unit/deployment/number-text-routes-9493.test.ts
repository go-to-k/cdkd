/**
 * #9493: the text functions read a Number parameter's text on the routes that resolve outside the
 * deploy engine, and only while the bound value is still the number that text gives.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn() };
  return { getLogger: () => ({ ...fns, child: () => fns }) };
});

vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({
      send: async () => {
        throw Object.assign(new Error('not in this test'), { name: 'TypeNotFoundException' });
      },
    })),
  };
});

import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { numberParameterTexts } from '../../../src/deployment/intrinsic-resolver/number-text.js';
import { resolveImportedProperties } from '../../../src/cli/commands/import/resolve-properties.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const NODES = {
  join: { 'Fn::Join': ['', ['v-', { Ref: 'N' }]] },
  list: { 'Fn::Join': ['|', { Ref: 'L' }] },
  sub: { 'Fn::Sub': 'v-${N}' },
  map: { 'Fn::Sub': ['v-${X}', { X: { Ref: 'N' } }] },
};

function template(n: string, l: string): CloudFormationTemplate {
  return {
    Parameters: { N: { Type: 'Number', Default: n }, L: { Type: 'List<Number>', Default: l } },
    Resources: {},
  } as unknown as CloudFormationTemplate;
}

describe('the resolver (#9493)', () => {
  it('writes the text the parameter was given, trimmed', async () => {
    const t = template(' 1.50 ', '1.50, 007');
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const parameters = await resolver.resolveParameters(t, undefined);
    const context = {
      template: t,
      resources: {},
      parameters,
      numberParameterTexts: numberParameterTexts(t, undefined),
    };
    expect(await resolver.resolve(NODES, context)).toEqual({
      join: 'v-1.50',
      list: '1.50|007',
      sub: 'v-1.50',
      map: 'v-1.50',
    });
    // Non-text intrinsics still see the number.
    expect(await resolver.resolve({ Ref: 'N' }, context)).toBe(1.5);
  });

  it('writes the number where the bound value is no longer the one the text gives, or no text is known', async () => {
    const t = template('1.50', '1.50,2');
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const texts = numberParameterTexts(t, undefined);
    const resolved = (parameters: Record<string, unknown>, withTexts = true) =>
      resolver.resolve(NODES, {
        template: t,
        resources: {},
        parameters,
        ...(withTexts && { numberParameterTexts: texts }),
      });
    expect(await resolved({ N: 2.5, L: [3, 2] })).toEqual({
      join: 'v-2.5',
      list: '3|2',
      sub: 'v-2.5',
      map: 'v-2.5',
    });
    expect(await resolved({ N: 1.5, L: [1.5, 2] }, false)).toEqual({
      join: 'v-1.5',
      list: '1.5|2',
      sub: 'v-1.5',
      map: 'v-1.5',
    });
  });

  it('takes a supplied text over the Default', () => {
    expect(numberParameterTexts(template('1', '1'), { N: '+2.0', L: '01, 2' })).toEqual(
      new Map<string, unknown>([
        ['N', '+2.0'],
        ['L', ['01', '2']],
      ])
    );
  });
});

describe('cdkd import (#9493)', () => {
  it.each(Object.entries(NODES))('%s: records the text', async (name, node) => {
    const imported: StackState = {
      stackName: 'S',
      region: 'us-east-1',
      version: 16,
      lastModified: 0,
      outputs: {},
      resources: {
        P: {
          physicalId: 'p',
          resourceType: 'AWS::SSM::Parameter',
          properties: { Type: 'String', Value: structuredClone(node) },
          attributes: {},
          dependencies: [],
        },
      },
    } as unknown as StackState;
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
    await resolveImportedProperties(
      imported,
      template('1.50', '1.50,007'),
      'us-east-1',
      { getState: async () => null } as unknown as S3StateBackend,
      logger
    );
    expect(imported.resources['P']!.properties['Value']).toBe(
      name === 'list' ? '1.50|007' : 'v-1.50'
    );
  });
});
