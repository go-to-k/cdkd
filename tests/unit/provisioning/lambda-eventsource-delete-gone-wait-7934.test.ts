import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import {
  DeleteEventSourceMappingCommand,
  GetEventSourceMappingCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-lambda';

const mockSend = vi.fn();
const warn = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => warn(...args),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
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

import { LambdaEventSourceMappingProvider } from '../../../src/provisioning/providers/lambda-eventsource-provider.js';
import {
  clearResolvedResourceTimeouts,
  setResolvedResourceTimeouts,
} from '../../../src/provisioning/resource-timeout-registry.js';
import {
  DELETE_GONE_MAX_WAIT_MS,
  DELETE_GONE_POLL_INTERVAL_MS,
} from '../../../src/provisioning/providers/lambda-eventsource/delete.js';
import {
  classifyEventSourceFromProperties,
  type EventSourceKind,
} from '../../../src/provisioning/providers/lambda-eventsource/shared.js';

const UUID = 'abcdef12-3456-7890-abcd-ef1234567890';
const TYPE = 'AWS::Lambda::EventSourceMapping';
const VPC = [
  { Type: 'VPC_SUBNET', URI: 'subnet:subnet-0123456789abcdef0' },
  { Type: 'VPC_SECURITY_GROUP', URI: 'security_group:sg-0123456789abcdef0' },
];

/**
 * One template shape per source kind the classifier returns. Typed as a
 * `Record` over `EventSourceKind`, so a kind added to the classifier without a
 * case here fails `typecheck:test`, and every case below must wait.
 */
const SOURCES: Record<EventSourceKind, ReadonlyArray<Record<string, unknown>>> = {
  sqs: [{ EventSourceArn: 'arn:aws:sqs:us-east-1:123456789012:q' }],
  kinesis: [{ EventSourceArn: 'arn:aws:kinesis:us-east-1:123456789012:stream/s' }],
  dynamodb: [
    { EventSourceArn: 'arn:aws:dynamodb:us-east-1:123456789012:table/t/stream/2026-01-01T00:00:00.000' },
  ],
  kafka: [
    // MSK: Lambda places the interfaces in the cluster's VPC.
    { EventSourceArn: 'arn:aws:kafka:us-east-1:123456789012:cluster/c/uuid', Topics: ['t'] },
    // Self-managed Kafka: VPC from SourceAccessConfigurations (the #7934 repro).
    {
      SelfManagedEventSource: { Endpoints: { KafkaBootstrapServers: ['10.0.0.10:9092'] } },
      Topics: ['t'],
      SourceAccessConfigurations: VPC,
    },
  ],
  // Amazon MQ: the broker's VPC.
  mq: [{ EventSourceArn: 'arn:aws:mq:us-east-1:123456789012:broker:b:b-uuid', Queues: ['q'] }],
  // DocumentDB: the cluster's VPC.
  documentdb: [
    {
      EventSourceArn: 'arn:aws:rds:us-east-1:123456789012:cluster:docdb',
      DocumentDBEventSourceConfig: { DatabaseName: 'db' },
    },
  ],
  unknown: [{ EventSourceArn: 'arn:aws:newservice:us-east-1:123456789012:thing/x' }],
};

const CASES = (Object.entries(SOURCES) as Array<[EventSourceKind, Array<Record<string, unknown>>]>).flatMap(
  ([kind, shapes]) => shapes.map((properties, i) => ({ label: `${kind}#${i}`, kind, properties }))
);

function notFound(): ResourceNotFoundException {
  return new ResourceNotFoundException({ message: 'not found', $metadata: {} });
}

function sentOf(ctor: abstract new (...args: never[]) => unknown): number {
  return mockSend.mock.calls.filter((c) => c[0] instanceof ctor).length;
}

/** Lambda answers `Deleting` for `deletingReads` reads after the delete, then not-found. */
function mapping(deletingReads: number): void {
  let deleted = false;
  let reads = 0;
  mockSend.mockImplementation((cmd: unknown) => {
    if (cmd instanceof DeleteEventSourceMappingCommand) {
      deleted = true;
      return Promise.resolve({ UUID, State: 'Deleting' });
    }
    if (cmd instanceof GetEventSourceMappingCommand) {
      if (!deleted) return Promise.resolve({ UUID, State: 'Enabled' });
      reads++;
      return reads <= deletingReads
        ? Promise.resolve({ UUID, State: 'Deleting' })
        : Promise.reject(notFound());
    }
    return Promise.resolve({});
  });
}

// go-to-k/cdkd#7934: the delete returned while the mapping was `Deleting`,
// so the engine deleted the function's execution role under it and Lambda
// could no longer remove the mapping's VPC interface.
describe('LambdaEventSourceMappingProvider.delete waits until the mapping is gone (#7934)', () => {
  let provider: LambdaEventSourceMappingProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    provider = new LambdaEventSourceMappingProvider();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('covers every source kind the classifier returns', () => {
    for (const { kind, properties } of CASES) {
      expect(classifyEventSourceFromProperties(properties)).toBe(kind);
    }
  });

  it.each(CASES)('$label: resolves only once GetEventSourceMapping answers not-found', async ({ properties }) => {
    mapping(3);
    let resolved = false;
    const done = provider
      .delete('Esm', UUID, TYPE, properties, { expectedRegion: 'us-east-1' })
      .then(() => {
        resolved = true;
      });

    // Three `Deleting` reads: the first right after the call, then one per interval.
    await vi.advanceTimersByTimeAsync(DELETE_GONE_POLL_INTERVAL_MS * 2);
    expect(resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(DELETE_GONE_POLL_INTERVAL_MS);
    await done;
    expect(resolved).toBe(true);
    expect(sentOf(DeleteEventSourceMappingCommand)).toBe(1);
    // existence check + 3 Deleting + the not-found read
    expect(sentOf(GetEventSourceMappingCommand)).toBe(5);
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns and returns at the cap: the delete was accepted', async () => {
    mapping(Number.MAX_SAFE_INTEGER);
    const done = provider.delete('Esm', UUID, TYPE, CASES[0]!.properties, {
      expectedRegion: 'us-east-1',
    });
    await vi.advanceTimersByTimeAsync(DELETE_GONE_MAX_WAIT_MS + DELETE_GONE_POLL_INTERVAL_MS);
    await expect(done).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toMatch(/Event source mapping Esm.*security group/s);
  });

  it('makes no extra read when the mapping is gone right after the call', async () => {
    mapping(0);
    await expect(
      provider.delete('Esm', UUID, TYPE, CASES[0]!.properties, { expectedRegion: 'us-east-1' })
    ).resolves.toBeUndefined();
    expect(sentOf(GetEventSourceMappingCommand)).toBe(2);
  });

  it('shares one half of an explicit --resource-timeout between the settle and gone waits', async () => {
    // --resource-timeout 60 s: 30 s for both waits. The delete is refused
    // `in use` while the mapping reads Creating for ~24 s, then accepted, and
    // the mapping stays Deleting: the gone wait gets the ~6 s left, not 30 s.
    setResolvedResourceTimeouts({ globalMs: 60_000 });
    try {
      const t0 = Date.now();
      let accepted = false;
      mockSend.mockImplementation((cmd: unknown) => {
        if (cmd instanceof DeleteEventSourceMappingCommand) {
          if (Date.now() - t0 < 24_000) {
            return Promise.reject(
              Object.assign(new Error('in use'), { name: 'ResourceInUseException' })
            );
          }
          accepted = true;
          return Promise.resolve({ UUID, State: 'Deleting' });
        }
        if (cmd instanceof GetEventSourceMappingCommand) {
          return Promise.resolve({ UUID, State: accepted ? 'Deleting' : 'Creating' });
        }
        return Promise.resolve({});
      });
      let resolved = false;
      const done = provider
        .delete('Esm', UUID, TYPE, CASES[0]!.properties, { expectedRegion: 'us-east-1' })
        .then(() => {
          resolved = true;
        });
      await vi.advanceTimersByTimeAsync(36_000);
      expect(accepted).toBe(true);
      expect(resolved).toBe(true);
      await done;
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      clearResolvedResourceTimeouts();
    }
  });
});
