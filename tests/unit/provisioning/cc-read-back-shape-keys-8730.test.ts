import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { GetResourceCommand, UpdateResourceCommand } from '@aws-sdk/client-cloudcontrol';

const mockCcSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCcSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: vi.fn(async () => ({})) },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>()),
  getCreateOnlyPropertyPaths: () => Promise.resolve([]),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { withCcReadBackShapeKeyRemovals } from '../../../src/provisioning/cc-read-back-shape-keys.js';
import { appliedModel } from '../../../src/provisioning/cc-patch-model.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

const DB = 'AWS::RDS::DBInstance';
const ROLE = 'B11L06CdkdAe-DomRole-e609bc724a2f';
// The read model of a PostgreSQL instance joined to an AWS Managed Microsoft AD
// directory (measured, go-to-k/cdkd#8730): the self-managed members come back too.
const LIVE = {
  DBInstanceIdentifier: 'db',
  Engine: 'postgres',
  BackupRetentionPeriod: 1,
  Domain: 'd-9066682450',
  DomainIAMRoleName: ROLE,
  DomainFqdn: 'corp.l06.example.com',
  DomainDnsIps: [],
  // Not removed: a null member may be absent from Cloud Control's patch base.
  DomainOu: null,
  DomainAuthSecretArn: null,
};
const JOINED = { Engine: 'postgres', BackupRetentionPeriod: 1, Domain: LIVE.Domain, DomainIAMRoleName: ROLE };
const STRIP: JsonPatchOp[] = [
  { op: 'remove', path: '/DomainDnsIps' },
  { op: 'remove', path: '/DomainFqdn' },
];
const reader = (model: Record<string, unknown> | undefined) => vi.fn(() => Promise.resolve(model));

describe('withCcReadBackShapeKeyRemovals (go-to-k/cdkd#8730)', () => {
  it.each([
    ['DomainIAMRoleName removed', [{ op: 'remove', path: '/DomainIAMRoleName' }]],
    ['Domain removed', [{ op: 'remove', path: '/Domain' }]],
    [
      'Domain and DomainIAMRoleName removed',
      [
        { op: 'remove', path: '/Domain' },
        { op: 'remove', path: '/DomainIAMRoleName' },
      ],
    ],
    ['an unrelated change', [{ op: 'replace', path: '/BackupRetentionPeriod', value: 2 }]],
  ] as [string, JsonPatchOp[]][])(
    'removes the undeclared self-managed members of a joined instance: %s',
    async (_name, patch) => {
      const desired: Record<string, unknown> = { ...JOINED };
      for (const op of patch) if (op.op === 'remove') delete desired[op.path.slice(1)];
      const roleOp = (op: JsonPatchOp) => op.path === '/DomainIAMRoleName';
      expect(await withCcReadBackShapeKeyRemovals(DB, patch, desired, reader(LIVE))).toEqual([
        ...patch.filter((op) => !roleOp(op)),
        ...STRIP,
        ...patch.filter(roleOp),
      ]);
    }
  );

  // The integ's drop-both after drop-role: AWS kept the role the template had
  // dropped, so the request kept it too and the handler never disabled the
  // membership (CloudFormation's model holds no undeclared member, and it does).
  it('removes a role AWS kept after the template dropped it, so dropping Domain leaves the directory', async () => {
    const patch: JsonPatchOp[] = [{ op: 'remove', path: '/Domain' }];
    const result = await withCcReadBackShapeKeyRemovals(DB, patch, { Engine: 'postgres' }, reader(LIVE));
    expect(result).toEqual([...patch, ...STRIP, { op: 'remove', path: '/DomainIAMRoleName' }]);
    const requested = appliedModel(LIVE, result)!;
    for (const key of ['Domain', 'DomainIAMRoleName', 'DomainFqdn', 'DomainDnsIps', 'DomainOu', 'DomainAuthSecretArn']) {
      expect(requested[key] ?? null).toBeNull();
    }
  });

  it('never removes an undeclared Domain: a join the template never declared stays', async () => {
    const patch: JsonPatchOp[] = [{ op: 'replace', path: '/BackupRetentionPeriod', value: 2 }];
    const result = await withCcReadBackShapeKeyRemovals(DB, patch, { Engine: 'postgres' }, reader(LIVE));
    expect(result).toEqual([...patch, ...STRIP, { op: 'remove', path: '/DomainIAMRoleName' }]);
    expect(appliedModel(LIVE, result)!['Domain']).toBe(LIVE.Domain);
  });

  it('removes them when a patch joins an instance the live model shows unjoined', async () => {
    const live = { Engine: 'postgres', DomainFqdn: 'stale.example.com' };
    const patch: JsonPatchOp[] = [
      { op: 'add', path: '/Domain', value: 'd-1' },
      { op: 'add', path: '/DomainIAMRoleName', value: ROLE },
    ];
    expect(await withCcReadBackShapeKeyRemovals(DB, patch, JOINED, reader(live))).toEqual([
      ...patch,
      { op: 'remove', path: '/DomainFqdn' },
    ]);
  });

  it('keeps a declared self-managed member and the ops on it', async () => {
    const patch: JsonPatchOp[] = [{ op: 'replace', path: '/DomainOu', value: 'OU=b' }];
    const live = { ...LIVE, DomainOu: 'OU=a' };
    const desired = { ...JOINED, DomainOu: 'OU=b', DomainFqdn: LIVE.DomainFqdn };
    expect(await withCcReadBackShapeKeyRemovals(DB, patch, desired, reader(live))).toEqual([
      ...patch,
      { op: 'remove', path: '/DomainDnsIps' },
    ]);
  });

  it('leaves an instance with no Domain on either side alone (an unjoined or self-managed one)', async () => {
    const live = { Engine: 'sqlserver-se', DomainFqdn: 'corp.example.com', DomainDnsIps: ['10.0.0.1'] };
    const patch: JsonPatchOp[] = [{ op: 'replace', path: '/BackupRetentionPeriod', value: 2 }];
    expect(await withCcReadBackShapeKeyRemovals(DB, patch, {}, reader(live))).toBe(patch);
    const unjoined = { Engine: 'postgres', Domain: '' };
    expect(await withCcReadBackShapeKeyRemovals(DB, patch, {}, reader(unjoined))).toBe(patch);
  });

  it('drops an op on an undeclared member and never removes what the live model lacks', async () => {
    const live = { Engine: 'postgres', Domain: 'd-1', DomainIAMRoleName: ROLE };
    const patch: JsonPatchOp[] = [
      { op: 'replace', path: '/BackupRetentionPeriod', value: 2 },
      { op: 'remove', path: '/DomainOu' },
    ];
    expect(await withCcReadBackShapeKeyRemovals(DB, patch, JOINED, reader(live))).toEqual([
      patch[0],
    ]);
  });

  it('judges "declared" by the template on drift --revert', async () => {
    // The revert's desired bag is the read-back baseline, which holds every member.
    const patch: JsonPatchOp[] = [
      { op: 'add', path: '/Domain', value: LIVE.Domain },
      { op: 'add', path: '/DomainIAMRoleName', value: ROLE },
      { op: 'add', path: '/DomainFqdn', value: LIVE.DomainFqdn },
      { op: 'add', path: '/DomainDnsIps', value: [] },
    ];
    const context = {
      desiredFromAwsReadback: true,
      declaredSetProperties: new Set(['Engine', 'Domain', 'DomainIAMRoleName']),
    };
    expect(
      await withCcReadBackShapeKeyRemovals(DB, patch, LIVE, reader({ Engine: 'postgres' }), context)
    ).toEqual(patch.slice(0, 2));
    // A template declaring the member keeps it on a revert.
    context.declaredSetProperties.add('DomainFqdn');
    expect(
      await withCcReadBackShapeKeyRemovals(DB, patch, LIVE, reader({ Engine: 'postgres' }), context)
    ).toEqual([...patch.slice(0, 3)]);
  });

  it('reads nothing for an empty patch or another type, and keeps the patch on an unreadable model', async () => {
    const read = reader(LIVE);
    const patch: JsonPatchOp[] = [{ op: 'remove', path: '/Domain' }];
    expect(await withCcReadBackShapeKeyRemovals(DB, [], JOINED, read)).toEqual([]);
    expect(await withCcReadBackShapeKeyRemovals('AWS::RDS::DBCluster', patch, {}, read)).toBe(patch);
    expect(read).not.toHaveBeenCalled();
    expect(await withCcReadBackShapeKeyRemovals(DB, patch, {}, reader(undefined))).toBe(patch);
  });
});

