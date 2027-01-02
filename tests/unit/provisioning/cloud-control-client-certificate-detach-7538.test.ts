/**
 * go-to-k/cdkd#7538: the Cloud Control delete of an
 * `AWS::ApiGateway::ClientCertificate` refused because a stage of this stack
 * still holds it as a kept removal detaches that stage and deletes once more;
 * any other holder keeps the refusal, extended with the remedy. The same for an
 * `AWS::ApiGateway::DocumentationVersion` (#10009).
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

const CASES = [
  {
    type: 'AWS::ApiGateway::ClientCertificate',
    id: 'cert-1',
    refusal:
      "Cannot delete client certificate. Certificate ID 'cert-1', is referenced in stage live. (Service: ApiGateway, Status Code: 400, Request ID: x) (SDK Attempt Count: 1)",
    live: { clientCertificateId: 'cert-1' },
    keeps: /is referenced in stage live.*stage live still references it/s,
  },
  {
    type: 'AWS::ApiGateway::DocumentationVersion',
    id: 'v1|api-1',
    refusal:
      'Cannot delete documentation version because there are API Stages associated with it (Service: ApiGateway, Status Code: 400, Request ID: x) (SDK Attempt Count: 1)',
    live: { documentationVersion: 'v1' },
    keeps: /API Stages associated with it.*a stage still references it/s,
  },
] as const;

/** Each `DeleteResource` takes the next outcome; the last repeats. */
function wireCc({ type, id, refusal }: (typeof CASES)[number], outcomes: Array<'REFUSED' | 'SUCCESS'>): void {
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
                TypeName: type,
                Identifier: id,
                ErrorCode: 'InvalidRequest',
                StatusMessage: refusal,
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
  observedProperties: { RestApiId: 'api-1' },
} as unknown as ResourceState;

describe.each(CASES)('Cloud Control delete of a stage referent: $type (go-to-k/cdkd#7538, #10009)', (referent) => {
  let provider: CloudControlProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockApiGatewaySend.mockResolvedValue(referent.live);
    provider = new CloudControlProvider();
    (provider as unknown as { sleep: (ms: number) => Promise<void> }).sleep = () =>
      Promise.resolve();
  });

  it('detaches the stack stage holding it and deletes again', async () => {
    wireCc(referent, ['REFUSED', 'SUCCESS']);
    await withStackRecords(viewWith({ Stage: keptStage }), () =>
      provider.delete('Cert', referent.id, referent.type)
    );
    expect(deletes()).toBe(2);
    expect(mockApiGatewaySend.mock.calls.map(([c]) => c.constructor.name)).toEqual(['GetStageCommand', 'UpdateStageCommand']);
  });

  it('keeps the refusal, with the remedy, when no stage of the stack holds it', async () => {
    wireCc(referent, ['REFUSED']);
    await expect(
      withStackRecords(viewWith({}), () => provider.delete('Cert', referent.id, referent.type))
    ).rejects.toThrow(referent.keeps);
    expect(deletes()).toBe(1);
    expect(mockApiGatewaySend).not.toHaveBeenCalled();
  });

  it('retries only once', async () => {
    wireCc(referent, ['REFUSED']);
    await expect(
      withStackRecords(viewWith({ Stage: keptStage }), () =>
        provider.delete('Cert', referent.id, referent.type)
      )
    ).rejects.toThrow(/still references it/);
    expect(deletes()).toBe(2);
  });
});
