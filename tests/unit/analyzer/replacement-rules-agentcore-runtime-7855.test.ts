import { describe, it, expect } from 'vite-plus/test';
import {
  ReplacementRulesRegistry,
  workloadIdentityTemplatePresenceToggled,
} from '../../../src/analyzer/replacement-rules.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { StackState } from '../../../src/types/state.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

/**
 * go-to-k/cdkd#7855 (measured us-east-1, 2026-12-08): adding or removing an
 * `AWS::BedrockAgentCore::Runtime`'s `WorkloadIdentityTemplateArn` replaces
 * the runtime, as CloudFormation does. `UpdateAgentRuntime` refuses the add,
 * and accepts an update omitting it while keeping the live template, which
 * an in-place update reported as success. A changed ARN updates in place.
 */
const RUNTIME = 'AWS::BedrockAgentCore::Runtime';
const T1 = 'arn:aws:iam::123456789012:workload-identity-template/t1';
const T2 = 'arn:aws:iam::123456789012:workload-identity-template/t2';

describe('ReplacementRulesRegistry — AgentCore Runtime WorkloadIdentityTemplateArn', () => {
  const registry = new ReplacementRulesRegistry();

  it('is classified explicitly', () => {
    expect(registry.isClassified(RUNTIME, 'WorkloadIdentityTemplateArn')).toBe(true);
  });

  it('REQUIRES replacement when the template is added', () => {
    expect(registry.requiresReplacement(RUNTIME, 'WorkloadIdentityTemplateArn', undefined, T1)).toBe(
      true
    );
  });

  it('REQUIRES replacement when the template is removed', () => {
    expect(registry.requiresReplacement(RUNTIME, 'WorkloadIdentityTemplateArn', T1, undefined)).toBe(
      true
    );
  });

  it('updates in place when one template ARN changes to another', () => {
    expect(registry.requiresReplacement(RUNTIME, 'WorkloadIdentityTemplateArn', T1, T2)).toBe(false);
  });

  it('reads null and the empty readback placeholder as absent', () => {
    expect(workloadIdentityTemplatePresenceToggled(null, T1)).toBe(true);
    expect(workloadIdentityTemplatePresenceToggled('', T1)).toBe(true);
    expect(workloadIdentityTemplatePresenceToggled(T1, '')).toBe(true);
    expect(workloadIdentityTemplatePresenceToggled('', undefined)).toBe(false);
    expect(workloadIdentityTemplatePresenceToggled(null, undefined)).toBe(false);
  });

  it('counts an unresolved intrinsic as present', () => {
    expect(workloadIdentityTemplatePresenceToggled({ Ref: 'T' }, T1)).toBe(false);
    expect(workloadIdentityTemplatePresenceToggled(undefined, { Ref: 'T' })).toBe(true);
  });

  it('leaves other Runtime keys unclassified, so the schema createOnly fallback still applies', () => {
    expect(registry.isClassified(RUNTIME, 'AgentRuntimeName')).toBe(false);
    expect(registry.isClassified(RUNTIME, 'CpuConfigurations')).toBe(false);
    expect(registry.isClassified(RUNTIME, 'Description')).toBe(false);
  });
});

describe('DiffCalculator — AgentCore Runtime WorkloadIdentityTemplateArn add / remove', () => {
  const stateWith = (properties: Record<string, unknown>): StackState => ({
    version: 3,
    stackName: 'S',
    region: 'us-east-1',
    resources: {
      Rt: { physicalId: 'rt-1', resourceType: RUNTIME, properties, attributes: {} },
    },
    outputs: {},
    lastModified: 0,
  });
  const templateWith = (properties: Record<string, unknown>): CloudFormationTemplate => ({
    Resources: { Rt: { Type: RUNTIME, Properties: properties } },
  });
  const BASE = { AgentRuntimeName: 'rt', RoleArn: 'arn:aws:iam::123456789012:role/r' };

  it('a removed template is a replacement, not an in-place update', async () => {
    const changes = await new DiffCalculator().calculateDiff(
      stateWith({ ...BASE, WorkloadIdentityTemplateArn: T1 }),
      templateWith(BASE)
    );
    const change = changes.get('Rt');
    const wit = change?.propertyChanges?.find((p) => p.path === 'WorkloadIdentityTemplateArn');
    expect(wit?.requiresReplacement).toBe(true);
  });

  it('an added template is a replacement, not an in-place update', async () => {
    const changes = await new DiffCalculator().calculateDiff(
      stateWith(BASE),
      templateWith({ ...BASE, WorkloadIdentityTemplateArn: T1 })
    );
    const change = changes.get('Rt');
    const wit = change?.propertyChanges?.find((p) => p.path === 'WorkloadIdentityTemplateArn');
    expect(wit?.requiresReplacement).toBe(true);
  });

  it('a changed template ARN stays an in-place update', async () => {
    const changes = await new DiffCalculator().calculateDiff(
      stateWith({ ...BASE, WorkloadIdentityTemplateArn: T1 }),
      templateWith({ ...BASE, WorkloadIdentityTemplateArn: T2 })
    );
    const change = changes.get('Rt');
    expect(change?.changeType).toBe('UPDATE');
    const wit = change?.propertyChanges?.find((p) => p.path === 'WorkloadIdentityTemplateArn');
    expect(wit?.requiresReplacement).toBe(false);
  });
});
