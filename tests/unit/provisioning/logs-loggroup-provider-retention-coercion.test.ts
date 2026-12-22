import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  AssociateKmsKeyCommand,
  CreateLogGroupCommand,
  DeleteLogGroupCommand,
  DeleteRetentionPolicyCommand,
  PutRetentionPolicyCommand,
} from '@aws-sdk/client-cloudwatch-logs';

const { mockSend, warnSpy } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  warnSpy: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudWatchLogs: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
    sts: {
      send: vi.fn(() => Promise.resolve({ Account: '123456789012' })),
      config: { region: () => Promise.resolve('us-east-1') },
    },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { LogsLogGroupProvider } from '../../../src/provisioning/providers/logs-loggroup-provider.js';

const RESOURCE_TYPE = 'AWS::Logs::LogGroup';
const PHYSICAL_ID = '/cdkd/retention-coercion-test';

const ABSENT = Symbol('absent');
const ABSENT_PREVIOUS = Symbol('create');

const arm = (value: unknown): RegExp => {
  if (typeof value === 'number' && !Number.isFinite(value)) return /declares a non-finite number/;
  if (value === null) return /declares null/;
  if (value === 0 || value === '0') return /declares zero/;
  if (typeof value === 'number' && Number.isInteger(value) && value < 0) {
    return /declares a negative number/;
  }
  if (value === '-1') return /declares a negative number/;
  if (typeof value === 'string') return /a string that is not a CloudFormation Integer/;
  return /is of type (number|boolean|array|object)/;
};

const REFUSAL_PREFIX = /RetentionInDays must be a positive CloudFormation Integer/;

const sentAll = (Command: new (input: never) => unknown) =>
  mockSend.mock.calls.filter((c) => c[0] instanceof Command).map((c) => c[0]);
const sent = (Command: new (input: never) => unknown) => sentAll(Command)[0];

type RetentionOutcome =
  | { readonly call: 'none' }
  | { readonly call: 'put'; readonly days: number }
  | { readonly call: 'delete' }
  | { readonly call: 'refuse' };

const NONE: RetentionOutcome = { call: 'none' };
const DELETE: RetentionOutcome = { call: 'delete' };
const REFUSE: RetentionOutcome = { call: 'refuse' };
const PUT = (days: number): RetentionOutcome => ({ call: 'put', days });

const CREATE_MATRIX: ReadonlyArray<{
  readonly value: unknown;
  readonly expect: RetentionOutcome;
  readonly before: string;
}> = [
  { value: 30, expect: PUT(30), before: 'Put(30)' },
  { value: '30', expect: PUT(30), before: "Put('30') -> AWS rejects a string" },
  { value: '+30', expect: PUT(30), before: 'Put(30)' },
  { value: ' 30 ', expect: PUT(30), before: 'Put(30)' },
  { value: '', expect: NONE, before: 'no call (falsy)' },
  { value: '   ', expect: NONE, before: 'refused (#2521)' },
  { value: ABSENT, expect: NONE, before: 'no call (absent)' },
  { value: 0, expect: REFUSE, before: 'no call (falsy)' },
  { value: '0', expect: REFUSE, before: "Put('0') -> AWS rejects; then no call (#2521)" },
  { value: false, expect: REFUSE, before: 'no call (falsy)' },
  { value: null, expect: REFUSE, before: 'no call (falsy)' },
  { value: '0x1e', expect: REFUSE, before: 'Put(30) forwarded' },
  { value: '1e3', expect: REFUSE, before: 'Put(1000) forwarded' },
  { value: '30.5', expect: REFUSE, before: 'Put(30.5) forwarded' },
  { value: '30.0', expect: REFUSE, before: 'Put(30) forwarded' },
  { value: 30.5, expect: REFUSE, before: 'Put(30.5) forwarded' },
  { value: 'abc', expect: REFUSE, before: "Put('abc') -> AWS rejects" },
  { value: true, expect: REFUSE, before: 'Put(true) -> AWS rejects' },
  { value: [], expect: REFUSE, before: 'Put([]) -> AWS rejects' },
  { value: {}, expect: REFUSE, before: 'Put({}) -> AWS rejects' },
  { value: -1, expect: REFUSE, before: 'Put(-1) -> AWS rejects' },
  { value: '-1', expect: REFUSE, before: "Put('-1') -> AWS rejects" },
  { value: Infinity, expect: REFUSE, before: 'Put(Infinity) -> AWS rejects' },
  { value: -Infinity, expect: REFUSE, before: 'Put(-Infinity) -> AWS rejects' },
  { value: NaN, expect: REFUSE, before: 'no call (falsy)' },
];

