/**
 * go-to-k/cdkd#9924: AWS refuses an update or a delete of a stream that is being created or whose
 * encryption switches, whoever started that.
 */
import {
  InvalidArgumentException,
  ResourceInUseException,
  ResourceNotFoundException,
} from '@aws-sdk/client-firehose';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }));
vi.mock('@aws-sdk/client-firehose', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  FirehoseClient: vi.fn(() => ({
    send: mockSend,
    config: { region: () => Promise.resolve('us-east-1') },
  })),
}));

import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { DESTINATION_KEYS } from '../../../src/provisioning/providers/firehose/core.js';
import { SETTLE_RESENDS } from '../../../src/provisioning/providers/firehose/shared.js';
import {
  beginCommandInterruptScope,
  endCommandInterruptScope,
  isInterruptedWaitError,
} from '../../../src/provisioning/interrupt-watch.js';
import { FirehoseProvider } from '../../../src/provisioning/providers/firehose-provider.js';

const TYPE = 'AWS::KinesisFirehose::DeliveryStream';
const meta = { $metadata: { httpStatusCode: 400 } };
const SWITCHES = ['ENABLING', 'DISABLING', 'CREATING'] as const;

/** When the switch ends; a read says so `lag` ms before AWS takes calls again. */
let busyUntil: number;
let lag: number;
let busyWith: (typeof SWITCHES)[number];
let exists: boolean;
let sent: string[];
let neverFree: boolean;
let refusal: Error | undefined;
/** Runs inside the nth read after the refusal that finds the stream settled. */
let onSettledRead: (nth: number) => Promise<void>;
let settledReads: number;

const count = (verb: string): number => sent.filter((v) => v === verb).length;

beforeEach(() => {
  vi.useFakeTimers();
  busyUntil = 0;
  lag = 0;
  busyWith = 'ENABLING';
  exists = true;
  sent = [];
  neverFree = false;
  refusal = undefined;
  onSettledRead = () => Promise.resolve();
  settledReads = 0;
  mockSend.mockImplementation(
    async (command: {
      constructor: { name: string };
      input: { CurrentDeliveryStreamVersionId?: string };
    }) => {
      const verb = command.constructor.name.replace('Command', '');
      sent.push(verb);
      if (!exists) throw new ResourceNotFoundException({ message: 'gone', ...meta });
      const busy = Date.now() < busyUntil;
      const reads = Date.now() < busyUntil - lag;
      if (verb === 'DescribeDeliveryStream') {
        if (!reads && count(verb) > 0 && sent.some((v) => /^(UpdateDestination|DeleteD)/.test(v))) await onSettledRead(++settledReads);
        return {
          DeliveryStreamDescription: {
            DeliveryStreamStatus: reads && busyWith === 'CREATING' ? 'CREATING' : 'ACTIVE',
            // The switch moves the version, so a re-send needs a fresh one.
            VersionId: busy ? '1' : '2',
            Destinations: [{ DestinationId: 'd' }],
            ...(busyWith !== 'CREATING' && {
              DeliveryStreamEncryptionConfiguration: {
                Status: reads ? busyWith : busyWith === 'ENABLING' ? 'ENABLED' : 'DISABLED',
              },
            }),
          },
        };
      }
      if (refusal !== undefined) throw refusal;
      if (busy || neverFree) {
        throw new ResourceInUseException({ message: 'any wording', ...meta });
      }
      if (verb === 'UpdateDestination') expect(command.input.CurrentDeliveryStreamVersionId).toBe('2');
      if (verb === 'DeleteDeliveryStream') exists = false;
      return {};
    }
  );
});
afterEach(() => vi.useRealTimers());

async function settle(run: () => Promise<unknown>): Promise<unknown> {
  let outcome: unknown = 'pending';
  void run().then(
    () => (outcome = 'ok'),
    (error: unknown) => (outcome = error)
  );
  for (let i = 0; i < 400 && outcome === 'pending'; i++) await vi.advanceTimersByTimeAsync(5_000);
  return outcome;
}
const update = (key: string): Promise<unknown> =>
  new FirehoseProvider().update(
    'Hose',
    'my-stream',
    TYPE,
    { [key]: { RoleARN: 'arn:aws:iam::123456789012:role/new' } },
    { [key]: { RoleARN: 'arn:aws:iam::123456789012:role/old' } }
  );
const remove = (): Promise<unknown> => new FirehoseProvider().delete('Hose', 'my-stream', TYPE);

