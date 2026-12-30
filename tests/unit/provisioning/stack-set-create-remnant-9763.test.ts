import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const send = vi.fn();
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ cloudControl: { send } }),
}));
vi.mock('../../../src/provisioning/read-only-properties.js', async (original) => ({
  ...(await original<typeof import('../../../src/provisioning/read-only-properties.js')>()),
  getTopLevelDeployAttributeNames: async () => new Set<string>(),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';

const SET = 'AWS::CloudFormation::StackSet';
const properties = {
  StackSetName: 'set',
  StackInstancesGroup: [{ DeploymentTargets: { Accounts: ['1'] }, Regions: ['us-east-1'] }],
};

describe('the remnant of a failed stack set create (#9763)', () => {
  let provider: CloudControlProvider;
  beforeEach(() => {
    send.mockReset();
    provider = new CloudControlProvider();
    send.mockResolvedValueOnce({ ProgressEvent: { RequestToken: 't' } });
    send.mockResolvedValueOnce({
      ProgressEvent: {
        Operation: 'CREATE',
        OperationStatus: 'FAILED',
        Identifier: 'id:1',
        ErrorCode: 'InternalFailure',
        StatusMessage: "Account 1 should have 'exec' role with trust relationship to Role 'admin'.",
      },
    });
  });

  it.each([
    [SET, properties],
    ['AWS::Logs::LogGroup', undefined],
  ])('%s: the delete learns of the declared instances only where it needs them', async (type, seen) => {
    const remove = vi.spyOn(provider, 'delete').mockResolvedValue(undefined);
    const error = await provider.create('R', type, properties).catch((e: unknown) => e);
    expect(remove).toHaveBeenCalledWith(
      'R',
      'id:1',
      type,
      seen,
      expect.objectContaining({ remnantOfFailedCreate: true })
    );
    expect(isMarkedNonRetryable(error)).toBe(false);
  });

  it('is not created again while the first one may remain', async () => {
    vi.spyOn(provider, 'delete').mockRejectedValue(new Error('StackSet is not empty'));
    const error = await provider.create('R', SET, properties).catch((e: unknown) => e);
    expect(isMarkedNonRetryable(error)).toBe(true);
  });
});
