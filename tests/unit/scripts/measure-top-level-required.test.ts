/**
 * The event fold and serializer of the population measurement behind the
 * top-level `required` pre-flight (go-to-k/cdkd#8082).
 */
import { describe, it, expect } from 'vite-plus/test';
import { foldEvents, serializeMeasurements } from '../../../scripts/measure-top-level-required.ts';

describe('foldEvents', () => {
  it('keeps Required-property events per logical id, other validation events apart', () => {
    const folded = foldEvents([
      { EventType: 'STACK_EVENT', LogicalResourceId: 'R0' },
      {
        EventType: 'VALIDATION_ERROR',
        LogicalResourceId: 'R0',
        ValidationName: 'PROPERTY_VALIDATION',
        ValidationStatusReason: 'Required property [Actions] not found',
      },
      {
        EventType: 'VALIDATION_ERROR',
        LogicalResourceId: 'R0',
        ValidationName: 'PROPERTY_VALIDATION',
        ValidationStatusReason: 'Required property [Priority] not found',
      },
      {
        EventType: 'VALIDATION_ERROR',
        LogicalResourceId: 'R1',
        ValidationName: 'NAME_CONFLICT_VALIDATION',
        ValidationStatusReason: 'Resource already exists',
      },
      { EventType: 'VALIDATION_ERROR', ValidationStatusReason: 'Required property [X] not found' },
    ]);
    expect([...folded.get('R0')!.refused].sort()).toEqual(['Actions', 'Priority']);
    expect([...folded.get('R0')!.other]).toEqual([]);
    expect([...folded.get('R1')!.refused]).toEqual([]);
    expect([...folded.get('R1')!.other]).toEqual(['NAME_CONFLICT_VALIDATION: Resource already exists']);
    expect(folded.size).toBe(2);
  });
});

describe('serializeMeasurements', () => {
  it('writes one sorted type per line and parses back', () => {
    const text = serializeMeasurements({
      _comment: ['c'],
      region: 'us-east-1',
      measuredOn: '2026-12-11',
      evidence: '#8082',
      types: {
        'AWS::Z::T': { required: ['a'], refused: ['a'] },
        'AWS::A::T': { required: ['a'], unrecognized: true },
      },
    });
    const lines = text.split('\n');
    expect(lines.findIndex((l) => l.includes('AWS::A::T'))).toBeLessThan(
      lines.findIndex((l) => l.includes('AWS::Z::T'))
    );
    expect(JSON.parse(text).types['AWS::Z::T']).toEqual({ required: ['a'], refused: ['a'] });
  });
});
