/**
 * go-to-k/cdkd#7943: CloudFormation keeps an `AWS::ApiGateway::Stage`
 * `AccessLogSetting` member a template drops while the block stays, down to an
 * empty `{}` (real CloudFormation A/B, us-east-1: `Format`, then
 * `DestinationArn`, removed; UPDATE_COMPLETE, both stayed live). API Gateway
 * refuses the empty-string replace cdkd used to send ("Access Log value must
 * not be empty"), so no path sends one: a template removal sends nothing, a
 * rollback revert restores the observed member or keeps it and warns, and a
 * `cdkd drift --revert` clears `Format` by removing the block and setting the
 * destination again, and keeps `DestinationArn` with a warning.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.fn();
const warn = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    apiGateway: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('@aws-sdk/client-api-gateway', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-api-gateway')>()),
  APIGatewayClient: vi.fn(() => ({
    send: (command: unknown) => mockSend(command),
    config: { retryStrategy: () => Promise.resolve(undefined) },
  })),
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

import { ApiGatewayProvider } from '../../../src/provisioning/providers/apigateway-provider.js';

const STAGE = 'AWS::ApiGateway::Stage';
const LOG = 'arn:aws:logs:us-east-1:123456789012:log-group:access';
const LOG_2 = 'arn:aws:logs:us-east-1:123456789012:log-group:other';
const FORMAT = '$context.requestId';
const BASE = { RestApiId: 'api-1', StageName: 'live', DeploymentId: 'dep-1' };
const FULL = { ...BASE, AccessLogSetting: { DestinationArn: LOG, Format: FORMAT } };

/** The patch operations of every UpdateStage call. */
const patches = (): unknown[] =>
  mockSend.mock.calls
    .map(([command]) => command as { constructor: { name: string }; input: Record<string, unknown> })
    .filter((command) => command.constructor.name === 'UpdateStageCommand')
    .map((command) => command.input['patchOperations']);

const replay = (restoredObservedProperties?: Record<string, unknown>) => ({
  replayingState: true,
  ...(restoredObservedProperties !== undefined && { restoredObservedProperties }),
});

/** Every AccessLogSetting a template can carry: each member present or absent. */
const BLOCKS: Array<Record<string, string>> = [
  {},
  { DestinationArn: LOG },
  { Format: FORMAT },
  { DestinationArn: LOG, Format: FORMAT },
];

