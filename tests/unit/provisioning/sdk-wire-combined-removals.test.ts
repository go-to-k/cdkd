import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vite-plus/test';
import {
  ALL_OTHERS,
  BY_DESIGN,
  COMBINED_REMOVALS,
  MAX_COMBINED_UNMEASURED,
  UNMEASURED_COMBINED,
  combinedRemovalKey,
  sendsMemberNamed,
  sendsNoResetOfItsOwn,
  skippedResetUnits,
  staleCombinedRemovals,
  unpinnedCombinedRemovals,
} from './sdk-wire-combined-removals.js';
import { combinedPartners } from './sdk-wire-harness.js';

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
        // What the harness passes: A's own (non-empty) value is still flagged.
        a: [['MemorySize']],
        b: ['Environment'],
        soloWithoutA: [whole({})],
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

  it('flags a reset both solo removals send that the combined removal drops', () => {
    // A method setting rebuilt (remove, then re-put) when either field is
    // dropped alone, and not at all when both are.
    const rebuild = call('UpdateStageCommand', {
      patchOperations: [{ op: 'remove', path: '/p/GET' }],
    });
    expect(
      skippedResetUnits({
        soloRemoved: [rebuild],
        soloKept: [],
        soloVaried: [rebuild],
        combinedRemoved: [],
        combinedKept: [rebuild],
      })
    ).toEqual([
      'UpdateStageCommand ["patchOperations","*","op"] "remove"',
      'UpdateStageCommand ["patchOperations","*","path"] "/p/GET"',
    ]);
  });

  it('flags one of two equal reset values dropped (request identity, Codex review)', () => {
    // A and B are two feedback role ARNs, each reset to '' by its own call.
    const reset = (name: string): string =>
      call('SetTopicAttributesCommand', { AttributeName: name, AttributeValue: '' });
    expect(
      skippedResetUnits({
        soloRemoved: [reset('SuccessRole')],
        soloKept: [],
        soloVaried: [reset('SuccessRole')],
        combinedRemoved: [
          reset('FailureRole'),
          call('SetTopicAttributesCommand', { AttributeName: 'SuccessRole' }),
        ],
        combinedKept: [reset('FailureRole')],
      })
      // Flagged: no combined request sends SuccessRole's name and '' together.
    ).toEqual(['SetTopicAttributesCommand ["AttributeName"] "SuccessRole"']);
  });

  // go-to-k/cdkd#8241: what the single-removal verdicts already account for.
  const modify = (fields: Record<string, unknown>): string =>
    call('ModifyInstanceMetadataOptionsCommand', { InstanceId: 'i-1', ...fields });

  it("flags B's member missing from a request A's removal still sends", () => {
    expect(
      skippedResetUnits({
        soloRemoved: [modify({ HttpEndpoint: 'enabled' })],
        soloKept: [],
        soloVaried: [modify({ HttpEndpoint: 'enabled' })],
        combinedRemoved: [modify({ HttpTokens: 'optional' })],
        combinedKept: [modify({ HttpTokens: 'optional' })],
      })
    ).toEqual(['ModifyInstanceMetadataOptionsCommand ["HttpEndpoint"] "enabled"']);
  });

  const put = (policy: string): string =>
    call('PutFileSystemPolicyCommand', { FileSystemId: 'fs', Policy: policy, Bypass: true });
  const deletePolicy = call('DeleteFileSystemPolicyCommand', { FileSystemId: 'fs' });

  it("passes B as an option of A's call when A's removal makes no such call", () => {
    expect(
      skippedResetUnits({
        soloRemoved: [put('P')],
        soloKept: [],
        soloVaried: [put('P2')],
        combinedRemoved: [deletePolicy],
        combinedKept: [deletePolicy],
        // B removed from a bag that never had A: no put either.
        soloWithoutA: [],
      })
    ).toEqual([]);
  });

  it("flags B's own need of that call: B's removal without A still sends it", () => {
    // Codex review: Timeout's removal re-sends the configuration (Handler
    // riding it); a combined removal that skips the whole update is a skip.
    const config = (fields: Record<string, unknown>): string =>
      call('UpdateFunctionConfigurationCommand', { FunctionName: 'f', ...fields });
    expect(
      skippedResetUnits({
        soloRemoved: [config({ Handler: 'h', Timeout: 3 })],
        soloKept: [],
        soloVaried: [config({ Handler: 'h2', Timeout: 3 })],
        combinedRemoved: [],
        combinedKept: [],
        soloWithoutA: [config({ Timeout: 3 })],
      })
    ).toEqual([
      'UpdateFunctionConfigurationCommand ["FunctionName"] "f"',
      'UpdateFunctionConfigurationCommand ["Timeout"] 3',
    ]);
  });

  it("does not take a member for A's call without the run that proves it", () => {
    expect(
      skippedResetUnits({
        soloRemoved: [put('P')],
        soloKept: [],
        soloVaried: [put('P2')],
        combinedRemoved: [deletePolicy],
        combinedKept: [deletePolicy],
      })
    ).toEqual([
      'PutFileSystemPolicyCommand ["FileSystemId"] "fs"',
      'PutFileSystemPolicyCommand ["Bypass"] true',
    ]);
  });

  it("flags B's own reset call of a command A's removal no longer sends (not A's request)", () => {
    const scope = setAttr('FilterPolicyScope', 'MessageAttributes');
    const unsubscribe = call('UnsubscribeCommand', { SubscriptionArn: SUB });
    expect(
      skippedResetUnits({
        soloRemoved: [scope],
        soloKept: [],
        soloVaried: [scope],
        combinedRemoved: [unsubscribe],
        combinedKept: [unsubscribe],
      })
    ).toEqual([
      `SetSubscriptionAttributesCommand ["SubscriptionArn"] "${SUB}"`,
      'SetSubscriptionAttributesCommand ["AttributeName"] "FilterPolicyScope"',
      'SetSubscriptionAttributesCommand ["AttributeValue"] "MessageAttributes"',
    ]);
  });

  const attr = (name: string, value: string): string =>
    call('SetTopicAttributesCommand', { AttributeName: name, AttributeValue: value });

  it("compares a serialized document member by member: B's leaf dropped with A's (Codex review)", () => {
    // A = `A`, B = `B`, both in one policy document; varying A changes the
    // document string, but no longer hides B's leaf.
    const doc = (fields: Record<string, unknown>): string =>
      attr('Policy', JSON.stringify({ Kept: 1, ...fields }));
    expect(
      skippedResetUnits({
        soloRemoved: [doc({ A: 7, B: false })],
        soloKept: [],
        soloVaried: [doc({ A: 8, B: false })],
        combinedRemoved: [doc({})],
        combinedKept: [doc({})],
        a: [['Policy', 'A']],
        b: ['Policy', 'B'],
      })
    ).toEqual(['SetTopicAttributesCommand ["AttributeValue","{json}","B"] false']);
  });

  it("passes the document when the combined removal keeps B's reset leaf", () => {
    const doc = (fields: Record<string, unknown>): string =>
      attr('Policy', JSON.stringify({ Kept: 1, ...fields }));
    expect(
      skippedResetUnits({
        soloRemoved: [doc({ A: 7, B: false })],
        soloKept: [],
        soloVaried: [doc({ A: 8, B: false })],
        combinedRemoved: [doc({ B: false })],
        combinedKept: [doc({})],
        a: [['Policy', 'A']],
        b: ['Policy', 'B'],
      })
    ).toEqual([]);
  });

  it("passes A's own empty value, which no variation can vary", () => {
    expect(
      skippedResetUnits({
        soloRemoved: [attr('Policy', '{"Statement":[]}')],
        soloKept: [],
        soloVaried: [attr('Policy', '{"Statement":[]}')],
        combinedRemoved: [attr('Policy', '{}')],
        combinedKept: [attr('Policy', '{}')],
        a: [['Policy', 'Statement']],
        b: ['Policy', 'Version'],
        soloWithoutA: [attr('Policy', '{}')],
      })
    ).toEqual([]);
  });

  it('flags a reset of a child of B named like A (Codex review)', () => {
    // A = Policy.Enabled, B = Policy.RetryPolicy, whose reset sets its own
    // `Enabled` to false.
    const policy = (fields: Record<string, unknown>): string =>
      call('PutPolicyCommand', { Policy: fields });
    expect(
      skippedResetUnits({
        soloRemoved: [policy({ Enabled: true, RetryPolicy: { Enabled: false } })],
        soloKept: [],
        soloVaried: [policy({ Enabled: false, RetryPolicy: { Enabled: false } })],
        combinedRemoved: [policy({})],
        combinedKept: [policy({})],
        a: [['Policy', 'Enabled']],
        b: ['Policy', 'RetryPolicy'],
        soloWithoutA: [policy({ RetryPolicy: { Enabled: false } })],
      })
    ).toEqual(['PutPolicyCommand ["Policy","RetryPolicy","Enabled"] false']);
  });

  it("flags A's-named empty value under B, or one B's removal needs without A", () => {
    const runs = {
      soloRemoved: [attr('Policy', '{"B":{"Statement":[]}}')],
      soloKept: [],
      soloVaried: [attr('Policy', '{"B":{"Statement":[]}}')],
      combinedRemoved: [attr('Policy', '{}')],
      combinedKept: [attr('Policy', '{}')],
      a: [['Policy', 'Statement']],
      b: ['Policy', 'B'],
    };
    const flagged = ['SetTopicAttributesCommand ["AttributeValue","{json}","B","Statement"] []'];
    expect(skippedResetUnits({ ...runs, soloWithoutA: [attr('Policy', '{}')] })).toEqual(flagged);
    // Without the run that proves B does not need it: fail closed.
    expect(skippedResetUnits(runs)).toEqual(flagged);
  });

  it('flags a document reset when another request sends that member (Codex review)', () => {
    expect(
      skippedResetUnits({
        soloRemoved: [attr('ReplayPolicy', '{}')],
        soloKept: [],
        soloVaried: [attr('ReplayPolicy', '{}')],
        combinedRemoved: [attr('RawMessageDelivery', 'false')],
        combinedKept: [attr('RawMessageDelivery', 'false')],
      })
    ).toEqual([
      'SetTopicAttributesCommand ["AttributeName"] "ReplayPolicy"',
      'SetTopicAttributesCommand ["AttributeValue","{json}"] {}',
    ]);
  });

  const lifecycle = (filter: Record<string, unknown>): string =>
    call('PutBucketLifecycleConfigurationCommand', { Rules: [{ Filter: filter }] });
  const reshaped = {
    soloRemoved: [lifecycle({ And: { ObjectSizeLessThan: 5000, ObjectSizeGreaterThan: 100 } })],
    soloKept: [],
    soloVaried: [lifecycle({ And: { ObjectSizeLessThan: 5000, ObjectSizeGreaterThan: 101 } })],
    combinedRemoved: [lifecycle({ ObjectSizeLessThan: 5000 })],
    combinedKept: [lifecycle({ ObjectSizeLessThan: 5000 })],
  };

  const b = ['Rules', 0, 'Prefix'];

  it('passes a member the combined template still declares, sent in another shape', () => {
    // The template spells the size as a string, the wire as a number.
    const combinedBag = { Rules: [{ ObjectSizeLessThan: '5000' }] };
    expect(skippedResetUnits({ ...reshaped, combinedBag, b })).toEqual([]);
  });

  it("flags it when the same name and value sit outside B's struct", () => {
    const combinedBag = { Rules: [{}], Other: { ObjectSizeLessThan: '5000' } };
    expect(skippedResetUnits({ ...reshaped, combinedBag, b })).toEqual([
      'PutBucketLifecycleConfigurationCommand ["Rules","*","Filter","And","ObjectSizeLessThan"] 5000',
    ]);
  });

  it('flags the same member when the combined template no longer declares that value', () => {
    expect(skippedResetUnits({ ...reshaped, combinedBag: { Rules: [{}] }, b })).toEqual([
      'PutBucketLifecycleConfigurationCommand ["Rules","*","Filter","And","ObjectSizeLessThan"] 5000',
    ]);
  });

  it("flags B's reset whose value a kept sibling happens to hold (Codex review)", () => {
    // A = Comment, B = Logging, whose reset sets Logging.Enabled false; the
    // kept DistributionConfig.Enabled is false too.
    const update = (config: Record<string, unknown>): string =>
      call('UpdateDistributionCommand', { DistributionConfig: { Enabled: false, ...config } });
    expect(
      skippedResetUnits({
        soloRemoved: [update({ Comment: 'c', Logging: { Enabled: false } })],
        soloKept: [],
        soloVaried: [update({ Comment: 'c2', Logging: { Enabled: false } })],
        combinedRemoved: [update({ Logging: { Enabled: true } })],
        combinedKept: [update({})],
        combinedBag: { DistributionConfig: { Enabled: false } },
        a: [['DistributionConfig', 'Comment']],
        b: ['DistributionConfig', 'Logging'],
      })
    ).toEqual(['UpdateDistributionCommand ["DistributionConfig","Logging","Enabled"] false']);
  });

  const patch = (ops: Record<string, unknown>[]): string =>
    call('UpdateStageCommand', { restApiId: 'a', patchOperations: ops });
  const moved = { op: 'remove', path: '/p/GET' };
  const metrics = { op: 'replace', path: '/p/*/metrics/enabled', value: 'true' };
  const caching = (value: string) => ({ op: 'replace', path: '/p/*/caching/enabled', value });

  it("flags A's own list entry re-asserted beside B's change: a row, never derived", () => {
    expect(
      skippedResetUnits({
        soloRemoved: [patch([moved, caching('true'), metrics])],
        soloKept: [],
        soloVaried: [patch([moved, caching('false'), metrics])],
        combinedRemoved: [patch([moved, metrics])],
        combinedKept: [],
        soloWithoutA: [patch([moved, metrics])],
      })
    ).toEqual([
      'UpdateStageCommand ["patchOperations","*","op"] "replace"',
      'UpdateStageCommand ["patchOperations","*","path"] "/p/*/caching/enabled"',
    ]);
  });

  it("flags B's own member in A's list entry (named like B)", () => {
    const entry = (a: number, withB: boolean): string =>
      call('PutItemsCommand', { Items: [{ Id: 'i', A: a, ...(withB ? { B: false } : {}) }] });
    expect(
      skippedResetUnits({
        soloRemoved: [entry(1, true)],
        soloKept: [],
        soloVaried: [entry(2, true)],
        combinedRemoved: [call('PutItemsCommand', { Items: [{ Id: 'i' }] })],
        combinedKept: [call('PutItemsCommand', { Items: [{ Id: 'i' }] })],
        b: ['Items', 0, 'B'],
      })
    ).toEqual(['PutItemsCommand ["Items","*","B"] false']);
  });

  it("flags B's renamed reset in A's list entry (Codex review)", () => {
    // B = Items[0].Enabled, sent on the wire as `IsEnabled`.
    const items = (entry: Record<string, unknown>): string =>
      call('PutItemsCommand', { Items: [{ Id: 'i', ...entry }] });
    const runs = {
      soloRemoved: [items({ A: 1, IsEnabled: false })],
      soloKept: [],
      soloVaried: [items({ A: 2, IsEnabled: false })],
      combinedRemoved: [items({})],
      combinedKept: [items({})],
      b: ['Items', 0, 'Enabled'],
      soloWithoutA: [items({ IsEnabled: false })],
    };
    // By its registered wire name (an unregistered one fails the landing
    // tracer, `sdk-wire-member-renames.ts`).
    expect(skippedResetUnits({ ...runs, bWireNames: ['IsEnabled'] })).toEqual([
      'PutItemsCommand ["Items","*","IsEnabled"] false',
    ]);
  });

  it("flags a reset beside A's value at the request's root, outside any list entry", () => {
    expect(
      skippedResetUnits({
        soloRemoved: [whole({ MemorySize: 256, Timeout: 30 })],
        soloKept: [],
        soloVaried: [whole({ MemorySize: 257, Timeout: 30 })],
        combinedRemoved: [whole({})],
        combinedKept: [whole({})],
      })
    ).toEqual(['UpdateFunctionConfigurationCommand ["Timeout"] 30']);
  });
});

