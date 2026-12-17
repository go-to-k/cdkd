import { describe, it, expect, beforeEach, vi } from 'vite-plus/test';
import {
  GetMicrovmImageCommand,
  GetMicrovmImageVersionCommand,
  ListTagsCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-lambda-microvms';

// go-to-k/cdkd#8510: the build configuration is read from
// GetMicrovmImageVersion on the image's active version. The literals below are
// what AWS returned (us-east-1, 2026-12-17, a throwaway image): a create naming
// only the required members, then an UpdateMicrovmImage made out of band.

const mockSend = vi.fn();
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambdaMicrovms: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));
const kmsSend = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-kms', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-kms')>()),
  KMSClient: function KMSClient() {
    return { send: kmsSend, destroy: () => undefined };
  },
}));
vi.mock('../../../src/utils/logger.js', () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...logger, child: () => logger }) };
});

import { LambdaMicrovmImageProvider } from '../../../src/provisioning/providers/lambda-microvm-image-provider.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';

type Bag = Record<string, unknown>;
const TYPE = 'AWS::Lambda::MicrovmImage';
const ARN = 'arn:aws:lambda:us-east-1:000000000000:microvm-image:probe';
const BASE = 'arn:aws:lambda:us-east-1:aws:microvm-image:al2023-1';
const ROLE = 'arn:aws:iam::000000000000:role/build';
const URI = 's3://bucket/artifact.zip';
const EGRESS =
  'arn:aws:lambda:us-east-1:aws:network-connector:aws-network-connector:INTERNET_EGRESS';
const KEY = 'arn:aws:kms:us-east-1:000000000000:key/54a350f2-f2e7-4fed-8299-a5dca1e1a7ab';
const ALIAS = 'arn:aws:kms:us-east-1:000000000000:alias/probe';

/** The version a create naming only the four required members read back. */
const MINIMAL_VERSION = {
  baseImageArn: BASE,
  baseImageVersion: '4.3',
  buildRoleArn: ROLE,
  codeArtifact: { uri: URI },
  logging: { cloudWatch: { logGroup: '/aws/lambda-microvms/probe' } },
  egressNetworkConnectors: [EGRESS],
  cpuConfigurations: [{ architecture: 'ARM_64' }],
  resources: [{ minimumMemoryInMiB: 2048 }],
  imageArn: ARN,
  imageVersion: '1.0',
  state: 'SUCCESSFUL',
  status: 'ACTIVE',
};

/** The version an out-of-band update built (baseImageVersion '4' sent, alias ARN key). */
const UPDATED_VERSION = {
  ...MINIMAL_VERSION,
  description: 'probe d1',
  logging: { disabled: {} },
  hooks: { port: 8080, microvmHooks: {}, microvmImageHooks: { ready: 'ENABLED' } },
  environmentVariables: { ALPHA: '2', ZED: '1' },
  kmsKeyIdentifier: KEY,
  imageVersion: '2.0',
};

/**
 * go-to-k/cdkd#8527: MINIMAL_VERSION's AWS-filled members, read whether the
 * template declares them or not; the base version as the major alone.
 */
const AWS_FILLED_READ: Bag = {
  BaseImageVersion: '4',
  Logging: { CloudWatch: { LogGroup: '/aws/lambda-microvms/probe' } },
  EgressNetworkConnectors: [EGRESS],
  CpuConfigurations: [{ Architecture: 'ARM_64' }],
  Resources: [{ MinimumMemoryInMiB: 2048 }],
};

const required = (): Bag => ({
  Name: 'probe',
  BaseImageArn: BASE,
  BuildRoleArn: ROLE,
  CodeArtifact: { Uri: URI },
});

function answer(image: Bag, version: Bag | Error, tags: Record<string, string> = {}): void {
  mockSend.mockImplementation(async (cmd: unknown) => {
    if (cmd instanceof GetMicrovmImageCommand) return image;
    if (cmd instanceof GetMicrovmImageVersionCommand) {
      if (version instanceof Error) throw version;
      return version;
    }
    if (cmd instanceof ListTagsCommand) return { Tags: tags };
    throw new Error(`unexpected ${String(cmd)}`);
  });
}

