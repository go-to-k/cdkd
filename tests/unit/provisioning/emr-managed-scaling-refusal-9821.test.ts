import { EMRServiceException, InvalidRequestException } from '@aws-sdk/client-emr';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { send, warn } = vi.hoisted(() => ({ send: vi.fn(), warn: vi.fn() }));
vi.mock('@aws-sdk/client-emr', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-emr')>()),
  EMRClient: function EMRClient() {
    return { send, config: { region: async () => 'us-east-1' } };
  },
}));
vi.mock('../../../src/utils/logger.js', () => {
  const child: Record<string, unknown> = { debug: () => {}, info: () => {}, warn, error: () => {} };
  child['child'] = () => child;
  return { getLogger: () => child };
});

import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { EMRClusterProvider } from '../../../src/provisioning/providers/emr-cluster-provider.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::EMR::Cluster';
const ID = 'j-1A2B3C4D5E6F7';
const SENTENCE =
  'Managed scaling not available for clusters with existing auto scaling policies';
const POLICY = {
  ComputeLimits: { UnitType: 'Instances', MinimumCapacityUnits: 1, MaximumCapacityUnits: 2 },
};

const refusal = (message: string, name = 'ValidationException'): Error =>
  new EMRServiceException({ name, message, $fault: 'client', $metadata: { httpStatusCode: 400 } });

const serve = (failures: Record<string, Error>): void => {
  send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
    const failure = failures[cmd.constructor.name];
    if (failure) throw failure;
    return cmd.constructor.name === 'DescribeClusterCommand'
      ? { Cluster: { Id: ID, Name: 'c', Status: { State: 'WAITING' } } }
      : {};
  });
};

/** `declared`: in the template. `accepted`: in the baseline only. `absent`: in neither. */
const ROUTES = ['declared', 'accepted', 'absent'] as const;

async function drift(
  route: (typeof ROUTES)[number]
): Promise<{ unread: string[]; paths: string[] }> {
  const properties = {
    Name: 'c',
    ...(route === 'declared' && { ManagedScalingPolicy: POLICY }),
  };
  const observed = {
    Name: 'c',
    ...(route !== 'absent' && { ManagedScalingPolicy: POLICY }),
  };
  const unreadKeys = new Set<string>();
  const provider = new EMRClusterProvider();
  const aws = (await provider.readCurrentState(ID, 'C', TYPE, properties, {
    driftBaseline: observed,
    unreadKeys,
  })) as Record<string, unknown>;
  const changes = await computeDriftChanges({
    resource: {
      physicalId: ID,
      resourceType: TYPE,
      properties,
      observedProperties: observed,
      attributes: {},
      dependencies: [],
    } as ResourceState,
    logicalId: 'C',
    provider,
    comparisonBaseline: observed,
    aws,
    resolvePrincipalUniqueId: async () => undefined,
  });
  return {
    unread: [...unreadKeys],
    paths: changes.map((c) => c.path).filter((p) => p.startsWith('ManagedScalingPolicy')),
  };
}

beforeEach(() => serve({}));

describe('EMR refuses GetManagedScalingPolicy beside an automatic scaling policy (#9821)', () => {
  it.each(ROUTES)('%s: the refusal reads exactly as an empty answer does', async (route) => {
    const empty = await drift(route);
    expect(empty.unread).toEqual([]);
    expect(empty.paths.length > 0).toBe(route !== 'absent');

    for (const message of [SENTENCE, `${SENTENCE}.`]) {
      serve({ GetManagedScalingPolicyCommand: refusal(message) });
      expect(await drift(route)).toEqual(empty);
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['another ValidationException', refusal('Cluster id is not valid')],
    ['a longer sentence', refusal(`${SENTENCE} could not be determined`)],
    ['the sentence under another code', refusal(SENTENCE, 'ThrottlingException')],
    ['a denied call', refusal('User is not authorized to perform', 'AccessDeniedException')],
  ])('%s stays unread, on every route', async (_label, failure) => {
    serve({ GetManagedScalingPolicyCommand: failure });
    for (const route of ROUTES) {
      expect((await drift(route)).unread).toEqual(['ManagedScalingPolicy']);
    }
  });

  it('the sentence proves nothing about the auto-termination policy', async () => {
    serve({ GetAutoTerminationPolicyCommand: refusal(SENTENCE) });
    expect((await drift('absent')).unread).toEqual(['AutoTerminationPolicy']);
  });

  it('an InvalidRequestException still leaves a cluster that declares it unread as a whole', async () => {
    serve({
      GetManagedScalingPolicyCommand: new InvalidRequestException({
        message: SENTENCE,
        $metadata: {},
      }),
    });
    const provider = new EMRClusterProvider();
    expect(
      await provider.readCurrentState(ID, 'C', TYPE, { ManagedScalingPolicy: POLICY })
    ).toBeUndefined();
  });

  it('a removal left unsettled settles as removed', async () => {
    const read = (): Promise<unknown> =>
      new EMRClusterProvider().readUnsettled(ID, 'C', TYPE, new Set(['ManagedScalingPolicy']), {});
    serve({ GetManagedScalingPolicyCommand: refusal(SENTENCE) });
    expect(await read()).not.toHaveProperty('ManagedScalingPolicy');
    serve({ GetManagedScalingPolicyCommand: refusal('other') });
    await expect(read()).rejects.toThrow('could not be read');
  });
});
