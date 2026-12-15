import type { OperationEvent } from '@aws-sdk/client-cloudformation';
import { describe, expect, it } from 'vite-plus/test';
import {
  fingerprint,
  measureCombinators,
  measureShapes,
  measureSites,
} from '../../../scripts/measure-preflight-paths.ts';
import { PROBE_KEY } from '../../../scripts/measure-undeclared-and-nested-required.ts';

const error = (reason: string): OperationEvent => ({
  EventType: 'VALIDATION_ERROR',
  LogicalResourceId: 'R',
  ValidationName: 'PROPERTY_VALIDATION',
  ValidationPath: '/Resources/R/Properties/A/0/B',
  ValidationStatusReason: reason,
});
const schema = {
  properties: { A: { type: 'array', items: { properties: { B: { type: 'object' } } } } },
};
const missing = error('Required property [X] not found');
const accept = async (): Promise<OperationEvent[]> => [];
const refuse = async (): Promise<OperationEvent[]> => [missing];

describe('supplemental pre-flight measurements (#8310)', () => {
  it('probes each remaining shape, retaining the verdict only for unanimous answers', async () => {
    const shapes = { C: 'array', A: 'array', 'A[].B': 'object' };
    const original = { path: 'A', refused: false };
    const sent: unknown[] = [];
    const result = await measureShapes(shapes, original, async (props) => {
      sent.push(props);
      return [];
    });
    expect(sent).toEqual([{ A: [{ B: [] }] }, { C: {} }]);
    expect(result).toEqual({
      ...fingerprint([
        ['A[].B', 'object'],
        ['C', 'array'],
      ]),
      refused: false,
    });
    const wrong = async () => [error('Property [B] expected type: JSONObject, found: JSONArray')];
    await expect(measureShapes(shapes, original, wrong)).rejects.toThrow('A[].B');
    await expect(measureShapes(shapes, original, refuse)).rejects.toThrow('A[].B');
    await expect(
      measureShapes({ 'A[].B': 'object' }, { ...original, refused: true }, wrong)
    ).resolves.toMatchObject({ count: 1, refused: true });
    await expect(measureShapes({ A: 'array' }, original, accept)).rejects.toThrow(
      'No supplemental'
    );
  });

  it('counts the Route item only with the separate /0 error observed on the same change set', async () => {
    const original = { path: 'AuthorizationScopes', refused: true };
    const shapes = {
      AuthorizationScopes: 'array',
      RequestParameters: 'object',
      'RequestParameters[]': 'object',
    };
    const root = '/Resources/R/Properties/RequestParameters';
    const parent = {
      ...error('Property [RequestParameters] expected type: JSONObject, found: JSONArray'),
      ValidationPath: root,
    };
    const item = {
      ...error('Property [0] expected type: JSONObject, found: JSONArray'),
      ValidationPath: root + '/0',
    };
    const result = await measureShapes(shapes, original, async (props) => {
      if (Array.isArray(props.RequestParameters) && props.RequestParameters.length === 0)
        return [parent];
      expect(props).toEqual({ RequestParameters: [[]] });
      return [parent, item];
    });
    expect(result).toEqual({
      ...fingerprint([
        ['RequestParameters', 'object'],
        ['RequestParameters[]', 'object'],
      ]),
      refused: true,
    });
    await expect(measureShapes(shapes, original, async () => [parent])).rejects.toThrow(
      'RequestParameters[]'
    );
  });

  it('sends the chunks after the first and fails on a validation error or an unbuilt site', async () => {
    const sites = {
      required: { A: ['X'], 'A.B': ['Z', 'Y'] },
      closed: new Set(['A.B']),
      topRequired: [],
    };
    const sent: unknown[] = [];
    const result = await measureSites(schema, sites, async (props) => {
      sent.push(props);
      return [];
    });
    expect(sent).toEqual([{ [PROBE_KEY]: 'x', A: [{ B: { [PROBE_KEY]: 'x' } }] }]);
    expect(result).toEqual({ ...fingerprint([['A.B', ['Y', 'Z'], true]]), errors: 0 });
    await expect(measureSites(schema, sites, refuse)).rejects.toThrow('Validation failed');
    await expect(measureSites({}, sites, accept)).rejects.toThrow('Unbuilt');
  });

  it('measures one empty combinator at a time and requires all named members for a refusal', async () => {
    const paths = { 'A.B': ['X'] };
    const result = await measureCombinators(schema, paths, async (props) => {
      expect(props).toEqual({ A: [{ B: {} }] });
      return [missing];
    });
    expect(result).toEqual({ 'A.B': { required: ['X'], refused: true } });
    await expect(measureCombinators(schema, paths, accept)).resolves.toEqual({
      'A.B': { required: ['X'], refused: false },
    });
    await expect(measureCombinators(schema, { 'A.B': ['X', 'Y'] }, refuse)).rejects.toThrow(
      'unambiguous'
    );
    await expect(measureCombinators({}, paths, accept)).rejects.toThrow('Cannot probe');
  });

  it('distinguishes known missing root properties from failures at the probed path', async () => {
    const paths = { 'A.B': ['X'] };
    const withTop = { ...schema, required: ['Name'] };
    const root = {
      ...error('Required property [Name] not found'),
      ValidationPath: '/Resources/R/Properties',
    };
    await expect(measureCombinators(withTop, paths, async () => [root])).resolves.toEqual({
      'A.B': { required: ['X'], refused: false },
    });
    await expect(measureCombinators(withTop, paths, async () => [root, missing])).resolves.toEqual({
      'A.B': { required: ['X'], refused: true },
    });
    await expect(measureCombinators(schema, paths, async () => [root])).rejects.toThrow(
      'unambiguous'
    );
    await expect(
      measureCombinators(withTop, paths, async () => [root, error('unparsed')])
    ).rejects.toThrow('unambiguous');
    await expect(
      measureCombinators(withTop, paths, async () => Array(50).fill(root))
    ).rejects.toThrow('unambiguous');
  });
});
