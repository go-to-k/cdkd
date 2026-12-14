import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import {
  setAwsEndpointOverrideSource,
  runWithRealAws,
} from '../../../src/utils/aws-client-defaults.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { createdBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import {
  collectCreatedResources,
  CreatedResourceSink,
} from '../../../src/provisioning/created-resource-sink.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';

const send = vi.fn();
vi.mock('@aws-sdk/client-rds', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-rds')>()),
  RDSClient: vi.fn(() => ({ send, config: { region: async () => 'us-east-1' } })),
}));

const classes = await loadProviderClasses();
function registry() {
  const reg = new ProviderRegistry();
  registerAllProviders(reg, classes);
  return reg;
}

beforeEach(() => setAwsEndpointOverrideSource(() => ({ endpoint: 'https://127.0.0.1:9297' })));
afterEach(() => setAwsEndpointOverrideSource(undefined));

// Exercise every RDS parameter group in the registry snapshot. A new
// member must support the same producer/consumer contract on the emulator.
const groupTypes = [...CREATE_ONLY_PATHS_SNAPSHOT.keys()]
  .filter((type) => /^AWS::RDS::.*ParameterGroup$/.test(type))
  .map((type) => type.slice('AWS::RDS::'.length));
it('covers cluster and instance parameter groups', () => {
  expect(groupTypes).toEqual(
    expect.arrayContaining(['DBClusterParameterGroup', 'DBParameterGroup'])
  );
});

