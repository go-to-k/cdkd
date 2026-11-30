import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#7394: the Cloud Control delete of a subscription took Cloud
// Control holders only, although both routes record the subscription ARN.
// go-to-k/cdkd#7395: a rollback that moved the subnet of a renamed network
// ACL association left the surviving record on an id the rename retired.

const send = vi.fn();
const fakeClient = { send, config: { region: () => Promise.resolve('us-east-1') } };

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () =>
    new Proxy({}, { get: (_t, key) => (key === 'then' ? undefined : fakeClient) }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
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
  deployStackRecordsView,
  destroyStackRecordsView,
  replayStackRecordsView,
  withStackRecords,
  type StackRecordsView,
} from '../../../src/deployment/stack-records-scope.js';
import type { ResourceState } from '../../../src/types/state.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';

const TOPIC = 'arn:aws:sns:us-east-1:123456789012:my-topic';
const SUB = `${TOPIC}:4efc3a86-d9be-4898-b1b8-20825611e30b`;
function record(
  resourceType: string,
  physicalId: string,
  properties: Record<string, unknown> = {},
  provisionedBy: 'sdk' | 'cc-api' = 'sdk',
  attributes: Record<string, unknown> = {}
): ResourceState {
  return { resourceType, physicalId, properties, attributes, dependencies: [], provisionedBy } as ResourceState;
}

const sent = (name: string): Array<{ input: Record<string, unknown> }> =>
  send.mock.calls.map((c) => c[0]).filter((cmd) => cmd?.constructor?.name === name);
const sentNames = (): string[] => send.mock.calls.map((c) => c[0]?.constructor?.name as string);

/** The deploy's cleanup of `old`, the records in `fresh` written by this run. */
function cleanupView(
  records: Record<string, ResourceState>,
  old: string,
  fresh: readonly string[] = []
): StackRecordsView {
  return deployStackRecordsView(records, records, new Set([old]), () => false, undefined, (lid) =>
    fresh.includes(lid)
  );
}

beforeEach(() => {
  send.mockReset();
  send.mockImplementation(async () => ({}));
});

/** A delete that proceeds to AWS: the first call is recorded, then refused so no wait runs. */
function stopAtFirstCall(): void {
  send.mockImplementation(async () => {
    throw Object.assign(new Error('stop'), { name: 'StopForTest' });
  });
}

describe('#7394: a Cloud Control-routed AWS::SNS::Subscription beside an SDK record of the same ARN', () => {
  const type = 'AWS::SNS::Subscription';

  it('leaves the subscription', async () => {
    const records = { SubA: record(type, SUB, {}, 'cc-api'), SubB: record(type, SUB) };
    await withStackRecords(cleanupView(records, 'SubA', ['SubB']), () =>
      new CloudControlProvider().delete('SubA', SUB, type, {})
    );
    expect(sentNames()).toEqual([]);
  });

  it('deletes through Cloud Control while the SDK record carries another ARN', async () => {
    stopAtFirstCall();
    const records = { SubA: record(type, SUB, {}, 'cc-api'), SubB: record(type, `${TOPIC}:other`) };
    await withStackRecords(cleanupView(records, 'SubA'), () =>
      new CloudControlProvider().delete('SubA', SUB, type, {}).catch(() => undefined)
    );
    expect(sentNames()).toEqual(['DeleteResourceCommand']);
  });
});

