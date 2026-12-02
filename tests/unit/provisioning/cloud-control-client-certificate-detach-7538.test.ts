/**
 * go-to-k/cdkd#7538: the Cloud Control delete of an
 * `AWS::ApiGateway::ClientCertificate` refused because a stage of this stack
 * still holds it as a kept removal detaches that stage and deletes once more;
 * any other holder keeps the refusal, extended with the remedy.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockCloudControlSend = vi.fn();
const mockApiGatewaySend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
    apiGateway: {
      send: mockApiGatewaySend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
  }),
}));

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () =>
    Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));

const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({ ...log, child: () => ({ ...log, child: () => log }) }),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  deployStackRecordsView,
  withStackRecords,
} from '../../../src/deployment/stack-records-scope.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::ApiGateway::ClientCertificate';
const REFUSAL =
  "Cannot delete client certificate. Certificate ID 'cert-1', is referenced in stage live. (Service: ApiGateway, Status Code: 400, Request ID: x) (SDK Attempt Count: 1)";

/** Each `DeleteResource` takes the next outcome; the last repeats. */
function wireCc(outcomes: Array<'REFUSED' | 'SUCCESS'>): void {
  let deletes = 0;
  let current: 'REFUSED' | 'SUCCESS' = 'SUCCESS';
  mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    if (name === 'DeleteResourceCommand') {
      current = outcomes[Math.min(deletes++, outcomes.length - 1)]!;
      return Promise.resolve({ ProgressEvent: { RequestToken: `tok-${deletes}` } });
    }
    if (name === 'GetResourceRequestStatusCommand') {
      return Promise.resolve({
        ProgressEvent:
          current === 'SUCCESS'
            ? { OperationStatus: 'SUCCESS' }
            : {
                OperationStatus: 'FAILED',
                TypeName: TYPE,
                Identifier: 'cert-1',
                ErrorCode: 'InvalidRequest',
                StatusMessage: REFUSAL,
              },
      });
    }
    return Promise.resolve({});
  });
}

const deletes = () =>
  mockCloudControlSend.mock.calls.filter((c) => c[0]?.constructor?.name === 'DeleteResourceCommand')
    .length;

const viewWith = (records: Record<string, ResourceState>) =>
  deployStackRecordsView(records, { ...records }, new Set(['Cert']));

const keptStage = {
  resourceType: 'AWS::ApiGateway::Stage',
  physicalId: 'live',
  properties: { RestApiId: 'api-1', DeploymentId: 'dep-1' },
  observedProperties: { RestApiId: 'api-1', ClientCertificateId: 'cert-1' },
} as unknown as ResourceState;

describe('Cloud Control client certificate delete (go-to-k/cdkd#7538)', () => {
  let provider: CloudControlProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockApiGatewaySend.mockResolvedValue({});
    provider = new CloudControlProvider();
    (provider as unknown as { sleep: (ms: number) => Promise<void> }).sleep = () =>
      Promise.resolve();
  });

  it('detaches the stack stage holding it and deletes again', async () => {
    wireCc(['REFUSED', 'SUCCESS']);
    await withStackRecords(viewWith({ Stage: keptStage }), () =>
      provider.delete('Cert', 'cert-1', TYPE)
    );
    expect(deletes()).toBe(2);
    expect(mockApiGatewaySend).toHaveBeenCalledTimes(1);
  });

  it('keeps the refusal, with the remedy, when no stage of the stack holds it', async () => {
    wireCc(['REFUSED']);
    await expect(
      withStackRecords(viewWith({}), () => provider.delete('Cert', 'cert-1', TYPE))
    ).rejects.toThrow(/is referenced in stage live.*stage live still references it/s);
    expect(deletes()).toBe(1);
    expect(mockApiGatewaySend).not.toHaveBeenCalled();
  });

  it('retries only once', async () => {
    wireCc(['REFUSED']);
    await expect(
      withStackRecords(viewWith({ Stage: keptStage }), () =>
        provider.delete('Cert', 'cert-1', TYPE)
      )
    ).rejects.toThrow(/still references it/);
    expect(deletes()).toBe(2);
  });
});
