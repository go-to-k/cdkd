import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  GetEventSourceMappingCommand,
  UpdateEventSourceMappingCommand,
} from '@aws-sdk/client-lambda';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';

// go-to-k/cdkd#7910: CloudFormation completes an update that REMOVES
// `SelfManagedKafkaEventSourceConfig.ConsumptionMode` from a block the template
// still declares, and the mapping keeps its mode (measured twice, Queue,
// us-west-2). cdkd refused it as a change. A removal is not a change; only a
// DECLARED mode that differs from what the mapping runs is refused.
//
// This walks the whole input space of update(): the desired block's shape and
// mode × the recorded mode × the live mode × the three update paths, against
// an oracle written from that rule (not from the implementation).

const { mockSend, mockWarn } = vi.hoisted(() => ({ mockSend: vi.fn(), mockWarn: vi.fn() }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('@aws-sdk/client-lambda', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-lambda')>()),
  LambdaClient: vi.fn(() => ({ send: (command: unknown) => mockSend(command), config: {} })),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: mockWarn,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return { getLogger: () => ({ child: () => childLogger }) };
});

import { LambdaEventSourceMappingProvider } from '../../../src/provisioning/providers/lambda-eventsource-provider.js';

const TYPE = 'AWS::Lambda::EventSourceMapping';
const UUID = 'abcdef12-3456-7890-abcd-ef1234567890';
const REFUSAL = 'SelfManagedKafkaEventSourceConfig.ConsumptionMode cannot be changed';
const KEPT = 'the mapping keeps Queue, as CloudFormation keeps it';

type Mode = 'Stream' | 'Queue' | undefined;
// `absent`: no block. `bare`: a block without ConsumerGroupId. `group`: one with it
// (the measured shape). A recorded block with a ConsumerGroupId that leaves the
// template is refused for its own reason (#7538), so the previous side never has one.
type DesiredShape = 'absent' | 'bare' | 'group';
type PreviousShape = 'absent' | 'bare';
type Path = 'template' | 'replay' | 'readback';

const MODES: Mode[] = [undefined, 'Stream', 'Queue'];

function props(shape: DesiredShape | PreviousShape, mode: Mode): Record<string, unknown> {
  const base: Record<string, unknown> = {
    FunctionName: 'fn',
    SelfManagedEventSource: { Endpoints: { KafkaBootstrapServers: ['broker:9092'] } },
    Topics: ['t'],
  };
  if (shape === 'absent') return base;
  return {
    ...base,
    SelfManagedKafkaEventSourceConfig: {
      ...(shape === 'group' && { ConsumerGroupId: 'g' }),
      ...(mode !== undefined && { ConsumptionMode: mode }),
    },
  };
}

interface Case {
  desiredShape: DesiredShape;
  desiredMode: Mode;
  previousShape: PreviousShape;
  previousMode: Mode;
  liveMode: Mode;
  path: Path;
}

const cases: Case[] = [];
for (const desiredShape of ['absent', 'bare', 'group'] as const)
  for (const desiredMode of desiredShape === 'absent' ? [undefined] : MODES)
    for (const previousShape of ['absent', 'bare'] as const)
      for (const previousMode of previousShape === 'absent' ? [undefined] : MODES)
        for (const liveMode of MODES)
          for (const path of ['template', 'replay', 'readback'] as const)
            cases.push({ desiredShape, desiredMode, previousShape, previousMode, liveMode, path });

/** The rule, stated without the implementation. */
function oracle(c: Case): { change: boolean; readsLive: boolean; kept: boolean } {
  const effective = (m: Mode): string => m ?? 'Stream';
  const restoring = c.path !== 'template';
  // A record naming no mode cannot tell what the mapping runs: the template path
  // reads the live mode, a restore (which only warns) assumes the default.
  const againstUnrecorded = (want: string) =>
    restoring
      ? { change: want !== 'Stream', readsLive: false, kept: false }
      : { change: want !== effective(c.liveMode), readsLive: true, kept: false };
  if (c.desiredShape === 'absent') {
    // A removed block: CloudFormation fails it too (measured), so the comparison it always
    // had, except that a recorded block naming no mode (what a kept removal
    // leaves) is compared with the live mode.
    if (c.previousShape === 'bare' && c.previousMode === undefined) return againstUnrecorded('Stream');
    return { change: effective(c.previousMode) !== 'Stream', readsLive: false, kept: false };
  }
  if (c.desiredMode === undefined) {
    // A removed member: kept, never a change.
    return { change: false, readsLive: false, kept: c.previousMode === 'Queue' };
  }
  if (c.previousMode !== undefined) {
    return { change: c.desiredMode !== c.previousMode, readsLive: false, kept: false };
  }
  return againstUnrecorded(c.desiredMode);
}

const label = (c: Case): string =>
  `desired ${c.desiredShape}/${c.desiredMode ?? '-'} previous ${c.previousShape}/${c.previousMode ?? '-'} live ${c.liveMode ?? '-'} ${c.path}`;

describe('ESM ConsumptionMode: only a declared mode is a change (go-to-k/cdkd#7910)', () => {
  let provider: LambdaEventSourceMappingProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new LambdaEventSourceMappingProvider();
  });

  it('covers every shape the rule distinguishes', () => {
    const outcomes = cases.map(oracle);
    expect(cases.length).toBe(252);
    expect(outcomes.filter((o) => o.kept).length).toBeGreaterThanOrEqual(18);
    expect(outcomes.filter((o) => o.readsLive && o.change).length).toBeGreaterThanOrEqual(12);
    expect(outcomes.filter((o) => o.readsLive && !o.change).length).toBeGreaterThanOrEqual(12);
    expect(outcomes.filter((o) => !o.readsLive && o.change).length).toBeGreaterThanOrEqual(18);
  });

  it.each(cases.map((c) => [label(c), c] as const))('%s', async (_label, c) => {
    const expected = oracle(c);
    mockSend.mockImplementation(async (command: unknown) => {
      if (command instanceof GetEventSourceMappingCommand) {
        return {
          UUID,
          State: 'Enabled',
          ...(c.liveMode !== undefined && {
            SelfManagedKafkaEventSourceConfig: { ConsumptionMode: c.liveMode },
          }),
        };
      }
      return { UUID, EventSourceMappingArn: `arn:esm:${UUID}`, State: 'Enabled' };
    });
    const context =
      c.path === 'replay'
        ? { replayingState: true }
        : c.path === 'readback'
          ? { desiredFromAwsReadback: true }
          : undefined;
    let error: unknown;
    try {
      await provider.update(
        'Esm',
        UUID,
        TYPE,
        props(c.desiredShape, c.desiredMode),
        props(c.previousShape, c.previousMode),
        context
      );
    } catch (e) {
      error = e;
    }

    const commands = mockSend.mock.calls.map((call) => call[0]);
    const firstUpdate = commands.findIndex((cmd) => cmd instanceof UpdateEventSourceMappingCommand);
    const readsBeforeUpdate = (firstUpdate === -1 ? commands : commands.slice(0, firstUpdate)).filter(
      (cmd) => cmd instanceof GetEventSourceMappingCommand
    ).length;
    expect(readsBeforeUpdate).toBe(expected.readsLive ? 1 : 0);

    const warnings = mockWarn.mock.calls.map((call) => String(call[0]));
    const refusedOnTemplate = expected.change && c.path === 'template';
    if (refusedOnTemplate) {
      expect(error).toBeInstanceOf(ResourceUpdateNotSupportedError);
      expect((error as Error).message).toContain(REFUSAL);
      expect(firstUpdate).toBe(-1);
      return;
    }
    expect(error).toBeUndefined();
    expect(warnings.some((w) => w.includes(REFUSAL))).toBe(expected.change);
    expect(warnings.some((w) => w.includes(KEPT))).toBe(expected.kept);
    expect(firstUpdate).not.toBe(-1);
    const update = commands[firstUpdate] as UpdateEventSourceMappingCommand;
    expect(JSON.stringify(update.input)).not.toContain('ConsumptionMode');
  });
});
