import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.hoisted(() => vi.fn());

vi.mock('../../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ec2: {
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
  }),
}));

vi.mock('../../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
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

import { EC2Provider } from '../../../../src/provisioning/providers/ec2-provider.js';

function awsError(name: string, message: string): Error {
  return Object.assign(new Error(message), {
    name,
    $fault: 'client',
    $metadata: { httpStatusCode: 400 },
  });
}

/**
 * go-to-k/cdkd#7299: `InvalidParameterValue` is AWS refusing an argument, not
 * reporting a missing resource (measured: no EC2 delete API answers it for an
 * absent id; they answer `*.NotFound` or `*.Malformed`). Read as "not found",
 * a refused delete returned normally, printed a deleted row and dropped the
 * state record while the resource stayed.
 */
describe('EC2Provider - InvalidParameterValue is not "already deleted" (#7299)', () => {
  let provider: EC2Provider;

  beforeEach(() => {
    mockSend.mockReset();
    provider = new EC2Provider();
  });

  it('does not read InvalidParameterValue as not found', () => {
    const refused = awsError('InvalidParameterValue', 'InvalidParameterValue: the value is invalid');
    expect(provider.isNotFoundError(refused)).toBe(false);
  });

  it('does not read the SDK shape of InvalidParameterValue (code in the name only) as not found', () => {
    const refused = awsError(
      'InvalidParameterValue',
      "Invalid value 'garbage' for PublicIp. Not a valid IPv4 address."
    );
    expect(provider.isNotFoundError(refused)).toBe(false);
  });

  it('still reads a NotFound error as not found', () => {
    const gone = awsError('InvalidNetworkAclID.NotFound', "The networkAcl ID 'acl-1' does not exist");
    expect(provider.isNotFoundError(gone)).toBe(true);
  });

  it('fails a NetworkAcl delete AWS refuses with InvalidParameterValue', async () => {
    mockSend.mockRejectedValueOnce(
      awsError('InvalidParameterValue', 'InvalidParameterValue: the value is invalid')
    );

    await expect(
      provider.delete('Acl', 'acl-1', 'AWS::EC2::NetworkAcl', {})
    ).rejects.toThrow(/Failed to delete NetworkAcl Acl/);
  });
});
