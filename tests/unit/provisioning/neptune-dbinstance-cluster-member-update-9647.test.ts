import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const send = vi.fn();
vi.mock('@aws-sdk/client-neptune', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-neptune')>()),
  NeptuneClient: vi.fn(() => ({ send, config: { region: () => Promise.resolve('us-east-1') } })),
}));

import { NeptuneProvider } from '../../../src/provisioning/providers/neptune-provider.js';

type Bag = Record<string, unknown>;

describe('an update of a Neptune instance and the settings of its cluster (go-to-k/cdkd#9647)', () => {
  afterEach(() => vi.unstubAllEnvs());
  beforeEach(() => {
    vi.stubEnv('CDKD_NO_WAIT', 'true');
    send.mockReset();
    send.mockImplementation(async (command: { constructor: { name: string } }) =>
      command.constructor.name === 'DescribeDBInstancesCommand'
        ? { DBInstances: [{ DBInstanceIdentifier: 'my-db', DBInstanceStatus: 'available' }] }
        : {}
    );
  });

  it('sends the deletion protection of a member only when a deploy changes it', async () => {
    const previous = {
      DBClusterIdentifier: 'my-graph',
      DBInstanceClass: 'db.t4g.medium',
      DBParameterGroupName: 'by-hand',
      DeletionProtection: false,
    };
    const update = async (to: Bag, desiredFromAwsReadback: boolean) => {
      send.mockClear();
      const result = await new NeptuneProvider().update(
        'Db',
        'my-db',
        'AWS::Neptune::DBInstance',
        { ...previous, DBParameterGroupName: 'default.neptune1.5', ...to },
        previous,
        { desiredFromAwsReadback }
      );
      const call = send.mock.calls
        .map(([command]) => command as { constructor: { name: string }; input: Bag })
        .find((command) => command.constructor.name === 'ModifyDBInstanceCommand');
      expect(call!.input['DBParameterGroupName']).toBe('default.neptune1.5');
      return { sent: call!.input['DeletionProtection'], withheld: result.withheld?.map((w) => w.path) };
    };
    const none = { sent: undefined, withheld: undefined };
    expect(await update({}, true)).toEqual(none);
    expect(await update({}, false)).toEqual(none);
    const on = { DeletionProtection: true };
    expect(await update(on, true)).toEqual({ sent: undefined, withheld: ['DeletionProtection'] });
    expect(await update(on, false)).toEqual({ sent: true, withheld: undefined });
  });
});
