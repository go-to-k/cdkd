import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { EC2Client } from '@aws-sdk/client-ec2';
import { priorAttemptLookup, withPriorAttempts } from '../../../src/deployment/prior-attempt-scope.js';
import { withRetry } from '../../../src/deployment/retry.js';
import { deployStackRecordsView, withStackRecords } from '../../../src/deployment/stack-records-scope.js';
import { markReplayMayCollide } from '../../../src/deployment/retryable-errors.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';

interface Command {
  constructor: { name: string };
  input: Record<string, unknown>;
}

const TYPE = 'AWS::EC2::SubnetNetworkAclAssociation';
const PROPS = { SubnetId: 'subnet-1', NetworkAclId: 'acl-new' };
const error = (name: string, status: number): Error =>
  Object.assign(new Error(name), {
    name,
    $fault: status < 500 ? 'client' : 'server',
    $metadata: { httpStatusCode: status },
  });

/** A replace to another ACL mints an association id; one to the same ACL keeps it. */
describe('ReplaceNetworkAclAssociation whose own earlier send landed (go-to-k/cdkd#9992)', () => {
  let acl: string;
  let association: string;
  let lose: 'engine' | 'sdk' | undefined;
  let lands: boolean;
  let replaces: string[];
  const replace = ({ AssociationId, NetworkAclId }: Record<string, unknown>): void => {
    if (AssociationId !== association) throw error('InvalidAssociationID.NotFound', 400);
    if (NetworkAclId !== acl) {
      acl = NetworkAclId as string;
      association = `aclassoc-${replaces.length}`;
    }
  };

  beforeEach(() => {
    vi.stubEnv('AWS_REGION', 'us-east-1');
    acl = 'acl-default';
    association = 'aclassoc-0';
    lose = undefined;
    lands = true;
    replaces = [];
    vi.spyOn(EC2Client.prototype, 'send').mockImplementation((async ({
      constructor: { name },
      input,
    }: Command) => {
      if (name === 'DescribeNetworkAclsCommand') {
        return {
          NetworkAcls: [
            {
              NetworkAclId: acl,
              IsDefault: acl === 'acl-default',
              Associations: [{ SubnetId: 'subnet-1', NetworkAclAssociationId: association }],
            },
          ],
        };
      }
      expect(name).toBe('ReplaceNetworkAclAssociationCommand');
      replaces.push(input['AssociationId'] as string);
      const how = lose;
      lose = undefined;
      if (how && lands) replace(input);
      if (how === 'engine') throw error('InternalError', 500);
      try {
        // The SDK's own repeat reports the refusal of its second attempt.
        replace(input);
      } catch (refusal) {
        throw how === 'sdk' ? markReplayMayCollide(refusal) : refusal;
      }
      return { NewAssociationId: association };
    }) as never);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const create = (): Promise<{ physicalId: string }> => {
    return withPriorAttempts(priorAttemptLookup('Assoc', async () => []), () =>
      withRetry(() => new EC2Provider().create('Assoc', TYPE, PROPS), 'Assoc', {
        sleep: async () => undefined,
      })
    );
  };

  it.each([
    ['a 5xx, sent again by the engine', 'engine', true],
    ['a 5xx that did nothing', 'engine', false],
    ['a dropped connection, sent again by the SDK', 'sdk', true],
  ] as const)('records the association the subnet has after %s', async (_, how, landed) => {
    lose = how;
    lands = landed;

    const { physicalId } = await create();

    expect(acl).toBe('acl-new');
    expect(physicalId).toBe(association);
    expect(replaces).toHaveLength(2);
  });

  it('fails on an association that is gone for another reason', async () => {
    vi.mocked(EC2Client.prototype.send).mockImplementationOnce((async () => ({
      NetworkAcls: [
        {
          NetworkAclId: 'acl-default',
          IsDefault: true,
          Associations: [{ SubnetId: 'subnet-1', NetworkAclAssociationId: 'aclassoc-old' }],
        },
      ],
    })) as never);

    await expect(new EC2Provider().create('Assoc', TYPE, PROPS)).rejects.toThrow(
      /InvalidAssociationID/
    );
    expect(replaces).toEqual(['aclassoc-old']);
  });

  it('records the new association of a holder the subnet is moved back to', async () => {
    acl = 'acl-old';
    lose = 'sdk';
    const record = (physicalId: string, aclId: string) => ({
      resourceType: TYPE,
      physicalId,
      properties: { SubnetId: 'subnet-1', NetworkAclId: aclId },
    });
    const gone = record(association, 'acl-old');
    const records = { Holder: record('aclassoc-stale', 'acl-holder'), Assoc: gone };

    await withStackRecords(
      deployStackRecordsView(records as never, { ...records } as never, new Set(['Assoc'])),
      () => new EC2Provider().delete('Assoc', gone.physicalId, TYPE, gone.properties)
    );

    expect(acl).toBe('acl-holder');
    expect(records.Holder.physicalId).toBe(association);
  });
});
