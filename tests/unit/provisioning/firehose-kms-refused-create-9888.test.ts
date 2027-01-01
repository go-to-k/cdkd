/**
 * go-to-k/cdkd#9888: AWS keeps the stream of a create it refused over its KMS key, in
 * CREATING_FAILED, so the next create of the same name answers "already exists".
 */
import {
  InvalidArgumentException,
  InvalidKMSResourceException,
  ResourceInUseException,
  ResourceNotFoundException,
} from '@aws-sdk/client-firehose';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }));
vi.mock('@aws-sdk/client-firehose', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  FirehoseClient: vi.fn(() => ({
    send: mockSend,
    config: { region: () => Promise.resolve('us-east-1') },
  })),
}));

import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { createdBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { FirehoseProvider } from '../../../src/provisioning/providers/firehose-provider.js';

const TYPE = 'AWS::KinesisFirehose::DeliveryStream';
const meta = { $metadata: { httpStatusCode: 400 } };
const kmsRefusal = () =>
  new InvalidKMSResourceException({ message: 'KMS key cannot be used', ...meta });
const props = {
  DeliveryStreamName: 'my-stream',
  DeliveryStreamEncryptionConfigurationInput: {
    KeyType: 'CUSTOMER_MANAGED_CMK',
    KeyARN: 'arn:aws:kms:us-east-1:123456789012:key/k',
  },
};

/** The stream names AWS holds, with their status. */
let streams: Map<string, string>;
let sent: string[];
let refuse: (() => Error) | undefined;
let leaves: string | undefined;
let refuseDelete: boolean;
let refuseDescribe: boolean;
let staysDeleting: boolean;

beforeEach(() => {
  streams = new Map();
  sent = [];
  refuse = kmsRefusal;
  leaves = 'CREATING_FAILED';
  refuseDelete = false;
  refuseDescribe = false;
  staysDeleting = false;
  mockSend.mockImplementation(
    async (command: { constructor: { name: string }; input: { DeliveryStreamName: string } }) => {
      const verb = command.constructor.name;
      const name = command.input.DeliveryStreamName;
      sent.push(verb);
      if (verb === 'CreateDeliveryStreamCommand') {
        if (streams.has(name)) {
          throw new ResourceInUseException({ message: `${name} already exists`, ...meta });
        }
        if (refuse !== undefined) {
          if (leaves !== undefined) streams.set(name, leaves);
          throw refuse();
        }
        streams.set(name, 'ACTIVE');
        return { DeliveryStreamARN: `arn:aws:firehose:us-east-1:123456789012:deliverystream/${name}` };
      }
      const status = streams.get(name);
      if (status === undefined) throw new ResourceNotFoundException({ message: 'gone', ...meta });
      if (verb === 'DeleteDeliveryStreamCommand') {
        if (refuseDelete) throw new ResourceInUseException({ message: 'busy', ...meta });
        if (staysDeleting) streams.set(name, 'DELETING');
        else streams.delete(name);
        return {};
      }
      if (refuseDescribe) {
        throw Object.assign(new Error('not authorized'), { name: 'AccessDeniedException', ...meta });
      }
      return { DeliveryStreamDescription: { DeliveryStreamStatus: status } };
    }
  );
});

const create = (): Promise<unknown> =>
  new FirehoseProvider().create('Stream', TYPE, props).catch((error: unknown) => error);

describe('a Firehose create refused over its KMS key (#9888)', () => {
  it('removes the stream it left, reports the KMS error, and can be sent again', async () => {
    const error = (await create()) as Error;
    expect(error.message).toContain('InvalidKMSResourceException');
    expect(error.message).not.toContain('already exists');
    expect(streams.size).toBe(0);
    expect(isMarkedNonRetryable(error)).toBe(false);
    expect(createdBeforeFailure(error, 'Stream', TYPE)).toBeUndefined();

    refuse = undefined;
    expect(await create()).toMatchObject({ physicalId: 'my-stream' });
  });

  it('names the stream for the rollback when it cannot remove it', async () => {
    refuseDelete = true;
    vi.useFakeTimers();
    try {
      let error: unknown;
      void create().then((ended) => (error = ended));
      for (let i = 0; i < 100 && error === undefined; i++) await vi.advanceTimersByTimeAsync(1_000);
      expect((error as Error).message).toContain('InvalidKMSResourceException');
      expect(createdBeforeFailure(error, 'Stream', TYPE)).toBe('my-stream');
      expect(isMarkedNonRetryable(error)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('names the stream when the delete is still running at the end of its wait', async () => {
    staysDeleting = true;
    vi.useFakeTimers();
    try {
      let error: unknown;
      void create().then((ended) => (error = ended));
      for (let i = 0; i < 2_000 && error === undefined; i++) await vi.advanceTimersByTimeAsync(1_000);
      expect(createdBeforeFailure(error, 'Stream', TYPE)).toBe('my-stream');
      expect(isMarkedNonRetryable(error)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is not sent again when it cannot tell what AWS kept: the name would be refused next', async () => {
    refuseDescribe = true;
    const error = (await create()) as Error;
    expect(error.message).toContain('InvalidKMSResourceException');
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(sent).not.toContain('DeleteDeliveryStreamCommand');
    expect(createdBeforeFailure(error, 'Stream', TYPE)).toBeUndefined();
  });

  it.each(['ACTIVE', 'CREATING', undefined])(
    'deletes nothing when the stream of that name reads %s',
    async (status) => {
      leaves = status;
      const error = (await create()) as Error;
      expect(error.message).toContain('InvalidKMSResourceException');
      expect(sent).not.toContain('DeleteDeliveryStreamCommand');
      expect(createdBeforeFailure(error, 'Stream', TYPE)).toBeUndefined();
      expect(isMarkedNonRetryable(error)).toBe(status !== undefined);
    }
  );

  it('deletes nothing after any other refusal, a taken name included', async () => {
    streams.set('my-stream', 'CREATING_FAILED');
    await create();
    expect(sent).toEqual(['CreateDeliveryStreamCommand']);

    streams.clear();
    sent = [];
    refuse = () => new InvalidArgumentException({ message: 'bad argument', ...meta });
    await create();
    expect(sent).toEqual(['CreateDeliveryStreamCommand']);
  });
});