describe('#7395: AWS::EC2::SubnetNetworkAclAssociation records the association id a rollback mints', () => {
  const type = 'AWS::EC2::SubnetNetworkAclAssociation';
  const props = (acl: string) => ({ SubnetId: 'subnet-1', NetworkAclId: acl });
  const replaces = () => sent('ReplaceNetworkAclAssociationCommand').map((c) => c.input);
  const answering = (id: string) =>
    send.mockImplementation(async (cmd: { constructor: { name: string } }) =>
      cmd.constructor.name === 'ReplaceNetworkAclAssociationCommand' ? { NewAssociationId: id } : {}
    );

  it("points the surviving record at the id the rollback's replace minted", async () => {
    answering('aclassoc-c');
    const records = {
      A: record(type, 'aclassoc-a', props('acl-x'), 'sdk', { AssociationId: 'aclassoc-a' }),
      B: record(type, 'aclassoc-b', props('acl-y'), 'sdk', { AssociationId: 'aclassoc-b' }),
    };
    await withStackRecords(replayStackRecordsView(records), () =>
      new EC2Provider().delete('B', 'aclassoc-b', type, props('acl-y'))
    );
    expect(replaces()).toEqual([{ AssociationId: 'aclassoc-b', NetworkAclId: 'acl-x' }]);
    expect(records.A.physicalId).toBe('aclassoc-c');
    expect(records.A.attributes).toEqual({ AssociationId: 'aclassoc-c' });
    expect(records.A.properties).toEqual(props('acl-x'));
  });

  it("records the deleted record's live id when the survivor declares the same ACL under another id", async () => {
    // A replace onto the ACL the subnet is already on answers the same id (measured).
    answering('aclassoc-b');
    const records = { A: record(type, 'aclassoc-a', props('acl-x')), B: record(type, 'aclassoc-b', props('acl-x')) };
    await withStackRecords(replayStackRecordsView(records), () =>
      new EC2Provider().delete('B', 'aclassoc-b', type, props('acl-x'))
    );
    expect(replaces()).toEqual([{ AssociationId: 'aclassoc-b', NetworkAclId: 'acl-x' }]);
    expect(records.A.physicalId).toBe('aclassoc-b');
  });

  it('sends nothing when the survivor records the same association', async () => {
    const records = { A: record(type, 'aclassoc-a', props('acl-x')), B: record(type, 'aclassoc-a', props('acl-y')) };
    await withStackRecords(replayStackRecordsView(records), () =>
      new EC2Provider().delete('B', 'aclassoc-a', type, props('acl-y'))
    );
    expect(sentNames()).toEqual([]);
    expect(records.A.physicalId).toBe('aclassoc-a');
  });

  it('keeps the survivor when the replace finds this association retired', async () => {
    send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'ReplaceNetworkAclAssociationCommand') {
        throw Object.assign(new Error('The association ID is not valid'), {
          name: 'InvalidAssociationID.NotFound',
          Code: 'InvalidAssociationID.NotFound',
        });
      }
      return {};
    });
    const records = { A: record(type, 'aclassoc-a', props('acl-x')), B: record(type, 'aclassoc-b', props('acl-y')) };
    await withStackRecords(replayStackRecordsView(records), () =>
      new EC2Provider().delete('B', 'aclassoc-b', type, props('acl-y'))
    );
    expect(records.A.physicalId).toBe('aclassoc-a');
  });

  it("writes into the deploy's bag, and moves the subnet without a writer on a destroy", async () => {
    answering('aclassoc-c');
    const deploy = { A: record(type, 'aclassoc-a', props('acl-x')), B: record(type, 'aclassoc-b', props('acl-y')) };
    await withStackRecords(cleanupView(deploy, 'B'), () =>
      new EC2Provider().delete('B', 'aclassoc-b', type, props('acl-y'))
    );
    expect(deploy.A.physicalId).toBe('aclassoc-c');

    // A retained holder leaving the template is dropped from state: not rewritten.
    const leaving = {
      A: { ...record(type, 'aclassoc-a', props('acl-x')), deletionPolicy: 'Retain' } as ResourceState,
      B: record(type, 'aclassoc-b', props('acl-y')),
    };
    await withStackRecords(
      deployStackRecordsView(leaving, { ...leaving }, new Set(['A', 'B'])),
      () => new EC2Provider().delete('B', 'aclassoc-b', type, props('acl-y'))
    );
    expect(leaving.A.physicalId).toBe('aclassoc-a');

    send.mockClear();
    const kept = { ...record(type, 'aclassoc-a', props('acl-x')), deletionPolicy: 'Retain' } as ResourceState;
    const destroy = { A: kept, B: record(type, 'aclassoc-b', props('acl-y')) };
    await withStackRecords(destroyStackRecordsView(destroy), () =>
      new EC2Provider().delete('B', 'aclassoc-b', type, props('acl-y'))
    );
    expect(replaces()).toEqual([{ AssociationId: 'aclassoc-b', NetworkAclId: 'acl-x' }]);
    expect(destroy.A.physicalId).toBe('aclassoc-a');
  });
});
