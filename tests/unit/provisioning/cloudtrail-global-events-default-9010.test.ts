import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  CreateTrailCommand,
  GetTrailCommand,
  StartLoggingCommand,
  UpdateTrailCommand,
} from '@aws-sdk/client-cloudtrail';

// go-to-k/cdkd#9010, measured on CloudFormation (us-west-2, 2026-12-23): it sends
// false for an omitted IncludeGlobalServiceEvents on create and update, and
// CloudTrail refuses false on a multi-region trail.

const mockSend = vi.fn();
const { warnSpy } = vi.hoisted(() => ({ warnSpy: vi.fn() }));
vi.mock('@aws-sdk/client-cloudtrail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-cloudtrail')>()),
  CloudTrailClient: vi.fn(() => ({
    send: mockSend,
    config: { region: () => Promise.resolve('us-east-1') },
  })),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: warnSpy, error: vi.fn() };
  return { getLogger: () => ({ ...logger, child: () => logger }) };
});

import { CloudTrailProvider } from '../../../src/provisioning/providers/cloudtrail-provider.js';
import { prepareRemovalForUpdate } from '../../../src/provisioning/update-removal.js';
import type { CreateContext, UpdateContext } from '../../../src/types/resource.js';

const ARN = 'arn:aws:cloudtrail:us-east-1:0:trail/my-trail';
const TYPE = 'AWS::CloudTrail::Trail';
const BASE = { S3BucketName: 'b', IsLogging: false };
type Bag = Record<string, unknown>;
const TURNED_OFF = 'recording (IAM, STS, CloudFront) to off';

let liveMultiRegion: boolean | 'unreadable';
let liveRecording: boolean;

function inputOf(command: unknown): Bag {
  const calls = mockSend.mock.calls.filter((c) => c[0] instanceof (command as never));
  expect(calls).toHaveLength(1);
  return calls[0]![0].input as Bag;
}
const reads = (): number =>
  mockSend.mock.calls.filter((c) => c[0] instanceof GetTrailCommand).length;
const warnings = (): string[] =>
  warnSpy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('IncludeGlobalServiceEvents'));

async function created(properties: Bag, context?: CreateContext): Promise<unknown> {
  await new CloudTrailProvider().create('T', TYPE, { ...BASE, ...properties }, context);
  return inputOf(CreateTrailCommand)['IncludeGlobalServiceEvents'];
}

async function updated(next: Bag, prev: Bag, extra: Partial<UpdateContext> = {}): Promise<Bag> {
  const provider = new CloudTrailProvider();
  const previous = { ...BASE, ...prev };
  const prep = prepareRemovalForUpdate(provider, TYPE, { ...BASE, ...next }, previous);
  await provider.update('T', ARN, TYPE, prep.properties, previous, { ...prep.context, ...extra });
  return inputOf(UpdateTrailCommand);
}

const replay = (observed?: boolean): Partial<UpdateContext> => ({
  replayingState: true,
  ...(observed !== undefined && {
    restoredObservedProperties: { IncludeGlobalServiceEvents: observed },
  }),
});

beforeEach(() => {
  vi.clearAllMocks();
  liveMultiRegion = false;
  liveRecording = true;
  mockSend.mockImplementation(async (command: unknown) => {
    if (command instanceof CreateTrailCommand || command instanceof UpdateTrailCommand) {
      return { TrailARN: ARN };
    }
    if (command instanceof GetTrailCommand) {
      if (liveMultiRegion === 'unreadable') throw new Error('denied');
      return { Trail: { TrailARN: ARN, IsMultiRegionTrail: liveMultiRegion, IncludeGlobalServiceEvents: liveRecording } };
    }
    return {};
  });
});

