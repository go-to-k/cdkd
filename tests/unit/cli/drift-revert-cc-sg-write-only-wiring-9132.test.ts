import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const writeOnlyLookup = vi.hoisted(() => ({ value: undefined as ReadonlySet<string> | undefined }));
vi.mock('../../../src/provisioning/write-only-properties.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...actual,
    tryGetTopLevelWriteOnlyProperties: vi.fn(async () => writeOnlyLookup.value),
  };
});

import { applyRevertUpdate } from '../../../src/cli/commands/drift/revert-apply.js';
import type { ApplyRevertUpdateArgs } from '../../../src/cli/commands/drift/revert-outcome.js';
import type { ResourceState } from '../../../src/types/state.js';

const SG = 'AWS::EC2::SecurityGroup';
const GROUP = 'sg-0123456789abcdef0';
const rule = (port: number, description: string) => ({
  IpProtocol: 'tcp',
  FromPort: port,
  ToPort: port,
  CidrIp: '10.0.0.0/16',
  Description: description,
});
const EGRESS = [{ IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '0.0.0.0/0' }];

function harness() {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const update = vi.fn(async () => ({ physicalId: GROUP, wasReplaced: false }));
  const stateResource = {
    physicalId: GROUP,
    resourceType: SG,
    provisionedBy: 'cc-api',
    properties: { GroupDescription: 'a', SecurityGroupIngress: [rule(443, 'recorded')] },
    attributes: {},
    dependencies: [],
  } as unknown as ResourceState;
  const egressRule = {
    physicalId: 'sgr-0123456789abcdef0',
    resourceType: 'AWS::EC2::SecurityGroupEgress',
    provisionedBy: 'sdk',
    properties: { GroupId: GROUP, ...EGRESS[0] },
    attributes: {},
    dependencies: ['Sg'],
  };
  const args = {
    logger,
    tally: { totalFailed: 0, totalUnsupported: 0, totalSucceeded: 0, totalUnresolvable: 0, reverted: [] },
    report: {
      stackName: 'MyStack',
      region: 'us-east-1',
      state: { resources: { Sg: stateResource, AEgress: egressRule } },
    },
    narrowedByLogicalId: new Map(),
    reRecordedByLogicalId: new Map(),
    settledByRevert: new Map(),
    outcome: {
      kind: 'drifted',
      logicalId: 'Sg',
      resourceType: SG,
      changes: [],
      awsProperties: {
        GroupDescription: 'a',
        SecurityGroupIngress: [rule(443, 'by-hand')],
        SecurityGroupEgress: EGRESS,
      },
      uncertifiedPaths: [],
    },
    stateResource,
    provider: { create: vi.fn(), update, delete: vi.fn() },
    secrets: new Map<string, string>(),
    revertBaseline: stateResource.properties,
    newProperties: {
      GroupDescription: 'a',
      SecurityGroupIngress: [rule(443, 'recorded')],
      SecurityGroupEgress: EGRESS,
    },
  } as unknown as ApplyRevertUpdateArgs;
  return { args, logger, update };
}

const warned = (logger: { warn: ReturnType<typeof vi.fn> }): string =>
  logger.warn.mock.calls.map((c) => String(c[0])).join('\n');

describe("drift --revert hands the type's write-only keys to the Cloud Control security group guard (go-to-k/cdkd#9132)", () => {
  beforeEach(() => {
    writeOnlyLookup.value = undefined;
  });

  it('an ingress revert beside a standalone egress rule reaches the update once the write-only keys are known', async () => {
    writeOnlyLookup.value = new Set(['SecurityGroupIngress']);
    const h = harness();
    await applyRevertUpdate(h.args);
    expect(warned(h.logger)).not.toContain('replaces the whole list');
    expect(h.update).toHaveBeenCalledTimes(1);
  });

  it('an unknown write-only set refuses it before the update', async () => {
    const h = harness();
    await applyRevertUpdate(h.args);
    expect(warned(h.logger)).toContain('its SecurityGroupEgress would be sent,');
    expect(h.update).not.toHaveBeenCalled();
  });
});
