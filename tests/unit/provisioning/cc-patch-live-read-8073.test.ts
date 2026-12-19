/**
 * A Cloud Control update whose patch must be completed from the live model
 * never goes out incomplete because that read failed (go-to-k/cdkd#8073).
 *
 * The #6294 / #6553 carry fills a whole-object op with the nested read-only
 * and create-only members AWS holds; Cloud Control refuses the op without
 * them. The read used to swallow every failure, so a throttled `GetResource`
 * sent the op without them: an `AWS::Lightsail::Instance` `Hardware` op was
 * refused over `Hardware.CpuCount` / `Hardware.RamSizeInGb` (measured: the
 * same patch sent by hand draws that refusal).
 *
 * Driven through `CloudControlProvider.update` over the whole input space:
 * every registry type with a dotted nested read-only or create-only path in
 * cdkd's snapshots, each in four live-read arms: read, throttled then read,
 * throttled throughout (refused before UpdateResource), and a failure a re-run
 * will not clear (gone, denied, no model: sent as before).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { GetResourceCommand, UpdateResourceCommand } from '@aws-sdk/client-cloudcontrol';

const mockCcSend = vi.fn();
const schemas: Record<string, { readOnlyProperties?: string[] }> = {};
let createOnly: ReadonlyArray<readonly string[]> = [];

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCcSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: {
      send: vi.fn(async (command: { input: { TypeName?: string } }) => ({
        Schema: JSON.stringify(schemas[command.input.TypeName ?? ''] ?? {}),
      })),
    },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>()),
  getCreateOnlyPropertyPaths: () => Promise.resolve(createOnly),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { ccModelReadRetryDelays } from '../../../src/provisioning/cloud-control/read.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import {
  InterruptedWaitError,
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
  resetInterruptWatchLatch,
} from '../../../src/provisioning/interrupt-watch.js';
import { CC_READ_BACK_EXCLUSIVE_KEYS } from '../../../src/provisioning/cc-read-back-exclusive-keys.js';

const throttle = (): Error =>
  Object.assign(new Error('Rate exceeded'), {
    name: 'ThrottlingException',
    $metadata: { httpStatusCode: 400 },
  });
const denied = (): Error =>
  Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' });
const notFound = (): Error =>
  Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' });

/** Every dotted nested path (no array segment) of every type. */
function population(
  snapshot: ReadonlyMap<string, ReadonlyArray<readonly string[]>>
): Array<{ type: string; path: readonly string[] }> {
  const out: Array<{ type: string; path: readonly string[] }> = [];
  for (const [type, paths] of snapshot) {
    for (const path of paths) {
      if (path.length >= 2 && !path.includes('*') && path.every((s) => s !== '')) {
        out.push({ type, path });
      }
    }
  }
  return out;
}

function valueAt(root: unknown, path: readonly string[]): unknown {
  let node = root;
  for (const segment of path) {
    if (typeof node !== 'object' || node === null || Array.isArray(node)) return undefined;
    node = (node as Record<string, unknown>)[segment];
  }
  return node;
}

/** The model AWS holds: the nested member under its object, beside a writable one. */
function liveModelHolding(path: readonly string[]): Record<string, unknown> {
  let node: unknown = 'aws-held';
  for (let i = path.length - 1; i >= 1; i--) node = { [path[i]!]: node };
  return { [path[0]!]: { ...(node as Record<string, unknown>), ZzWritable: 1 } };
}

const READ_ONLY = population(READ_ONLY_PATHS_SNAPSHOT);
// Counted 2026-12-12 over the committed snapshots; a refresh may raise them.
const READ_FLOOR = 415;
const READ_TYPES_FLOOR = 98;
const CREATE_FLOOR = 279;
const CREATE_ONLY = population(CREATE_ONLY_PATHS_SNAPSHOT);

