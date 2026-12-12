import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { GetResourceCommand, UpdateResourceCommand } from '@aws-sdk/client-cloudcontrol';
import { DescribeOptionGroupOptionsCommand } from '@aws-sdk/client-rds';

const mockCcSend = vi.fn();
const mockRdsSend = vi.fn();
const rdsConfigs: Record<string, unknown>[] = [];
let ccRegion = 'us-east-1';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCcSend, config: { region: () => Promise.resolve(ccRegion) } },
    cloudFormation: { send: vi.fn() },
  }),
}));

vi.mock('@aws-sdk/client-rds', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-rds')>()),
  RDSClient: vi.fn(function (config: Record<string, unknown>) {
    rdsConfigs.push(config);
    return { send: mockRdsSend, destroy: vi.fn() };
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
import {
  withRdsOptionGroupReadBackSettingsPruned,
  type NonModifiableOptionSettings,
} from '../../../src/provisioning/rds-option-group-patch.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';

const OG = 'AWS::RDS::OptionGroup';
const PLUGIN = 'MARIADB_AUDIT_PLUGIN';

// The Cloud Control read model's settings of a mysql 8.0 group declaring only
// SERVER_AUDIT_EVENTS (measured, go-to-k/cdkd#7238), with `events` and the
// query log limit varied per case.
function settings(events: string, queryLogLimit = '1024'): Record<string, unknown>[] {
  return [
    { Value: events, Name: 'SERVER_AUDIT_EVENTS' },
    { Value: 'ON', Name: 'SERVER_AUDIT_LOGGING' },
    { Name: 'SERVER_AUDIT_INCL_USERS' },
    { Value: 'FORCE_PLUS_PERMANENT', Name: 'SERVER_AUDIT' },
    { Value: queryLogLimit, Name: 'SERVER_AUDIT_QUERY_LOG_LIMIT' },
    { Name: 'SERVER_AUDIT_FILE_ROTATIONS' },
    { Value: '/rdsdbdata/log/audit/', Name: 'SERVER_AUDIT_FILE_PATH' },
    { Name: 'SERVER_AUDIT_FILE_ROTATE_SIZE' },
    { Name: 'SERVER_AUDIT_EXCL_USERS' },
  ];
}
function option(optionSettings: Record<string, unknown>[]): Record<string, unknown> {
  return {
    VpcSecurityGroupMemberships: [],
    OptionSettings: optionSettings,
    OptionName: PLUGIN,
    DBSecurityGroupMemberships: [],
  };
}
function model(events: string, queryLogLimit?: string): Record<string, unknown> {
  return {
    OptionGroupDescription: 'og',
    OptionGroupName: 'og-name',
    OptionConfigurations: [option(settings(events, queryLogLimit))],
    MajorEngineVersion: '8.0',
    EngineName: 'mysql',
  };
}
function configOp(value: unknown): JsonPatchOp {
  return { op: 'add', path: '/OptionConfigurations', value };
}
// `IsModifiable: false` for mysql 8.0, as DescribeOptionGroupOptions reports it.
const NON_MODIFIABLE: NonModifiableOptionSettings = new Map([
  [PLUGIN, new Set(['SERVER_AUDIT_LOGGING', 'SERVER_AUDIT_FILE_PATH', 'SERVER_AUDIT'])],
]);
// The succeeding patch measured with `aws cloudcontrol update-resource`.
const PRUNED_REVERT = configOp([
  option([
    { Value: 'CONNECT,QUERY', Name: 'SERVER_AUDIT_EVENTS' },
    { Value: '1024', Name: 'SERVER_AUDIT_QUERY_LOG_LIMIT' },
  ]),
]);

describe('withRdsOptionGroupReadBackSettingsPruned (go-to-k/cdkd#7238)', () => {
  it("prunes drift --revert's non-modifiable and valueless read-back settings, keeping the rest", async () => {
    const snapshot = model('CONNECT,QUERY');
    const patch = [configOp(snapshot['OptionConfigurations'])];
    const reader = vi.fn(() => Promise.resolve(NON_MODIFIABLE));
    const out = await withRdsOptionGroupReadBackSettingsPruned(
      OG,
      patch,
      () => Promise.resolve(model('CONNECT')),
      reader
    );
    expect(out).toEqual([PRUNED_REVERT]);
    expect(reader).toHaveBeenCalledWith('mysql', '8.0');
    // Copy-on-write: neither the patch nor the snapshot is mutated.
    expect(patch[0]!.value).toBe(snapshot['OptionConfigurations']);
    expect((snapshot['OptionConfigurations'] as Record<string, unknown[]>[])[0]!['OptionSettings']).toHaveLength(9);
  });

  it('keeps a modifiable undeclared setting at its recorded value (no reset to the default)', async () => {
    const snapshot = model('CONNECT,QUERY', '2048');
    const out = await withRdsOptionGroupReadBackSettingsPruned(
      OG,
      [configOp(snapshot['OptionConfigurations'])],
      () => Promise.resolve(model('CONNECT', '1024')),
      () => Promise.resolve(NON_MODIFIABLE)
    );
    expect(out).toEqual([
      configOp([
        option([
          { Value: 'CONNECT,QUERY', Name: 'SERVER_AUDIT_EVENTS' },
          { Value: '2048', Name: 'SERVER_AUDIT_QUERY_LOG_LIMIT' },
        ]),
      ]),
    ]);
  });

  it('keeps a non-modifiable setting whose value differs from the live one (RDS names it)', async () => {
    const live = model('CONNECT');
    const desired = model('CONNECT,QUERY');
    const opts = desired['OptionConfigurations'] as Record<string, Record<string, unknown>[]>[];
    opts[0]!['OptionSettings']![1] = { Value: 'OFF', Name: 'SERVER_AUDIT_LOGGING' };
    const out = await withRdsOptionGroupReadBackSettingsPruned(
      OG,
      [configOp(opts)],
      () => Promise.resolve(live),
      () => Promise.resolve(NON_MODIFIABLE)
    );
    expect((out[0]!.value as Record<string, unknown>[])[0]!['OptionSettings']).toEqual([
      { Value: 'CONNECT,QUERY', Name: 'SERVER_AUDIT_EVENTS' },
      { Value: 'OFF', Name: 'SERVER_AUDIT_LOGGING' },
      { Value: '1024', Name: 'SERVER_AUDIT_QUERY_LOG_LIMIT' },
    ]);
  });

  it('keeps a valueless setting the live model holds with a value', async () => {
    const live = model('CONNECT');
    const liveOpts = live['OptionConfigurations'] as Record<string, Record<string, unknown>[]>[];
    liveOpts[0]!['OptionSettings']![2] = { Value: 'admin', Name: 'SERVER_AUDIT_INCL_USERS' };
    const out = await withRdsOptionGroupReadBackSettingsPruned(
      OG,
      [configOp(model('CONNECT,QUERY')['OptionConfigurations'])],
      () => Promise.resolve(live),
      () => Promise.resolve(NON_MODIFIABLE)
    );
    expect((out[0]!.value as Record<string, unknown>[])[0]!['OptionSettings']).toContainEqual({
      Name: 'SERVER_AUDIT_INCL_USERS',
    });
  });

  it('skips only the non-modifiable rule when DescribeOptionGroupOptions is unreadable', async () => {
    const out = await withRdsOptionGroupReadBackSettingsPruned(
      OG,
      [configOp(model('CONNECT,QUERY')['OptionConfigurations'])],
      () => Promise.resolve(model('CONNECT')),
      () => Promise.resolve(undefined)
    );
    expect((out[0]!.value as Record<string, unknown>[])[0]!['OptionSettings']).toEqual([
      { Value: 'CONNECT,QUERY', Name: 'SERVER_AUDIT_EVENTS' },
      { Value: 'ON', Name: 'SERVER_AUDIT_LOGGING' },
      { Value: 'FORCE_PLUS_PERMANENT', Name: 'SERVER_AUDIT' },
      { Value: '1024', Name: 'SERVER_AUDIT_QUERY_LOG_LIMIT' },
      { Value: '/rdsdbdata/log/audit/', Name: 'SERVER_AUDIT_FILE_PATH' },
    ]);
  });

  it("does not call DescribeOptionGroupOptions for a deploy whose settings all differ from the live ones", async () => {
    // A template-shaped op: only the declared setting, changed.
    const patch = [configOp([{ OptionName: PLUGIN, OptionSettings: [{ Name: 'SERVER_AUDIT_EVENTS', Value: 'CONNECT,QUERY' }] }])];
    const reader = vi.fn(() => Promise.resolve(NON_MODIFIABLE));
    const out = await withRdsOptionGroupReadBackSettingsPruned(
      OG,
      patch,
      () => Promise.resolve(model('CONNECT')),
      reader
    );
    expect(out).toBe(patch);
    expect(reader).not.toHaveBeenCalled();
  });

  it('drops OptionSettings from an option left with no setting', async () => {
    const live = { ...model('CONNECT'), OptionConfigurations: [option([{ Value: 'ON', Name: 'SERVER_AUDIT_LOGGING' }])] };
    const out = await withRdsOptionGroupReadBackSettingsPruned(
      OG,
      [configOp(live.OptionConfigurations)],
      () => Promise.resolve(live),
      () => Promise.resolve(NON_MODIFIABLE)
    );
    expect(out).toEqual([
      configOp([{ VpcSecurityGroupMemberships: [], OptionName: PLUGIN, DBSecurityGroupMemberships: [] }]),
    ]);
  });

  it('keeps an option the live model does not hold, as written', async () => {
    const patch = [configOp(model('CONNECT,QUERY')['OptionConfigurations'])];
    const out = await withRdsOptionGroupReadBackSettingsPruned(
      OG,
      patch,
      () => Promise.resolve({ ...model('CONNECT'), OptionConfigurations: [] }),
      () => Promise.resolve(NON_MODIFIABLE)
    );
    expect(out).toBe(patch);
  });

  it('leaves the patch as written when the live model is unreadable', async () => {
    const patch = [configOp(model('CONNECT,QUERY')['OptionConfigurations'])];
    const reader = vi.fn(() => Promise.resolve(NON_MODIFIABLE));
    expect(
      await withRdsOptionGroupReadBackSettingsPruned(OG, patch, () => Promise.resolve(undefined), reader)
    ).toBe(patch);
    expect(reader).not.toHaveBeenCalled();
  });

  it('reads nothing for a patch without an /OptionConfigurations op, or for another type', async () => {
    const read = vi.fn(() => Promise.resolve(model('CONNECT')));
    const reader = vi.fn(() => Promise.resolve(NON_MODIFIABLE));
    const tags: JsonPatchOp[] = [{ op: 'add', path: '/Tags', value: [{ Key: 'k', Value: 'v' }] }];
    expect(await withRdsOptionGroupReadBackSettingsPruned(OG, tags, read, reader)).toBe(tags);
    const other = [configOp(model('CONNECT,QUERY')['OptionConfigurations'])];
    expect(
      await withRdsOptionGroupReadBackSettingsPruned('AWS::RDS::DBParameterGroup', other, read, reader)
    ).toBe(other);
    expect(read).not.toHaveBeenCalled();
    expect(reader).not.toHaveBeenCalled();
  });
});

describe('CloudControlProvider.update wiring: AWS::RDS::OptionGroup (go-to-k/cdkd#7238)', () => {
  let sentPatch: JsonPatchOp[] | undefined;

  beforeEach(() => {
    mockCcSend.mockReset();
    mockRdsSend.mockReset();
    rdsConfigs.length = 0;
    ccRegion = 'us-east-1';
    sentPatch = undefined;
    mockCcSend.mockImplementation((command: unknown) => {
      if (command instanceof GetResourceCommand) {
        return Promise.resolve({
          ResourceDescription: { Properties: JSON.stringify(model('CONNECT')) },
        });
      }
      if (command instanceof UpdateResourceCommand) {
        sentPatch = JSON.parse(command.input.PatchDocument as string) as JsonPatchOp[];
        return Promise.reject(new Error('stop after UpdateResource'));
      }
      return Promise.reject(new Error(`unexpected command ${String(command)}`));
    });
    // Two pages, so the reader must follow the Marker.
    mockRdsSend.mockImplementation((command: unknown) => {
      if (!(command instanceof DescribeOptionGroupOptionsCommand)) {
        return Promise.reject(new Error(`unexpected command ${String(command)}`));
      }
      if (command.input.Marker === undefined) {
        return Promise.resolve({
          OptionGroupOptions: [
            {
              Name: 'MEMCACHED',
              OptionGroupOptionSettings: [{ SettingName: 'CHUNK_SIZE', IsModifiable: true }],
            },
          ],
          Marker: 'm1',
        });
      }
      return Promise.resolve({
        OptionGroupOptions: [
          {
            Name: PLUGIN,
            OptionGroupOptionSettings: [
              { SettingName: 'SERVER_AUDIT_EVENTS', IsModifiable: true },
              { SettingName: 'SERVER_AUDIT_QUERY_LOG_LIMIT', IsModifiable: true },
              { SettingName: 'SERVER_AUDIT_LOGGING', IsModifiable: false },
              { SettingName: 'SERVER_AUDIT_FILE_PATH', IsModifiable: false },
              { SettingName: 'SERVER_AUDIT', IsModifiable: false },
            ],
          },
        ],
      });
    });
  });

  async function revert(): Promise<void> {
    await new CloudControlProvider()
      .update('OG', 'og-name', OG, model('CONNECT,QUERY'), model('CONNECT'), {
        desiredFromAwsReadback: true,
      })
      .catch(() => undefined);
  }

  it("sends drift --revert's snapshot without the refused settings, reading RDS in the Cloud Control region", async () => {
    await revert();
    expect(sentPatch).toEqual([PRUNED_REVERT]);
    expect(mockCcSend.mock.calls.filter(([c]) => c instanceof GetResourceCommand)).toHaveLength(1);
    expect(rdsConfigs).toHaveLength(1);
    expect(rdsConfigs[0]!['region']).toBe('us-east-1');
    const inputs = mockRdsSend.mock.calls.map(([c]) => (c as DescribeOptionGroupOptionsCommand).input);
    expect(inputs).toEqual([
      { EngineName: 'mysql', MajorEngineVersion: '8.0' },
      { EngineName: 'mysql', MajorEngineVersion: '8.0', Marker: 'm1' },
    ]);
  });

  it('reads RDS in the region the Cloud Control client names', async () => {
    ccRegion = 'eu-west-1';
    await revert();
    expect(rdsConfigs.map((c) => c['region'])).toEqual(['eu-west-1']);
  });

  it('sends the non-modifiable settings as recorded when DescribeOptionGroupOptions fails', async () => {
    mockRdsSend.mockRejectedValue(new Error('AccessDenied'));
    await revert();
    const sent = (sentPatch![0]!.value as Record<string, unknown>[])[0]!['OptionSettings'];
    expect(sent).toContainEqual({ Value: 'ON', Name: 'SERVER_AUDIT_LOGGING' });
    expect(sent).not.toContainEqual({ Name: 'SERVER_AUDIT_INCL_USERS' });
  });

  // go-to-k/cdkd#8078: the one read is the pre-send undeclared-empty pass.
  it('pays only the pre-send GetResource and no RDS call on a deploy (template-shaped desired bag)', async () => {
    const declared = (events: string) => ({
      EngineName: 'mysql',
      MajorEngineVersion: '8.0',
      OptionGroupDescription: 'og',
      OptionConfigurations: [
        { OptionName: PLUGIN, OptionSettings: [{ Name: 'SERVER_AUDIT_EVENTS', Value: events }] },
      ],
    });
    await new CloudControlProvider()
      .update('OG', 'og-name', OG, declared('CONNECT,QUERY'), declared('CONNECT'))
      .catch(() => undefined);
    expect(sentPatch).toEqual([
      configOp(declared('CONNECT,QUERY').OptionConfigurations),
    ]);
    expect(mockCcSend.mock.calls.filter(([c]) => c instanceof GetResourceCommand)).toHaveLength(1);
    expect(rdsConfigs).toHaveLength(0);
  });

  it('builds no RDS client when the Cloud Control region is unknown', async () => {
    ccRegion = '';
    await revert();
    expect(rdsConfigs).toHaveLength(0);
    const sent = (sentPatch![0]!.value as Record<string, unknown>[])[0]!['OptionSettings'];
    expect(sent).toContainEqual({ Value: 'ON', Name: 'SERVER_AUDIT_LOGGING' });
  });
});

describe('drift compare: AWS::RDS::OptionGroup settings are unordered (go-to-k/cdkd#7238)', () => {
  // The order RDS answered after a ModifyOptionGroup (measured): the same
  // settings as the deploy-time snapshot, reordered.
  const ORDER = [0, 2, 3, 5, 6, 7, 8, 4, 1];
  function reordered(events: string): Record<string, unknown> {
    const s = settings(events);
    return { ...model(events), OptionConfigurations: [option(ORDER.map((i) => s[i]!))] };
  }
  const drift = (state: Record<string, unknown>, aws: Record<string, unknown>) =>
    calculateResourceDrift(state, aws, {
      unorderedPaths: new CloudControlProvider().getDriftUnorderedPaths(OG),
      resourceType: OG,
    });

  it('reads a reordered OptionSettings list as no drift', () => {
    expect(drift(model('CONNECT'), reordered('CONNECT'))).toEqual([]);
  });

  it('still reports a changed setting value', () => {
    expect(drift(model('CONNECT'), reordered('CONNECT,QUERY')).map((d) => d.path)).toEqual([
      'OptionConfigurations',
    ]);
  });

  it("declares the option, setting and membership lists unordered, from the type's schema (go-to-k/cdkd#7271)", () => {
    expect(new CloudControlProvider().getDriftUnorderedPaths(OG)).toEqual(
      expect.arrayContaining([
        'OptionConfigurations[]',
        'OptionConfigurations.OptionSettings[]',
        'OptionConfigurations.DBSecurityGroupMemberships[]',
        'OptionConfigurations.VpcSecurityGroupMemberships[]',
      ])
    );
  });
});
