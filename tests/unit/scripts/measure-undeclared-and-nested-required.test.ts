/**
 * The pure parts of `scripts/measure-undeclared-and-nested-required.ts`
 * (go-to-k/cdkd#8099): the change-set plan, the template it sends, and the
 * fold of CloudFormation's validation events.
 */
import { describe, it, expect } from 'vite-plus/test';
import type { OperationEvent } from '@aws-sdk/client-cloudformation';
import {
  CHUNK_BUDGET,
  PROBE_KEY,
  arrayDepths,
  buildProperties,
  foldEvents,
  measurementsOf,
  planChunks,
  type TypeSites,
} from '../../../scripts/measure-undeclared-and-nested-required.ts';

const sites = (
  required: Record<string, string[]>,
  closed: string[] = [],
  topRequired: string[] = []
): TypeSites => ({ required, closed: new Set(closed), topRequired });

const schema = {
  properties: {
    Tags: { type: 'array', items: { $ref: '#/definitions/Tag' } },
    Config: { $ref: '#/definitions/Config' },
    Union: { oneOf: [{ type: 'object', properties: { Arm: { type: 'object', properties: {} } } }] },
  },
  definitions: {
    Tag: { type: 'object', properties: { Key: {}, Value: {} }, additionalProperties: false },
    Config: {
      type: 'object',
      properties: { Rules: { type: 'array', items: { type: 'array', items: { $ref: '#/definitions/Rule' } } } },
    },
    Rule: { type: 'object', properties: { Name: {} } },
  },
};

describe('planChunks', () => {
  it('never puts a site under another site of the same change set', () => {
    const chunks = planChunks(sites({ A: ['X'], 'A.B': ['Y'], C: ['Z'] }));
    for (const chunk of chunks) {
      for (const s of chunk) for (const t of chunk) expect(t.startsWith(`${s}.`), `${s} / ${t}`).toBe(false);
    }
    expect(chunks.flat().sort()).toEqual(['A', 'A.B', 'C']);
  });

  it('keeps each change set within the error budget, enclosing objects and the top level counted', () => {
    const required: Record<string, string[]> = { Outer: Array.from({ length: 10 }, (_, i) => `O${i}`) };
    for (let i = 0; i < 20; i++) required[`Outer.S${i}`] = ['A', 'B', 'C'];
    const plan = planChunks(sites(required, ['Outer.S0'], ['T1', 'T2']));
    expect(plan.length).toBeGreaterThan(2);
    for (const chunk of plan) {
      const ancestors = new Set(chunk.flatMap((s) => (s.includes('.') ? [s.split('.')[0]!] : [])));
      const errors =
        3 +
        chunk.reduce((n, s) => n + (required[s]?.length ?? 0) + (s === 'Outer.S0' ? 1 : 0), 0) +
        [...ancestors].reduce((n, a) => n + required[a]!.length, 0);
      expect(errors).toBeLessThanOrEqual(CHUNK_BUDGET);
    }
  });

  it('gives a type with no nested site one change set for its top-level probe', () => {
    expect(planChunks(sites({}))).toEqual([[]]);
  });
});

describe('arrayDepths / buildProperties', () => {
  it('wraps arrays (nested ones too), follows $ref and combinator arms', () => {
    expect(arrayDepths(schema, 'Tags')).toEqual([1]);
    expect(arrayDepths(schema, 'Config.Rules')).toEqual([0, 2]);
    expect(arrayDepths(schema, 'Union.Arm')).toEqual([0, 0]);
    expect(arrayDepths(schema, 'Missing.Path')).toBeUndefined();
  });

  it('declares the probe at the top level and in each closed site, nothing else', () => {
    const s = sites({ Tags: ['Key', 'Value'], 'Config.Rules': ['Name'] }, ['Tags']);
    const { properties, unbuilt } = buildProperties(schema, s, ['Tags', 'Config.Rules', 'Missing']);
    expect(properties).toEqual({
      [PROBE_KEY]: 'x',
      Tags: [{ [PROBE_KEY]: 'x' }],
      Config: { Rules: [[{}]] },
    });
    expect(unbuilt).toEqual(['Missing']);
  });
});

