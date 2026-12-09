import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#7942: a DECLARED `LaunchTemplate` with neither
// `LaunchTemplateId` nor `LaunchTemplateName` had nothing to build, so the
// create / update omitted the whole key and reported success (CloudFormation
// fails that update). It is now refused before any AWS call; a state replay,
// whose record the user cannot edit, warns and omits the block instead.

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-ec2', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-ec2')>('@aws-sdk/client-ec2');
  return {
    ...actual,
    EC2Client: vi.fn(() => ({
      send: vi.fn(),
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('@aws-sdk/client-auto-scaling', async () => {
  const actual =
    await vi.importActual<typeof import('@aws-sdk/client-auto-scaling')>(
      '@aws-sdk/client-auto-scaling'
    );
  return {
    ...actual,
    AutoScalingClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

const warned: string[] = [];

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn((message: string) => {
      warned.push(message);
    }),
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

import {
  CreateAutoScalingGroupCommand,
  UpdateAutoScalingGroupCommand,
} from '@aws-sdk/client-auto-scaling';
import { ASGProvider } from '../../../src/provisioning/providers/asg-provider.js';
import { launchTemplateRefusal } from '../../../src/provisioning/providers/asg/core.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { isRefusedBeforeApplying } from '../../../src/deployment/prior-attempt-scope.js';

const TYPE = 'AWS::AutoScaling::AutoScalingGroup';
const BASE = { AutoScalingGroupName: 'my-asg', MinSize: '0', MaxSize: '1' };
const VALID_LT = { LaunchTemplateId: 'lt-0123456789abcdef0', Version: '1' };

/** Every declared-but-unsendable shape the refusal owns. */
const UNSENDABLE: ReadonlyArray<[string, unknown]> = [
  ['Version only', { Version: '1' }],
  ['empty object', {}],
  ['null id and name', { LaunchTemplateId: null, LaunchTemplateName: null, Version: '1' }],
  ['a string', 'lt-0123456789abcdef0'],
  ['an array', [VALID_LT]],
];

async function refusal(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected a refusal');
}

const sent = (command: unknown): unknown[] =>
  mockSend.mock.calls.map((call) => call[0]).filter((input) => input instanceof (command as never));

describe('launchTemplateRefusal (#7942)', () => {
  it.each(UNSENDABLE)('refuses %s', (_label, value) => {
    const isObject = typeof value === 'object' && value !== null && !Array.isArray(value);
    expect(launchTemplateRefusal({ LaunchTemplate: value })).toMatch(
      isObject ? /declares neither LaunchTemplateId nor LaunchTemplateName/ : /^LaunchTemplate is not an object$/
    );
  });

  it('a null id beside a name sends the name, never a null id', () => {
    const provider = new ASGProvider();
    expect(
      provider.buildLaunchTemplate({
        LaunchTemplate: { LaunchTemplateId: null, LaunchTemplateName: 'my-lt', Version: '1' },
      })
    ).toEqual({ LaunchTemplateName: 'my-lt', Version: '1' });
  });

  it.each([
    ['absent', undefined],
    ['null', null],
    ['an id', VALID_LT],
    ['a name', { LaunchTemplateName: 'my-lt', Version: '1' }],
    ['both (the provider prefers the id)', { ...VALID_LT, LaunchTemplateName: 'my-lt' }],
    ['an id with no version', { LaunchTemplateId: 'lt-0123456789abcdef0' }],
  ])('passes %s', (_label, value) => {
    expect(launchTemplateRefusal({ LaunchTemplate: value })).toBeUndefined();
  });
});

describe('ASGProvider — a declared LaunchTemplate is never dropped (#7942)', () => {
  let provider: ASGProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    warned.length = 0;
    mockSend.mockResolvedValue({ AutoScalingGroups: [] });
    provider = new ASGProvider();
  });

  describe.each(UNSENDABLE)('LaunchTemplate as %s', (_label, value) => {
    it('update() refuses before any AWS call', async () => {
      const error = await refusal(() =>
        provider.update(
          'MyAsg',
          'my-asg',
          TYPE,
          { ...BASE, LaunchTemplate: value },
          { ...BASE, LaunchTemplate: VALID_LT }
        )
      );
      expect(mockSend).not.toHaveBeenCalled();
      expect(error.message).toContain('Failed to update AutoScalingGroup MyAsg');
      expect(error.message).toContain('LaunchTemplate');
      expect(error.message).toContain('Nothing was changed');
      expect(isMarkedNonRetryable(error)).toBe(true);
      expect(isRefusedBeforeApplying(error, 'MyAsg')).toBe(true);
    });

    it('create() refuses before any AWS call', async () => {
      const error = await refusal(() =>
        provider.create('MyAsg', TYPE, { ...BASE, LaunchTemplate: value })
      );
      expect(mockSend).not.toHaveBeenCalled();
      expect(error.message).toContain('LaunchTemplate');
      expect(error.message).toContain('the group was not created');
      expect(isMarkedNonRetryable(error)).toBe(true);
    });

    it('refuseCreate() refuses too, so a replacement never deletes the old group first', () => {
      expect(() => provider.refuseCreate('MyAsg', TYPE, { ...BASE, LaunchTemplate: value })).toThrow(
        /LaunchTemplate/
      );
    });

    it('a state-replay update warns and keeps the live launch template', async () => {
      await provider.update(
        'MyAsg',
        'my-asg',
        TYPE,
        { ...BASE, LaunchTemplate: value },
        { ...BASE, LaunchTemplate: VALID_LT },
        { replayingState: true }
      );
      const updates = sent(UpdateAutoScalingGroupCommand) as Array<{ input: Record<string, unknown> }>;
      expect(updates).toHaveLength(1);
      expect(updates[0]!.input).not.toHaveProperty('LaunchTemplate');
      expect(warned.some((line) => line.includes('LaunchTemplate') && line.includes('MyAsg'))).toBe(
        true
      );
    });

    it('a state-replay create warns and sends no LaunchTemplate', async () => {
      // The create may fail AFTER the call (the mocked group never appears);
      // what matters is that it was not refused and the call went out.
      const outcome = await provider
        .create('MyAsg', TYPE, { ...BASE, LaunchTemplate: value }, { replayingState: true })
        .then(
          () => undefined,
          (error: Error) => error
        );
      expect(outcome?.message ?? '').not.toMatch(/declares neither|is not an object/);
      const creates = sent(CreateAutoScalingGroupCommand) as Array<{ input: Record<string, unknown> }>;
      expect(creates).toHaveLength(1);
      expect(creates[0]!.input).not.toHaveProperty('LaunchTemplate');
      expect(warned.some((line) => line.includes('LaunchTemplate') && line.includes('MyAsg'))).toBe(
        true
      );
    });
  });

  it('an id-bearing LaunchTemplate is still sent on update (negative control)', async () => {
    await provider.update(
      'MyAsg',
      'my-asg',
      TYPE,
      { ...BASE, LaunchTemplate: { ...VALID_LT, Version: '2' } },
      { ...BASE, LaunchTemplate: VALID_LT }
    );
    const updates = sent(UpdateAutoScalingGroupCommand) as Array<{ input: Record<string, unknown> }>;
    expect(updates).toHaveLength(1);
    expect(updates[0]!.input['LaunchTemplate']).toEqual({ ...VALID_LT, Version: '2' });
    expect(warned).toEqual([]);
  });
});
