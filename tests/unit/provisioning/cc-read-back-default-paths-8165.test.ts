import { describe, it, expect } from 'vite-plus/test';
import { withCcReadBackDefaultRemovals } from '../../../src/provisioning/cc-read-back-default-paths.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

// go-to-k/cdkd#8165 (measured in #8040 batch 3 and again on a throwaway job
// definition, us-east-1): a FARGATE job definition declaring no
// FargatePlatformConfiguration reads back `{ PlatformVersion: "LATEST" }`.
// Removing PlatformCapabilities re-sent it, and Batch refused the EC2
// revision ("fargatePlatformConfiguration not applicable for EC2") where
// CloudFormation's update completes. The same patch with the member removed
// succeeded; beside a FARGATE revision AWS fills LATEST again.

const JD = 'AWS::Batch::JobDefinition';
const CONTAINER = {
  Image: 'public.ecr.aws/amazonlinux/amazonlinux:latest',
  ExecutionRoleArn: 'arn:aws:iam::123456789012:role/exec',
  ResourceRequirements: [
    { Type: 'VCPU', Value: '1' },
    { Type: 'MEMORY', Value: '2048' },
  ],
};
// The read model, as Cloud Control's GetResource returned it.
const LIVE = {
  Type: 'container',
  Parameters: {},
  JobDefinitionName: 'jd',
  PropagateTags: false,
  PlatformCapabilities: ['FARGATE'],
  ContainerProperties: {
    ...CONTAINER,
    MountPoints: [],
    Volumes: [],
    Secrets: [],
    Command: [],
    Environment: [],
    Ulimits: [],
    FargatePlatformConfiguration: { PlatformVersion: 'LATEST' },
  },
};
const TEMPLATE = { JobDefinitionName: 'jd', Type: 'container', ContainerProperties: CONTAINER };
const REMOVE_CAPS: JsonPatchOp = { op: 'remove', path: '/PlatformCapabilities' };
const REMOVE_FPC: JsonPatchOp = {
  op: 'remove',
  path: '/ContainerProperties/FargatePlatformConfiguration',
};

describe('withCcReadBackDefaultRemovals: AWS::Batch::JobDefinition (go-to-k/cdkd#8165)', () => {
  it('removes the read-back FargatePlatformConfiguration beside a PlatformCapabilities removal', () => {
    expect(withCcReadBackDefaultRemovals(JD, [REMOVE_CAPS], TEMPLATE, LIVE)).toEqual([
      REMOVE_CAPS,
      REMOVE_FPC,
    ]);
  });

  it('removes it on a still-FARGATE update too (AWS fills LATEST again, measured)', () => {
    const patch: JsonPatchOp[] = [{ op: 'add', path: '/Parameters', value: { k: 'v' } }];
    const template = { ...TEMPLATE, PlatformCapabilities: ['FARGATE'], Parameters: { k: 'v' } };
    expect(withCcReadBackDefaultRemovals(JD, patch, template, LIVE)).toEqual([
      ...patch,
      REMOVE_FPC,
    ]);
  });

  it('sends a FargatePlatformConfiguration the template declares as written', () => {
    const declared = {
      ...TEMPLATE,
      ContainerProperties: { ...CONTAINER, FargatePlatformConfiguration: { PlatformVersion: '1.4.0' } },
    };
    expect(withCcReadBackDefaultRemovals(JD, [REMOVE_CAPS], declared, LIVE)).toEqual([REMOVE_CAPS]);
  });

  it('leaves a ContainerProperties replace to the template value it carries', () => {
    const patch: JsonPatchOp[] = [
      REMOVE_CAPS,
      { op: 'replace', path: '/ContainerProperties', value: { ...CONTAINER, Command: ['x'] } },
    ];
    expect(withCcReadBackDefaultRemovals(JD, patch, TEMPLATE, LIVE)).toBe(patch);
  });

  it('removes nothing when the read model has no FargatePlatformConfiguration (an EC2 revision)', () => {
    const { FargatePlatformConfiguration: _f, ...container } = LIVE.ContainerProperties;
    const live = { ...LIVE, PlatformCapabilities: undefined, ContainerProperties: container };
    const patch: JsonPatchOp[] = [{ op: 'add', path: '/PlatformCapabilities', value: ['EC2'] }];
    expect(withCcReadBackDefaultRemovals(JD, patch, TEMPLATE, live)).toBe(patch);
  });
});

// The EcsProperties shape of the same job definition (measured: "platformVersion
// not applicable for EC2"), listed with a `*` segment over TaskProperties.
const ECS_TASK = {
  ExecutionRoleArn: 'arn:aws:iam::123456789012:role/exec',
  Containers: [{ Name: 'main', Essential: true, Image: CONTAINER.Image }],
};
const ECS_LIVE = {
  Type: 'container',
  JobDefinitionName: 'jd',
  PlatformCapabilities: ['FARGATE'],
  EcsProperties: {
    TaskProperties: [
      { ...ECS_TASK, PlatformVersion: 'LATEST', Volumes: [] },
      { ...ECS_TASK, PlatformVersion: 'LATEST' },
    ],
  },
};
const ECS_TEMPLATE = {
  JobDefinitionName: 'jd',
  Type: 'container',
  EcsProperties: { TaskProperties: [ECS_TASK, ECS_TASK] },
};

describe('withCcReadBackDefaultRemovals: EcsProperties.TaskProperties[*].PlatformVersion (go-to-k/cdkd#8165)', () => {
  it('removes the read-back PlatformVersion of EVERY task beside a PlatformCapabilities removal', () => {
    expect(withCcReadBackDefaultRemovals(JD, [REMOVE_CAPS], ECS_TEMPLATE, ECS_LIVE)).toEqual([
      REMOVE_CAPS,
      { op: 'remove', path: '/EcsProperties/TaskProperties/0/PlatformVersion' },
      { op: 'remove', path: '/EcsProperties/TaskProperties/1/PlatformVersion' },
    ]);
  });

  it('keeps a PlatformVersion the template declares on that task only', () => {
    const template = {
      ...ECS_TEMPLATE,
      EcsProperties: { TaskProperties: [{ ...ECS_TASK, PlatformVersion: '1.4.0' }, ECS_TASK] },
    };
    expect(withCcReadBackDefaultRemovals(JD, [REMOVE_CAPS], template, ECS_LIVE)).toEqual([
      REMOVE_CAPS,
      { op: 'remove', path: '/EcsProperties/TaskProperties/1/PlatformVersion' },
    ]);
  });

  it('leaves an EcsProperties replace to the template value it carries', () => {
    const patch: JsonPatchOp[] = [
      REMOVE_CAPS,
      { op: 'replace', path: '/EcsProperties', value: ECS_TEMPLATE.EcsProperties },
    ];
    expect(withCcReadBackDefaultRemovals(JD, patch, ECS_TEMPLATE, ECS_LIVE)).toBe(patch);
  });

  it('removes nothing where the read model holds no TaskProperties array', () => {
    const live = { ...ECS_LIVE, EcsProperties: {} };
    expect(withCcReadBackDefaultRemovals(JD, [REMOVE_CAPS], ECS_TEMPLATE, live)).toEqual([
      REMOVE_CAPS,
    ]);
  });
});
