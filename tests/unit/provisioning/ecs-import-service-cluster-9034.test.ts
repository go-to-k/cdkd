import { describe, expect, it } from 'vite-plus/test';
import { ECSProvider } from '../../../src/provisioning/providers/ecs-provider.js';

// go-to-k/cdkd#9034: a service's update and delete address the template's cluster, so a service
// adopted from another one could be neither updated nor destroyed.
const ACCOUNT = 'arn:aws:ecs:us-east-1:123456789012';
const clusterArn = (name: string) => `${ACCOUNT}:cluster/${name}`;

const importService = (knownPhysicalId: string, cluster: unknown) =>
  new ECSProvider().import({
    logicalId: 'Svc',
    resourceType: 'AWS::ECS::Service',
    stackName: 'MyStack',
    region: 'us-east-1',
    knownPhysicalId,
    properties: cluster === undefined ? {} : { Cluster: cluster },
  });

describe('importing an ECS service against the cluster the template declares', () => {
  const idsIn = (cluster: string) => [
    `${ACCOUNT}:service/${cluster}/svc`,
    `${clusterArn(cluster)}|svc`,
  ];
  const spellings = (cluster: string): unknown[] =>
    cluster === 'default'
      ? [undefined, '', 'default', clusterArn('default')]
      : [cluster, clusterArn(cluster)];

  for (const actual of ['default', 'mine']) {
    for (const declaredCluster of ['default', 'mine', 'other']) {
      for (const declared of spellings(declaredCluster)) {
        for (const id of idsIn(actual)) {
          const same = actual === declaredCluster;
          it(`${same ? 'imports' : 'refuses'} ${id} for Cluster ${JSON.stringify(declared)}`, async () => {
            const run = importService(id, declared);
            if (same) {
              expect((await run)?.physicalId).toBe(id);
              return;
            }
            await expect(run).rejects.toThrow(
              `names a service in cluster ${actual}, but the template declares this service in cluster ${declaredCluster}`
            );
          });
        }
      }
    }
  }

  it.each([
    ['the declared cluster is an intrinsic', `${ACCOUNT}:service/mine/svc`, { Ref: 'C' }],
    ['the ARN is in the old format', `${ACCOUNT}:service/svc`, 'other'],
    ['the id is a bare name', 'svc', 'other'],
  ])('imports when %s', async (_label, id, cluster) => {
    expect((await importService(id, cluster))?.physicalId).toBe(id);
  });
});
