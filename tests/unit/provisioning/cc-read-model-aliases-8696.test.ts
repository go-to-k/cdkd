/**
 * go-to-k/cdkd#8696: an AutoScalingGroup's deprecated singular
 * `NotificationConfiguration` reads back from Cloud Control as an entry of
 * `NotificationConfigurations`. Its removal was refused by the read-model
 * omission guard, and a changed value was sent alone, which AWS added beside
 * the old one. CloudFormation removes or replaces the notification.
 */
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
import { withCcReadModelAliasOps } from '../../../src/provisioning/cc-read-model-aliases.js';
import { findCcWriteOnlyRemovalRefusals } from '../../../src/provisioning/cc-write-only-removals.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import type { ResourceChange } from '../../../src/types/state.js';

const ASG = 'AWS::AutoScaling::AutoScalingGroup';
const ONE = { TopicARN: 'arn:aws:sns:us-east-1:123456789012:one', NotificationTypes: ['autoscaling:EC2_INSTANCE_LAUNCH'] };
const TWO = { TopicARN: 'arn:aws:sns:us-east-1:123456789012:two', NotificationTypes: ['autoscaling:EC2_INSTANCE_TERMINATE'] };
const BASE = { MinSize: '0', MaxSize: '1' };
const REMOVE_PLURAL: JsonPatchOp = { op: 'remove', path: '/NotificationConfigurations' };

describe('withCcReadModelAliasOps (go-to-k/cdkd#8696)', () => {
  it('removes the read-back plural with a removed singular the template had', () => {
    const patch: JsonPatchOp[] = [{ op: 'remove', path: '/NotificationConfiguration' }];
    expect(
      withCcReadModelAliasOps(ASG, patch, { NotificationConfiguration: ONE }, {})
    ).toEqual([...patch, REMOVE_PLURAL]);
  });

  it('removes the read-back plural with a changed singular, so the old entry does not stay beside it', () => {
    const patch: JsonPatchOp[] = [{ op: 'add', path: '/NotificationConfiguration', value: TWO }];
    expect(
      withCcReadModelAliasOps(ASG, patch, { NotificationConfiguration: ONE }, { NotificationConfiguration: TWO })
    ).toEqual([...patch, REMOVE_PLURAL]);
    const member: JsonPatchOp[] = [{ op: 'add', path: '/NotificationConfiguration/TopicARN', value: 'x' }];
    expect(withCcReadModelAliasOps(ASG, member, { NotificationConfiguration: ONE }, {})).toEqual([
      ...member,
      REMOVE_PLURAL,
    ]);
  });

  it('re-sends the declared plural when the singular goes beside it', () => {
    const patch: JsonPatchOp[] = [{ op: 'remove', path: '/NotificationConfiguration' }];
    expect(
      withCcReadModelAliasOps(
        ASG,
        patch,
        { NotificationConfiguration: ONE, NotificationConfigurations: [TWO] },
        { NotificationConfigurations: [TWO] }
      )
    ).toEqual([...patch, { op: 'add', path: '/NotificationConfigurations', value: [TWO] }]);
  });

  it('sends a declared singular the patch leaves alone beside an op on the plural', () => {
    const declared = { NotificationConfiguration: ONE };
    for (const op of [
      { op: 'add', path: '/NotificationConfigurations', value: [TWO] },
      { op: 'remove', path: '/NotificationConfigurations' },
    ] as JsonPatchOp[]) {
      expect(withCcReadModelAliasOps(ASG, [op], declared, declared)).toEqual([
        op,
        { op: 'add', path: '/NotificationConfiguration', value: ONE },
      ]);
    }
  });

  it('leaves a newly declared singular, a patch already on the plural, a prefix-named key and other types alone', () => {
    const add: JsonPatchOp[] = [{ op: 'add', path: '/NotificationConfiguration', value: ONE }];
    expect(withCcReadModelAliasOps(ASG, add, {}, { NotificationConfiguration: ONE })).toBe(add);
    const both: JsonPatchOp[] = [
      { op: 'remove', path: '/NotificationConfiguration' },
      { op: 'add', path: '/NotificationConfigurations', value: [TWO] },
    ];
    expect(withCcReadModelAliasOps(ASG, both, { NotificationConfiguration: ONE }, {})).toBe(both);
    const other: JsonPatchOp[] = [{ op: 'add', path: '/MaxSize', value: '2' }];
    expect(withCcReadModelAliasOps(ASG, other, { NotificationConfiguration: ONE }, {})).toBe(other);
    const removed: JsonPatchOp[] = [{ op: 'remove', path: '/NotificationConfiguration' }];
    expect(
      withCcReadModelAliasOps('AWS::SNS::Topic', removed, { NotificationConfiguration: ONE }, {})
    ).toBe(removed);
  });
});

