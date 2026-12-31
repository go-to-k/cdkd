// go-to-k/cdkd#2762: the AWS::RDS::DBInstance DBParameterGroupName. It rides
// CreateDBInstance and, when changed, ModifyDBInstance, as CloudFormation's
// handler sends it (`Translator.modifyDbInstanceRequest`: `diff(previous,
// desired)`), and an update that leaves the group `pending-reboot` reboots the
// instance and waits for it to come back `in-sync`, as the handler's
// `UpdateHandler.shouldReboot` / `rebootAwait` do.
import fc from 'fast-check';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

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

// The resource deadline the waits are bounded by; unbounded unless a case sets it.
let deadlineMs = Number.POSITIVE_INFINITY;
vi.mock('../../../src/deployment/resource-deadline.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/resource-deadline.js')>()),
  enclosingDeadlineRemainingMs: () => deadlineMs,
}));

import { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';

type Input = Record<string, unknown>;

const TYPE = 'AWS::RDS::DBInstance';

/** A DBInstance read listing one parameter group in `status`. */
function read(group: string, status: string, instanceStatus = 'available'): Input {
  return {
    DBInstanceStatus: instanceStatus,
    DBParameterGroups: [{ DBParameterGroupName: group, ParameterApplyStatus: status }],
  };
}

/**
 * Each DescribeDBInstances answers the next of `reads` (the last one repeats),
 * CreateDBInstance the instance, every other call `{}`.
 */
function arm(reads: Input[]): void {
  let next = 0;
  mockSend.mockImplementation((command: { constructor: { name: string } }) => {
    if (command.constructor.name === 'DescribeDBInstancesCommand') {
      const live = reads[Math.min(next, reads.length - 1)]!;
      next += 1;
      return Promise.resolve({
        DBInstances: [
          {
            DBInstanceIdentifier: 'db-1',
            DBInstanceArn: 'arn:aws:rds:us-east-1:123456789012:db:db-1',
            DBInstanceStatus: 'available',
            ...live,
          },
        ],
      });
    }
    if (command.constructor.name === 'CreateDBInstanceCommand') {
      return Promise.resolve({ DBInstance: { DBInstanceIdentifier: 'db-1' } });
    }
    return Promise.resolve({});
  });
}

function sent(name: string): Input[] {
  return mockSend.mock.calls
    .map(([command]) => command as { constructor: { name: string }; input: Input })
    .filter((command) => command.constructor.name === name)
    .map((command) => command.input);
}

/** The command names sent, in order. */
function order(): string[] {
  return mockSend.mock.calls.map(
    ([command]) => (command as { constructor: { name: string } }).constructor.name
  );
}

const BASE: Input = {
  DBInstanceIdentifier: 'db-1',
  DBInstanceClass: 'db.t4g.micro',
  Engine: 'postgres',
  EngineVersion: '17.6',
  MasterUsername: 'admin',
  AllocatedStorage: '20',
};

describe('RDSProvider DBInstance DBParameterGroupName (go-to-k/cdkd#2762)', () => {
  let provider: RDSProvider;
  let sleeps: number;

  beforeEach(() => {
    mockSend.mockReset();
    delete process.env['CDKD_NO_WAIT'];
    deadlineMs = Number.POSITIVE_INFINITY;
    provider = new RDSProvider();
    sleeps = 0;
    // A wait that never settles fails the case instead of spinning for the
    // real 30-minute budget.
    (provider as unknown as { sleep: (ms: number) => Promise<void> }).sleep = async () => {
      sleeps += 1;
      if (sleeps > 50) throw new Error('test sleep budget exceeded: a wait never settled');
    };
  });

  afterEach(() => {
    delete process.env['CDKD_NO_WAIT'];
  });

  const update = (next: Input, prev: Input, context?: Record<string, unknown>) =>
    provider.update('Db', 'db-1', TYPE, next, prev, context);
  const modify = (): Input => {
    const calls = sent('ModifyDBInstanceCommand');
    expect(calls).toHaveLength(1);
    return calls[0]!;
  };

  it('is a handled property, so a template declaring it keeps the SDK route', () => {
    expect(provider.handledProperties.get(TYPE)?.has('DBParameterGroupName')).toBe(true);
  });

  describe('create', () => {
    it('sends the declared group and reboots nothing', async () => {
      arm([read('pg-a', 'in-sync')]);
      await provider.create('Db', TYPE, { ...BASE, DBParameterGroupName: 'pg-a' });
      expect(sent('CreateDBInstanceCommand')[0]!['DBParameterGroupName']).toBe('pg-a');
      expect(sent('RebootDBInstanceCommand')).toHaveLength(0);
    });

    it('an undeclared group is not sent', async () => {
      arm([read('default.postgres17', 'in-sync')]);
      await provider.create('Db', TYPE, { ...BASE });
      expect(sent('CreateDBInstanceCommand')[0]).not.toHaveProperty('DBParameterGroupName');
    });
  });

  describe('update', () => {
    it('a changed group is sent, waited out of `applying`, rebooted, and waited back to `in-sync`', async () => {
      arm([
        read('pg-a', 'in-sync'), // the post-modify read: RDS has not started yet
        read('pg-a', 'in-sync'), // settle: still the old group listed
        read('pg-b', 'applying', 'modifying'),
        read('pg-b', 'pending-reboot'), // settled: reboot
        read('pg-b', 'pending-reboot', 'rebooting'),
        read('pg-b', 'in-sync'),
      ]);
      await update(
        { ...BASE, DBParameterGroupName: 'pg-b' },
        { ...BASE, DBParameterGroupName: 'pg-a' }
      );
      expect(modify()['DBParameterGroupName']).toBe('pg-b');
      expect(sent('RebootDBInstanceCommand')).toEqual([{ DBInstanceIdentifier: 'db-1' }]);
      const names = order();
      expect(names.indexOf('ModifyDBInstanceCommand')).toBeLessThan(
        names.indexOf('RebootDBInstanceCommand')
      );
      // Every scripted read was taken: the reboot waited for `in-sync`.
      expect(sent('DescribeDBInstancesCommand').length).toBeGreaterThanOrEqual(6);
      expect(sleeps).toBe(3);
    });

    it('the settle wait matches the sent group case-insensitively (RDS lower-cases it)', async () => {
      arm([
        read('pg-mixed', 'pending-reboot'),
        read('pg-mixed', 'pending-reboot'),
        read('pg-mixed', 'in-sync'),
      ]);
      await update(
        { ...BASE, DBParameterGroupName: 'PG-Mixed' },
        { ...BASE, DBParameterGroupName: 'pg-a' }
      );
      expect(modify()['DBParameterGroupName']).toBe('PG-Mixed');
      expect(sent('RebootDBInstanceCommand')).toHaveLength(1);
    });

    it('a changed group that applies without a reboot is not rebooted', async () => {
      arm([read('pg-b', 'in-sync')]);
      await update(
        { ...BASE, DBParameterGroupName: 'pg-b' },
        { ...BASE, DBParameterGroupName: 'pg-a' }
      );
      expect(modify()['DBParameterGroupName']).toBe('pg-b');
      expect(sent('RebootDBInstanceCommand')).toHaveLength(0);
    });

    it('an unchanged group is not re-sent, and an in-sync instance is neither waited on nor rebooted', async () => {
      arm([read('pg-a', 'in-sync')]);
      await update(
        { ...BASE, DBParameterGroupName: 'pg-a', BackupRetentionPeriod: 7 },
        { ...BASE, DBParameterGroupName: 'pg-a', BackupRetentionPeriod: 3 }
      );
      expect(modify()).not.toHaveProperty('DBParameterGroupName');
      expect(sent('RebootDBInstanceCommand')).toHaveLength(0);
      expect(sent('DescribeDBInstancesCommand')).toHaveLength(1);
      expect(sleeps).toBe(0);
    });

    it('an unchanged group already `pending-reboot` (a static parameter edited in it) is rebooted on any update, as the handler checks every update', async () => {
      arm([read('pg-a', 'pending-reboot'), read('pg-a', 'pending-reboot'), read('pg-a', 'in-sync')]);
      await update(
        { ...BASE, DBParameterGroupName: 'pg-a', BackupRetentionPeriod: 7 },
        { ...BASE, DBParameterGroupName: 'pg-a', BackupRetentionPeriod: 3 }
      );
      expect(modify()).not.toHaveProperty('DBParameterGroupName');
      expect(sent('RebootDBInstanceCommand')).toHaveLength(1);
    });

    it('a removed group sends nothing, so RDS keeps the live one, as CloudFormation does', async () => {
      arm([read('pg-a', 'in-sync')]);
      await update({ ...BASE }, { ...BASE, DBParameterGroupName: 'pg-a' });
      expect(modify()).not.toHaveProperty('DBParameterGroupName');
      expect(sent('RebootDBInstanceCommand')).toHaveLength(0);
    });

    it('an added group is sent', async () => {
      arm([read('pg-b', 'pending-reboot'), read('pg-b', 'pending-reboot'), read('pg-b', 'in-sync')]);
      await update({ ...BASE, DBParameterGroupName: 'pg-b' }, { ...BASE });
      expect(modify()['DBParameterGroupName']).toBe('pg-b');
      expect(sent('RebootDBInstanceCommand')).toHaveLength(1);
    });

    it('changedProperties decides for a recorded stand-in', async () => {
      arm([read('pg-a', 'in-sync')]);
      await update(
        { ...BASE, DBParameterGroupName: 'pg-a', BackupRetentionPeriod: 7 },
        {
          ...BASE,
          DBParameterGroupName: '{{resolve:ssm:/db/pg}}',
          BackupRetentionPeriod: 3,
        },
        { changedProperties: new Set(['BackupRetentionPeriod']) }
      );
      expect(modify()).not.toHaveProperty('DBParameterGroupName');
    });

    it('a rollback replay reverting the group alone sends it and reboots', async () => {
      arm([read('pg-a', 'pending-reboot'), read('pg-a', 'pending-reboot'), read('pg-a', 'in-sync')]);
      await update(
        { ...BASE, DBParameterGroupName: 'pg-a' },
        { ...BASE, DBParameterGroupName: 'pg-b' },
        { replayingState: true }
      );
      expect(modify()['DBParameterGroupName']).toBe('pg-a');
      expect(sent('RebootDBInstanceCommand')).toHaveLength(1);
    });

    it('a rollback replay reverting the group beside EngineVersion sends neither: the old family does not fit the version still running', async () => {
      arm([read('pg-18', 'in-sync')]);
      await update(
        { ...BASE, EngineVersion: '17.6', DBParameterGroupName: 'pg-17' },
        { ...BASE, EngineVersion: '18.1', DBParameterGroupName: 'pg-18' },
        { replayingState: true }
      );
      expect(modify()).not.toHaveProperty('DBParameterGroupName');
      expect(modify()).not.toHaveProperty('EngineVersion');
      expect(sent('RebootDBInstanceCommand')).toHaveLength(0);
    });

    it('a template-path update changing both sends both', async () => {
      arm([read('pg-18', 'pending-reboot'), read('pg-18', 'in-sync')]);
      await update(
        { ...BASE, EngineVersion: '18.1', DBParameterGroupName: 'pg-18' },
        { ...BASE, EngineVersion: '17.6', DBParameterGroupName: 'pg-17' }
      );
      expect(modify()).toMatchObject({ EngineVersion: '18.1', DBParameterGroupName: 'pg-18' });
    });

    // RDS reads `available` with nothing pending while it switches monitoring or Performance Insights
    // (measured, #9866).
    describe('a reboot RDS refuses while it still works on the update', () => {
      const BUSY = 'Instance cannot currently reboot due to an in-progress management operation.';
      const STATE =
        'Can only reboot db instances with state in: available, storage-optimization, storage-initialization, incompatible-credentials, incompatible-parameters.  Instance db-1 has state: configuring-enhanced-monitoring.';
      const PENDING = read('pg-a', 'pending-reboot');

      /** Refuse the reboot with each of `refusals` in turn, then accept it. */
      const armRefusals = (reads: Input[], refusals: string[], name = 'InvalidDBInstanceStateFault') => {
        arm(reads);
        const base = mockSend.getMockImplementation()!;
        const left = [...refusals];
        mockSend.mockImplementation((command: { constructor: { name: string } }) => {
          if (command.constructor.name === 'RebootDBInstanceCommand' && left.length > 0) {
            return Promise.reject(Object.assign(new Error(left.shift()), { name }));
          }
          return base(command);
        });
      };
      const switchInsights = () =>
        update(
          { ...BASE, DBParameterGroupName: 'pg-a', EnablePerformanceInsights: true },
          { ...BASE, DBParameterGroupName: 'pg-a', EnablePerformanceInsights: false }
        );

      it.each([
        ['still `available`', [PENDING, PENDING, PENDING, PENDING, read('pg-a', 'in-sync')], [BUSY, BUSY]],
        [
          'in the state it names',
          [PENDING, PENDING, read('pg-a', 'pending-reboot', 'configuring-enhanced-monitoring'), PENDING, read('pg-a', 'in-sync')],
          [STATE],
        ],
      ])('is sent again once the instance allows it: %s', async (_name, reads, refusals) => {
        armRefusals(reads, refusals);
        await switchInsights();
        expect(sent('RebootDBInstanceCommand')).toHaveLength(refusals.length + 1);
        expect(modify()['EnablePerformanceInsights']).toBe(true);
        expect(sleeps).toBeGreaterThanOrEqual(refusals.length);
      });

      it('is not repeated when RDS had taken it and only the answer was lost', async () => {
        armRefusals(
          [PENDING, PENDING, read('pg-a', 'pending-reboot', 'rebooting'), read('pg-a', 'in-sync')],
          [STATE.replace('configuring-enhanced-monitoring', 'rebooting')]
        );
        await switchInsights();
        expect(sent('RebootDBInstanceCommand')).toHaveLength(1);
      });

      it.each([
        ['the group reads `applying`', read('pg-a', 'applying')],
        [
          'the group reads `applying` during storage-optimization',
          read('pg-a', 'applying', 'storage-optimization'),
        ],
        [
          'the storage is initializing',
          read('pg-a', 'pending-reboot', 'storage-initialization'),
        ],
        [
          'a change is still pending',
          { ...PENDING, PendingModifiedValues: { DBInstanceClass: 'db.t4g.small' } },
        ],
      ])('is held while %s, then sent', async (_name, unsettled) => {
        armRefusals([PENDING, PENDING, unsettled, PENDING, read('pg-a', 'in-sync')], [BUSY]);
        await switchInsights();
        expect(sent('RebootDBInstanceCommand')).toHaveLength(2);
        const names = order();
        // The post-modify read, the settle read, the unsettled one and the settled one.
        expect(
          names
            .slice(0, names.lastIndexOf('RebootDBInstanceCommand'))
            .filter((name) => name === 'DescribeDBInstancesCommand')
        ).toHaveLength(4);
      });

      it('is sent again under --no-wait too, or the group would never apply', async () => {
        process.env['CDKD_NO_WAIT'] = 'true';
        armRefusals([PENDING], [BUSY]);
        await switchInsights();
        expect(sent('RebootDBInstanceCommand')).toHaveLength(2);
      });

      it.each([
        ['another reason of the same fault', 'The instance is a member of a paused cluster.', 'InvalidDBInstanceStateFault'],
        ['another error', BUSY, 'AccessDenied'],
      ])('fails at once for %s', async (_name, message, name) => {
        armRefusals([PENDING], [message], name);
        await expect(switchInsights()).rejects.toThrow();
        expect(sent('RebootDBInstanceCommand')).toHaveLength(1);
      });

      // The property twin of specs/tla/reboot-busy (RebootLands).
      it('lands after an update and its revert, whatever RDS shows and refuses', async () => {
        const spell = fc.record({
          shown: fc.array(fc.constantFrom('modifying', 'configuring-enhanced-monitoring'), { maxLength: 3 }),
          refusals: fc.array(fc.constantFrom(BUSY, STATE), { maxLength: 3 }),
        });
        await fc.assert(
          fc.asyncProperty(fc.tuple(spell, spell), async (spells) => {
            for (const [i, { shown, refusals }] of spells.entries()) {
              mockSend.mockReset();
              sleeps = 0;
              armRefusals(
                [
                  PENDING,
                  ...shown.map((status) => read('pg-a', 'pending-reboot', status)),
                  PENDING,
                  ...refusals.map(() => PENDING),
                  read('pg-a', 'in-sync'),
                ],
                refusals
              );
              const [next, prev] = i === 0 ? [true, false] : [false, true];
              await update(
                { ...BASE, DBParameterGroupName: 'pg-a', EnablePerformanceInsights: next },
                { ...BASE, DBParameterGroupName: 'pg-a', EnablePerformanceInsights: prev },
                i === 0 ? undefined : { replayingState: true }
              );
              expect(sent('RebootDBInstanceCommand')).toHaveLength(refusals.length + 1);
            }
          }),
          { numRuns: 60 }
        );
      });

      it('says that RDS kept refusing the reboot when the time runs out', async () => {
        deadlineMs = 31_000;
        armRefusals([PENDING], [BUSY]);
        await expect(switchInsights()).rejects.toThrow(
          /AWS kept refusing the reboot as the instance being busy/
        );
        expect(sent('RebootDBInstanceCommand')).toHaveLength(1);
      });
    });

    it('under --no-wait the group is still settled and rebooted, but the reboot is not waited for', async () => {
      process.env['CDKD_NO_WAIT'] = 'true';
      arm([
        read('pg-b', 'pending-reboot'),
        read('pg-b', 'pending-reboot'),
        read('pg-b', 'pending-reboot', 'rebooting'),
      ]);
      await update(
        { ...BASE, DBParameterGroupName: 'pg-b' },
        { ...BASE, DBParameterGroupName: 'pg-a' }
      );
      expect(sent('RebootDBInstanceCommand')).toHaveLength(1);
      // The post-modify read and the settle read; none after the reboot.
      expect(sent('DescribeDBInstancesCommand')).toHaveLength(2);
      expect(order().at(-1)).toBe('RebootDBInstanceCommand');
    });

    it('the settle wait waits out a group `applying` on an `available` instance', async () => {
      arm([
        read('pg-b', 'applying'),
        read('pg-b', 'applying'),
        read('pg-b', 'pending-reboot'),
        read('pg-b', 'in-sync'),
      ]);
      await update(
        { ...BASE, DBParameterGroupName: 'pg-b' },
        { ...BASE, DBParameterGroupName: 'pg-a' }
      );
      expect(sent('RebootDBInstanceCommand')).toHaveLength(1);
      expect(sleeps).toBe(1);
    });

    it('the reboot wait holds while the group still reads `pending-reboot` on an `available` instance', async () => {
      arm([
        read('pg-b', 'pending-reboot'),
        read('pg-b', 'pending-reboot'),
        read('pg-b', 'pending-reboot'),
        read('pg-b', 'in-sync'),
      ]);
      await update(
        { ...BASE, DBParameterGroupName: 'pg-b' },
        { ...BASE, DBParameterGroupName: 'pg-a' }
      );
      expect(sent('RebootDBInstanceCommand')).toHaveLength(1);
      expect(sent('DescribeDBInstancesCommand')).toHaveLength(4);
      expect(sleeps).toBe(1);
    });

    it('a change still pending on an `available` instance is waited out before the reboot (CloudFormation\'s isNoPendingChanges)', async () => {
      const pendingClass = {
        ...read('pg-a', 'pending-reboot'),
        PendingModifiedValues: { DBInstanceClass: 'db.t4g.small' },
      };
      arm([pendingClass, pendingClass, read('pg-a', 'pending-reboot'), read('pg-a', 'in-sync')]);
      await update(
        { ...BASE, DBParameterGroupName: 'pg-a', DBInstanceClass: 'db.t4g.small' },
        { ...BASE, DBParameterGroupName: 'pg-a' }
      );
      const names = order();
      // The reboot comes only after the pending class cleared (the third read).
      expect(names.filter((n) => n === 'DescribeDBInstancesCommand').length).toBe(4);
      expect(names.indexOf('RebootDBInstanceCommand')).toBe(
        names.lastIndexOf('DescribeDBInstancesCommand') - 1
      );
      expect(sleeps).toBe(1);
    });

    it('a pending CA certificate holds the reboot only when CertificateRotationRestart is true', async () => {
      const pendingCa = {
        ...read('pg-b', 'pending-reboot'),
        PendingModifiedValues: { CACertificateIdentifier: 'rds-ca-ecc384-g1' },
      };
      arm([pendingCa, pendingCa, read('pg-b', 'in-sync')]);
      await update(
        { ...BASE, DBParameterGroupName: 'pg-b', CertificateRotationRestart: false },
        { ...BASE, DBParameterGroupName: 'pg-a', CertificateRotationRestart: false }
      );
      expect(sent('RebootDBInstanceCommand')).toHaveLength(1);
      expect(sleeps).toBe(0);

      mockSend.mockReset();
      sleeps = 0;
      arm([pendingCa, pendingCa, read('pg-b', 'pending-reboot'), read('pg-b', 'in-sync')]);
      await update(
        { ...BASE, DBParameterGroupName: 'pg-b', CertificateRotationRestart: true },
        { ...BASE, DBParameterGroupName: 'pg-a', CertificateRotationRestart: true }
      );
      expect(sent('RebootDBInstanceCommand')).toHaveLength(1);
      // The reboot waited for the third read, where the CA change had cleared.
      const names = order();
      const before = names.slice(0, names.indexOf('RebootDBInstanceCommand'));
      expect(before.filter((n) => n === 'DescribeDBInstancesCommand')).toHaveLength(3);
    });

    it('an unchanged group still `applying` an edit is waited out and rebooted if it then reads `pending-reboot`', async () => {
      arm([read('pg-a', 'applying'), read('pg-a', 'pending-reboot'), read('pg-a', 'in-sync')]);
      await update(
        { ...BASE, DBParameterGroupName: 'pg-a', BackupRetentionPeriod: 7 },
        { ...BASE, DBParameterGroupName: 'pg-a', BackupRetentionPeriod: 3 }
      );
      expect(modify()).not.toHaveProperty('DBParameterGroupName');
      expect(sent('RebootDBInstanceCommand')).toHaveLength(1);
    });

    it('the waits are bounded by the resource deadline', async () => {
      deadlineMs = 0;
      arm([read('pg-b', 'pending-reboot')]);
      await expect(
        update({ ...BASE, DBParameterGroupName: 'pg-b' }, { ...BASE, DBParameterGroupName: 'pg-a' })
      ).rejects.toThrow(/Timed out waiting for DBInstance Db's parameter group change to settle/);
      expect(sent('RebootDBInstanceCommand')).toHaveLength(0);
    });

    it('the reboot waits for every option group to be in-sync too', async () => {
      arm([
        read('pg-b', 'pending-reboot'),
        read('pg-b', 'pending-reboot'),
        {
          ...read('pg-b', 'in-sync'),
          OptionGroupMemberships: [{ OptionGroupName: 'og-a', Status: 'pending-apply' }],
        },
        {
          ...read('pg-b', 'in-sync'),
          OptionGroupMemberships: [{ OptionGroupName: 'og-a', Status: 'in-sync' }],
        },
      ]);
      await update(
        { ...BASE, DBParameterGroupName: 'pg-b' },
        { ...BASE, DBParameterGroupName: 'pg-a' }
      );
      expect(sent('DescribeDBInstancesCommand')).toHaveLength(4);
      expect(sleeps).toBe(1);
    });

    describe('storage-optimization (go-to-k/cdkd#7399)', () => {
      afterEach(() => {
        delete process.env['CDKD_FULL_WAIT'];
      });

      // A storage change in the same update holds the instance in
      // `storage-optimization` for hours; RDS serves meanwhile.
      const growStorage = () =>
        update(
          { ...BASE, DBParameterGroupName: 'pg-a', AllocatedStorage: '25' },
          { ...BASE, DBParameterGroupName: 'pg-a' }
        );

      it('a group applying a dynamic edit settles in-sync during storage-optimization, with no reboot', async () => {
        arm([
          read('pg-a', 'applying', 'modifying'),
          read('pg-a', 'applying', 'modifying'),
          read('pg-a', 'in-sync', 'storage-optimization'),
        ]);
        await growStorage();
        expect(modify()).toMatchObject({ AllocatedStorage: 25 });
        expect(sent('RebootDBInstanceCommand')).toHaveLength(0);
        expect(sleeps).toBe(1);
      });

      it('a reboot applied during storage-optimization counts as applied', async () => {
        arm([
          read('pg-a', 'pending-reboot', 'storage-optimization'),
          read('pg-a', 'pending-reboot', 'storage-optimization'),
          read('pg-a', 'in-sync', 'storage-optimization'),
        ]);
        await growStorage();
        expect(sent('RebootDBInstanceCommand')).toHaveLength(1);
        expect(sleeps).toBe(0);
      });

      it('a swapped group is settled, rebooted and applied while the instance stays in storage-optimization (measured: it returns there after the reboot)', async () => {
        arm([
          read('pg-a', 'in-sync', 'modifying'),
          read('pg-b', 'pending-reboot', 'storage-optimization'),
          read('pg-b', 'in-sync', 'storage-optimization'),
        ]);
        await update(
          { ...BASE, DBParameterGroupName: 'pg-b', AllocatedStorage: '25' },
          { ...BASE, DBParameterGroupName: 'pg-a' }
        );
        expect(modify()).toMatchObject({ DBParameterGroupName: 'pg-b', AllocatedStorage: 25 });
        expect(order().filter((name) => name !== 'DescribeDBInstancesCommand')).toEqual([
          'ModifyDBInstanceCommand',
          'RebootDBInstanceCommand',
        ]);
        expect(sleeps).toBe(0);
      });

      it('--full-wait waits for `available`, as CloudFormation does', async () => {
        process.env['CDKD_FULL_WAIT'] = 'true';
        arm([
          read('pg-a', 'applying', 'modifying'),
          read('pg-a', 'in-sync', 'storage-optimization'),
          read('pg-a', 'in-sync', 'storage-optimization'),
          read('pg-a', 'in-sync'),
        ]);
        await growStorage();
        expect(sent('RebootDBInstanceCommand')).toHaveLength(0);
        expect(sleeps).toBe(2);
      });

      it('--full-wait also waits for `available` after the reboot', async () => {
        process.env['CDKD_FULL_WAIT'] = 'true';
        arm([
          read('pg-a', 'pending-reboot'),
          read('pg-a', 'pending-reboot'),
          read('pg-a', 'in-sync', 'storage-optimization'),
          read('pg-a', 'in-sync', 'storage-optimization'),
          read('pg-a', 'in-sync'),
        ]);
        await growStorage();
        expect(sent('RebootDBInstanceCommand')).toHaveLength(1);
        expect(sleeps).toBe(2);
      });
    });

    it('a terminal status during the wait fails the update at once', async () => {
      arm([read('pg-b', 'applying', 'incompatible-parameters')]);
      await expect(
        update({ ...BASE, DBParameterGroupName: 'pg-b' }, { ...BASE, DBParameterGroupName: 'pg-a' })
      ).rejects.toThrow(/entered status incompatible-parameters/);
      expect(sent('RebootDBInstanceCommand')).toHaveLength(0);
    });
  });

  describe('readCurrentState', () => {
    it('reads the first listed group back', async () => {
      arm([read('pg-a', 'in-sync')]);
      const state = await provider.readCurrentState('db-1', 'Db', TYPE);
      expect(state).toMatchObject({ DBParameterGroupName: 'pg-a' });
    });

    it('an instance listing no group reads none back', async () => {
      arm([{}]);
      const state = await provider.readCurrentState('db-1', 'Db', TYPE);
      expect(state).not.toHaveProperty('DBParameterGroupName');
    });
  });
});
