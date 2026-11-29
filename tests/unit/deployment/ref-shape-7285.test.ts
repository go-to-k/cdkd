import { describe, it, expect, vi } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { IntrinsicResolutionRefusalError } from '../../../src/utils/error-handler.js';
import { cfnRefValueFromPhysicalId } from '../../../src/deployment/intrinsic-resolver/ref-values.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

/**
 * Issue #7285 — `Ref` of an `AWS::Batch::JobDefinition`. Cloud Control's
 * identifier, and so cdkd's physical id, is the job definition NAME; real
 * CloudFormation returns the revision ARN (measured: a `cdk deploy` twin's
 * physical id was `arn:aws:batch:us-east-1:<account>:job-definition/<name>:1`).
 * `aws-cdk-lib`'s `EcsJobDefinition` uses that `Ref` as `jobDefinitionArn` and
 * splits it for `jobDefinitionName`.
 */
async function resolve(
  value: unknown,
  physicalId: string,
  attributes: Record<string, unknown> = {},
  extra: Partial<ResolverContext> = {}
): Promise<unknown> {
  const template: CloudFormationTemplate = {
    Resources: { Jd: { Type: 'AWS::Batch::JobDefinition', Properties: {} } },
  };
  return new IntrinsicFunctionResolver().resolve(value, {
    template,
    resources: {
      Jd: {
        physicalId,
        resourceType: 'AWS::Batch::JobDefinition',
        properties: {},
        attributes,
        dependencies: [],
      },
    },
    ...extra,
  });
}

const NAME = 'CdkdBughuntr230121477-jd';
const ARN = `arn:aws:batch:us-east-1:123456789012:job-definition/${NAME}:3`;

describe('Ref of an AWS::Batch::JobDefinition (issue #7285)', () => {
  it('returns the recorded JobDefinitionArn, not the name physical id', async () => {
    expect(await resolve({ Ref: 'Jd' }, NAME, { JobDefinitionArn: ARN })).toBe(ARN);
  });

  // The CDK L2's `jobDefinitionName`: it splits the Ref, so a bare name made
  // the `Fn::Select [5, ...]` run out of bounds.
  it("serves aws-cdk-lib's jobDefinitionName split of the Ref", async () => {
    const jobDefinitionName = {
      'Fn::Select': [
        1,
        { 'Fn::Split': ['/', { 'Fn::Select': [5, { 'Fn::Split': [':', { Ref: 'Jd' }] }] }] },
      ],
    };
    expect(await resolve(jobDefinitionName, NAME, { JobDefinitionArn: ARN })).toBe(NAME);
  });

  it('re-reads a record with no JobDefinitionArn through the healer', async () => {
    const attributeHealer = vi.fn().mockResolvedValue({
      kind: 'read',
      attributes: { JobDefinitionArn: ARN },
    } as const);
    expect(await resolve({ Ref: 'Jd' }, NAME, {}, { attributeHealer })).toBe(ARN);
    expect(attributeHealer).toHaveBeenCalledTimes(1);
  });

  it('refuses, never serving the bare name, when no ARN is recorded or re-read', async () => {
    await expect(resolve({ Ref: 'Jd' }, NAME)).rejects.toBeInstanceOf(
      IntrinsicResolutionRefusalError
    );
  });

  it('passes an ARN physical id through without a heal', async () => {
    const attributeHealer = vi.fn();
    expect(await resolve({ Ref: 'Jd' }, ARN, {}, { attributeHealer })).toBe(ARN);
    expect(attributeHealer).not.toHaveBeenCalled();
  });

  it('returns the physical id when the caller passes no state lookup', () => {
    expect(cfnRefValueFromPhysicalId('AWS::Batch::JobDefinition', NAME)).toBe(NAME);
  });
});