const CALLS: ReadonlyArray<readonly [string, string, () => Promise<unknown>]> = [
  ...DESTINATION_KEYS.map((key) => [key, 'UpdateDestination', () => update(key)] as const),
  ['delete', 'DeleteDeliveryStream', remove],
];

describe('a Firehose call AWS refuses while the stream is busy (#9924)', () => {
  it('covers every destination type', () => expect(CALLS).toHaveLength(11));

  describe.each(CALLS)('%s', (_name, verb, call) => {
    it.each(SWITCHES)('waits out %s and sends the call again', async (state) => {
      busyWith = state;
      busyUntil = Date.now() + 62_000;
      expect(await settle(call)).toBe('ok');
      expect(count(verb)).toBe(2);
    });

    it('is sent once to a settled stream, with no extra read', async () => {
      const reads = verb === 'UpdateDestination' ? 2 : 1;
      expect(await settle(call)).toBe('ok');
      expect(count(verb)).toBe(1);
      expect(count('DescribeDeliveryStream')).toBe(reads);
    });

    it('is sent again when the read settles before AWS takes the call', async () => {
      busyUntil = Date.now() + 32_000;
      lag = 6_000;
      expect(await settle(call)).toBe('ok');
      expect(count(verb)).toBeGreaterThan(2);
    });

    it('fails with the refusal when a settled stream keeps refusing', async () => {
      neverFree = true;
      expect(String(await settle(call))).toContain('ResourceInUseException');
      expect(count(verb)).toBe(SETTLE_RESENDS + 1);
    });

    it('fails at once on any other refusal, even while the stream switches', async () => {
      busyUntil = Date.now() + 62_000;
      refusal = new InvalidArgumentException({ message: 'any wording', ...meta });
      expect(String(await settle(call))).toContain('InvalidArgumentException');
      expect(count(verb)).toBe(1);
    });

    it('is not sent again after Ctrl-C during the last read of the wait', async () => {
      const ignore = (): void => undefined;
      process.on('SIGINT', ignore);
      beginCommandInterruptScope();
      try {
        busyUntil = Date.now() + 12_000;
        onSettledRead = async () => void process.emit('SIGINT');
        expect(isInterruptedWaitError(await settle(call))).toBe(true);
        expect(count(verb)).toBe(1);
      } finally {
        endCommandInterruptScope();
        process.off('SIGINT', ignore);
      }
    });

    // The second read is the one an update takes the version from.
    it.each(
      verb === 'UpdateDestination' ? [1, 2] : [1]
    )('is not sent again once slow read %i passes the resource timeout', async (slow) => {
      busyUntil = Date.now() + 12_000;
      onSettledRead = (nth) =>
        nth === slow ? new Promise((resolve) => setTimeout(resolve, 60_000)) : Promise.resolve();
      await settle(() =>
        withResourceDeadline(call, {
          warnAfterMs: 20_000,
          timeoutMs: 30_000,
          onTimeout: () => new Error('timeout'),
        })
      );
      await vi.advanceTimersByTimeAsync(300_000);
      expect(settledReads).toBe(slow);
      expect(count(verb)).toBe(1);
    });

    it('stops at the resource timeout, sending nothing after it', async () => {
      busyUntil = Number.MAX_SAFE_INTEGER;
      const outcome = await settle(() =>
        withResourceDeadline(call, {
          warnAfterMs: 20_000,
          timeoutMs: 30_000,
          onWarn: () => {},
          onTimeout: () => new Error('timed out'),
        })
      );
      expect(outcome).toBeInstanceOf(Error);
      expect(count(verb)).toBe(1);
    });
  });

  // Property twin of specs/tla/busy-call/CdkdBusyCall.tla (BusyNeverFails).
  it('property: a switch that ends never fails the call, also when another one follows', async () => {
    const ms = (max: number) => fc.integer({ min: 0, max });
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...CALLS), ms(120_000), ms(5_000), ms(60_000), ms(120_000), async (row, first, behind, gap, second) => {
        sent = [];
        exists = true;
        lag = behind;
        const start = Date.now();
        busyUntil = start + first;
        setTimeout(() => (busyUntil = Math.max(busyUntil, Date.now() + second)), first + gap);
        expect(await settle(row[2])).toBe('ok');
      }),
      { numRuns: 60 }
    );
  });

  it('takes a stream that vanished during the wait as deleted', async () => {
    busyUntil = Date.now() + 60_000;
    setTimeout(() => (exists = false), 20_000);
    expect(await settle(remove)).toBe('ok');
    expect(count('DeleteDeliveryStream')).toBe(1);
  });
});