const image = (state = 'CREATED', active: string | null = '1.0'): Bag => ({
  imageArn: ARN,
  name: 'probe',
  state,
  ...(active !== null && { latestActiveImageVersion: active }),
});

let provider: LambdaMicrovmImageProvider;
beforeEach(() => {
  mockSend.mockReset();
  kmsSend.mockReset();
  provider = new LambdaMicrovmImageProvider();
});

const read = async (properties: Bag): Promise<Bag> =>
  (await provider.readCurrentState(ARN, 'Image', TYPE, properties)) as Bag;

describe('MicroVM image build configuration read-back (#8510)', () => {
  it('reads the active version, AWS-filled members included (#8527)', async () => {
    answer(image(), MINIMAL_VERSION);
    expect(await read(required())).toEqual({ ...required(), ...AWS_FILLED_READ, Tags: [] });
    const versionCall = mockSend.mock.calls
      .map(([c]) => c)
      .find((c) => c instanceof GetMicrovmImageVersionCommand);
    expect(versionCall?.input).toEqual({ imageIdentifier: ARN, imageVersion: '1.0' });
  });

  it('maps every member in CloudFormation shape where the template declares it', async () => {
    answer(image('UPDATED', '2.0'), UPDATED_VERSION);
    const declared = {
      ...required(),
      BaseImageVersion: '4',
      Description: 'probe d1',
      Logging: { Disabled: true },
      EgressNetworkConnectors: [EGRESS],
      CpuConfigurations: [{ Architecture: 'ARM_64' }],
      Resources: [{ MinimumMemoryInMiB: 2048 }],
      Hooks: { Port: 8080, MicrovmImageHooks: { Ready: 'ENABLED' } },
      EnvironmentVariables: [
        { Key: 'ZED', Value: '1' },
        { Key: 'ALPHA', Value: '2' },
      ],
      KmsKeyIdentifier: KEY,
    };
    expect(await read(declared)).toEqual({ ...declared, Tags: [] });
  });

  it('reports what the template does not declare, AWS-filled members included (#8527)', async () => {
    answer(image('UPDATED', '2.0'), UPDATED_VERSION);
    expect(await read(required())).toEqual({
      ...required(),
      ...AWS_FILLED_READ,
      Logging: { Disabled: true },
      Description: 'probe d1',
      Hooks: { Port: 8080, MicrovmImageHooks: { Ready: 'ENABLED' } },
      EnvironmentVariables: [
        { Key: 'ALPHA', Value: '2' },
        { Key: 'ZED', Value: '1' },
      ],
      KmsKeyIdentifier: KEY,
      Tags: [],
    });
  });

  it('reports a change of each member as the live value', async () => {
    answer(image('UPDATED', '2.0'), UPDATED_VERSION);
    const got = await read({
      ...required(),
      BaseImageVersion: '5',
      Logging: { CloudWatch: { LogGroup: 'mine' } },
      Resources: [{ MinimumMemoryInMiB: 4096 }],
      Hooks: { Port: 9000, MicrovmHooks: {} },
    });
    // The major alone: UpdateMicrovmImage refuses '4.3', and a revert sends the read.
    expect(got['BaseImageVersion']).toBe('4');
    expect(got['Logging']).toEqual({ Disabled: true });
    expect(got['Resources']).toEqual([{ MinimumMemoryInMiB: 2048 }]);
    expect(got['Hooks']).toEqual({
      Port: 8080,
      MicrovmHooks: {},
      MicrovmImageHooks: { Ready: 'ENABLED' },
    });
  });

  it('reports an empty list only where the template declares an empty list (#7025)', async () => {
    answer(image(), { ...MINIMAL_VERSION, additionalOsCapabilities: [], egressNetworkConnectors: [] });
    const undeclared = await read(required());
    expect(undeclared).not.toHaveProperty('AdditionalOsCapabilities');
    expect(undeclared).not.toHaveProperty('EgressNetworkConnectors');
    const declared = await read({ ...required(), AdditionalOsCapabilities: [], EgressNetworkConnectors: [EGRESS] });
    expect(declared['AdditionalOsCapabilities']).toEqual([]);
    expect(declared).not.toHaveProperty('EgressNetworkConnectors');
  });

  it('projects the default CloudWatch logging onto the declared Logging', async () => {
    answer(image(), MINIMAL_VERSION);
    expect((await read({ ...required(), Logging: {} }))['Logging']).toEqual({});
    for (const declared of [{ Disabled: false }, { Disabled: 'false' }]) {
      expect((await read({ ...required(), Logging: declared }))['Logging']).toEqual(declared);
    }
    expect((await read({ ...required(), Logging: { CloudWatch: {} } }))['Logging']).toEqual({
      CloudWatch: {},
    });
    expect(
      (await read({ ...required(), Logging: { CloudWatch: { LogGroup: 'x' } } }))['Logging']
    ).toEqual({ CloudWatch: { LogGroup: '/aws/lambda-microvms/probe' } });
    expect((await read({ ...required(), Logging: { Disabled: true } }))['Logging']).toEqual({
      CloudWatch: { LogGroup: '/aws/lambda-microvms/probe' },
    });
  });

  it('reads no build configuration while a build runs or with no active version', async () => {
    for (const img of [image('CREATING', null), image('UPDATING', '1.0'), image('CREATE_FAILED', null)]) {
      mockSend.mockReset();
      answer(img, MINIMAL_VERSION);
      expect(await read(required())).toEqual({ Name: 'probe', Tags: [] });
      expect(
        mockSend.mock.calls.some(([c]) => c instanceof GetMicrovmImageVersionCommand)
      ).toBe(false);
    }
  });

  it('reads no build configuration when only the active version is gone', async () => {
    answer(image(), new ResourceNotFoundException({ message: 'gone', $metadata: {} }));
    expect(await read(required())).toEqual({ Name: 'probe', Tags: [] });
  });

  it('returns RESOURCE_NOT_FOUND when the image vanishes after GetMicrovmImage', async () => {
    const gone = new ResourceNotFoundException({ message: 'gone', $metadata: {} });
    mockSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof GetMicrovmImageCommand) return image();
      throw gone;
    });
    expect(await provider.readCurrentState(ARN, 'Image', TYPE, required())).toBe(
      RESOURCE_NOT_FOUND
    );
  });

  it('rethrows any other version read failure', async () => {
    answer(image(), Object.assign(new Error('denied'), { name: 'AccessDeniedException' }));
    await expect(provider.readCurrentState(ARN, 'Image', TYPE, required())).rejects.toThrow(
      'denied'
    );
  });

  it('declares nothing drift-unknown', () => {
    expect(provider.getDriftUnknownPaths(TYPE)).toEqual([]);
  });
});