describe('a patch completed from the live model never goes out incomplete (go-to-k/cdkd#8073)', () => {
  let sent: JsonPatchOp[] | undefined;
  let getResource: Array<() => Promise<unknown>>;
  let getCalls: number;

  beforeEach(() => {
    ccModelReadRetryDelays.sleep = () => Promise.resolve();
  });
  afterEach(() => {
    delete ccModelReadRetryDelays.sleep;
  });

  function wire(live: Record<string, unknown>, arm: 'read' | 'throttled-then-read' | 'throttled' | 'gone' | 'denied' | 'no-model'): void {
    clearReadOnlyPropertiesCache();
    clearWriteOnlyPropertiesCache();
    mockCcSend.mockReset();
    sent = undefined;
    getCalls = 0;
    const ok = (): Promise<unknown> =>
      Promise.resolve({ ResourceDescription: { Properties: JSON.stringify(live) } });
    getResource =
      arm === 'read'
        ? [ok]
        : arm === 'throttled-then-read'
          ? [() => Promise.reject(throttle()), () => Promise.reject(throttle()), ok]
          : arm === 'throttled'
            ? [() => Promise.reject(throttle())]
            : arm === 'gone'
              ? [() => Promise.reject(notFound())]
              : arm === 'denied'
                ? [() => Promise.reject(denied())]
                : [() => Promise.resolve({ ResourceDescription: {} })];
    mockCcSend.mockImplementation((command: unknown) => {
      if (command instanceof GetResourceCommand) {
        const next = getResource[Math.min(getCalls, getResource.length - 1)]!;
        getCalls++;
        return next();
      }
      if (command instanceof UpdateResourceCommand) {
        sent = JSON.parse(command.input.PatchDocument as string) as JsonPatchOp[];
        return Promise.reject(new Error('stop after UpdateResource'));
      }
      return Promise.reject(new Error(`unexpected command ${String(command)}`));
    });
  }

  async function updateObject(type: string, key: string): Promise<unknown> {
    return new CloudControlProvider()
      .update('R', 'id-1', type, { [key]: { ZzWritable: 2 } }, { [key]: { ZzWritable: 1 } })
      .then(
        () => undefined,
        (error: unknown) => error
      );
  }

  it('covers the population (literal floors: a snapshot refresh may raise them)', () => {
    expect(READ_ONLY.length).toBeGreaterThanOrEqual(READ_FLOOR);
    expect(new Set(READ_ONLY.map(({ type }) => type)).size).toBeGreaterThanOrEqual(READ_TYPES_FLOOR);
    expect(CREATE_ONLY.length).toBeGreaterThanOrEqual(CREATE_FLOOR);
    expect(READ_ONLY).toContainEqual({
      type: 'AWS::Lightsail::Instance',
      path: ['Hardware', 'CpuCount'],
    });
  });

  for (const [kind, list] of [
    ['read-only', READ_ONLY],
    ['create-only', CREATE_ONLY],
  ] as const) {
    it(`carries every nested ${kind} member from a read that succeeds, throttled or not`, async () => {
      let arms = 0;
      for (const { type, path } of list) {
        schemas[type] = { readOnlyProperties: kind === 'read-only' ? [`/properties/${path.join('/')}`] : [] };
        createOnly = kind === 'create-only' ? [path] : [];
        const live = liveModelHolding(path);
        for (const arm of ['read', 'throttled-then-read'] as const) {
          wire(live, arm);
          await updateObject(type, path[0]!);
          const op = sent?.find((o) => o.path === `/${path[0]}`) as
            | { value?: unknown }
            | undefined;
          expect(op, `${type} ${path.join('.')} ${arm}`).toBeDefined();
          // The member AWS holds rides in the op, with AWS's value.
          expect(valueAt(op!.value, path.slice(1)), `${type} ${path.join('.')} ${arm}`).toBe(
            'aws-held'
          );
          arms++;
        }
      }
      expect(arms).toBe(list.length * 2);
    });

    it(`refuses before UpdateResource when the ${kind} carry cannot read the model`, async () => {
      let arms = 0;
      for (const { type, path } of list) {
        schemas[type] = { readOnlyProperties: kind === 'read-only' ? [`/properties/${path.join('/')}`] : [] };
        createOnly = kind === 'create-only' ? [path] : [];
        wire(liveModelHolding(path), 'throttled');
        const error = await updateObject(type, path[0]!);
        expect(sent, `${type} ${path.join('.')}`).toBeUndefined();
        expect(error, `${type} ${path.join('.')}`).toBeInstanceOf(ProvisioningError);
        expect((error as Error).message).toContain('could not read the current');
        expect((error as Error).message).toContain(path[0]!);
        // The read was retried before it counted.
        expect(getCalls).toBe(5);
        arms++;
      }
      expect(arms).toBe(list.length);
    });

    // A failure a re-run will not clear keeps the earlier behaviour (#6294):
    // the op goes as the generator wrote it, after ONE read.
    it(`still sends the ${kind} op when the read fails other than by throttling`, async () => {
      for (const { type, path } of list) {
        schemas[type] = { readOnlyProperties: kind === 'read-only' ? [`/properties/${path.join('/')}`] : [] };
        createOnly = kind === 'create-only' ? [path] : [];
        for (const arm of ['gone', 'denied', 'no-model'] as const) {
          wire(liveModelHolding(path), arm);
          await updateObject(type, path[0]!);
          expect(sent, `${type} ${path.join('.')} ${arm}`).toBeDefined();
          expect(getCalls, `${type} ${path.join('.')} ${arm}`).toBe(1);
        }
      }
    });
  }

  it('refuses an exclusive read-back removal that cannot read the model, for every measured pair', async () => {
    let arms = 0;
    for (const [type, pairs] of Object.entries(CC_READ_BACK_EXCLUSIVE_KEYS)) {
      for (const { writtenAs } of pairs) {
        for (const key of writtenAs) {
          schemas[type] = {};
          createOnly = [];
          wire({}, 'throttled');
          const error = await new CloudControlProvider()
            .update('R', 'id-1', type, { [key]: 'new' }, { [key]: 'old' })
            .then(
              () => undefined,
              (e: unknown) => e
            );
          expect(sent, `${type} ${key}`).toBeUndefined();
          expect((error as Error | undefined)?.message, `${type} ${key}`).toContain(
            'remove the read-back spelling'
          );
          arms++;
        }
      }
    }
    expect(arms).toBe(13);
  });

  it('propagates a Ctrl-C during the throttle backoff and sends nothing', async () => {
    schemas['AWS::Lightsail::Instance'] = {
      readOnlyProperties: ['/properties/Hardware/CpuCount'],
    };
    createOnly = [];
    wire(liveModelHolding(['Hardware', 'CpuCount']), 'throttled');
    const before = process.listeners('SIGINT');
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    interruptWatchTestSeam.forceQuit = () => undefined;
    ccModelReadRetryDelays.sleep = () => {
      // The user presses Ctrl-C while the read backs off.
      for (const listener of process.listeners('SIGINT')) {
        if (!before.includes(listener)) (listener as unknown as () => void)();
      }
      return Promise.resolve();
    };
    try {
      const error = await updateObject('AWS::Lightsail::Instance', 'Hardware');
      // The update's error wrapper keeps the interrupt as its cause.
      expect((error as { cause?: unknown }).cause).toBeInstanceOf(InterruptedWaitError);
      expect(sent).toBeUndefined();
    } finally {
      disarmInterruptWatchForTests();
      resetInterruptWatchLatch();
      delete interruptWatchTestSeam.commandOwnsInterrupts;
      delete interruptWatchTestSeam.forceQuit;
    }
  });

  it('sends the measured Lightsail Hardware op with the live CpuCount and RamSizeInGb', async () => {
    schemas['AWS::Lightsail::Instance'] = {
      readOnlyProperties: ['/properties/Hardware/CpuCount', '/properties/Hardware/RamSizeInGb'],
    };
    createOnly = [];
    const disk = { DiskName: 'd', Path: '/dev/xvdf' };
    // The read model, measured (us-east-1, go-to-k/cdkd#8073).
    const live = {
      Hardware: {
        CpuCount: 2,
        RamSizeInGb: 1,
        Disks: [{ ...disk, SizeInGb: '8', IOPS: 100, IsSystemDisk: false }],
      },
    };
    wire(live, 'throttled-then-read');
    await new CloudControlProvider()
      .update(
        'I',
        'i-1',
        'AWS::Lightsail::Instance',
        { Hardware: { Disks: [{ ...disk, SizeInGb: '16' }] } },
        { Hardware: { Disks: [disk] } }
      )
      .catch(() => undefined);
    expect(sent).toEqual([
      {
        op: 'add',
        path: '/Hardware',
        value: { Disks: [{ ...disk, SizeInGb: '16' }], CpuCount: 2, RamSizeInGb: 1 },
      },
    ]);
  });
});
