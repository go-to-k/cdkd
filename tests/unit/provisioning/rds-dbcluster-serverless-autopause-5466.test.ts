// issue #5466: AWS::RDS::DBCluster ServerlessV2ScalingConfiguration
// .SecondsUntilAutoPause reaches CreateDBCluster and ModifyDBCluster, as
// CloudFormation's handler sends it, is read back for drift, and is scoped out
// of drift where the template declares none.
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-rds', async () => {
  const actual = await vi.importActual('@aws-sdk/client-rds');
  return {
    ...actual,
    RDSClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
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

import { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';
import type { UpdateContext } from '../../../src/types/resource.js';

const TYPE = 'AWS::RDS::DBCluster';
const LIVE_CLUSTER = {
  DBClusterIdentifier: 'my-cluster',
  DBClusterArn: 'arn:aws:rds:us-east-1:123456789012:cluster:my-cluster',
  Status: 'available',
  Engine: 'aurora-postgresql',
  ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 1, SecondsUntilAutoPause: 1800 },
};

function answerByCommand(): void {
  mockSend.mockImplementation(async (command: object) => {
    switch (command.constructor.name) {
      case 'CreateDBClusterCommand':
        return { DBCluster: LIVE_CLUSTER };
      case 'DescribeDBClustersCommand':
        return { DBClusters: [LIVE_CLUSTER] };
      case 'ListTagsForResourceCommand':
        return { TagList: [] };
      default:
        return {};
    }
  });
}

function sentInput(commandName: string): Record<string, unknown> {
  const call = mockSend.mock.calls.find(
    ([command]) => (command as object).constructor.name === commandName
  );
  if (!call) throw new Error(`${commandName} was not sent`);
  return (call[0] as { input: Record<string, unknown> }).input;
}

const base = { Engine: 'aurora-postgresql', MasterUsername: 'postgres' };

describe('RDSProvider DBCluster SecondsUntilAutoPause (issue #5466)', () => {
  let provider: RDSProvider;

  beforeEach(() => {
    mockSend.mockReset();
    answerByCommand();
    provider = new RDSProvider();
    (provider as unknown as { sleep: (ms: number) => Promise<void> }).sleep = async () => {};
  });

  it('sends a declared SecondsUntilAutoPause on CreateDBCluster', async () => {
    await provider.create('MyCluster', TYPE, {
      ...base,
      DBClusterIdentifier: 'my-cluster',
      ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 1, SecondsUntilAutoPause: 1800 },
    });

    expect(sentInput('CreateDBClusterCommand')['ServerlessV2ScalingConfiguration']).toEqual({
      MinCapacity: 0,
      MaxCapacity: 1,
      SecondsUntilAutoPause: 1800,
    });
  });

  it('coerces a string SecondsUntilAutoPause and sends no key when none is declared', async () => {
    await provider.create('MyCluster', TYPE, {
      ...base,
      DBClusterIdentifier: 'my-cluster',
      ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 1, SecondsUntilAutoPause: '600' },
    });
    expect(sentInput('CreateDBClusterCommand')['ServerlessV2ScalingConfiguration']).toEqual({
      MinCapacity: 0,
      MaxCapacity: 1,
      SecondsUntilAutoPause: 600,
    });

    mockSend.mockClear();
    await provider.create('MyCluster', TYPE, {
      ...base,
      DBClusterIdentifier: 'my-cluster',
      ServerlessV2ScalingConfiguration: { MinCapacity: 0.5, MaxCapacity: 1 },
    });
    expect(sentInput('CreateDBClusterCommand')['ServerlessV2ScalingConfiguration']).toEqual({
      MinCapacity: 0.5,
      MaxCapacity: 1,
    });
  });

  it('sends a changed SecondsUntilAutoPause on ModifyDBCluster', async () => {
    await provider.update(
      'MyCluster',
      'my-cluster',
      TYPE,
      { ...base, ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 1, SecondsUntilAutoPause: 1800 } },
      { ...base, ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 1, SecondsUntilAutoPause: 600 } }
    );

    expect(sentInput('ModifyDBClusterCommand')['ServerlessV2ScalingConfiguration']).toEqual({
      MinCapacity: 0,
      MaxCapacity: 1,
      SecondsUntilAutoPause: 1800,
    });
  });

  it('sends a newly added SecondsUntilAutoPause on ModifyDBCluster', async () => {
    await provider.update(
      'MyCluster',
      'my-cluster',
      TYPE,
      { ...base, ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 1, SecondsUntilAutoPause: 900 } },
      { ...base, ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 1 } }
    );

    expect(sentInput('ModifyDBClusterCommand')['ServerlessV2ScalingConfiguration']).toEqual({
      MinCapacity: 0,
      MaxCapacity: 1,
      SecondsUntilAutoPause: 900,
    });
  });

  it('sends the 300-second default when the template drops SecondsUntilAutoPause (go-to-k/cdkd#7697)', async () => {
    // Measured (us-east-1): RDS keeps an omitted delay on ModifyDBCluster,
    // while CloudFormation's removal leaves the 300-second default.
    await provider.update(
      'MyCluster',
      'my-cluster',
      TYPE,
      { ...base, ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 1 } },
      { ...base, ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 1, SecondsUntilAutoPause: 1800 } }
    );

    const sent = sentInput('ModifyDBClusterCommand')['ServerlessV2ScalingConfiguration'];
    expect(sent).toEqual({ MinCapacity: 0, MaxCapacity: 1, SecondsUntilAutoPause: 300 });
  });

  it('sends no SecondsUntilAutoPause for a dropped delay once MinCapacity leaves 0 (go-to-k/cdkd#7697)', async () => {
    // RDS refuses the member above MinCapacity 0 and drops the delay itself.
    await provider.update(
      'MyCluster',
      'my-cluster',
      TYPE,
      { ...base, ServerlessV2ScalingConfiguration: { MinCapacity: 0.5, MaxCapacity: 1 } },
      { ...base, ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 1, SecondsUntilAutoPause: 1800 } }
    );

    const sent = sentInput('ModifyDBClusterCommand')['ServerlessV2ScalingConfiguration'];
    expect(sent).toEqual({ MinCapacity: 0.5, MaxCapacity: 1 });
  });

  it('a rollback replay back to a record without the delay restores the default (go-to-k/cdkd#7697)', async () => {
    // The revert arm hands the pre-deploy RECORD as the desired bag and the
    // failed deploy's template as the previous one.
    await provider.update(
      'MyCluster',
      'my-cluster',
      TYPE,
      { ...base, ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 1 } },
      { ...base, ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 1, SecondsUntilAutoPause: 1800 } },
      { replayingState: true } satisfies UpdateContext
    );

    const sent = sentInput('ModifyDBClusterCommand')['ServerlessV2ScalingConfiguration'];
    expect(sent).toEqual({ MinCapacity: 0, MaxCapacity: 1, SecondsUntilAutoPause: 300 });
  });

  it('drift --revert sends the delay its readback-borne desired bag names (go-to-k/cdkd#7697)', async () => {
    await provider.update(
      'MyCluster',
      'my-cluster',
      TYPE,
      { ...base, ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 1, SecondsUntilAutoPause: 600 } },
      { ...base, ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 1, SecondsUntilAutoPause: 900 } },
      { desiredFromAwsReadback: true } satisfies UpdateContext
    );

    const sent = sentInput('ModifyDBClusterCommand')['ServerlessV2ScalingConfiguration'];
    expect(sent).toEqual({ MinCapacity: 0, MaxCapacity: 1, SecondsUntilAutoPause: 600 });
  });

  it('drift --revert of an undeclared delay sends the default against a readback previous (go-to-k/cdkd#7697)', async () => {
    // The template never declared the delay (the readback-borne desired bag
    // lacks it), while the previous bag is the readback, which names it at
    // MinCapacity 0: the revert puts back the default the template means.
    await provider.update(
      'MyCluster',
      'my-cluster',
      TYPE,
      { ...base, ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 1 } },
      { ...base, ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 1, SecondsUntilAutoPause: 900 } },
      { desiredFromAwsReadback: true } satisfies UpdateContext
    );

    const sent = sentInput('ModifyDBClusterCommand')['ServerlessV2ScalingConfiguration'];
    expect(sent).toEqual({ MinCapacity: 0, MaxCapacity: 1, SecondsUntilAutoPause: 300 });
  });

  it('sends no SecondsUntilAutoPause when neither template declared it (go-to-k/cdkd#7697)', async () => {
    await provider.update(
      'MyCluster',
      'my-cluster',
      TYPE,
      { ...base, ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 2 } },
      { ...base, ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 1 } }
    );

    const sent = sentInput('ModifyDBClusterCommand')['ServerlessV2ScalingConfiguration'];
    expect(sent).toEqual({ MinCapacity: 0, MaxCapacity: 2 });
  });

  it('reads SecondsUntilAutoPause back for drift', async () => {
    const state = await provider.readCurrentState('my-cluster', 'MyCluster', TYPE);

    expect((state as Record<string, unknown>)['ServerlessV2ScalingConfiguration']).toEqual({
      MinCapacity: 0,
      MaxCapacity: 1,
      SecondsUntilAutoPause: 1800,
    });
  });

  it('compares SecondsUntilAutoPause only where the template declares it', () => {
    const path = 'ServerlessV2ScalingConfiguration.SecondsUntilAutoPause';
    expect(
      provider.getDriftUnknownPaths(TYPE, {
        ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 1, SecondsUntilAutoPause: 600 },
      })
    ).not.toContain(path);
    expect(
      provider.getDriftUnknownPaths(TYPE, {
        ServerlessV2ScalingConfiguration: { MinCapacity: 0.5, MaxCapacity: 1 },
      })
    ).toContain(path);
    expect(provider.getDriftUnknownPaths(TYPE, { Engine: 'aurora-postgresql' })).toContain(path);
    // An absent or empty bag records nothing to scope by: the path is compared.
    // (go-to-k/cdkd#5639's never-read keys are listed on every bag.)
    expect(provider.getDriftUnknownPaths(TYPE, {})).not.toContain(path);
    expect(provider.getDriftUnknownPaths(TYPE)).not.toContain(path);
    // The cluster path never reaches a DB instance (whose own unreadable flags
    // are go-to-k/cdkd#2762's).
    expect(provider.getDriftUnknownPaths('AWS::RDS::DBInstance', {})).not.toContain(path);
    expect(
      provider.getDriftUnknownPaths('AWS::RDS::DBInstance', {
        ServerlessV2ScalingConfiguration: { MinCapacity: 0.5, MaxCapacity: 1 },
      })
    ).not.toContain(path);
  });
});