describe('a baseline captured before the read returned the build configuration (#8510)', () => {
  const live = (): Bag => ({
    ...required(),
    Description: 'live',
    Resources: [{ MinimumMemoryInMiB: 2048 }],
    Tags: [],
  });
  const legacy = (): Bag => ({ Name: 'probe', Tags: [] });

  it('is completed with each declared member the readback holds', async () => {
    const declared = { ...required(), Description: 'd', Resources: [{ MinimumMemoryInMiB: 4096 }] };
    const { baseline, aws } = await provider.canonicalizeDriftPair(TYPE, legacy(), live(), declared);
    expect(baseline).toEqual({ ...declared, Tags: [] });
    expect(aws).toEqual(live());
  });

  it('is returned by identity when it holds the members, or the template declares none', async () => {
    const held = { ...required(), Tags: [] };
    expect((await provider.canonicalizeDriftPair(TYPE, held, live(), required())).baseline).toBe(held);
    const bare = legacy();
    expect((await provider.canonicalizeDriftPair(TYPE, bare, live(), {})).baseline).toBe(bare);
  });

  it('takes a declared member the readback lacks (a removal), and the live value for a dynamic reference', async () => {
    const declared = {
      ...required(),
      KmsKeyIdentifier: KEY,
      EnvironmentVariables: [{ Key: 'T', Value: '{{resolve:secretsmanager:s}}' }],
    };
    const aws = { ...live(), EnvironmentVariables: [{ Key: 'T', Value: 'plain' }] };
    const { baseline } = await provider.canonicalizeDriftPair(TYPE, legacy(), aws, declared);
    expect(baseline['KmsKeyIdentifier']).toBe(KEY);
    expect(baseline['EnvironmentVariables']).toEqual([{ Key: 'T', Value: 'plain' }]);
  });

  it('completes EnvironmentVariables entry by entry, so a plain variable changed is still drift', async () => {
    const declared = {
      ...required(),
      EnvironmentVariables: [
        { Key: 'A', Value: '1' },
        { Key: 'T', Value: '{{resolve:secretsmanager:s}}' },
        { Key: 'GONE', Value: '{{resolve:secretsmanager:g}}' },
      ],
    };
    const aws = {
      ...live(),
      EnvironmentVariables: [
        { Key: 'A', Value: '2' },
        { Key: 'T', Value: 'resolved' },
      ],
    };
    const { baseline } = await provider.canonicalizeDriftPair(TYPE, legacy(), aws, declared);
    expect(baseline['EnvironmentVariables']).toEqual([
      { Key: 'A', Value: '1' },
      { Key: 'T', Value: 'resolved' },
    ]);
  });

  it('compares no build member on a read that read no version (mid-build)', async () => {
    const declared = { ...required(), Description: 'd' };
    const unread = { Name: 'probe', Tags: [] };
    for (const base of [legacy(), { ...declared, Tags: [] }, { ...declared, Extra: 1, Tags: [] }]) {
      const pair = await provider.canonicalizeDriftPair(TYPE, base, unread, declared);
      for (const key of ['BaseImageArn', 'BuildRoleArn', 'CodeArtifact', 'Description']) {
        expect(pair.aws[key]).toEqual(pair.baseline[key]);
      }
      expect(pair.aws).not.toHaveProperty('Extra');
    }
  });

  it('still reports a member a read version lacks (a Description cleared out of band)', async () => {
    const declared = { ...required(), Description: 'd' };
    const { baseline, aws } = await provider.canonicalizeDriftPair(
      TYPE,
      { ...declared, Tags: [] },
      { ...required(), Tags: [] },
      declared
    );
    expect(baseline['Description']).toBe('d');
    expect(aws).not.toHaveProperty('Description');
  });

  it('resolves a declared alias ARN to the key ARN the readback spells', async () => {
    kmsSend.mockResolvedValue({ KeyMetadata: { Arn: KEY } });
    const declared = { ...required(), KmsKeyIdentifier: ALIAS };
    const aws = { ...live(), KmsKeyIdentifier: KEY };
    for (const base of [legacy(), { ...declared, Tags: [] }]) {
      expect((await provider.canonicalizeDriftPair(TYPE, base, aws, declared)).baseline).toMatchObject(
        { KmsKeyIdentifier: KEY }
      );
    }
    expect(kmsSend).toHaveBeenCalledTimes(1);
    expect(kmsSend.mock.calls[0]![0].input).toEqual({ KeyId: ALIAS });
  });

  it('keeps the alias when the lookup fails, so the difference stays visible', async () => {
    kmsSend.mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }));
    const declared = { ...required(), KmsKeyIdentifier: ALIAS };
    const aws = { ...live(), KmsKeyIdentifier: KEY };
    const { baseline } = await provider.canonicalizeDriftPair(TYPE, legacy(), aws, declared);
    expect(baseline['KmsKeyIdentifier']).toBe(ALIAS);
  });
});
