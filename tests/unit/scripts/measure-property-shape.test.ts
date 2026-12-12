/**
 * The pure parts of `scripts/measure-property-shape.ts` (go-to-k/cdkd#8099):
 * the probed path, the template, and the refusal read from the events.
 */
import { describe, it, expect } from 'vite-plus/test';
import type { OperationEvent } from '@aws-sdk/client-cloudformation';
import {
  probePath,
  refusesKind,
  wrongKindProperties,
} from '../../../scripts/measure-property-shape.ts';

const event = (path: string, reason: string, extra: Partial<OperationEvent> = {}): OperationEvent => ({
  EventType: 'VALIDATION_ERROR',
  LogicalResourceId: 'R',
  ValidationName: 'PROPERTY_VALIDATION',
  ValidationPath: `/Resources/R/Properties${path}`,
  ValidationStatusReason: reason,
  ...extra,
});

describe('probePath', () => {
  it('prefers a top-level path, then the shallowest, then by name', () => {
    expect(probePath({ 'A.B': 'object', Z: 'array', Y: 'object' })).toEqual(['Y', 'object']);
    expect(probePath({ 'A[].B': 'object', 'A.C': 'array', 'Q.R.S': 'array' })).toEqual(['A.C', 'array']);
    expect(probePath({ Odd: 'string' })).toBeUndefined();
  });
});

describe('wrongKindProperties', () => {
  it('puts the opposite kind at the path, elements wrapped', () => {
    expect(wrongKindProperties('Tags', 'array')).toEqual({ Tags: {} });
    expect(wrongKindProperties('Cfg', 'object')).toEqual({ Cfg: [] });
    expect(wrongKindProperties('A[].B', 'object')).toEqual({ A: [{ B: [] }] });
    expect(wrongKindProperties('Tags[]', 'object')).toEqual({ Tags: [[]] });
  });
});

describe('refusesKind', () => {
  it('reads the per-property and the aggregated forms, at the probed path and kind only', () => {
    const own = event('/Tags', 'Property [Tags] expected type: JSONArray, found: JSONObject');
    expect(refusesKind([own], 'Tags', 'array')).toBe(true);
    expect(refusesKind([own], 'Tags', 'object')).toBe(false);
    expect(refusesKind([own], 'Other', 'array')).toBe(false);
    const agg = event(
      '',
      'Resource failed early property validation due to: [#: required key [P] not found, #/A/0/B: expected type: JSONObject, found: JSONArray]'
    );
    expect(refusesKind([agg], 'A[].B', 'object')).toBe(true);
    expect(refusesKind([{ ...own, ValidationFailureMode: 'WARN' }], 'Tags', 'array')).toBe(false);
    expect(refusesKind([], 'Tags', 'array')).toBe(false);
  });
});
