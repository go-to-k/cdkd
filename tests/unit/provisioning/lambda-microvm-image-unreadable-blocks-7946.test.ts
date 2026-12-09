import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreateMicrovmImageCommand,
  GetMicrovmImageCommand,
  UpdateMicrovmImageCommand,
} from '@aws-sdk/client-lambda-microvms';

// go-to-k/cdkd#7946: the MicrovmImage mappers dropped a Logging they could
// not read, and CpuConfigurations / Resources elements, so the image was built
// without them and the deploy reported success. CloudFormation refuses each
// at template validation (measured in us-west-2). A Logging OBJECT that is
// neither Disabled: true nor a CloudWatch block is CloudFormation parity (the
// image gets the default log group), so it is still accepted and left out.

const mockSend = vi.hoisted(() => vi.fn());
const warn = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambdaMicrovms: {
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return { getLogger: () => ({ child: () => childLogger }) };
});

import { LambdaMicrovmImageProvider } from '../../../src/provisioning/providers/lambda-microvm-image-provider.js';
import { microvmImageShapeRefusal } from '../../../src/provisioning/providers/lambda-microvm-image-shape.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { isRefusedBeforeApplying } from '../../../src/deployment/prior-attempt-scope.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

const TYPE = 'AWS::Lambda::MicrovmImage';
const ARN = 'arn:aws:lambda:us-east-1:123456789012:microvm-image:my-image';
const BASE = {
  Name: 'my-image',
  BaseImageArn: 'arn:aws:lambda:us-east-1:aws:microvm-image:al2023-1',
  BuildRoleArn: 'arn:aws:iam::123456789012:role/MicrovmBuildRole',
  CodeArtifact: { Uri: 's3://my-bucket/app.zip' },
  Logging: { Disabled: true },
  CpuConfigurations: [{ Architecture: 'ARM_64' }],
  Resources: [{ MinimumMemoryInMiB: 4096 }],
};

/** Every unreadable shape, keyed by the property it breaks. */
const UNREADABLE: Array<[string, Record<string, unknown>]> = [
  ['Logging a string', { Logging: 'x' }],
  ['Logging a list', { Logging: [{ Disabled: true }] }],
  ['Logging.CloudWatch a string', { Logging: { CloudWatch: 'group' } }],
  ['Hooks a string', { Hooks: 'on' }],
  ['Logging.Disabled a non-boolean string', { Logging: { Disabled: 'yes' } }],
  ['Logging.Disabled a number', { Logging: { Disabled: 1 } }],
  ['MinimumMemoryInMiB a decimal string', { Resources: [{ MinimumMemoryInMiB: '3.5' }] }],
  ['MinimumMemoryInMiB an exponent string', { Resources: [{ MinimumMemoryInMiB: '1e2' }] }],
  ['MinimumMemoryInMiB a padded string', { Resources: [{ MinimumMemoryInMiB: ' 32 ' }] }],
  ['MinimumMemoryInMiB a fraction', { Resources: [{ MinimumMemoryInMiB: 3.5 }] }],
  ['Logging.CloudWatch.LogGroup a number', { Logging: { CloudWatch: { LogGroup: 5 } } }],
  ['EnvironmentVariables not a list', { EnvironmentVariables: { A: '1' } }],
  ['EnvironmentVariables entry a string', { EnvironmentVariables: ['A=1'] }],
  ['EnvironmentVariables Value a number', { EnvironmentVariables: [{ Key: 'A', Value: 1 }] }],
  ['EgressNetworkConnectors a string', { EgressNetworkConnectors: 'nc-1' }],
  ['AdditionalOsCapabilities entry an object', { AdditionalOsCapabilities: [{ Name: 'ALL' }] }],
  ['Hooks.MicrovmHooks a list', { Hooks: { MicrovmHooks: [] } }],
  ['CpuConfigurations not a list', { CpuConfigurations: 'ARM_64' }],
  ['CpuConfigurations element a string', { CpuConfigurations: ['ARM_64'] }],
  ['CpuConfigurations element without a string Architecture', { CpuConfigurations: [{ Architecture: 64 }] }],
  ['Resources not a list', { Resources: { MinimumMemoryInMiB: 4096 } }],
  ['Resources element a number', { Resources: [4096] }],
  ['Resources element with a non-numeric MinimumMemoryInMiB', { Resources: [{ MinimumMemoryInMiB: 'abc' }] }],
  ['Resources element with a blank MinimumMemoryInMiB', { Resources: [{ MinimumMemoryInMiB: ' ' }] }],
];

