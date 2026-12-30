import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.hoisted(() => vi.fn());
const region = vi.hoisted(() => ({ value: 'us-east-1' }));

vi.mock('@aws-sdk/client-docdb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-docdb')>();
  return {
    ...actual,
    DocDBClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve(region.value) },
    })),
  };
});

vi.mock('@aws-sdk/client-neptune', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-neptune')>();
  return {
    ...actual,
    NeptuneClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve(region.value) },
    })),
  };
});

import * as docdb from '@aws-sdk/client-docdb';
import * as neptune from '@aws-sdk/client-neptune';
import { DocDBProvider } from '../../../../src/provisioning/providers/docdb-provider.js';
import { NeptuneProvider } from '../../../../src/provisioning/providers/neptune-provider.js';
import { RESOURCE_NOT_FOUND } from '../../../../src/types/resource.js';

function sentNames(): string[] {
  return mockSend.mock.calls.map(([command]) => (command as object).constructor.name);
}

const CASES = [
  {
    type: 'AWS::DocDB::DBInstance',
    engine: 'docdb',
    make: () => new DocDBProvider(),
    create: docdb.CreateDBInstanceCommand,
    describe: docdb.DescribeDBInstancesCommand,
  },
  {
    type: 'AWS::Neptune::DBInstance',
    engine: 'neptune',
    make: () => new NeptuneProvider(),
    create: neptune.CreateDBInstanceCommand,
    describe: neptune.DescribeDBInstancesCommand,
  },
] as const;

for (const c of CASES) {
  const instance = {
    DBInstanceIdentifier: 'inst-1',
    DBInstanceStatus: 'available',
    Engine: c.engine,
    DbiResourceId: 'db-ABCDEFGHIJKL',
    DBInstanceArn: 'arn:aws:rds:us-east-1:123456789012:db:inst-1',
  };

  describe(`${c.type} copy identity (#9741)`, () => {
    beforeEach(() => {
      mockSend.mockReset();
      region.value = 'us-east-1';
    });

    it('create returns the DbiResourceId CreateDBInstance answered, with no added call', async () => {
      mockSend.mockImplementation((command: unknown) =>
        Promise.resolve(
          command instanceof c.create
            ? { DBInstance: instance }
            : command instanceof c.describe
              ? { DBInstances: [instance] }
              : {}
        )
      );
      const result = await c.make().create('Inst', c.type, {
        DBInstanceIdentifier: 'inst-1',
        DBInstanceClass: 'db.r5.large',
        DBClusterIdentifier: 'cluster-1',
      });
      expect(result.copyIdentity).toBe('db-ABCDEFGHIJKL');
      expect(result.attributes).not.toHaveProperty('DbiResourceId');
      expect(sentNames()).toEqual([c.create.name, c.describe.name, c.describe.name]);
    });

    it('recreatedCopyIdentity reads the same value back', async () => {
      mockSend.mockResolvedValueOnce({ DBInstances: [instance] });
      const live = await c.make().recreatedCopyIdentity('inst-1', c.type, {
        expectedRegion: 'us-east-1',
      });
      expect(live).toBe('db-ABCDEFGHIJKL');
      expect(sentNames()).toEqual([c.describe.name]);
    });

    it('recreatedCopyIdentity answers not-found when the instance is gone', async () => {
      mockSend.mockRejectedValueOnce(
        Object.assign(new Error('gone'), { name: 'DBInstanceNotFoundFault' })
      );
      const live = await c.make().recreatedCopyIdentity('inst-1', c.type, {
        expectedRegion: 'us-east-1',
      });
      expect(live).toBe(RESOURCE_NOT_FOUND);
    });

    it('recreatedCopyIdentity cannot tell through a client in another region', async () => {
      region.value = 'eu-west-1';
      const live = await c.make().recreatedCopyIdentity('inst-1', c.type, {
        expectedRegion: 'us-east-1',
      });
      expect(live).toBeUndefined();
      expect(mockSend).not.toHaveBeenCalled();
    });
  });
}
