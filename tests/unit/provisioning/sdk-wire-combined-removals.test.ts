import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vite-plus/test';
import {
  BY_DESIGN,
  COMBINED_REMOVALS,
  MAX_COMBINED_UNMEASURED,
  UNMEASURED_COMBINED,
  combinedRemovalKey,
  skippedResetUnits,
  staleCombinedRemovals,
  unpinnedCombinedRemovals,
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

// Every resource type a wire suite probes, read from the case sources (the
// `sdk-wire-cases*.ts` lists and the cases the `sdk-wire-coverage*.test.ts`
// suites define inline), from code lines only: the lists live in several test
// files, some of them under vi.mock, so no one process holds them all. Other
// `sdk-wire-*` files name types they never pass to `describeWireCases`.
const casedTypes = (): Set<string> => {
  const dir = fileURLToPath(new URL('.', import.meta.url));
  const types = new Set<string>();
  const sources = readdirSync(dir).filter((f) =>
    /^sdk-wire-(cases.*\.ts|coverage.*\.test\.ts)$/.test(f)
  );
  for (const file of sources) {
    const code = readFileSync(join(dir, file), 'utf8');
    // A file-level `const NAME = 'AWS::…';`, for `resourceType: NAME,`.
    const consts = new Map(
      [...code.matchAll(/^const (\w+) = '(AWS::\w+::\w+)';$/gm)].map((m) => [m[1]!, m[2]!])
    );
    // A property on a line of its own, indented by spaces alone (a comment
    // line, which starts `//` or `*`, never matches), spelling the type or a
    // const; or the EC2 suite's `tc('AWS::…', …)` helper.
    for (const m of code.matchAll(
      /^ *resourceType: (?:'(AWS::\w+::\w+)'|(\w+)),$|\btc\(\s*'(AWS::\w+::\w+)'/gm
    )) {
      const type = m[1] ?? (m[2] === undefined ? m[3] : consts.get(m[2]));
      if (type !== undefined) types.add(type);
    }
  }
  return types;
};

describe('the combined-removal ledger', () => {
  it('keys each row `<A>+<B>` and cites an issue, a by-design reason or the legacy marker', () => {
    expect(combinedRemovalKey('FilterPolicy', 'FilterPolicyScope')).toBe(
      'FilterPolicy+FilterPolicyScope'
    );
    for (const [type, rows] of Object.entries(COMBINED_REMOVALS)) {
      expect(type).toMatch(/^AWS::\w+::\w+$/);
      for (const [key, row] of Object.entries(rows)) {
        expect(key, `${type} ${key}`).toMatch(/^\w+\+\w+$/);
        expect(row.evidence, `${type} ${key}`).toMatch(
          new RegExp(`^(#[1-9]\\d*|${UNMEASURED_COMBINED}|${BY_DESIGN}\\S.{20,})$`)
        );
        // Every row pins what it skips.
        expect(row.skips.length, `${type} ${key}`).toBeGreaterThan(0);
      }
    }
  });

  it("accepts a row's pinned members only: another member skipped beside them fails", () => {
    const type = 'AWS::ApiGateway::RestApi';
    const key = 'Name+FailOnWarnings';
    const pinned = COMBINED_REMOVALS[type]![key]!.skips;
    expect(unpinnedCombinedRemovals(type, { [key]: [...pinned] })).toEqual({});
    const extra = 'PutRestApiCommand ["failOnWarnings"] false';
    expect(unpinnedCombinedRemovals(type, { [key]: [...pinned, extra] })).toEqual({
      [key]: [extra],
    });
    // A multiset: a pinned member skipped one more time is a surplus skip.
    expect(unpinnedCombinedRemovals(type, { [key]: [...pinned, pinned[0]!] })).toEqual({
      [key]: [pinned[0]],
    });
    // A pair with no row: every member it skips.
    expect(unpinnedCombinedRemovals(type, { 'Name+Mode2': [extra] })).toEqual({
      'Name+Mode2': [extra],
    });
  });

  it('reports a row nobody flags, and a pinned member nobody skips, as stale', () => {
    const type = 'AWS::EFS::FileSystem';
    const key = 'FileSystemPolicy+BypassPolicyLockoutSafetyCheck';
    const pinned = COMBINED_REMOVALS[type]![key]!.skips;
    const seen = (units: readonly string[], n: number) =>
      new Map([[key, new Map(units.map((u) => [u, n]))]]);
    expect(staleCombinedRemovals(type, seen(pinned, 1))).toEqual({});
    expect(staleCombinedRemovals(type, new Map())).toEqual({ [key]: [...pinned] });
    expect(staleCombinedRemovals(type, seen([], 1))).toEqual({ [key]: [...pinned] });
    // A member pinned twice that no bag skips twice any more is stale once.
    const twice = { ...COMBINED_REMOVALS[type]![key]!, skips: [...pinned, ...pinned] };
    COMBINED_REMOVALS[type]![key] = twice;
    try {
      expect(staleCombinedRemovals(type, seen(pinned, 1))).toEqual({ [key]: [...pinned] });
      expect(staleCombinedRemovals(type, seen(pinned, 2))).toEqual({});
    } finally {
      COMBINED_REMOVALS[type]![key] = { ...twice, skips: pinned };
    }
  });

  it('lists only resource types a wire suite probes', () => {
    // A row under a misspelt or unprobed type is never checked, so it would
    // stay forever.
    const cased = casedTypes();
    expect(cased.has('AWS::SNS::Subscription')).toBe(true);
    // Through a const (sdk-wire-cases-15.ts) and the EC2 suite's `tc` helper.
    expect(cased.has('AWS::FSx::FileSystem')).toBe(true);
    expect(cased.has('AWS::EC2::NetworkAcl')).toBe(true);
    expect(cased.has('AWS::EC2::SubnetNetworkAclAssociation')).toBe(true);
    // Named only by a read-refuse test, which runs no wire case.
    expect(cased.has('AWS::CloudFormation::CustomResource')).toBe(false);
    for (const type of Object.keys(COMBINED_REMOVALS)) expect(cased.has(type), type).toBe(true);
  });

  it('holds exactly MAX_COMBINED_UNMEASURED legacy rows: a new one cites its measurement', () => {
    const unmeasured = Object.values(COMBINED_REMOVALS)
      .flatMap((rows) => Object.values(rows))
      .filter((row) => row.evidence === UNMEASURED_COMBINED).length;
    expect(
      unmeasured,
      `${unmeasured} rows of sdk-wire-combined-removals.ts are unmeasured where ` +
        `MAX_COMBINED_UNMEASURED is ${MAX_COMBINED_UNMEASURED}. A new row cites the issue carrying ` +
        'its measurement, never the marker; after measuring a legacy row, lower the count to match.'
    ).toBe(MAX_COMBINED_UNMEASURED);
  });
});