describe('API Gateway Stage AccessLogSetting member kept on removal (go-to-k/cdkd#7943)', () => {
  let provider: ApiGatewayProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockResolvedValue({});
    provider = new ApiGatewayProvider();
  });

  // The invariant over every (previous, desired) block pair and every path that
  // reaches update(): no access-log patch op ever carries an empty value.
  const contexts: Array<[string, Record<string, unknown> | undefined]> = [
    ['template', undefined],
    ['replay with no snapshot', replay()],
    ['replay with an empty snapshot block', replay({ ...BASE, AccessLogSetting: {} })],
    ['replay with no snapshot block', replay({ ...BASE })],
    ['replay with a full snapshot', replay(FULL)],
    ['drift --revert readback', { desiredFromAwsReadback: true }],
  ];
  for (const [name, context] of contexts) {
    it(`never sends an empty access-log member (${name})`, async () => {
      let pairs = 0;
      for (const prev of BLOCKS) {
        for (const next of BLOCKS) {
          await provider.update(
            'Stage',
            'live',
            STAGE,
            { ...BASE, AccessLogSetting: next },
            { ...BASE, AccessLogSetting: prev },
            context
          );
          pairs++;
        }
      }
      expect(pairs).toBe(16);
      const empty = patches()
        .flat()
        .filter((op) => {
          const { path, value } = op as { path: string; value?: string };
          return path.startsWith('/accessLogSettings/') && (value === '' || value === undefined);
        });
      expect(empty).toEqual([]);
    });
  }

  it('a template removal of Format, then of DestinationArn, sends nothing', async () => {
    await provider.update('Stage', 'live', STAGE, {
      ...BASE,
      AccessLogSetting: { DestinationArn: LOG },
    }, FULL);
    await provider.update('Stage', 'live', STAGE, { ...BASE, AccessLogSetting: {} }, FULL);
    expect(patches()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a template change beside a dropped member sends only the change', async () => {
    await provider.update('Stage', 'live', STAGE, {
      ...BASE,
      AccessLogSetting: { DestinationArn: LOG_2 },
    }, FULL);
    expect(patches()).toEqual([
      [{ op: 'replace', path: '/accessLogSettings/destinationArn', value: LOG_2 }],
    ]);
  });

  it('a rollback revert restores the observed members', async () => {
    await provider.update(
      'Stage',
      'live',
      STAGE,
      { ...BASE, AccessLogSetting: {} },
      FULL,
      replay({ ...BASE, AccessLogSetting: { DestinationArn: LOG_2, Format: '$context.status' } })
    );
    expect(patches()).toEqual([
      [
        { op: 'replace', path: '/accessLogSettings/destinationArn', value: LOG_2 },
        { op: 'replace', path: '/accessLogSettings/format', value: '$context.status' },
      ],
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a rollback revert whose snapshot lacks the member keeps it and warns', async () => {
    await provider.update(
      'Stage',
      'live',
      STAGE,
      { ...BASE, AccessLogSetting: { DestinationArn: LOG } },
      FULL,
      replay({ ...BASE, AccessLogSetting: { DestinationArn: LOG } })
    );
    expect(patches()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('AccessLogSetting.Format');
  });

  it('a rollback revert with no snapshot, or a redacted member, keeps and warns', async () => {
    await provider.update('Stage', 'live', STAGE, { ...BASE, AccessLogSetting: {} }, FULL, replay());
    await provider.update(
      'Stage',
      'live',
      STAGE,
      { ...BASE, AccessLogSetting: {} },
      FULL,
      replay({ ...BASE, AccessLogSetting: { DestinationArn: '{{resolve:ssm:/log}}', Format: '' } })
    );
    expect(patches()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(4);
  });

  // go-to-k/cdkd#8846, measured: one request removing the block and setting the destination
  // again leaves the format absent.
  it('a drift --revert readback lacking Format clears it and keeps the destination', async () => {
    await provider.update(
      'Stage',
      'live',
      STAGE,
      { ...BASE, AccessLogSetting: { DestinationArn: LOG } },
      FULL,
      { desiredFromAwsReadback: true }
    );
    expect(patches()).toEqual([
      [
        { op: 'remove', path: '/accessLogSettings' },
        { op: 'replace', path: '/accessLogSettings/destinationArn', value: LOG },
      ],
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a drift --revert of the destination alone never removes the block or its format', async () => {
    const at = (DestinationArn: string) => ({
      ...BASE,
      AccessLogSetting: { DestinationArn, Format: FORMAT },
    });
    await provider.update('Stage', 'live', STAGE, at(LOG), at(`${LOG}-oob`), {
      desiredFromAwsReadback: true,
    });
    expect(patches()).toEqual([
      [{ op: 'replace', path: '/accessLogSettings/destinationArn', value: LOG }],
    ]);
  });

  it('a drift --revert readback lacking DestinationArn keeps it and warns, never with its value', async () => {
    await provider.update(
      'Stage',
      'live',
      STAGE,
      { ...BASE, AccessLogSetting: { Format: FORMAT } },
      FULL,
      { desiredFromAwsReadback: true }
    );
    expect(patches()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0]?.[0]);
    expect(message).toContain('AccessLogSetting.DestinationArn');
    expect(message).not.toContain(LOG);
  });

  it('a whole block dropped stays the block-level keep: remove only on a revert to none', async () => {
    await provider.update('Stage', 'live', STAGE, { ...BASE }, FULL);
    expect(patches()).toEqual([]);
    await provider.update('Stage', 'live', STAGE, { ...BASE }, FULL, replay({ ...BASE }));
    expect(patches()).toEqual([[{ op: 'remove', path: '/accessLogSettings' }]]);
  });
});
