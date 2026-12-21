import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { GetResourceCommand, UpdateResourceCommand } from '@aws-sdk/client-cloudcontrol';

const mockCcSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCcSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: vi.fn() },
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

// go-to-k/cdkd#6581: the shared-read case needs a nested create-only gap; every
// other case runs with none.
let createOnlyPaths: string[][] = [];
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>()),
  getCreateOnlyPropertyPaths: () => Promise.resolve(createOnlyPaths),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { withCcReadBackEmptyKeyRemovals } from '../../../src/provisioning/cc-read-back-empty-keys.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

const TYPE = 'AWS::ImageBuilder::InfrastructureConfiguration';
const CHANGE: JsonPatchOp[] = [{ op: 'add', path: '/InstanceTypes', value: ['t3.small'] }];
const REMOVE_TAGS: JsonPatchOp = { op: 'remove', path: '/ResourceTags' };

describe('withCcReadBackEmptyKeyRemovals (go-to-k/cdkd#6569)', () => {
  it('removes a read-back empty ResourceTags the template does not declare', () => {
    const out = withCcReadBackEmptyKeyRemovals(
      TYPE,
      CHANGE,
      { Name: 'infra' },
      {
        Name: 'infra',
        ResourceTags: {},
      }
    );
    expect(out).toEqual([...CHANGE, REMOVE_TAGS]);
  });

  it('removes it when the desired bag holds the read-back empty value too (drift --revert)', () => {
    expect(
      withCcReadBackEmptyKeyRemovals(TYPE, CHANGE, { ResourceTags: {} }, { ResourceTags: {} })
    ).toEqual([...CHANGE, REMOVE_TAGS]);
  });

  it('treats an empty list read-back as empty', () => {
    expect(withCcReadBackEmptyKeyRemovals(TYPE, CHANGE, {}, { ResourceTags: [] })).toEqual([
      ...CHANGE,
      REMOVE_TAGS,
    ]);
  });

  it('adds no remove when the live model lacks the key (a missing-path remove fails the patch)', () => {
    const out = withCcReadBackEmptyKeyRemovals(TYPE, CHANGE, {}, { Name: 'infra' });
    expect(out).toBe(CHANGE);
  });

  it('keeps a non-empty live value', () => {
    const out = withCcReadBackEmptyKeyRemovals(TYPE, CHANGE, {}, { ResourceTags: { a: 'b' } });
    expect(out).toBe(CHANGE);
  });

  it('keeps the request when the desired bag declares a non-empty value', () => {
    const out = withCcReadBackEmptyKeyRemovals(
      TYPE,
      CHANGE,
      { ResourceTags: { a: 'b' } },
      { ResourceTags: {} }
    );
    expect(out).toBe(CHANGE);
  });

  it('leaves an op the patch already has on the key as written', () => {
    const patch: JsonPatchOp[] = [
      ...CHANGE,
      { op: 'add', path: '/ResourceTags', value: { a: 'b' } },
    ];
    const out = withCcReadBackEmptyKeyRemovals(
      TYPE,
      patch,
      { ResourceTags: { a: 'b' } },
      { ResourceTags: {} }
    );
    expect(out).toBe(patch);
  });

  it('turns a replace OF an empty map into a remove (revert of a {} baseline over tags added out of band)', () => {
    const patch: JsonPatchOp[] = [...CHANGE, { op: 'add', path: '/ResourceTags', value: {} }];
    expect(
      withCcReadBackEmptyKeyRemovals(TYPE, patch, { ResourceTags: {} }, { ResourceTags: { a: 'b' } })
    ).toEqual([...CHANGE, REMOVE_TAGS]);
  });

  it('drops an add OF an empty map when the live model lacks the key', () => {
    const patch: JsonPatchOp[] = [...CHANGE, { op: 'add', path: '/ResourceTags', value: [] }];
    expect(withCcReadBackEmptyKeyRemovals(TYPE, patch, { ResourceTags: [] }, {})).toEqual(CHANGE);
  });

  it('returns the same array for an unlisted type, an empty patch, or no live model', () => {
    expect(
      withCcReadBackEmptyKeyRemovals('AWS::Logs::LogGroup', CHANGE, {}, { ResourceTags: {} })
    ).toBe(CHANGE);
    const empty: JsonPatchOp[] = [];
    expect(withCcReadBackEmptyKeyRemovals(TYPE, empty, {}, { ResourceTags: {} })).toBe(empty);
    expect(withCcReadBackEmptyKeyRemovals(TYPE, CHANGE, {}, undefined)).toBe(CHANGE);
  });

  it('does not list the empty read-backs measured to update fine', () => {
    const out = withCcReadBackEmptyKeyRemovals(
      TYPE,
      CHANGE,
      {},
      { Tags: {}, SecurityGroupIds: [], Logging: { S3Logs: {} } }
    );
    expect(out).toBe(CHANGE);
  });
});