const UPDATE_MATRIX: ReadonlyArray<{
  readonly value: unknown;
  readonly previous: unknown;
  readonly expect: RetentionOutcome;
  readonly before: string;
  readonly readback?: true;
  readonly replay?: true;
}> = [
  { value: 30, previous: 30, expect: NONE, before: 'no call' },
  { value: '30', previous: 30, expect: NONE, before: "Put('30') -> AWS rejects" },
  { value: 30, previous: '30', expect: NONE, before: 'Put(30) for a retention that had not changed' },
  { value: '30', previous: '30', expect: NONE, before: 'no call' },
  { value: '+30', previous: 30, expect: NONE, before: 'no call' },
  { value: ' 30 ', previous: 30, expect: NONE, before: 'no call' },
  { value: 90, previous: 30, expect: PUT(90), before: 'Put(90)' },
  { value: '90', previous: 30, expect: PUT(90), before: "Put('90') -> AWS rejects" },
  { value: ' 90 ', previous: 30, expect: PUT(90), before: 'Put(90)' },
  { value: 30, previous: ABSENT, expect: PUT(30), before: 'Put(30)' },
  { value: 30, previous: 'abc', expect: PUT(30), before: 'Put(30)' },
  { value: 30, previous: false, expect: PUT(30), before: 'Put(30)' },
  { value: 30, previous: '0x1e', expect: PUT(30), before: 'no call (both read 30)' },
  { value: ABSENT, previous: 30, expect: DELETE, before: 'DeleteRetentionPolicy' },
  { value: '', previous: 30, expect: DELETE, before: 'DeleteRetentionPolicy' },
  { value: '   ', previous: 30, expect: DELETE, before: 'refused (#2521)' },
  { value: 0, previous: 30, expect: DELETE, before: 'DeleteRetentionPolicy', readback: true },
  { value: 0, previous: 0, expect: NONE, before: 'no call', readback: true },
  { value: 0, previous: 30, expect: REFUSE, before: 'DeleteRetentionPolicy' },
  { value: '0', previous: 30, expect: REFUSE, before: "Put('0') -> AWS rejects; then Delete (#2521)" },
  { value: '0', previous: 0, expect: REFUSE, before: "Put('0') -> AWS rejects; then no call (#2521)" },
  { value: false, previous: 30, expect: REFUSE, before: 'DeleteRetentionPolicy' },
  { value: null, previous: 30, expect: REFUSE, before: 'DeleteRetentionPolicy' },
  { value: 0, previous: 'abc', expect: REFUSE, before: 'DeleteRetentionPolicy' },
  { value: false, previous: 'abc', expect: REFUSE, before: 'DeleteRetentionPolicy' },
  { value: null, previous: '   ', expect: REFUSE, before: 'DeleteRetentionPolicy' },
  { value: '0', previous: 30, expect: REFUSE, before: 'DeleteRetentionPolicy', readback: true },
  { value: false, previous: 30, expect: REFUSE, before: 'DeleteRetentionPolicy', readback: true },
  { value: '0x1e', previous: 30, expect: REFUSE, before: 'no call (both read 30)' },
  { value: '0x1e', previous: 60, expect: REFUSE, before: 'Put(30) forwarded' },
  { value: '1e3', previous: 30, expect: REFUSE, before: 'Put(1000) forwarded' },
  { value: '30.5', previous: 30, expect: REFUSE, before: 'Put(30.5) forwarded' },
  { value: 30.5, previous: 30, expect: REFUSE, before: 'Put(30.5) forwarded' },
  { value: 'abc', previous: 30, expect: REFUSE, before: "Put('abc') -> AWS rejects" },
  { value: true, previous: 30, expect: REFUSE, before: 'Put(true) -> AWS rejects' },
  { value: [], previous: 30, expect: REFUSE, before: 'Put([]) -> AWS rejects' },
  { value: {}, previous: 30, expect: REFUSE, before: 'Put({}) -> AWS rejects' },
  { value: -1, previous: 30, expect: REFUSE, before: 'Put(-1) -> AWS rejects' },
  { value: '-1', previous: 30, expect: REFUSE, before: "Put('-1') -> AWS rejects" },
  { value: 'abc', previous: ABSENT, expect: REFUSE, before: "Put('abc') -> AWS rejects" },
  { value: 'abc', previous: 'xyz', expect: REFUSE, before: "Put('abc') -> AWS rejects" },
  { value: 'abc', previous: '', expect: REFUSE, before: "Put('abc') -> AWS rejects" },
  { value: -1, previous: '-1', expect: REFUSE, before: 'Put(-1) -> AWS rejects' },
  { value: Infinity, previous: null, expect: REFUSE, before: 'Put(Infinity) -> AWS rejects' },
  { value: 'abc', previous: 'abc', expect: NONE, before: 'no call (raw ===)' },
  { value: '   ', previous: '   ', expect: NONE, before: 'no call (raw ===)' },
  { value: -1, previous: -1, expect: NONE, before: 'no call (raw ===)' },
  { value: 0, previous: 0, expect: NONE, before: 'no call (raw ===)' },
  { value: '0x1e', previous: '0x1e', expect: NONE, before: 'no call (raw ===)' },
  { value: [], previous: [], expect: NONE, before: 'Put([]) -> AWS rejects (raw !== by reference)' },
  { value: {}, previous: {}, expect: NONE, before: 'Put({}) -> AWS rejects (raw !== by reference)' },
  { value: Infinity, previous: Infinity, expect: NONE, before: 'Put(Infinity) -> AWS rejects' },
  { value: NaN, previous: 30, expect: REFUSE, before: 'DeleteRetentionPolicy' },
  { value: NaN, previous: 30, expect: REFUSE, before: 'DeleteRetentionPolicy', readback: true },
  { value: -Infinity, previous: 30, expect: REFUSE, before: 'Put(-Infinity) -> AWS rejects' },
  { value: ABSENT, previous: 'abc', expect: DELETE, before: 'DeleteRetentionPolicy' },
  { value: '', previous: [], expect: DELETE, before: 'DeleteRetentionPolicy' },
  { value: ABSENT, previous: '0x1e', expect: DELETE, before: 'DeleteRetentionPolicy' },
  { value: ABSENT, previous: '', expect: NONE, before: 'DeleteRetentionPolicy (redundant)' },
  { value: ABSENT, previous: false, expect: NONE, before: 'DeleteRetentionPolicy (redundant)' },
  { value: ABSENT, previous: '   ', expect: NONE, before: 'DeleteRetentionPolicy' },
  { value: '', previous: '   ', expect: NONE, before: 'DeleteRetentionPolicy' },
  { value: 0, previous: 30, expect: DELETE, before: 'refused (#2699)', replay: true },
  { value: '0', previous: 30, expect: DELETE, before: 'refused (#2699)', replay: true },
  { value: false, previous: 30, expect: DELETE, before: 'refused (#2699)', replay: true },
  { value: null, previous: 30, expect: DELETE, before: 'refused (#2699)', replay: true },
  { value: 'abc', previous: 30, expect: DELETE, before: 'refused (#2521)', replay: true },
  { value: -1, previous: 30, expect: DELETE, before: 'refused (#2521)', replay: true },
  { value: NaN, previous: 30, expect: DELETE, before: 'refused (#2521)', replay: true },
  { value: '30.5', previous: 30, expect: DELETE, before: 'refused (#2698)', replay: true },
  { value: '0x1e', previous: 60, expect: PUT(30), before: 'refused (#2698)', replay: true },
  { value: '30.0', previous: 60, expect: PUT(30), before: 'refused (#2698)', replay: true },
  { value: '0x1e', previous: 30, expect: NONE, before: 'refused (#2698)', replay: true },
  { value: 30, previous: 60, expect: PUT(30), before: 'Put(30)', replay: true },
];