/** Shapes the mappers read, or CloudFormation accepts with the same outcome. */
const READABLE: Array<[string, Record<string, unknown>]> = [
  ['Logging {}', { Logging: {} }],
  ['Logging {Disabled: false}', { Logging: { Disabled: false } }],
  ['Logging CloudWatch', { Logging: { CloudWatch: { LogGroup: '/g' } } }],
  ['Hooks {}', { Hooks: {} }],
  ['Logging.Disabled a string true', { Logging: { Disabled: 'true' } }],
  ['EnvironmentVariables entries', { EnvironmentVariables: [{ Key: 'A', Value: '1' }] }],
  ['empty lists', { EgressNetworkConnectors: [], AdditionalOsCapabilities: [], EnvironmentVariables: [] }],
  ['MinimumMemoryInMiB a numeric string', { Resources: [{ MinimumMemoryInMiB: '4096' }] }],
  ['the blocks absent', { Logging: undefined, CpuConfigurations: undefined, Resources: undefined }],
];

function commandsOf(cls: abstract new (...args: never[]) => object): unknown[] {
  return mockSend.mock.calls.map((c) => c[0]).filter((c) => c instanceof cls);
}

async function caught(run: () => Promise<unknown>): Promise<unknown> {
  return run().then(
    () => undefined,
    (e: unknown) => e
  );
}

describe('LambdaMicrovmImageProvider unreadable blocks (go-to-k/cdkd#7946)', () => {
  let provider: LambdaMicrovmImageProvider;
  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockImplementation((cmd: unknown) => {
      if (cmd instanceof CreateMicrovmImageCommand) return Promise.resolve({ imageArn: ARN, state: 'CREATED' });
      if (cmd instanceof GetMicrovmImageCommand) return Promise.resolve({ imageArn: ARN, state: 'CREATED' });
      return Promise.resolve({});
    });
    provider = new LambdaMicrovmImageProvider();
  });

  it.each(READABLE)('accepts %s', (_label, overlay) => {
    expect(microvmImageShapeRefusal({ ...BASE, ...overlay })).toBeUndefined();
  });

  describe.each(UNREADABLE)('%s', (_label, overlay) => {
    const props = { ...BASE, ...overlay };

    it('refuses the create before any call', async () => {
      const err = await caught(() => provider.create('Img', TYPE, props));
      expect(err).toBeInstanceOf(ProvisioningError);
      expect(isMarkedNonRetryable(err)).toBe(true);
      expect(String((err as Error).message)).toMatch(/CloudFormation refuses it too/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('refuses the update before any call, refused-before-applying', async () => {
      const err = await caught(() => provider.update('Img', ARN, TYPE, props, BASE));
      expect(err).toBeInstanceOf(ProvisioningError);
      expect(isMarkedNonRetryable(err)).toBe(true);
      expect(isRefusedBeforeApplying(err, 'Img')).toBe(true);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('warns and leaves it out on a state replay', async () => {
      await provider.create('Img', TYPE, props, { replayingState: true });
      expect(commandsOf(CreateMicrovmImageCommand)).toHaveLength(1);
      expect(warn.mock.calls.some((c) => /The replayed create leaves it out/.test(String(c[0])))).toBe(
        true
      );
    });
  });

  it('builds a readable Logging {Disabled: false} with no logging member (CloudFormation parity)', async () => {
    await provider.update('Img', ARN, TYPE, { ...BASE, Logging: { Disabled: false } }, BASE);
    const [update] = commandsOf(UpdateMicrovmImageCommand) as Array<{ input: Record<string, unknown> }>;
    expect(update!.input['logging']).toBeUndefined();
  });
});

describe('LambdaMicrovmImageProvider Logging.Disabled as a string (go-to-k/cdkd#7946)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockImplementation((cmd: unknown) =>
      Promise.resolve(
        cmd instanceof CreateMicrovmImageCommand || cmd instanceof GetMicrovmImageCommand
          ? { imageArn: ARN, state: 'CREATED' }
          : {}
      )
    );
  });

  it("disables logging for Disabled: 'true' (a String parameter Ref), as CloudFormation does", async () => {
    await new LambdaMicrovmImageProvider().create('Img', TYPE, { ...BASE, Logging: { Disabled: 'true' } });
    const [create] = commandsOf(CreateMicrovmImageCommand) as Array<{ input: Record<string, unknown> }>;
    expect(create!.input['logging']).toEqual({ disabled: {} });
  });
});

