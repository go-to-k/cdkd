import { describe, it, expect } from 'vite-plus/test';
import { buildDeletionDependencies } from '../../../src/deployment/deploy-engine/dependencies.js';
import type { StackState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#7208: a deploy removing a custom resource and a policy on its
 * handler's role deletes the custom resource first, even when the handler
 * and its role stay in the template (so only the stack's other records carry
 * the chain between the two).
 */
describe('buildDeletionDependencies: custom resource before its handler policy (#7208)', () => {
  it('orders the removed custom resource before the removed policy through kept records', () => {
    const state = {
      resources: {
        Role: { physicalId: 'role', resourceType: 'AWS::IAM::Role', properties: {} },
        Handler: {
          physicalId: 'fn',
          resourceType: 'AWS::Lambda::Function',
          properties: {},
          dependencies: ['Role'],
        },
        Grants: {
          physicalId: 'p',
          resourceType: 'AWS::IAM::Policy',
          properties: {},
          dependencies: ['Role'],
        },
        Cr: {
          physicalId: 'cr',
          resourceType: 'Custom::Thing',
          properties: {},
          dependencies: ['Handler'],
        },
      },
    } as unknown as StackState;
    const deps = buildDeletionDependencies(new Set(['Cr', 'Grants']), state, { debug: () => {} });
    // Grants is deleted after Cr.
    expect([...deps.get('Grants')!]).toEqual(['Cr']);
    expect([...deps.get('Cr')!]).toEqual([]);
  });
});

describe('buildDeletionDependencies: an unclaimed EIP after the NAT gateways (#7208)', () => {
  const rec = (resourceType: string, dependencies: string[] = [], properties = {}) => ({
    physicalId: resourceType,
    resourceType,
    properties,
    dependencies,
  });
  it('orders a free EIP after a removed NAT, and closes no cycle through a route', () => {
    const state = {
      resources: {
        NatEip: rec('AWS::EC2::EIP'),
        Nat: rec('AWS::EC2::NatGateway', ['NatEip']),
        Route: rec('AWS::EC2::Route', ['Nat']),
        Inst: rec('AWS::EC2::Instance', ['Route']),
        InstEip: rec('AWS::EC2::EIP', ['Inst'], { InstanceId: 'i-1' }),
        LateEip: rec('AWS::EC2::EIP', ['Nat']),
        FreeEip: rec('AWS::EC2::EIP'),
      },
    } as unknown as StackState;
    const ids = new Set(Object.keys(state.resources));
    const deps = buildDeletionDependencies(ids, state, { debug: () => {} });
    // `deps.get(x)` = what is deleted before x.
    expect(deps.get('FreeEip')!.has('Nat')).toBe(true);
    expect(deps.get('NatEip')!.has('Nat')).toBe(true);
    expect(deps.get('Nat')!.has('LateEip')).toBe(true);
    expect(deps.get('LateEip')!.has('Nat')).toBe(false);
    expect(deps.get('InstEip')!.has('Nat')).toBe(false);
  });
});