describe('withCcReadBackEmptyKeyRemovals: DataSync task (go-to-k/cdkd#6676)', () => {
  const TASK = 'AWS::DataSync::Task';
  const VERIFY: JsonPatchOp[] = [{ op: 'add', path: '/Options/VerifyMode', value: 'NONE' }];

  it('removes the read-back empty Schedule of a task created without one', () => {
    expect(
      withCcReadBackEmptyKeyRemovals(TASK, VERIFY, { Name: 't' }, { Name: 't', Schedule: {} })
    ).toEqual([...VERIFY, { op: 'remove', path: '/Schedule' }]);
  });

  it('removes the read-back empty Name of a task created without one', () => {
    expect(
      withCcReadBackEmptyKeyRemovals(TASK, VERIFY, {}, { Name: '', Schedule: {} })
    ).toEqual([
      ...VERIFY,
      { op: 'remove', path: '/Name' },
      { op: 'remove', path: '/Schedule' },
    ]);
  });

  it('keeps a named task\'s Name', () => {
    expect(withCcReadBackEmptyKeyRemovals(TASK, VERIFY, { Name: 't' }, { Name: 't' })).toBe(
      VERIFY
    );
  });

  it('keeps a scheduled task as it is', () => {
    const live = { Schedule: { ScheduleExpression: 'rate(1 day)' } };
    expect(withCcReadBackEmptyKeyRemovals(TASK, VERIFY, live, live)).toBe(VERIFY);
  });

  it('sends a revert to an empty Name over a live name as written (a remove keeps the name)', () => {
    const patch: JsonPatchOp[] = [{ op: 'add', path: '/Name', value: '' }];
    expect(withCcReadBackEmptyKeyRemovals(TASK, patch, { Name: '' }, { Name: 'oob' })).toBe(
      patch
    );
  });

  it('turns a replace OF an empty Name into a remove while the live Name is empty too', () => {
    const patch: JsonPatchOp[] = [{ op: 'add', path: '/Name', value: '' }];
    expect(withCcReadBackEmptyKeyRemovals(TASK, patch, { Name: '' }, { Name: '' })).toEqual([
      { op: 'remove', path: '/Name' },
    ]);
  });
});