const event = (path: string, reason: string, extra: Partial<OperationEvent> = {}): OperationEvent => ({
  EventType: 'VALIDATION_ERROR',
  LogicalResourceId: 'R',
  ValidationName: 'PROPERTY_VALIDATION',
  ValidationPath: `/Resources/R/Properties${path}`,
  ValidationStatusReason: reason,
  ...extra,
});

describe('foldEvents', () => {
  it('reads per-property events, array indices dropped, the member-pointer form folded to its object', () => {
    const r = foldEvents([
      event(`/${PROBE_KEY}`, `Unsupported property [${PROBE_KEY}]`),
      event('/Tags/0', `Unsupported property [${PROBE_KEY}]`),
      event('/Tags/0', 'Required property [Key] not found'),
      event('/Config/Rules/0/0', 'Required property [Name] not found'),
    ]);
    expect(r.unsupported).toEqual(new Map([['', new Set([PROBE_KEY])], ['Tags', new Set([PROBE_KEY])]]));
    expect(r.required).toEqual(new Map([['Tags', new Set(['Key'])], ['Config.Rules', new Set(['Name'])]]));
    expect(r.count).toBe(4);
  });

  it('reads the aggregated handler-schema message, keeping unparsed items as other', () => {
    const r = foldEvents([
      event(
        '',
        `Resource failed early property validation due to: [#: required key [P] not found, #: extraneous key [${PROBE_KEY}] is not permitted, #/Actions/0/Fixed: required key [StatusCode] not found, #/Actions/0/Fixed: extraneous key [${PROBE_KEY}] is not permitted, #/T/0: #: 2 subschemas matched instead of one]`
      ),
    ]);
    expect(r.unsupported).toEqual(
      new Map([['', new Set([PROBE_KEY])], ['Actions.Fixed', new Set([PROBE_KEY])]])
    );
    expect(r.required).toEqual(new Map([['', new Set(['P'])], ['Actions.Fixed', new Set(['StatusCode'])]]));
    expect([...r.other]).toEqual(['PROPERTY_VALIDATION: #/T/0: #: 2 subschemas matched instead of one']);
  });

  it('never counts a WARN-mode event, nor another validation, as a refusal', () => {
    const r = foldEvents([
      event('/Tags/0', 'Required property [Key] not found', { ValidationFailureMode: 'WARN' }),
      event('', 'needs a recorder', { ValidationName: 'CONFIG_RECORDER_VALIDATION' }),
      { EventType: 'STACK_EVENT' } as OperationEvent,
    ]);
    expect(r.required.size).toBe(0);
    expect(r.unsupported.size).toBe(0);
    expect(r.other.size).toBe(2);
  });
});

describe('measurementsOf', () => {
  const s = sites({ Tags: ['Key', 'Value'], 'Config.Rules': ['Name'] }, ['Tags', 'Other']);
  it('records refused members per path and closed paths split by refusal', () => {
    const refusals = foldEvents([
      event(`/${PROBE_KEY}`, `Unsupported property [${PROBE_KEY}]`),
      event('/Tags/0', `Unsupported property [${PROBE_KEY}]`),
      event('/Tags/0', 'Required property [Key] not found'),
      event('/Tags/0', 'Required property [Bogus] not found'),
    ]);
    const m = measurementsOf(s, [{ chunk: ['Tags', 'Config.Rules', 'Other'], refusals, unbuilt: ['Other'] }]);
    expect(m.undeclared).toEqual({
      refused: true,
      nested: { refused: ['Tags'], accepted: [] },
      unbuilt: ['Other'],
    });
    expect(m.nested).toEqual({
      Tags: { required: ['Key', 'Value'], refused: ['Key'] },
      'Config.Rules': { required: ['Name'], refused: [] },
    });
  });

  it('marks a 50-error change set truncated and a type not validated early', () => {
    const many = Array.from({ length: 50 }, () => event('/X', 'Required property [Q] not found'));
    const m = measurementsOf(s, [{ chunk: ['Tags'], refusals: foldEvents(many), unbuilt: [] }], true);
    expect(m.undeclared).toMatchObject({ refused: false, truncated: true, notValidated: true });
  });
});