describe('sendsNoResetOfItsOwn', () => {
  const whole = (fields: Record<string, unknown>): string =>
    call('UpdateFunctionConfigurationCommand', { FunctionName: 'f', ...fields });

  it('holds for a whole-resource request that sends what any change sends', () => {
    // B removed: the request without B. Two unrelated changes: the same
    // request, each with one other value changed.
    expect(
      sendsNoResetOfItsOwn(
        [whole({ MemorySize: 256 })],
        [[whole({ MemorySize: 256, Description: 'x' })], [whole({ MemorySize: 257 })]]
      )
    ).toBe(true);
  });

  it("fails for an explicit reset value or a reset call of B's own", () => {
    expect(
      sendsNoResetOfItsOwn(
        [whole({ MemorySize: 256, Environment: { Variables: {} } })],
        [[whole({ MemorySize: 256 })], [whole({ MemorySize: 257 })]]
      )
    ).toBe(false);
    // #7677's shape: the scope reset is a call no unrelated change makes.
    expect(
      sendsNoResetOfItsOwn(
        [setAttr('FilterPolicyScope', 'MessageAttributes')],
        [[setAttr('RawMessageDelivery', 'true')], [setAttr('RedrivePolicy', '{}')]]
      )
    ).toBe(false);
  });
});