describe('create', () => {
  it.each<[string, Bag, unknown]>([
    ['both omitted', {}, false],
    ['single-region declared', { IsMultiRegionTrail: false }, false],
    ["single-region declared as 'false'", { IsMultiRegionTrail: 'false' }, false],
    ['multi-region', { IsMultiRegionTrail: true }, undefined],
    ["multi-region as 'true'", { IsMultiRegionTrail: 'true' }, undefined],
    ['declared true', { IncludeGlobalServiceEvents: true }, true],
    ["declared 'true'", { IncludeGlobalServiceEvents: 'true' }, true],
    ['declared false', { IncludeGlobalServiceEvents: false }, false],
    [
      'declared false on a multi-region trail reaches AWS, which refuses it',
      { IsMultiRegionTrail: true, IncludeGlobalServiceEvents: false },
      false,
    ],
  ])('%s', async (_label, properties, expected) => {
    expect(await created(properties)).toBe(expected);
  });

  it.each([true, false])('a rollback re-create restores the recorded reading %s', async (value) => {
    expect(
      await created(
        {},
        {
          replayingState: true,
          restoredObservedProperties: { IncludeGlobalServiceEvents: value },
        }
      )
    ).toBe(value);
    expect(warnings().map((l) => l.includes(TURNED_OFF))).toEqual(value ? [] : [true]);
  });

  it('warns of a restored false even when a later call of the re-create fails', async () => {
    const answer = mockSend.getMockImplementation()!;
    mockSend.mockImplementation(async (command: unknown) => {
      if (command instanceof StartLoggingCommand) throw new Error('denied');
      return answer(command);
    });
    await expect(
      created(
        { IsLogging: true },
        { replayingState: true, restoredObservedProperties: { IncludeGlobalServiceEvents: false } }
      )
    ).rejects.toThrow('denied');
    expect(warnings().map((l) => l.includes(TURNED_OFF))).toEqual([true]);
  });

  it.each<[string, Bag, CreateContext | undefined]>([
    ['a deploy', {}, undefined],
    [
      'a rollback re-create of a declared false',
      { IncludeGlobalServiceEvents: false },
      { replayingState: true, restoredObservedProperties: { IncludeGlobalServiceEvents: false } },
    ],
  ])('%s creates with false and says nothing', async (_label, properties, context) => {
    expect(await created(properties, context)).toBe(false);
    expect(warnings()).toEqual([]);
  });

  it.each<[string, Bag, number]>([
    ['neither flag', {}, 1],
    ['a single-region trail', { IsMultiRegionTrail: false }, 1],
    ['a multi-region trail, which must record', { IsMultiRegionTrail: true }, 0],
  ])(
    'a rollback re-create without a reading leaves the API default and says so: %s',
    async (_label, properties, warned) => {
      expect(await created(properties, { replayingState: true })).toBeUndefined();
      expect(warnings()).toHaveLength(warned);
      for (const line of warnings()) expect(line).toContain("AWS's default turned recording on");
    }
  );
});

describe('deploy update', () => {
  it.each<[string, Bag]>([
    ['neither member declared', {}],
    ['single-region declared', { IsMultiRegionTrail: false }],
  ])('leaves an undeclared member alone on an unrelated update: %s', async (_label, bag) => {
    const input = await updated({ ...bag, EnableLogFileValidation: true }, bag);
    expect(input['IncludeGlobalServiceEvents']).toBeUndefined();
    expect(reads()).toBe(0);
    expect(warnings()).toEqual([]);
  });

  it.each([true, 'true'])('sends true when multi-region is turned on with %s', async (on) => {
    const input = await updated({ IsMultiRegionTrail: on }, {});
    expect(input['IsMultiRegionTrail']).toBe(true);
    expect(input['IncludeGlobalServiceEvents']).toBe(true);
  });

  it.each<[string, Bag]>([
    ['removed', {}],
    ['false', { IsMultiRegionTrail: false }],
    ["'false'", { IsMultiRegionTrail: 'false' }],
  ])('leaves the member alone when multi-region is turned off: %s', async (_label, next) => {
    const input = await updated(next, { IsMultiRegionTrail: true });
    expect(input['IsMultiRegionTrail']).toBe(false);
    expect(input['IncludeGlobalServiceEvents']).toBeUndefined();
  });

  it.each([true, 'true'])(
    'keeps true when a declared true is removed from a multi-region (%s) trail',
    async (on) => {
      const input = await updated(
        { IsMultiRegionTrail: on },
        { IsMultiRegionTrail: on, IncludeGlobalServiceEvents: true }
      );
      expect(input['IncludeGlobalServiceEvents']).toBe(true);
      expect(warnings()).toEqual([]);
    }
  );

  it('resets a removed true when IsMultiRegionTrail is undeclared and the trail is single-region', async () => {
    const input = await updated({}, { IncludeGlobalServiceEvents: true });
    expect(input['IncludeGlobalServiceEvents']).toBe(false);
    expect(warnings()).toEqual([]);
  });

  it.each([true, 'unreadable'] as const)(
    'keeps a removed true and warns when the live trail is multi-region: %s',
    async (state) => {
      liveMultiRegion = state;
      const input = await updated({}, { IncludeGlobalServiceEvents: true });
      expect(input['IncludeGlobalServiceEvents']).toBeUndefined();
      expect(warnings()).toHaveLength(1);
    }
  );

  it.each<[string, Bag]>([
    ['multi-region undeclared', {}],
    ['single-region declared', { IsMultiRegionTrail: false }],
  ])('keeps the value and warns when the removed value is unreadable: %s', async (_label, rest) => {
    const input = await updated(rest, { ...rest, IncludeGlobalServiceEvents: { Ref: 'P' } });
    expect(input['IncludeGlobalServiceEvents']).toBeUndefined();
    expect(reads()).toBe(0);
    expect(warnings()).toHaveLength(1);
  });

  it('a drift revert that restores multi-region sends true over the live false in its bag', async () => {
    const input = await updated(
      { IsMultiRegionTrail: true, IncludeGlobalServiceEvents: false },
      { IsMultiRegionTrail: false, IncludeGlobalServiceEvents: false },
      { desiredFromAwsReadback: true, removedProperties: new Set() }
    );
    expect(input['IncludeGlobalServiceEvents']).toBe(true);
  });

  it('a drift revert never resets a member its baseline lacks', async () => {
    const input = await updated(
      { IsMultiRegionTrail: false },
      { IsMultiRegionTrail: false, IncludeGlobalServiceEvents: true },
      { desiredFromAwsReadback: true, removedProperties: new Set() }
    );
    expect(input['IncludeGlobalServiceEvents']).toBeUndefined();
  });
});

