/**
 * go-to-k/cdkd#9041: a Cloud WAN attachment's write-only NatGatewayRules leaves only together with
 * NatGatewaySupport.
 */
import { describe, it, expect } from 'vite-plus/test';
import { findCcWriteOnlyRemovalRefusals } from '../../../src/provisioning/cc-write-only-removals.js';
import { classifyCcRemovals } from '../../../src/deployment/rollback-executor/replay-cc-removal-keep.js';
import {
  NAT_GATEWAY_ATTACHMENT_TYPES,
  withNatGatewayRulesRemoved,
} from '../../../src/provisioning/cc-switch-removals.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

const TYPES = [
  'AWS::NetworkManager::ConnectAttachment',
  'AWS::NetworkManager::DirectConnectGatewayAttachment',
  'AWS::NetworkManager::SiteToSiteVpnAttachment',
  'AWS::NetworkManager::VpcAttachment',
];
const RECORDED = {
  CoreNetworkId: 'core-network-1',
  NatGatewaySupport: 'ENABLE',
  NatGatewayRules: [{ RuleNumber: 100, MatchSourceCidr: '10.0.0.0/16', NatCidr: '100.64.0.0/24' }],
};

function refused(
  type: string,
  desired: Record<string, unknown>,
  recorded: Record<string, unknown> = RECORDED,
  unsettled: string[] = []
): string[] {
  const change: ResourceChange = {
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: type,
    desiredProperties: desired,
    propertyChanges: [...new Set([...Object.keys(recorded), ...unsettled])]
      .filter((path) => unsettled.includes(path) || desired[path] !== recorded[path])
      .map((path) => ({
        path,
        oldValue: recorded[path],
        newValue: desired[path],
        requiresReplacement: false,
      })),
  };
  return findCcWriteOnlyRemovalRefusals({
    changes: new Map([['R', change]]),
    stateResources: {
      R: {
        physicalId: 'p',
        resourceType: type,
        attributes: {},
        dependencies: [],
        provisionedBy: 'cc-api',
        properties: recorded,
        ...(unsettled.length > 0 && { unsettledProperties: unsettled }),
      } as ResourceState,
    },
    routesToCloudControl: () => true,
  }).map((r) => r.property);
}

describe.each(TYPES)('%s NatGatewayRules removal (go-to-k/cdkd#9041)', (type) => {
  const base = { CoreNetworkId: RECORDED.CoreNetworkId };

  it('is allowed when NatGatewaySupport is removed with it', () => {
    expect(refused(type, base)).toEqual([]);
    expect(refused(type, { ...base, NatGatewaySupport: { Ref: 'AWS::NoValue' } })).toEqual([]);
  });

  it.each(['ENABLE', 'DISABLE'])('is refused while NatGatewaySupport stays %s', (support) => {
    expect(refused(type, { ...base, NatGatewaySupport: support })).toEqual(['NatGatewayRules']);
  });

  it('leaves a removal of NatGatewaySupport alone to AWS to refuse', () => {
    expect(refused(type, { ...base, NatGatewayRules: RECORDED.NatGatewayRules })).toEqual([]);
  });

  it('reads what only a failed update sent like a record', () => {
    const both = ['NatGatewayRules', 'NatGatewaySupport'];
    const after = (desired: Record<string, unknown>, unsettled = both) =>
      refused(type, { ...base, ...desired }, base, unsettled);
    expect(after({ NatGatewaySupport: 'ENABLE' })).toEqual(['NatGatewayRules']);
    expect(after({ NatGatewaySupport: 'DISABLE' })).toEqual(['NatGatewayRules']);
    expect(after({})).toEqual([]);
    expect(after({}, ['NatGatewaySupport'])).toEqual([]);
  });

  it('decides the rollback revert of an addition alike', () => {
    const keptBack = (restored: Record<string, unknown>) =>
      classifyCcRemovals(type, restored, RECORDED, undefined, [], true).keep;
    expect(keptBack(base)).not.toContain('NatGatewayRules');
    expect(keptBack({ ...base, NatGatewaySupport: 'ENABLE' })).toContain('NatGatewayRules');
  });
});

describe('Cognito EnabledMfas beside a declared MfaConfiguration (go-to-k/cdkd#9041)', () => {
  it('is refused too when only a failed update sent it', () => {
    const pool = (desired: Record<string, unknown>) =>
      refused('AWS::Cognito::UserPool', desired, {}, ['EnabledMfas', 'MfaConfiguration']);
    expect(pool({ MfaConfiguration: 'OPTIONAL' })).toEqual(['EnabledMfas']);
    expect(pool({})).toEqual([]);
  });

  it('leaves a write-only key of another type to the retry', () => {
    expect(refused('AWS::Backup::BackupVault', {}, {}, ['LockConfiguration'])).toEqual([]);
  });
});

describe('withNatGatewayRulesRemoved (go-to-k/cdkd#9041)', () => {
  const type = 'AWS::NetworkManager::VpcAttachment';
  const patch: JsonPatchOp[] = [{ op: 'remove', path: '/NatGatewaySupport' }];
  const send = (
    previous: Record<string, unknown>,
    desired: Record<string, unknown>,
    resourceType = type
  ) => withNatGatewayRulesRemoved(resourceType, 'p', patch, previous, desired);

  it('covers exactly the types whose row allows the removal', () => {
    expect([...NAT_GATEWAY_ATTACHMENT_TYPES].sort()).toEqual([...TYPES].sort());
  });

  it('sends the empty rule list when both properties leave', () => {
    expect(send(RECORDED, {})).toEqual([
      ...patch,
      { op: 'add', path: '/NatGatewayRules', value: [] },
    ]);
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['the rules stay', RECORDED, { NatGatewayRules: RECORDED.NatGatewayRules }],
    ['the support stays', RECORDED, { NatGatewaySupport: 'DISABLE' }],
    ['the support was off with no rules', { NatGatewaySupport: 'DISABLE' }, {}],
    ['the support is on with no rules in the record', { NatGatewaySupport: 'ENABLE' }, {}],
    ['no support was recorded', { NatGatewayRules: RECORDED.NatGatewayRules }, {}],
  ])('adds nothing when %s', (_label, previous, desired) => {
    expect(send(previous, desired)).toBe(patch);
  });

  it.each<[string, Record<string, unknown>]>([
    ['rules the plan guard accepts in any shape', { NatGatewaySupport: 'ENABLE', NatGatewayRules: '***' }],
    ['rules kept while the support is off', { ...RECORDED, NatGatewaySupport: 'DISABLE' }],
  ])('sends the empty rule list for %s', (_label, previous) => {
    expect(send(previous, {})).toEqual([
      ...patch,
      { op: 'add', path: '/NatGatewayRules', value: [] },
    ]);
  });

  it('leaves another type alone', () => {
    expect(send(RECORDED, {}, 'AWS::EC2::NatGateway')).toBe(patch);
  });
});
