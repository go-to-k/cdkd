/**
 * Cloud Control reads an Auto Scaling group's `NotificationConfiguration` back as
 * `NotificationConfigurations`, so the deploy after a failed update has to look there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { ccSend, cfnSend, warned } = vi.hoisted(() => ({
  ccSend: vi.fn(),
  cfnSend: vi.fn(),
  warned: vi.fn(),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: ccSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: cfnSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: warned,
    error: vi.fn(),
    child: () => child,
  };
  return { getLogger: () => child };
});

import { withAliasesRead } from '../../../src/provisioning/cc-read-model-aliases.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { settleUnsettledPrevious } from '../../../src/deployment/unsettled-convergence.js';

type Bag = Record<string, unknown>;
type Op = { op: string; path: string; value?: unknown };
const TYPE = 'AWS::AutoScaling::AutoScalingGroup';
const ONE = { TopicARN: 'arn:aws:sns:us-east-1:123456789012:one', NotificationTypes: ['a', 'b'] };
const TWO = { TopicARN: 'arn:aws:sns:us-east-1:123456789012:two', NotificationTypes: ['a'] };
const BASE = { MinSize: '0', MaxSize: '1' };

/** The deploy after a failed update that touched NotificationConfiguration. */
async function retry(args: { recorded: Bag; desired: Bag; live: Bag[]; lands?: boolean }) {
  let live = args.live;
  const patches: Op[][] = [];
  ccSend.mockImplementation((command: { constructor: { name: string }; input: Bag }) => {
    switch (command.constructor.name) {
      case 'UpdateResourceCommand': {
        const ops = JSON.parse(String(command.input['PatchDocument'])) as Op[];
        patches.push(ops);
        const plural = ops.some(
          (op) => op.op === 'remove' && op.path === '/NotificationConfigurations'
        );
        const singular = ops.find((op) => op.path === '/NotificationConfiguration');
        if (args.lands !== false) {
          const added = singular?.op === 'remove' ? undefined : singular?.value;
          if (added !== undefined) live = [added as Bag];
          else if (plural) live = [];
        }
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
      }
      case 'GetResourceRequestStatusCommand':
        return Promise.resolve({
          ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'asg' },
        });
      default:
        return Promise.resolve({
          ResourceDescription: {
            Identifier: 'asg',
            Properties: JSON.stringify({ ...BASE, NotificationConfigurations: live }),
          },
        });
    }
  });
  const provider = new CloudControlProvider();
  provider.sleep = (ms: number) => {
    vi.setSystemTime(Date.now() + ms);
    return Promise.resolve();
  };
  const names = new Set(['NotificationConfiguration']);
  const recorded = { ...BASE, ...args.recorded };
  const desired = { ...BASE, ...args.desired };
  const previous = await settleUnsettledPrevious({
    provider,
    logicalId: 'Asg',
    physicalId: 'asg',
    resourceType: TYPE,
    recordedProperties: recorded,
    names,
    previous: recorded,
    desired,
  });
  const start = Date.now();
  const result = await provider.update('Asg', 'asg', TYPE, desired, previous, {
    unsettledProperties: names,
  });
  return { patches, live, result, waited: (Date.now() - start) / 1000 };
}

beforeEach(() => {
  warned.mockClear();
  vi.useFakeTimers({ toFake: ['Date'] });
  cfnSend.mockResolvedValue({ Schema: JSON.stringify({ properties: {} }) });
});
afterEach(() => {
  vi.useRealTimers();
});

const REMOVAL = [
  { op: 'remove', path: '/NotificationConfiguration' },
  { op: 'remove', path: '/NotificationConfigurations' },
];

describe('AutoScalingGroup NotificationConfiguration after a failed update', () => {
  it.each<[string, Bag]>([
    ['the failed update added it', {}],
    ['the failed update was removing it', { NotificationConfiguration: ONE }],
  ])('a template without it removes both spellings when %s', async (_label, recorded) => {
    const { patches, live, result } = await retry({ recorded, desired: {}, live: [ONE] });
    expect(patches).toEqual([REMOVAL]);
    expect(live).toEqual([]);
    expect(result.leftUnsettled).toBeUndefined();
  });

  it.each([
    ['had landed', [{ ...TWO, TopicARN: [TWO.TopicARN] }]],
    ['had not landed', [ONE]],
  ])('a change that %s is confirmed on the value AWS shows', async (_label, live) => {
    const done = await retry({
      recorded: { NotificationConfiguration: ONE },
      desired: { NotificationConfiguration: TWO },
      live,
    });
    expect(done.live).toEqual([TWO]);
    expect(done.waited).toBe(60);
    expect(done.result.leftUnsettled).toBeUndefined();
    expect(warned).not.toHaveBeenCalled();
  });

  it('a change AWS never applies stays unsettled, with a warning', async () => {
    const { result } = await retry({
      recorded: { NotificationConfiguration: ONE },
      desired: { NotificationConfiguration: TWO },
      live: [ONE],
      lands: false,
    });
    expect(result.leftUnsettled).toEqual(['NotificationConfiguration']);
    expect(warned).toHaveBeenCalledTimes(1);
  });

  it('a list with entries of others is not read as the singular one', () => {
    const read = (list: unknown) => withAliasesRead(TYPE, { NotificationConfigurations: list });
    expect(read([ONE])).toHaveProperty('NotificationConfiguration', ONE);
    expect(read([ONE, TWO])).not.toHaveProperty('NotificationConfiguration');
    expect(read([])).not.toHaveProperty('NotificationConfiguration');
    const other = { NotificationConfigurations: [ONE] };
    expect(withAliasesRead('AWS::SNS::Topic', other)).toBe(other);
  });
});