describe('LogsLogGroupProvider RetentionInDays coercion (#2521)', () => {
  let provider: LogsLogGroupProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockResolvedValue({});
    provider = new LogsLogGroupProvider();
  });

  const runRow = async (
    value: unknown,
    previous: unknown | typeof ABSENT,
    readback = false,
    replay = false
  ): Promise<RetentionOutcome> => {
    vi.clearAllMocks();
    mockSend.mockResolvedValue({});
    const props = value === ABSENT ? {} : { RetentionInDays: value };
    let threw: Error | undefined;
    if (previous === ABSENT_PREVIOUS) {
      await provider
        .create('Lg', RESOURCE_TYPE, { LogGroupName: PHYSICAL_ID, ...props })
        .catch((e: Error) => {
          threw = e;
        });
    } else {
      const prev = previous === ABSENT ? {} : { RetentionInDays: previous };
      await provider
        .update(
          'Lg',
          PHYSICAL_ID,
          RESOURCE_TYPE,
          props,
          prev,
          readback
            ? { desiredFromAwsReadback: true }
            : replay
              ? { replayingState: true }
              : undefined
        )
        .catch((e: Error) => {
          threw = e;
        });
    }
    const puts = sentAll(PutRetentionPolicyCommand);
    const deletes = sentAll(DeleteRetentionPolicyCommand);
    expect(
      puts.length + deletes.length,
      'more than one retention command went out for a single update'
    ).toBeLessThanOrEqual(1);
    if (threw) {
      expect(threw.message, 'threw for a reason other than the retention guard').toMatch(
        REFUSAL_PREFIX
      );
      expect(
        puts.length + deletes.length,
        'the refusal fired only AFTER mutating the live retention'
      ).toBe(0);
      return REFUSE;
    }
    if (puts.length > 0) return PUT(puts[0].input.retentionInDays as number);
    if (deletes.length > 0) return DELETE;
    return NONE;
  };

  describe('the refusal SCOPE, as a table that runs', () => {
    // Counts are literals, not derived from the arrays, so a dropped or reclassified row fails.
    it('the matrices keep their per-class row COUNTS', () => {
      const tally = (rows: ReadonlyArray<{ readonly expect: RetentionOutcome }>) =>
        rows.reduce<Record<string, number>>(
          (acc, r) => ({ ...acc, [r.expect.call]: (acc[r.expect.call] ?? 0) + 1 }),
          {}
        );
      expect(tally(CREATE_MATRIX)).toEqual({ put: 4, none: 3, refuse: 18 });
      expect(tally(UPDATE_MATRIX)).toEqual({ none: 20, put: 10, delete: 15, refuse: 29 });
      expect(CREATE_MATRIX.length).toBe(25);
      expect(UPDATE_MATRIX.length).toBe(74);
      const byBag = UPDATE_MATRIX.reduce<Record<string, number>>(
        (acc, r) => {
          const bag = r.readback === true ? 'readback' : r.replay === true ? 'replay' : 'template';
          return { ...acc, [bag]: (acc[bag] ?? 0) + 1 };
        },
        { template: 0, readback: 0, replay: 0 }
      );
      expect(byBag).toEqual({ template: 57, readback: 5, replay: 12 });
      expect(UPDATE_MATRIX.filter((r) => r.readback === true && r.replay === true)).toEqual([]);
    });

    // Not `JSON.stringify` alone: it renders Infinity and NaN as `null`, giving different rows the
    // same title.
    const label = (v: unknown): string =>
      typeof v === 'number' || typeof v === 'symbol' ? String(v) : (JSON.stringify(v) ?? 'absent');

    it('keeps the rows that are the ONLY witness to a gate arm', () => {
      const has = (value: unknown, previous: unknown, readback = false, replay = false): boolean =>
        UPDATE_MATRIX.some(
          (r) =>
            Object.is(r.value, value) &&
            Object.is(r.previous, previous) &&
            (r.readback === true) === readback &&
            (r.replay === true) === replay
        );
      expect(has(Infinity, Infinity), 'the Object.is arm lost its only witness').toBe(true);
      expect(has(Infinity, null), "the !== 'null' exclusion lost its only witness").toBe(true);
      expect(has(NaN, 30), 'the non-finite arm lost its only witness').toBe(true);
      expect(has(null, 30), 'the null arm lost its only witness').toBe(true);
      expect(has(0, 30, true), 'the readback zero arm lost its delete witness').toBe(true);
      expect(has(0, 30), 'the readback zero arm lost its template-bag control').toBe(true);
      expect(has('0', 30, true), 'the readback zero arm lost its string-zero control').toBe(true);
      expect(has('   ', 30), 'the whitespace-only absent witness was lost').toBe(true);
      expect(has(ABSENT, '   '), "that clause's whitespace-previous control was lost").toBe(true);
      expect(
        UPDATE_MATRIX.some(
          (r) => Array.isArray(r.value) && Array.isArray(r.previous) && r.expect.call === 'none'
        ),
        'the stringify arm lost its unchanged-array witness'
      ).toBe(true);
      expect(has(ABSENT, 'abc'), 'previousRetentionUnknown lost its only witness').toBe(true);
      expect(has(ABSENT, false), "that clause's falsy-previous control was lost").toBe(true);
      expect(has(ABSENT, ''), "the empty-string previous control was lost").toBe(true);
      expect(has(0, 30, false, true), 'the replay delete arm lost its witness').toBe(true);
      expect(has('0x1e', 60, false, true), 'the replay restore arm lost its witness').toBe(true);
      expect(has('0', 30, true), 'the readback string-zero control was lost').toBe(true);
      expect(has('0', 30, false, true), 'the replay string-zero witness was lost').toBe(true);
      expect(has(30, 60, false, true), 'the replay negative control was lost').toBe(true);
    });

    for (const row of CREATE_MATRIX) {
      it(`create: ${label(row.value)} -> ${row.expect.call} (was: ${row.before})`, async () => {
        expect(await runRow(row.value, ABSENT_PREVIOUS)).toEqual(row.expect);
      });
    }

    for (const row of UPDATE_MATRIX) {
      const bag = row.readback ? ' [readback]' : row.replay ? ' [replay]' : '';
      it(`update: ${label(row.value)} over ${label(row.previous)}${bag} -> ${row.expect.call} (was: ${row.before})`, async () => {
        expect(
          await runRow(row.value, row.previous, row.readback === true, row.replay === true)
        ).toEqual(row.expect);
      });
    }
  });

  describe('create', () => {
    it('sends a NUMBER for a stringly-typed retention', async () => {
      await provider.create('Lg', RESOURCE_TYPE, {
        LogGroupName: PHYSICAL_ID,
        RetentionInDays: '30',
      });

      const cmd = sent(PutRetentionPolicyCommand);
      expect(cmd).toBeDefined();
      expect(cmd.input.retentionInDays).toBe(30);
      expect(typeof cmd.input.retentionInDays).toBe('number');
    });

    it('still applies a numeric retention unchanged', async () => {
      await provider.create('Lg', RESOURCE_TYPE, {
        LogGroupName: PHYSICAL_ID,
        RetentionInDays: 14,
      });
      expect(sent(PutRetentionPolicyCommand).input.retentionInDays).toBe(14);
    });

    it('applies NO retention for the never-expire spellings', async () => {
      for (const properties of [
        { LogGroupName: PHYSICAL_ID },
        { LogGroupName: PHYSICAL_ID, RetentionInDays: '' },
        { LogGroupName: PHYSICAL_ID, RetentionInDays: '  ' },
      ]) {
        vi.clearAllMocks();
        mockSend.mockResolvedValue({});
        await provider.create('Lg', RESOURCE_TYPE, properties);
        expect(sent(CreateLogGroupCommand)).toBeDefined();
        expect(sent(PutRetentionPolicyCommand)).toBeUndefined();
      }
    });

    it('REFUSES a truthy non-number, and a NEGATIVE one, rather than sending it', async () => {
      for (const value of [
        'abc',
        true,
        [],
        {},
        -1,
        '-1',
        -30,
        NaN,
        Infinity,
        -Infinity,
        '0x1e',
        '1e3',
        '30.5',
        30.5,
      ]) {
        vi.clearAllMocks();
        mockSend.mockResolvedValue({});
        const err = await provider
          .create('Lg', RESOURCE_TYPE, { LogGroupName: PHYSICAL_ID, RetentionInDays: value })
          .catch((e: Error) => e);
        expect(err, `RetentionInDays: ${JSON.stringify(value)} must be refused`).toBeInstanceOf(
          Error
        );
        expect((err as Error).message).toMatch(REFUSAL_PREFIX);
        expect((err as Error).message).toMatch(arm(value));
        expect(sent(PutRetentionPolicyCommand)).toBeUndefined();
        expect(
          sent(CreateLogGroupCommand),
          `RetentionInDays: ${JSON.stringify(value)}: a log group was created before the refusal`
        ).toBeUndefined();
        expect(sent(DeleteLogGroupCommand)).toBeUndefined();
      }
    });

    it('REFUSES zero in both spellings, and `false` / `null`, instead of skipping them (issue #2699)', async () => {
      for (const value of [0, '0', false, null]) {
        vi.clearAllMocks();
        mockSend.mockResolvedValue({});
        const err = await provider
          .create('Lg', RESOURCE_TYPE, { LogGroupName: PHYSICAL_ID, RetentionInDays: value })
          .catch((e: Error) => e);
        expect(err, `RetentionInDays: ${JSON.stringify(value)} must be refused`).toBeInstanceOf(
          Error
        );
        expect((err as Error).message).toMatch(REFUSAL_PREFIX);
        expect((err as Error).message).toMatch(arm(value));
        expect(sent(PutRetentionPolicyCommand)).toBeUndefined();
        expect(sent(CreateLogGroupCommand)).toBeUndefined();
        expect(sent(DeleteLogGroupCommand)).toBeUndefined();
      }
    });

    it('refuseCreate throws the byte-identical wrapped refusal, and honours a replay (go-to-k/cdkd#7627)', async () => {
      for (const value of ['abc', 0, -1, '0x1e', null]) {
        vi.clearAllMocks();
        const props = { LogGroupName: PHYSICAL_ID, RetentionInDays: value };
        const fromCreate = await provider.create('Lg', RESOURCE_TYPE, props).catch((e: Error) => e);
        let fromRefuse: unknown;
        try {
          provider.refuseCreate('Lg', RESOURCE_TYPE, props);
        } catch (e) {
          fromRefuse = e;
        }
        expect(fromRefuse, JSON.stringify(value)).toBeInstanceOf(Error);
        expect((fromRefuse as Error).message).toBe((fromCreate as Error).message);
        expect((fromRefuse as Error).message).toMatch(/^Failed to create log group Lg: /);
        expect(() =>
          provider.refuseCreate('Lg', RESOURCE_TYPE, props, { replayingState: true })
        ).not.toThrow();
      }
      expect(mockSend).not.toHaveBeenCalledWith(expect.any(CreateLogGroupCommand));
    });

    it('DOWNGRADES a refusal to a warn-and-skip on a state-record replay (rollback)', async () => {
      for (const value of [0, '0', false, null, 'abc', '30.5']) {
        vi.clearAllMocks();
        mockSend.mockResolvedValue({});
        const result = await provider.create(
          'Lg',
          RESOURCE_TYPE,
          { LogGroupName: PHYSICAL_ID, RetentionInDays: value },
          { replayingState: true }
        );
        expect(result.physicalId).toBe(PHYSICAL_ID);
        expect(sent(CreateLogGroupCommand)).toBeDefined();
        expect(sent(PutRetentionPolicyCommand)).toBeUndefined();
        expect(sent(DeleteLogGroupCommand)).toBeUndefined();
        const warnings = warnSpy.mock.calls.map((c) => String(c[0]));
        expect(warnings, `RetentionInDays: ${JSON.stringify(value)} skipped silently`).toHaveLength(1);
        expect(warnings[0]).toMatch(REFUSAL_PREFIX);
        expect(warnings[0]).toMatch(arm(value));
        expect(warnings[0]).toContain('aws logs put-retention-policy');
      }
      vi.clearAllMocks();
      mockSend.mockResolvedValue({});
      await provider.create(
        'Lg',
        RESOURCE_TYPE,
        { LogGroupName: PHYSICAL_ID, RetentionInDays: '30' },
        { replayingState: true }
      );
      expect(sent(PutRetentionPolicyCommand).input.retentionInDays).toBe(30);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('RESTORES on replay a spelling the record-writing cdkd forwarded as a positive integer (PR #3137 review)', async () => {
      for (const [value, expected] of [
        ['30.0', 30],
        ['0x1e', 30],
        ['1e3', 1000],
      ] as const) {
        vi.clearAllMocks();
        mockSend.mockResolvedValue({});
        await provider.create(
          'Lg',
          RESOURCE_TYPE,
          { LogGroupName: PHYSICAL_ID, RetentionInDays: value },
          { replayingState: true }
        );
        expect(
          sent(PutRetentionPolicyCommand)?.input.retentionInDays,
          `RetentionInDays: ${JSON.stringify(value)} must be restored on replay`
        ).toBe(expected);
        expect(sent(DeleteLogGroupCommand)).toBeUndefined();
        const warnings = warnSpy.mock.calls.map((c) => String(c[0]));
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toMatch(REFUSAL_PREFIX);
        expect(warnings[0]).toContain(`RESTORED as ${expected} days`);
        expect(warnings[0]).not.toContain('SKIPPED');
      }
      vi.clearAllMocks();
      mockSend.mockResolvedValue({});
      const err = await provider
        .create('Lg', RESOURCE_TYPE, { LogGroupName: PHYSICAL_ID, RetentionInDays: '30.0' })
        .catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect(sent(PutRetentionPolicyCommand)).toBeUndefined();
    });
  });

  describe('update', () => {
    it('ANNOUNCES both replay outcomes on the UPDATE path (PR #3246 review gap)', async () => {
      const previous = { LogGroupName: PHYSICAL_ID, RetentionInDays: 30 };

      vi.clearAllMocks();
      mockSend.mockResolvedValue({});
      await provider.update(
        'Lg',
        PHYSICAL_ID,
        RESOURCE_TYPE,
        { LogGroupName: PHYSICAL_ID, RetentionInDays: 0 },
        previous,
        { replayingState: true }
      );
      expect(sent(DeleteRetentionPolicyCommand)).toBeDefined();
      let warnings = warnSpy.mock.calls.map((c) => String(c[0]));
      expect(warnings, 'the replay REMOVAL was silent').toHaveLength(1);
      expect(warnings[0]).toMatch(REFUSAL_PREFIX);
      expect(warnings[0]).toContain('REMOVED');
      expect(warnings[0]).toContain('aws logs put-retention-policy');
      expect(warnings[0]).not.toContain('RESTORED');

      vi.clearAllMocks();
      mockSend.mockResolvedValue({});
      await provider.update(
        'Lg',
        PHYSICAL_ID,
        RESOURCE_TYPE,
        { LogGroupName: PHYSICAL_ID, RetentionInDays: '0x1e' },
        { LogGroupName: PHYSICAL_ID, RetentionInDays: 60 },
        { replayingState: true }
      );
      expect(sent(PutRetentionPolicyCommand)?.input.retentionInDays).toBe(30);
      warnings = warnSpy.mock.calls.map((c) => String(c[0]));
      expect(warnings, 'the replay RESTORE was silent').toHaveLength(1);
      expect(warnings[0]).toContain('RESTORED as 30 days');
      expect(warnings[0]).not.toContain('REMOVED');

      vi.clearAllMocks();
      mockSend.mockResolvedValue({});
      await provider.update(
        'Lg',
        PHYSICAL_ID,
        RESOURCE_TYPE,
        { LogGroupName: PHYSICAL_ID, RetentionInDays: 30 },
        { LogGroupName: PHYSICAL_ID, RetentionInDays: 60 },
        { replayingState: true }
      );
      expect(sent(PutRetentionPolicyCommand)?.input.retentionInDays).toBe(30);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('issues NO call when the two sides differ only in SPELLING', async () => {
      await provider.update(
        'Lg',
        PHYSICAL_ID,
        RESOURCE_TYPE,
        { RetentionInDays: 30 },
        { RetentionInDays: '30' }
      );
      expect(sent(PutRetentionPolicyCommand)).toBeUndefined();
      expect(sent(DeleteRetentionPolicyCommand)).toBeUndefined();
    });

    it('still applies a REAL change, as a number', async () => {
      await provider.update(
        'Lg',
        PHYSICAL_ID,
        RESOURCE_TYPE,
        { RetentionInDays: '90' },
        { RetentionInDays: 30 }
      );
      const cmd = sent(PutRetentionPolicyCommand);
      expect(cmd).toBeDefined();
      expect(cmd.input.retentionInDays).toBe(90);
    });

    it('removes the retention when the template drops it', async () => {
      await provider.update('Lg', PHYSICAL_ID, RESOURCE_TYPE, {}, { RetentionInDays: '30' });
      expect(sent(DeleteRetentionPolicyCommand)).toBeDefined();
      expect(sent(PutRetentionPolicyCommand)).toBeUndefined();
    });

    it('REFUSES an unusable or NEGATIVE value instead of deleting the live retention', async () => {
      for (const value of [
        'abc',
        true,
        -1,
        '-1',
        NaN,
        Infinity,
        -Infinity,
        false,
        null,
        0,
        '0',
        '0x1e',
        '1e3',
        '30.5',
      ]) {
        vi.clearAllMocks();
        mockSend.mockResolvedValue({});
        const err = await provider
          .update(
            'Lg',
            PHYSICAL_ID,
            RESOURCE_TYPE,
            { RetentionInDays: value },
            { RetentionInDays: 30 }
          )
          .catch((e: Error) => e);
        expect(err, `RetentionInDays: ${JSON.stringify(value)} must be refused`).toBeInstanceOf(
          Error
        );
        expect((err as Error).message).toMatch(REFUSAL_PREFIX);
        expect((err as Error).message).toMatch(arm(value));
        expect(
          sent(DeleteRetentionPolicyCommand),
          `RetentionInDays: ${JSON.stringify(value)}: the live retention was removed instead of refused`
        ).toBeUndefined();
        expect(sent(PutRetentionPolicyCommand)).toBeUndefined();
      }
    });

    it('issues NOTHING for an unusable value present IDENTICALLY in both bags', async () => {
      // The real KMS change proves `update()` still runs, so the no-retention-call assertions are
      // not vacuous.
      await provider.update(
        'Lg',
        PHYSICAL_ID,
        RESOURCE_TYPE,
        { RetentionInDays: '  ', KmsKeyId: 'arn:aws:kms:us-east-1:123456789012:key/abc' },
        { RetentionInDays: '  ' }
      );
      expect(sent(AssociateKmsKeyCommand)).toBeDefined();
      expect(sent(PutRetentionPolicyCommand)).toBeUndefined();
      expect(sent(DeleteRetentionPolicyCommand)).toBeUndefined();
    });

    it('REFUSES an unusable value whose PREVIOUS side is absent or differently unusable', async () => {
      for (const [value, previous] of [
        ['abc', undefined],
        ['abc', 'xyz'],
        ['0x1e', ''],
        [[], true],
      ] as Array<[unknown, unknown]>) {
        vi.clearAllMocks();
        mockSend.mockResolvedValue({});
        const err = await provider
          .update(
            'Lg',
            PHYSICAL_ID,
            RESOURCE_TYPE,
            { RetentionInDays: value },
            previous === undefined ? {} : { RetentionInDays: previous }
          )
          .catch((e: Error) => e);
        expect(
          err,
          `RetentionInDays ${JSON.stringify(value)} over ${JSON.stringify(previous)} must be refused, not silently dropped`
        ).toBeInstanceOf(Error);
        expect((err as Error).message).toMatch(REFUSAL_PREFIX);
      }
    });

    it('refuses BEFORE mutating anything else, so a rejected update leaves no half-applied change', async () => {
      const err = await provider
        .update(
          'Lg',
          PHYSICAL_ID,
          RESOURCE_TYPE,
          {
            RetentionInDays: 'abc',
            KmsKeyId: 'arn:aws:kms:us-east-1:123456789012:key/abc',
          },
          {}
        )
        .catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(REFUSAL_PREFIX);
      expect(sent(AssociateKmsKeyCommand)).toBeUndefined();
      expect(sent(PutRetentionPolicyCommand)).toBeUndefined();
      expect(sent(DeleteRetentionPolicyCommand)).toBeUndefined();
    });

    it('names the resourceType it was CALLED with, not a hardcoded one', async () => {
      const err = await provider
        .update('Lg', PHYSICAL_ID, 'AWS::Logs::NotReallyThisType', { RetentionInDays: 'abc' }, {})
        .catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain('Lg (AWS::Logs::NotReallyThisType)');
    });

    it('deletes a console-added retention on `drift --revert` (readback `0` over live `30`)', async () => {
      await provider.update(
        'Lg',
        PHYSICAL_ID,
        RESOURCE_TYPE,
        { RetentionInDays: 0 },
        { RetentionInDays: 30 },
        { desiredFromAwsReadback: true }
      );
      expect(sent(DeleteRetentionPolicyCommand)).toBeDefined();
      expect(sent(PutRetentionPolicyCommand)).toBeUndefined();
    });

    it('REFUSES the same `0` over `30` on a template bag (the readback flag is the whole difference)', async () => {
      for (const context of [undefined, {}, { desiredFromAwsReadback: false }]) {
        vi.clearAllMocks();
        mockSend.mockResolvedValue({});
        const err = await provider
          .update(
            'Lg',
            PHYSICAL_ID,
            RESOURCE_TYPE,
            { RetentionInDays: 0 },
            { RetentionInDays: 30 },
            context
          )
          .catch((e: Error) => e);
        expect(err, `context ${JSON.stringify(context)} must refuse`).toBeInstanceOf(Error);
        expect((err as Error).message).toMatch(REFUSAL_PREFIX);
        expect((err as Error).message).toMatch(/declares zero/);
        expect(sent(DeleteRetentionPolicyCommand)).toBeUndefined();
      }
    });

    it('issues NO call for a padded or signed spelling of the recorded retention (#2698)', async () => {
      for (const value of [' 30 ', '+30']) {
        vi.clearAllMocks();
        mockSend.mockResolvedValue({});
        await provider.update(
          'Lg',
          PHYSICAL_ID,
          RESOURCE_TYPE,
          { RetentionInDays: value },
          { RetentionInDays: 30 }
        );
        expect(sent(PutRetentionPolicyCommand)).toBeUndefined();
        expect(sent(DeleteRetentionPolicyCommand)).toBeUndefined();
      }
      const err = await provider
        .update('Lg', PHYSICAL_ID, RESOURCE_TYPE, { RetentionInDays: '0x1e' }, { RetentionInDays: 30 })
        .catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(/a string that is not a CloudFormation Integer/);
    });
  });
});