describe('CloudControlProvider.update wiring (go-to-k/cdkd#8730)', () => {
  let sentPatch: JsonPatchOp[] | undefined;

  beforeEach(() => {
    mockCcSend.mockReset();
    sentPatch = undefined;
    mockCcSend.mockImplementation((command: unknown) => {
      if (command instanceof GetResourceCommand) {
        return Promise.resolve({ ResourceDescription: { Properties: JSON.stringify(LIVE) } });
      }
      if (command instanceof UpdateResourceCommand) {
        sentPatch = JSON.parse(command.input.PatchDocument as string) as JsonPatchOp[];
        return Promise.reject(new Error('stop after UpdateResource'));
      }
      return Promise.reject(new Error(`unexpected command ${String(command)}`));
    });
  });

  it.each([
    ['a DomainIAMRoleName removal', { ...JOINED, DomainIAMRoleName: undefined }],
    ['an unrelated change', { ...JOINED, BackupRetentionPeriod: 2 }],
  ])('sends %s of a joined instance without the read-back self-managed members', async (_n, next) => {
    const desired = JSON.parse(JSON.stringify(next)) as Record<string, unknown>;
    await new CloudControlProvider()
      .update('Db', 'db', DB, desired, JOINED)
      .catch(() => undefined);

    expect(sentPatch).toBeDefined();
    expect(sentPatch).toEqual(expect.arrayContaining(STRIP));
    expect(sentPatch!.filter((op) => op.path.startsWith('/Domain'))).not.toContainEqual(
      expect.objectContaining({ path: '/DomainFqdn', op: 'add' })
    );
    expect(mockCcSend.mock.calls.filter(([c]) => c instanceof GetResourceCommand)).toHaveLength(1);
  });

  it('sends a Domain removal after an earlier role removal with the kept role removed too', async () => {
    const previous = { Engine: 'postgres', BackupRetentionPeriod: 1, Domain: LIVE.Domain };
    await new CloudControlProvider()
      .update('Db', 'db', DB, { Engine: 'postgres', BackupRetentionPeriod: 1 }, previous)
      .catch(() => undefined);

    expect(sentPatch).toEqual(
      expect.arrayContaining([
        { op: 'remove', path: '/Domain' },
        { op: 'remove', path: '/DomainIAMRoleName' },
        ...STRIP,
      ])
    );
  });
});
