import { describe, expect, it } from 'vite-plus/test';
import {
  BY_DESIGN,
  COMBINED_REMOVALS,
  MAX_COMBINED_UNMEASURED,
  UNMEASURED_COMBINED,
  combinedRemovalKey,
  skippedResetUnits,
} from './sdk-wire-combined-removals.js';

// go-to-k/cdkd#7683: the combined-removal discriminator and its ledger.

/** A `[command, input]` line as the harness records it. */
const call = (command: string, input: Record<string, unknown>): string =>
  JSON.stringify([command, input]);

const SUB = 'arn:aws:sns:us-east-1:123456789012:t:sub-0';
const setAttr = (name: string, value: string): string =>
  call('SetSubscriptionAttributesCommand', {
    SubscriptionArn: SUB,
    AttributeName: name,
    AttributeValue: value,
  });

describe('skippedResetUnits', () => {
  // A = FilterPolicy, B = FilterPolicyScope (#7677). Varying A on both sides
  // leaves it unchanged, so B's solo removal sends the same reset.
  const soloRemoved = [setAttr('FilterPolicyScope', 'MessageAttributes')];
  const sns = { soloRemoved, soloKept: [], soloVaried: soloRemoved };
  const combinedKept = [setAttr('FilterPolicy', '')];

  it("flags #7677's shape: B's reset call is skipped when A is removed with it", () => {
    expect(skippedResetUnits({ ...sns, combinedRemoved: combinedKept, combinedKept })).toEqual([
      // The ARN is not among them: A's own reset call names it too.
      'SetSubscriptionAttributesCommand ["AttributeName"] "FilterPolicyScope"',
      'SetSubscriptionAttributesCommand ["AttributeValue"] "MessageAttributes"',
    ]);
  });

  it('passes the fixed plan, which resets B beside A in either order', () => {
    for (const combinedRemoved of [
      [setAttr('FilterPolicy', ''), setAttr('FilterPolicyScope', 'MessageAttributes')],
      [setAttr('FilterPolicyScope', 'MessageAttributes'), setAttr('FilterPolicy', '')],
    ]) {
      expect(skippedResetUnits({ ...sns, combinedRemoved, combinedKept })).toEqual([]);
    }
  });

  // A = MemorySize, B = Environment, on an API taking the whole resource.
  const whole = (fields: Record<string, unknown>): string =>
    call('UpdateFunctionConfigurationCommand', { FunctionName: 'f', Timeout: 3, ...fields });
  const reset = { Environment: { Variables: {} } };

  it('passes a whole-resource request that relies on the API resetting an omitted B', () => {
    // B's solo removal sends the whole request (the kept side sends nothing),
    // carrying A's value; the combined removal sends it without A or B.
    expect(
      skippedResetUnits({
        soloRemoved: [whole({ MemorySize: 256 })],
        soloKept: [],
        soloVaried: [whole({ MemorySize: 257 })],
        combinedRemoved: [whole({})],
        combinedKept: [whole({})],
      })
    ).toEqual([]);
  });

  it('passes a whole-resource request that carries an explicit reset of B on both removals', () => {
    expect(
      skippedResetUnits({
        soloRemoved: [whole({ MemorySize: 256, ...reset })],
        soloKept: [],
        soloVaried: [whole({ MemorySize: 257, ...reset })],
        combinedRemoved: [whole(reset)],
        combinedKept: [whole({})],
      })
    ).toEqual([]);
  });

  it("flags a whole-resource request that drops B's explicit reset on the combined removal", () => {
    expect(
      skippedResetUnits({
        soloRemoved: [whole({ MemorySize: 256, ...reset })],
        soloKept: [],
        soloVaried: [whole({ MemorySize: 257, ...reset })],
        combinedRemoved: [whole({})],
        combinedKept: [whole({})],
      })
    ).toEqual(['UpdateFunctionConfigurationCommand ["Environment","Variables"] {}']);
  });

  it("flags A's value when the variation left it unstripped (a refused variation)", () => {
    expect(
      skippedResetUnits({
        soloRemoved: [whole({ MemorySize: 256 })],
        soloKept: [],
        soloVaried: [whole({ MemorySize: 256 })],
        combinedRemoved: [whole({})],
        combinedKept: [whole({})],
      })
    ).toEqual(['UpdateFunctionConfigurationCommand ["MemorySize"] 256']);
  });

  const del = call('DeleteFooCommand', { Id: 'x' });

  it("passes when A's removal alone already sends B's reset", () => {
    expect(
      skippedResetUnits({
        soloRemoved: [del],
        soloKept: [],
        soloVaried: [del],
        combinedRemoved: [del],
        combinedKept: [del],
      })
    ).toEqual([]);
  });

  it('counts each occurrence: a reset sent twice alone and once combined is one short', () => {
    expect(
      skippedResetUnits({
        soloRemoved: [del, del],
        soloKept: [],
        soloVaried: [del, del],
        combinedRemoved: [del],
        combinedKept: [],
      })
    ).toEqual(['DeleteFooCommand ["Id"] "x"']);
  });
});

describe('the combined-removal ledger', () => {
  it('keys each row `<A>+<B>` and cites an issue, a by-design reason or the legacy marker', () => {
    expect(combinedRemovalKey('FilterPolicy', 'FilterPolicyScope')).toBe(
      'FilterPolicy+FilterPolicyScope'
    );
    for (const [type, rows] of Object.entries(COMBINED_REMOVALS)) {
      expect(type).toMatch(/^AWS::\w+::\w+$/);
      for (const [key, evidence] of Object.entries(rows)) {
        expect(key, `${type} ${key}`).toMatch(/^\w+\+\w+$/);
        expect(evidence, `${type} ${key}`).toMatch(
          new RegExp(`^(#[1-9]\\d*|${UNMEASURED_COMBINED}|${BY_DESIGN}\\S.{20,})$`)
        );
      }
    }
  });

  it('holds exactly MAX_COMBINED_UNMEASURED legacy rows: a new one cites its measurement', () => {
    const unmeasured = Object.values(COMBINED_REMOVALS)
      .flatMap((rows) => Object.values(rows))
      .filter((evidence) => evidence === UNMEASURED_COMBINED).length;
    expect(
      unmeasured,
      `${unmeasured} rows of sdk-wire-combined-removals.ts are unmeasured where ` +
        `MAX_COMBINED_UNMEASURED is ${MAX_COMBINED_UNMEASURED}. A new row cites the issue carrying ` +
        'its measurement, never the marker; after measuring a legacy row, lower the count to match.'
    ).toBe(MAX_COMBINED_UNMEASURED);
  });
});