describe('sendsMemberNamed', () => {
  it('finds a member by name at any depth, inside a serialized document, or as a container', () => {
    const req = (input: Record<string, unknown>): string => JSON.stringify(['C', input]);
    // Wrapped by the SDK (`Items`), renamed struct: still found by name.
    expect(sendsMemberNamed([req({ Assoc: { Items: [{ includeBody: true }] } })], 'includebody')).toBe(true);
    // An explicit `{}` reset is a container.
    expect(sendsMemberNamed([req({ Environment: { Variables: {} } })], 'variables')).toBe(true);
    // Codex review: the default rides a serialized document.
    expect(sendsMemberNamed([req({ Policy: '{"B":false,"X":1}' })], 'b')).toBe(true);
    // A list index is not a member name; a map key spelling a number is
    // (Codex review).
    expect(sendsMemberNamed([req({ List: ['x'] })], '0')).toBe(false);
    expect(sendsMemberNamed([req({ ResponseParameters: { '200': {} } })], '200')).toBe(true);
    expect(sendsMemberNamed([req({ Doc: '{"200":{}}' })], '200')).toBe(true);
    // A key/value-pair API names the member in a value.
    expect(sendsMemberNamed([req({ AttributeName: 'FilterPolicyScope' })], 'filterpolicyscope')).toBe(true);
    expect(sendsMemberNamed([req({ Other: 1 })], 'b')).toBe(false);
  });
});

