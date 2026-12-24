import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { ccSend, latticeSend, latticeClient, warn } = vi.hoisted(() => ({
  ccSend: vi.fn(),
  latticeSend: vi.fn(),
  latticeClient: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: ccSend, config: { region: () => Promise.resolve('us-west-2') } },
    cloudFormation: {
      send: () =>
        Promise.resolve({
          Schema: JSON.stringify({
            createOnlyProperties: [],
            writeOnlyProperties: [],
            readOnlyProperties: [],
          }),
        }),
    },
  }),
}));

vi.mock('@aws-sdk/client-vpc-lattice', () => ({
  VPCLatticeClient: class {
    constructor(config: unknown) {
      latticeClient(config);
    }
    send = latticeSend;
    destroy = vi.fn();
  },
  ListTargetsCommand: class {
    constructor(readonly input: Record<string, unknown>) {}
  },
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), child: () => child };
  return { getLogger: () => child };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { CC_SILENT_NOOP_TAG } from '../../../src/provisioning/cloud-control/unapplied-update.js';

const TYPE = 'AWS::VpcLattice::TargetGroup';
const ARN = 'arn:aws:vpc-lattice:us-west-2:123456789012:targetgroup/tg-0123456789abcdef0';
const KEPT = { Id: '10.0.0.1', Port: 80 };
const TAKEN_OFF = { Id: '10.0.0.2', Port: 80 };

function serve(live: Record<string, unknown>): void {
  ccSend.mockImplementation(async (command: { constructor: { name: string } }) => {
    switch (command.constructor.name) {
      case 'UpdateResourceCommand':
        return { ProgressEvent: { RequestToken: 'tok', OperationStatus: 'IN_PROGRESS' } };
      case 'GetResourceRequestStatusCommand':
        return { ProgressEvent: { OperationStatus: 'SUCCESS' } };
      case 'GetResourceCommand':
        return { ResourceDescription: { Properties: JSON.stringify(live) } };
      default:
        return {};
    }
  });
}

const status = (target: { Id: string; Port: number }, state: string) => ({
  id: target.Id,
  port: target.Port,
  status: state,
});

const takeOff = (context?: { desiredFromAwsReadback: true }) =>
  new CloudControlProvider().update(
    'Tg',
    ARN,
    TYPE,
    { Targets: [KEPT] },
    { Targets: [KEPT, TAKEN_OFF] },
    context
  );
const warned = (): string => warn.mock.calls.map((call) => String(call[0])).join('\n');

describe('a VPC Lattice target AWS is still draining (go-to-k/cdkd#9083)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearCreateOnlyPropertiesCache();
    serve({ Arn: ARN, Targets: [KEPT, TAKEN_OFF] });
    latticeSend.mockResolvedValue({
      items: [status(KEPT, 'HEALTHY'), status(TAKEN_OFF, 'DRAINING')],
    });
  });

  it('counts as taken off by a revert', async () => {
    const result = await takeOff({ desiredFromAwsReadback: true });
    expect(result.leftUnsettled).toBeUndefined();
    expect(warned()).not.toContain(CC_SILENT_NOOP_TAG);
  });

  it('counts as taken off by a deploy', async () => {
    const result = await takeOff();
    expect(result.leftUnsettled).toBeUndefined();
    expect(result.effectiveProperties).toBeUndefined();
    expect(warned()).not.toContain(CC_SILENT_NOOP_TAG);
    expect(latticeClient).toHaveBeenCalledWith(expect.objectContaining({ region: 'us-west-2' }));
  });

  it('is found on a later page', async () => {
    latticeSend
      .mockResolvedValueOnce({ items: [status(KEPT, 'HEALTHY')], nextToken: 'next' })
      .mockResolvedValueOnce({ items: [status(TAKEN_OFF, 'DRAINING')] });
    await takeOff({ desiredFromAwsReadback: true });
    expect(latticeSend.mock.calls[1]![0].input).toMatchObject({ nextToken: 'next' });
  });

  it.each([
    ['is still registered', { items: [status(KEPT, 'HEALTHY'), status(TAKEN_OFF, 'UNUSED')] }],
    ['drains on another port', { items: [{ id: TAKEN_OFF.Id, port: 81, status: 'DRAINING' }] }],
  ])('fails the revert where the target %s', async (_name, listed) => {
    latticeSend.mockResolvedValue(listed);
    await expect(takeOff({ desiredFromAwsReadback: true })).rejects.toThrow(CC_SILENT_NOOP_TAG);
  });

  it('fails the revert where the states cannot be read', async () => {
    latticeSend.mockRejectedValue(new Error('AccessDeniedException'));
    await expect(takeOff({ desiredFromAwsReadback: true })).rejects.toThrow(CC_SILENT_NOOP_TAG);
  });

  it('asks nothing where the read already shows the update', async () => {
    serve({ Arn: ARN, Targets: [KEPT] });
    await takeOff();
    expect(latticeSend).not.toHaveBeenCalled();
  });

  it('is not in what drift compares or a snapshot stores', async () => {
    const read = await new CloudControlProvider().readCurrentState(ARN, 'Tg', TYPE, {
      Targets: [KEPT],
    });
    expect(read).toMatchObject({ Targets: [KEPT] });
  });

  it('leaves an empty list where every target drains', async () => {
    latticeSend.mockResolvedValue({
      items: [status(KEPT, 'DRAINING'), status(TAKEN_OFF, 'DRAINING')],
    });
    const read = await new CloudControlProvider().readCurrentState(ARN, 'Tg', TYPE, {});
    expect(read).toMatchObject({ Targets: [] });
  });

  it.each([
    ['a group without targets', TYPE, { Targets: [] }],
    ['another type', 'AWS::Demo::Group', { Targets: [KEPT] }],
  ])('asks nothing for %s', async (_name, type, live) => {
    serve(live);
    await new CloudControlProvider().readCurrentState(ARN, 'Tg', type, {});
    expect(latticeSend).not.toHaveBeenCalled();
  });
});