describe('withCcReadBackEmptyKeyRemovals: WAFv2 sets and rule groups (go-to-k/cdkd#7262)', () => {
  // The read models measured for each type created without a Description.
  const CASES: ReadonlyArray<[string, JsonPatchOp, Record<string, unknown>]> = [
    [
      'AWS::WAFv2::IPSet',
      { op: 'add', path: '/Addresses', value: ['192.0.2.0/24', '198.51.100.0/24'] },
      { Name: 'ips', Scope: 'REGIONAL', Description: '', Addresses: ['192.0.2.0/24'] },
    ],
    [
      'AWS::WAFv2::RegexPatternSet',
      { op: 'add', path: '/RegularExpressionList', value: ['^/admin', '^/debug'] },
      { Name: 'rx', Scope: 'REGIONAL', Description: '', RegularExpressionList: ['^/admin'] },
    ],
    [
      'AWS::WAFv2::RuleGroup',
      { op: 'add', path: '/Rules/0/Statement/GeoMatchStatement/CountryCodes', value: ['KP', 'IR'] },
      { Name: 'rg', Scope: 'REGIONAL', Capacity: 10, Description: '' },
    ],
  ];

  it.each(CASES)('%s: removes the read-back empty Description', (type, change, live) => {
    expect(withCcReadBackEmptyKeyRemovals(type, [change], { Name: live['Name'] }, live)).toEqual([
      change,
      { op: 'remove', path: '/Description' },
    ]);
  });

  it.each(CASES)('%s: removes it on a drift --revert whose desired bag holds the empty value', (type, change, live) => {
    expect(withCcReadBackEmptyKeyRemovals(type, [change], live, live)).toEqual([
      change,
      { op: 'remove', path: '/Description' },
    ]);
  });

  it.each(CASES)('%s: keeps a declared Description', (type, change, live) => {
    const described = { ...live, Description: 'ips v1' };
    const patch = [change];
    expect(withCcReadBackEmptyKeyRemovals(type, patch, described, described)).toBe(patch);
  });
});

