/**
 * go-to-k/cdkd#7896: `cdkd import` records a template scalar in its schema's
 * type, as a deploy records it and AWS reports it, so `cdkd drift` compares
 * like with like; a secret-served key stays as resolved.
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

import { resolveImportedProperties } from '../../../src/cli/commands/import.js';
import { getLogger } from '../../../src/utils/logger.js';
import type { StackState } from '../../../src/types/state.js';

const ALARM = 'AWS::CloudWatch::Alarm';

describe('cdkd import records converted scalars', () => {
  it('converts every mistyped scalar the schema types', async () => {
    const declared = {
      AlarmName: 'a',
      EvaluationPeriods: '2',
      AlarmDescription: 5,
      Dimensions: [{ Name: 'QueueName', Value: 42 }],
    };
    const state = {
      version: 18,
      stackName: 'S',
      region: 'us-east-1',
      resources: {
        A: {
          physicalId: 'a',
          resourceType: ALARM,
          properties: declared,
          attributes: {},
          dependencies: [],
        },
      },
      outputs: {},
      lastModified: 0,
    } as unknown as StackState;
    await resolveImportedProperties(
      state,
      { Resources: { A: { Type: ALARM, Properties: declared } } },
      'us-east-1',
      undefined as never,
      getLogger()
    );
    expect(state.resources['A']!.properties).toEqual({
      AlarmName: 'a',
      EvaluationPeriods: 2,
      AlarmDescription: '5',
      Dimensions: [{ Name: 'QueueName', Value: '42' }],
    });
  });

  it.each([123456, '123456', '0123456'])(
    'records a NoEcho Number and the attribute that echoes it as %j hidden (#9604)',
    async (echo) => {
      const properties = { Name: '/app/p', Type: 'String', Value: { Ref: 'Pin' } };
      const state = {
        version: 18,
        stackName: 'S',
        region: 'us-east-1',
        resources: {
          P: {
            physicalId: '/app/p',
            resourceType: 'AWS::SSM::Parameter',
            properties,
            attributes: { Value: echo },
            dependencies: [],
          },
        },
        outputs: {},
        lastModified: 0,
      } as unknown as StackState;
      await resolveImportedProperties(
        state,
        {
          Parameters: { Pin: { Type: 'Number', NoEcho: true, Default: '0123456' } },
          Resources: { P: { Type: 'AWS::SSM::Parameter', Properties: properties } },
        } as never,
        'us-east-1',
        undefined as never,
        getLogger()
      );
      expect(state.resources['P']!.properties).toMatchObject({ Name: '/app/p', Value: '***' });
      expect(state.resources['P']!.attributes).toEqual({ Value: '***' });
    }
  );
});