describe.each(groupTypes)('AWS Emulator %s (#8291)', (group) => {
  const resourceType = 'AWS::RDS::' + group;
  const key = group + 'Name';
  const name = 'my-group';
  const arn = 'group-arn';
  const prefix = group.replace('Group', '');
  const family = group === 'DBClusterParameterGroup' ? 'aurora-postgresql15' : 'postgres15';
  const groupData = {
    [key]: name,
    [group + 'Arn']: arn,
    DBParameterGroupFamily: family,
    Description: 'Example',
  };
  const describeGroup = { [group + 's']: [groupData] };
  const props = { Family: family, Description: 'Example' };
  const dynamic = { ParameterName: 'work_mem', ApplyType: 'dynamic' };
  const notFound = Object.assign(new Error('gone'), { name: 'DBParameterGroupNotFoundFault' });
  const commands = () => send.mock.calls.map(([cmd]) => cmd.constructor.name);
  const provider = () =>
    registry().getProvider(resourceType) as InstanceType<
      typeof classes.EmulatorRDSParameterGroupProvider
    >;

  it('selects RDS only for new emulator groups, retaining the real and recorded CC routes', () => {
    const reg = registry();
    expect(reg.getProviderFor({ resourceType, properties: props }).provisionedBy).toBe('sdk');
    expect(
      reg.getProviderFor({ resourceType, provisionedBy: 'cc-api', properties: props }).provisionedBy
    ).toBe('cc-api');
    expect(runWithRealAws(() => registry().getProviderFor({ resourceType })).provisionedBy).toBe(
      'cc-api'
    );
    setAwsEndpointOverrideSource(undefined);
    expect(registry().getProviderFor({ resourceType }).provisionedBy).toBe('cc-api');
  });

  it('uses the returned RDS name for Ref and configures that same group', async () => {
    send
      .mockResolvedValueOnce({ [group]: groupData })
      .mockResolvedValueOnce({ Parameters: [dynamic] })
      .mockResolvedValueOnce({});
    const Tags = [{ Key: 'env', Value: 'dev' }];
    const result = await provider().create('Example', resourceType, {
      ...props,
      Tags,
      Parameters: { work_mem: 123 },
    });
    expect(result).toEqual({ physicalId: name, attributes: { [key]: name, [group + 'Arn']: arn } });
    expect(commands()).toEqual([
      'Create' + group + 'Command',
      'Describe' + prefix + 'sCommand',
      'Modify' + group + 'Command',
    ]);
    expect(send.mock.calls[0]![0].input).toEqual({
      [key]: 'rds-example',
      DBParameterGroupFamily: props.Family,
      Description: 'Example',
      Tags,
    });
    expect(send.mock.calls[2]![0].input).toEqual({
      [key]: name,
      Parameters: [{ ParameterName: 'work_mem', ParameterValue: '123', ApplyMethod: 'immediate' }],
    });
  });

  it('honors an explicit name and makes no parameter calls for a bare group', async () => {
    send.mockResolvedValueOnce({ [group]: groupData });
    await provider().create('Example', resourceType, { ...props, [key]: name });
    expect(send.mock.calls[0]![0].input[key]).toBe(name);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('paginates, batches writes and resets only removed keys, then updates tags by ARN', async () => {
    const values = Object.fromEntries(Array.from({ length: 21 }, (_, i) => ['p' + i, '12']));
    send
      .mockResolvedValueOnce(describeGroup)
      .mockResolvedValueOnce({ Marker: 'next', Parameters: [] })
      .mockResolvedValueOnce({ Parameters: [dynamic] })
      .mockResolvedValue({});
    const updated = await provider().update(
      'Example',
      name,
      resourceType,
      { ...props, Parameters: { ...values, keep: '1' }, Tags: [{ Key: 'a', Value: '2' }] },
      { ...props, Parameters: { work_mem: '1', keep: 1 }, Tags: [{ Key: 'b', Value: '3' }] }
    );
    expect(updated.wasReplaced).toBe(false);
    expect(commands()).toEqual([
      'Describe' + group + 'sCommand',
      'Describe' + prefix + 'sCommand',
      'Describe' + prefix + 'sCommand',
      'Modify' + group + 'Command',
      'Modify' + group + 'Command',
      'Reset' + group + 'Command',
      'RemoveTagsFromResourceCommand',
      'AddTagsToResourceCommand',
    ]);
    expect(send.mock.calls[2]![0].input.Marker).toBe('next');
    expect(send.mock.calls[3]![0].input.Parameters).toHaveLength(20);
    expect(send.mock.calls[4]![0].input.Parameters).toEqual([
      { ParameterName: 'p20', ApplyMethod: 'pending-reboot', ParameterValue: '12' },
    ]);
    expect(send.mock.calls[5]![0].input).toEqual({
      [key]: name,
      Parameters: [{ ParameterName: 'work_mem', ApplyMethod: 'immediate' }],
    });
    expect(send.mock.calls[6]![0].input).toEqual({ ResourceName: arn, TagKeys: ['b'] });
    expect(send.mock.calls[7]![0].input.ResourceName).toBe(arn);
  });

  it('refuses malformed parameter maps before creating or resetting anything', async () => {
    for (const Parameters of [[], null, { key: {} }, { Ref: 'Unresolved' }]) {
      const p = { ...props, Parameters };
      expect(() => provider().refuseCreate('Example', resourceType, p)).toThrow();
      await expect(
        provider().update('Example', name, resourceType, p, { Parameters: { old: 'x' } })
      ).rejects.toThrow();
    }
    expect(send).not.toHaveBeenCalled();
  });

  it.each([{ work_mem: { Ref: 'Parameter' } }, { Ref: 'Parameters' }])(
    'reapplies a resolved value after importing an unresolved parameter map %j',
    async (Parameters) => {
      send
        .mockResolvedValueOnce(describeGroup)
        .mockResolvedValueOnce({ Parameters: [dynamic] })
        .mockResolvedValueOnce({});
      await provider().update(
        'Example',
        name,
        resourceType,
        { ...props, Parameters: { work_mem: '123' } },
        { Parameters }
      );
      expect(commands().at(-1)).toBe('Modify' + group + 'Command');
      expect(send.mock.calls.at(-1)![0].input.Parameters[0].ParameterValue).toBe('123');
      expect(commands()).not.toContain('Reset' + group + 'Command');
    }
  );

  if (group === 'DBParameterGroup') {
    it('restores previously retained settings and resets only newly added overrides on rollback', async () => {
      send
        .mockResolvedValueOnce(describeGroup)
        .mockResolvedValueOnce({ Parameters: [dynamic] })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});
      await provider().update(
        'Example',
        name,
        resourceType,
        props,
        { Parameters: { work_mem: '123', added: '1' } },
        {
          replayingState: true,
          restoredObservedProperties: { Parameters: { work_mem: '42', unrelated: '7' } },
        }
      );
      expect(commands().slice(-2)).toEqual([
        'ModifyDBParameterGroupCommand',
        'ResetDBParameterGroupCommand',
      ]);
      expect(send.mock.calls[2]![0].input.Parameters).toEqual([
        { ParameterName: 'work_mem', ParameterValue: '42', ApplyMethod: 'immediate' },
      ]);
      expect(send.mock.calls[3]![0].input.Parameters).toEqual([
        { ParameterName: 'added', ApplyMethod: 'pending-reboot' },
      ]);
    });

    it('resets a first override when the restored snapshot had none', async () => {
      send
        .mockResolvedValueOnce(describeGroup)
        .mockResolvedValueOnce({ Parameters: [dynamic] })
        .mockResolvedValueOnce({});
      await provider().update(
        'Example',
        name,
        resourceType,
        props,
        { Parameters: { work_mem: '123' } },
        { replayingState: true, restoredObservedProperties: { Parameters: {} } }
      );
      expect(commands().at(-1)).toBe('ResetDBParameterGroupCommand');
    });

    it.each([
      undefined,
      null,
      { work_mem: '***' },
      { work_mem: '{{resolve:ssm-secure:key:1}}' },
      { work_mem: {} },
    ])('does not replay or remove an unknown pre-deploy setting (%j)', async (Parameters) => {
      send.mockResolvedValueOnce(describeGroup);
      await provider().update(
        'Example',
        name,
        resourceType,
        props,
        { Parameters: { work_mem: '123' } },
        { replayingState: true, restoredObservedProperties: { Parameters } }
      );
      expect(commands()).toEqual(['DescribeDBParameterGroupsCommand']);
    });

    it('warns once for all overrides without a pre-deploy observation', async () => {
      const rds = new classes.RDSProvider();
      const warn = vi.spyOn(rds.logger, 'warn').mockImplementation(() => {});
      const client = new classes.EmulatorRDSParameterGroupProvider(rds);
      send.mockResolvedValueOnce(describeGroup);
      await client.update(
        'Example',
        name,
        resourceType,
        props,
        { Parameters: { work_mem: '123', other: '1' } },
        { replayingState: true }
      );
      expect(warn).toHaveBeenCalledTimes(1);
      expect(commands()).toEqual(['DescribeDBParameterGroupsCommand']);
    });

    it('retains instance settings when the entire optional property is omitted (#8040)', async () => {
      send.mockResolvedValueOnce(describeGroup);
      await provider().update('Example', name, resourceType, props, {
        ...props,
        Parameters: { work_mem: '123' },
      });
      expect(commands()).toEqual(['DescribeDBParameterGroupsCommand']);
    });
  }

  it('removes a newly created group on failed configuration but never deletes a collision', async () => {
    send.mockRejectedValueOnce(new Error('already exists'));
    await expect(provider().create('Example', resourceType, props)).rejects.toThrow(
      /already exists/
    );
    expect(send).toHaveBeenCalledTimes(1);
    send
      .mockResolvedValueOnce({ [group]: groupData })
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('bad value'))
      .mockResolvedValueOnce({});
    const sink = new CreatedResourceSink('Example', resourceType);
    const result = collectCreatedResources(sink, () =>
      provider().create('Example', resourceType, { ...props, Parameters: { x: '2' } })
    );
    await expect(result).rejects.toThrow(/bad value/);
    expect(sink.report).toBeUndefined();
    expect(
      createdBeforeFailure(await result.catch((e) => e), 'Example', resourceType)
    ).toBeUndefined();
    expect(commands().at(-1)).toBe('Delete' + group + 'Command');
    expect(send.mock.calls.at(-1)![0].input).toEqual({ [key]: name });
  });

  it('keeps the original failure and masks the group name if compensating deletion fails', async () => {
    send
      .mockResolvedValueOnce({ [group]: groupData })
      .mockRejectedValueOnce(new Error('settings failed'))
      .mockRejectedValueOnce(new Error('in use'));
    const sink = new CreatedResourceSink('Example', resourceType);
    const result = collectCreatedResources(sink, () =>
      provider().create(
        'Example',
        resourceType,
        { ...props, Parameters: { x: '2' } },
        { maskSecrets: (text) => text.replaceAll(name, '***') }
      )
    );
    await expect(result).rejects.toThrow(/settings failed.*Cleanup failed for \*\*\*/);
    expect(sink.report?.physicalId).toBe(name);
    expect(createdBeforeFailure(await result.catch((e) => e), 'Example', resourceType)).toBe(name);
  });

  it('reports orphan absence only for a regional lookup by valid group name', async () => {
    const client = provider();
    const ctx = { expectedRegion: 'us-east-1' };
    await expect(
      client.readResourceAbsence('arn:aws:rds:group', resourceType, ctx)
    ).resolves.toBeUndefined();
    await expect(
      client.readResourceAbsence(name, resourceType, { expectedRegion: 'eu-west-1' })
    ).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    send
      .mockResolvedValueOnce(describeGroup)
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(notFound);
    await expect(client.readResourceAbsence(name, resourceType, ctx)).resolves.toBe(false);
    await expect(client.readResourceAbsence(name, resourceType, ctx)).resolves.toBeUndefined();
    await expect(client.readResourceAbsence(name, resourceType, ctx)).resolves.toBe(true);
  });

  it('checks region before modifying or deleting and accepts only a genuine absence on delete', async () => {
    const other = { expectedRegion: 'eu-west-1' };
    await expect(
      provider().update('Example', name, resourceType, props, props, other)
    ).rejects.toThrow();
    await expect(provider().delete('Example', name, resourceType, {}, other)).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    send.mockRejectedValueOnce(notFound).mockRejectedValueOnce(new Error('permission denied'));
    await provider().delete('Example', name, resourceType);
    await expect(provider().delete('Example', name, resourceType)).rejects.toThrow(
      /permission denied/
    );
  });

  it('looks up a declared group name without a flag and refuses an ARN', async () => {
    const input = {
      logicalId: 'Example',
      resourceType,
      stackName: 'test',
      region: 'us-east-1',
      properties: { [key]: name },
    };
    await expect(
      provider().import({ ...input, knownPhysicalId: 'arn:aws:rds:group' })
    ).resolves.toBeNull();
    expect(send).not.toHaveBeenCalled();
    send.mockResolvedValueOnce(describeGroup);
    await expect(provider().import(input)).resolves.toMatchObject({ physicalId: name });
    expect(send.mock.calls[0]![0].input).toEqual({ [key]: name });
  });

  it('imports by name, reads only user settings, and distinguishes absence', async () => {
    const input = {
      logicalId: 'Example',
      resourceType,
      stackName: 'test',
      region: 'us-east-1',
      properties: {},
      knownPhysicalId: name,
    };
    send
      .mockResolvedValueOnce(describeGroup)
      .mockRejectedValueOnce(notFound)
      .mockResolvedValueOnce(describeGroup)
      .mockResolvedValueOnce({
        Parameters: [{ ParameterName: 'x', ParameterValue: '1' }],
        Marker: 'page2',
      })
      .mockResolvedValueOnce({ Parameters: [{ ParameterName: 'y', ParameterValue: '2' }] })
      .mockResolvedValueOnce({ TagList: [] })
      .mockRejectedValueOnce(notFound);
    expect(await provider().import(input)).toEqual({
      physicalId: name,
      attributes: { [key]: name, [group + 'Arn']: arn },
    });
    expect(await provider().import(input)).toBeNull();
    expect(await provider().readCurrentState(name, 'Example', resourceType)).toMatchObject({
      ...props,
      [key]: name,
      Parameters: { x: '1', y: '2' },
    });
    expect(send.mock.calls[4]![0].input).toMatchObject({
      [key]: name,
      Source: 'user',
      Marker: 'page2',
    });
    expect(await provider().readCurrentState(name, 'Example', resourceType)).toBe(
      RESOURCE_NOT_FOUND
    );
  });
});