describe('CloudControlProvider.update wiring (go-to-k/cdkd#6569)', () => {
  let sentPatch: JsonPatchOp[] | undefined;

  beforeEach(() => {
    mockCcSend.mockReset();
    sentPatch = undefined;
    mockCcSend.mockImplementation((command: unknown) => {
      if (command instanceof GetResourceCommand) {
        return Promise.resolve({
          ResourceDescription: {
            Properties: JSON.stringify({
              Name: 'infra',
              InstanceTypes: ['t3.micro'],
              ResourceTags: {},
              Tags: {},
            }),
          },
        });
      }
      if (command instanceof UpdateResourceCommand) {
        sentPatch = JSON.parse(command.input.PatchDocument as string) as JsonPatchOp[];
        // The patch is what this asserts; ending the update here is enough.
        return Promise.reject(new Error('stop after UpdateResource'));
      }
      return Promise.reject(new Error(`unexpected command ${String(command)}`));
    });
  });

  const getResourceCalls = (): number =>
    mockCcSend.mock.calls.filter(([c]) => c instanceof GetResourceCommand).length;

  // #8779: exercise the request for both Image Builder tag maps. A deploy
  // omits the map, while drift replay can carry the read handler's empty map.
  describe.each([
    [TYPE, 'ResourceTags'],
    ['AWS::ImageBuilder::ImagePipeline', 'ImageTags'],
  ])('%s empty tag map', (type, key) => {
    it.each([
      { replay: false, tags: {} },
      { replay: true, tags: {} },
      { replay: false, tags: { Project: 'keep' } },
      { replay: false, tags: undefined },
    ])('replay=$replay live=$tags', async ({ replay, tags }) => {
      const current = { Name: 'example', Description: 'before', [key]: tags };
      mockCcSend.mockResolvedValueOnce({
        ResourceDescription: { Properties: JSON.stringify(current) },
      });
      const previous = replay ? current : { Name: 'example', Description: 'before' };
      await expect(
        new CloudControlProvider().update(
          'Example',
          'example',
          type,
          { ...previous, Description: 'after' },
          previous,
          { desiredFromAwsReadback: replay }
        )
      ).rejects.toThrow('stop after UpdateResource');
      expect(getResourceCalls()).toBe(1);
      expect(sentPatch).toEqual([
        { op: 'add', path: '/Description', value: 'after' },
        ...(tags && Object.keys(tags).length === 0 ? [{ op: 'remove', path: '/' + key }] : []),
      ]);
    });
  });

  it('reads the live model for a listed type and sends the remove', async () => {
    await new CloudControlProvider()
      .update(
        'Infra',
        'arn:aws:imagebuilder:us-east-1:123456789012:infrastructure-configuration/infra',
        TYPE,
        { Name: 'infra', InstanceTypes: ['t3.small'] },
        { Name: 'infra', InstanceTypes: ['t3.micro'] }
      )
      .catch(() => undefined);

    expect(getResourceCalls()).toBe(1);
    expect(sentPatch).toEqual([
      { op: 'add', path: '/InstanceTypes', value: ['t3.small'] },
      REMOVE_TAGS,
    ]);
  });

  it('works on drift --revert, whose desired bag carries the read-back empty map', async () => {
    await new CloudControlProvider()
      .update(
        'Infra',
        'arn:aws:imagebuilder:us-east-1:123456789012:infrastructure-configuration/infra',
        TYPE,
        { Name: 'infra', InstanceTypes: ['t3.micro'], ResourceTags: {} },
        { Name: 'infra', InstanceTypes: ['t3.large'], ResourceTags: {} },
        { desiredFromAwsReadback: true }
      )
      .catch(() => undefined);

    expect(sentPatch).toContainEqual(REMOVE_TAGS);
  });

  it('sends no UpdateResource when the only op set an empty map the live model lacks', async () => {
    mockCcSend.mockImplementation((command: unknown) =>
      command instanceof GetResourceCommand
        ? Promise.resolve({
            ResourceDescription: { Properties: JSON.stringify({ Name: 'infra' }) },
          })
        : Promise.reject(new Error(`unexpected command ${String(command)}`))
    );
    const result = await new CloudControlProvider().update(
      'Infra',
      'arn:aws:imagebuilder:us-east-1:123456789012:infrastructure-configuration/infra',
      TYPE,
      { Name: 'infra', ResourceTags: {} },
      { Name: 'infra' }
    );
    expect(result).toMatchObject({ wasReplaced: false, sentNothing: true });
    expect(
      mockCcSend.mock.calls.some(([c]) => c instanceof UpdateResourceCommand)
    ).toBe(false);
  });

  it('shares one GetResource with the nested gap carry (go-to-k/cdkd#6581)', async () => {
    createOnlyPaths = [['InstanceMetadataOptions', 'HttpEndpoint']];
    mockCcSend.mockImplementation((command: unknown) => {
      if (command instanceof GetResourceCommand) {
        return Promise.resolve({
          ResourceDescription: {
            Properties: JSON.stringify({
              Name: 'infra',
              ResourceTags: {},
              InstanceMetadataOptions: { HttpEndpoint: 'enabled', HttpTokens: 'optional' },
            }),
          },
        });
      }
      if (command instanceof UpdateResourceCommand) {
        sentPatch = JSON.parse(command.input.PatchDocument as string) as JsonPatchOp[];
        return Promise.reject(new Error('stop after UpdateResource'));
      }
      return Promise.reject(new Error(`unexpected command ${String(command)}`));
    });
    try {
      await new CloudControlProvider()
        .update(
          'Infra',
          'arn:aws:imagebuilder:us-east-1:123456789012:infrastructure-configuration/infra',
          TYPE,
          { Name: 'infra', InstanceMetadataOptions: { HttpTokens: 'required' } },
          { Name: 'infra', InstanceMetadataOptions: { HttpTokens: 'optional' } }
        )
        .catch(() => undefined);
    } finally {
      createOnlyPaths = [];
    }

    expect(getResourceCalls()).toBe(1);
    expect(sentPatch).toContainEqual(REMOVE_TAGS);
    expect(sentPatch).toContainEqual({
      op: 'add',
      path: '/InstanceMetadataOptions',
      value: { HttpTokens: 'required', HttpEndpoint: 'enabled' },
    });
  });

  // go-to-k/cdkd#8078: every type now reads once before the send (the
  // undeclared-empty pass in sendWithEmptyKeyRetry), shared with this table's.
  it('sends one GetResource, before the send, for an unlisted type', async () => {
    await new CloudControlProvider()
      .update(
        'Group',
        'my-group',
        'AWS::Logs::LogGroup',
        { LogGroupName: 'my-group', RetentionInDays: 7 },
        { LogGroupName: 'my-group', RetentionInDays: 1 }
      )
      .catch(() => undefined);

    expect(getResourceCalls()).toBe(1);
    expect(sentPatch).toEqual([{ op: 'add', path: '/RetentionInDays', value: 7 }]);
  });
});