describe('rollback restores what was live before the deploy', () => {
  const SINGLE = { IsMultiRegionTrail: false };
  const MULTI = { IsMultiRegionTrail: true };
  const GLOBAL = { IncludeGlobalServiceEvents: true };

  it.each<[string, Bag, Bag, boolean | undefined, unknown]>([
    ['of a deploy that added true, old trail', {}, GLOBAL, true, true],
    ['of a deploy that added true, new trail', {}, GLOBAL, false, false],
    ['of a deploy that added false, old trail', SINGLE, { ...SINGLE, IncludeGlobalServiceEvents: false }, true, true],
    ['of a deploy that turned multi-region on, new trail', {}, MULTI, false, false],
    ['of a deploy that turned multi-region on, old trail', SINGLE, MULTI, true, true],
    ['of a deploy that turned multi-region off', MULTI, SINGLE, true, true],
    ['of a removed true, still multi-region', { ...MULTI, ...GLOBAL }, MULTI, true, true],
    ['of a removed true, single-region', { ...SINGLE, ...GLOBAL }, SINGLE, true, true],
    ['of an unrelated deploy', SINGLE, SINGLE, true, undefined],
    ['of a deploy that added false, new trail', {}, { IncludeGlobalServiceEvents: false }, false, false],
  ])('%s', async (_label, restored, forward, observed, expected) => {
    const input = await updated(restored, forward, replay(observed));
    expect(input['IncludeGlobalServiceEvents']).toBe(expected);
    expect(warnings().map((l) => l.includes(TURNED_OFF))).toEqual(expected === false ? [true] : []);
  });

  it.each<[string, Bag, boolean, number]>([
    ['the live trail records', {}, true, 1],
    ['the live trail already does not', {}, false, 0],
    ['nothing read the live trail', SINGLE, false, 1],
  ])('a restored false: %s', async (_label, restored, recording, count) => {
    liveRecording = recording;
    const input = await updated(
      restored,
      { ...restored, IncludeGlobalServiceEvents: false },
      replay(false)
    );
    expect(input['IncludeGlobalServiceEvents']).toBe(false);
    expect(warnings()).toHaveLength(count);
  });

  it.each([true, 'unreadable'] as const)(
    'never sends a recorded false to a trail made multi-region meanwhile: %s',
    async (state) => {
      liveMultiRegion = state;
      const input = await updated({}, GLOBAL, replay(false));
      expect(input['IncludeGlobalServiceEvents']).toBeUndefined();
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toContain('cloudtrail:GetTrail');
    }
  );

  it.each<[string, Bag]>([
    ['the member was added', GLOBAL],
    ['multi-region was turned on', MULTI],
  ])('leaves the value and warns without a recorded reading: %s', async (_label, forward) => {
    const input = await updated({}, forward, replay());
    expect(input['IncludeGlobalServiceEvents']).toBeUndefined();
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain('rollback leaves the value');
  });
});
