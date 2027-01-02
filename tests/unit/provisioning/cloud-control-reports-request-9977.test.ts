/**
 * go-to-k/cdkd#9977: a Cloud Control create tells the deploy its request as soon as AWS accepts it,
 * so the journal written before the credentials expire can name it.
 */
import { expect, it, vi } from 'vite-plus/test';

const send = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: () => Promise.resolve({ Schema: '{}' }) },
  }),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  CreatedResourceSink,
  collectCreatedResources,
} from '../../../src/provisioning/created-resource-sink.js';

const TYPE = 'AWS::ElastiCache::ServerlessCache';

it('reports the request token and the time AWS accepted it, before the wait ends', async () => {
  const acceptedAt = new Date('2027-01-02T00:36:47Z');
  const sink = new CreatedResourceSink('Cache', TYPE);
  let atFirstPoll: unknown;
  send.mockImplementation(async (command: { constructor: { name: string } }) => {
    const ProgressEvent = { RequestToken: 'token-1', Operation: 'CREATE', TypeName: TYPE };
    if (command.constructor.name === 'CreateResourceCommand')
      return {
        ProgressEvent: { ...ProgressEvent, OperationStatus: 'IN_PROGRESS', EventTime: acceptedAt },
      };
    if (command.constructor.name !== 'GetResourceRequestStatusCommand') return {};
    atFirstPoll ??= sink.request;
    return { ProgressEvent: { ...ProgressEvent, OperationStatus: 'SUCCESS', Identifier: 'c' } };
  });
  const provider = new CloudControlProvider();
  vi.spyOn(provider as unknown as { sleep: () => Promise<void> }, 'sleep').mockResolvedValue();
  await collectCreatedResources(sink, () =>
    provider.create('Cache', TYPE, { ServerlessCacheName: 'c' })
  );
  expect(atFirstPoll).toEqual({ requestToken: 'token-1', acceptedAt: acceptedAt.getTime() });
});