describe('the removal guard defers to the alias (go-to-k/cdkd#8696)', () => {
  function refusals(observed: Record<string, unknown> | undefined) {
    const change: ResourceChange = {
      logicalId: 'Asg',
      changeType: 'UPDATE',
      resourceType: ASG,
      propertyChanges: [
        { path: 'NotificationConfiguration', oldValue: ONE, newValue: undefined, requiresReplacement: false },
      ],
    };
    const warned: string[] = [];
    const refused = findCcWriteOnlyRemovalRefusals({
      changes: new Map([['Asg', change]]),
      stateResources: {
        Asg: {
          physicalId: 'asg',
          resourceType: ASG,
          attributes: {},
          dependencies: [],
          provisionedBy: 'cc-api',
          properties: { ...BASE, NotificationConfiguration: ONE },
          ccReadModelOmittedKeys: ['NotificationConfiguration'],
          ...(observed !== undefined && { observedProperties: observed }),
        },
      },
      routesToCloudControl: () => true,
      onUnprovenReadbackOmission: (row) => warned.push(row.property),
    });
    return { refused, warned };
  }

  it('neither refuses nor warns on a removal the read-back proves omitted (the measured refusal)', () => {
    const proven = refusals({ ...BASE, NotificationConfigurations: [ONE] });
    expect(proven.refused).toEqual([]);
    expect(proven.warned).toEqual([]);
  });
});

describe('CloudControlProvider.update sends the alias removal through the plural (go-to-k/cdkd#8696)', () => {
  let sentPatch: JsonPatchOp[] | undefined;
  const live = { ...BASE, SuspendedProcesses: [], NotificationConfigurations: [ONE] };

  beforeEach(() => {
    mockCcSend.mockReset();
    sentPatch = undefined;
    mockCcSend.mockImplementation((command: unknown) => {
      if (command instanceof GetResourceCommand) {
        return Promise.resolve({ ResourceDescription: { Properties: JSON.stringify(live) } });
      }
      if (command instanceof UpdateResourceCommand) {
        sentPatch = JSON.parse(command.input.PatchDocument as string) as JsonPatchOp[];
        return Promise.reject(new Error('stop after UpdateResource'));
      }
      return Promise.reject(new Error(`unexpected command ${String(command)}`));
    });
  });

  const send = (desired: Record<string, unknown>, previous: Record<string, unknown>) =>
    new CloudControlProvider().update('Asg', 'asg', ASG, desired, previous).catch(() => undefined);

  it('removes NotificationConfigurations beside the removed singular', async () => {
    await send({ ...BASE }, { ...BASE, NotificationConfiguration: ONE });
    expect(sentPatch).toEqual(
      expect.arrayContaining([{ op: 'remove', path: '/NotificationConfiguration' }, REMOVE_PLURAL])
    );
  });

  it('removes NotificationConfigurations beside a changed singular', async () => {
    await send({ ...BASE, NotificationConfiguration: TWO }, { ...BASE, NotificationConfiguration: ONE });
    expect(sentPatch).toEqual(
      expect.arrayContaining([{ op: 'add', path: '/NotificationConfiguration', value: TWO }, REMOVE_PLURAL])
    );
  });

  it('sends the declared singular beside an added plural, so its notification stays', async () => {
    await send(
      { ...BASE, NotificationConfiguration: ONE, NotificationConfigurations: [TWO] },
      { ...BASE, NotificationConfiguration: ONE }
    );
    expect(sentPatch).toEqual(
      expect.arrayContaining([
        { op: 'add', path: '/NotificationConfigurations', value: [TWO] },
        { op: 'add', path: '/NotificationConfiguration', value: ONE },
      ])
    );
  });

  it('re-sends the declared plural when the singular is dropped beside it', async () => {
    await send(
      { ...BASE, NotificationConfigurations: [TWO] },
      { ...BASE, NotificationConfiguration: ONE, NotificationConfigurations: [TWO] }
    );
    expect(sentPatch).toEqual(
      expect.arrayContaining([{ op: 'add', path: '/NotificationConfigurations', value: [TWO] }])
    );
  });
});