describe('combinedPartners', () => {
  const bag = {
    Enabled: true,
    Name: 'n',
    Config: { A: 1, B: 2, C: 3, Req: 4, Fixed: 5 },
    Rules: [{ X: 1, Y: 2 }],
  };
  const partners = (b: (string | number)[], createOnly: string[] = []) =>
    combinedPartners({ bag, createOnly: new Set(createOnly) }, b, new Set(['Name']), {
      Config: ['Req'],
    });

  it("removes each sibling and each enclosing struct's member, then every sibling at once", () => {
    expect(partners(['Config', 'B'], ['Config.Fixed'])).toEqual([
      [['Config', 'A']],
      [['Config', 'C']],
      // Top level: never Config itself (it holds B), never the required Name.
      [['Enabled']],
      [['Rules']],
      [
        ['Config', 'A'],
        ['Config', 'C'],
      ],
    ]);
  });

  it('skips a list level: its elements are not members', () => {
    expect(partners(['Rules', 0, 'X'])).toEqual([
      [['Rules', 0, 'Y']],
      [['Enabled']],
      [['Config']],
    ]);
  });

  it('pairs a top-level B with the other optional top-levels, and all of them at once', () => {
    expect(partners(['Enabled'])).toEqual([
      [['Config']],
      [['Rules']],
      [['Config'], ['Rules']],
    ]);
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
    expect(combinedRemovalKey([['FilterPolicy']], ['FilterPolicyScope'])).toBe(
      'FilterPolicy+FilterPolicyScope'
    );
    // A nested pair: each side a dotted path, list indices as `*`.
    expect(combinedRemovalKey([['Rules', 0, 'A']], ['Rules', 0, 'B'])).toBe('Rules.*.A+Rules.*.B');
    // An uncle: a member of a struct enclosing B's.
    expect(combinedRemovalKey([['Enabled']], ['Config', 'B'])).toBe('Enabled+Config.B');
    // Every other member of B's struct at once.
    expect(
      combinedRemovalKey(
        [
          ['Config', 'A'],
          ['Config', 'C'],
        ],
        ['Config', 'B']
      )
    ).toBe(`Config.${ALL_OTHERS}+Config.B`);
    expect(combinedRemovalKey([['A'], ['C']], ['B'])).toBe(`${ALL_OTHERS}+B`);
    for (const [type, rows] of Object.entries(COMBINED_REMOVALS)) {
      expect(type).toMatch(/^AWS::\w+::\w+$/);
      for (const [key, row] of Object.entries(rows)) {
        expect(key, `${type} ${key}`).toMatch(/^[^\s+]+\+[^\s+]+$/);
        expect(row.evidence, `${type} ${key}`).toMatch(
          new RegExp(`^(#[1-9]\\d*|${UNMEASURED_COMBINED}|${BY_DESIGN}\\S.{20,})$`)
        );
        // Every row pins what it skips.
        expect(row.skips.length, `${type} ${key}`).toBeGreaterThan(0);
      }
    }
  });

  it("accepts a row's pinned members only: another member skipped beside them fails", () => {
    const type = 'AWS::CodeBuild::Project';
    const key = '{others}+ResourceAccessRole';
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
    const type = 'AWS::DynamoDB::Table';
    const key = 'OnDemandThroughput.MaxReadRequestUnits+OnDemandThroughput.MaxWriteRequestUnits';
    const pinned = COMBINED_REMOVALS[type]![key]!.skips;
    // The type's other rows, all seen, so only `key` is judged.
    const others = Object.entries(COMBINED_REMOVALS[type]!)
      .filter(([k]) => k !== key)
      .map(([k, row]) => [k, new Map(row.skips.map((u) => [u, row.skips.length]))] as const);
    const seen = (units: readonly string[], n: number) =>
      new Map([...others, [key, new Map(units.map((u) => [u, n]))] as const]);
    expect(staleCombinedRemovals(type, seen(pinned, 1))).toEqual({});
    expect(staleCombinedRemovals(type, new Map(others))).toEqual({ [key]: [...pinned] });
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
