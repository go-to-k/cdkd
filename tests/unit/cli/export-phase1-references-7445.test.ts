/**
 * go-to-k/cdkd#7445: an imported resource's property that reads a resource
 * the phase-1 IMPORT template leaves out (a custom resource or a re-created
 * `AWS::IAM::Policy` phase 2 creates, a nested-stack row Phase 1A omits) takes
 * the value cdkd state records at that position, since CloudFormation refuses
 * an IMPORT template naming an undeclared resource. A position with no
 * recorded value, or a secret-derived one, is refused before the lock.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  filterTemplateForImport,
  nestedRowWithPhase1References,
} from '../../../src/cli/commands/export/template-overlay.js';
import {
  phase1ReferenceRefusalMessage,
  phase1ReferenceRefusals,
} from '../../../src/cli/commands/export/phase1-references.js';
import type { ImportPlanEntry } from '../../../src/cli/commands/export/plan-types.js';

const entry = (logicalId: string, resourceType: string): ImportPlanEntry => ({
  logicalId,
  resourceType,
  physicalId: `${logicalId}-phys`,
  resourceIdentifier: {},
});

const BUCKET_ARN = 'arn:aws:s3:::deployed-bucket';

/** CDK's `deployment.deployedBucket.bucketName`: a Select over the custom resource's ARN. */
const DEPLOYED_BUCKET_NAME = {
  'Fn::Select': [
    5,
    { 'Fn::Split': [':', { 'Fn::GetAtt': ['Deployment', 'DestinationBucketArn'] }] },
  ],
};

function template(variables: Record<string, unknown>): Record<string, unknown> {
  return {
    Resources: {
      Site: { Type: 'AWS::S3::Bucket', Properties: {} },
      Deployment: { Type: 'Custom::CDKBucketDeployment', Properties: { ServiceToken: 'x' } },
      Fn: {
        Type: 'AWS::Lambda::Function',
        Properties: { Runtime: 'nodejs20.x', Environment: { Variables: variables } },
      },
    },
  };
}

function records(fnVariables: Record<string, unknown> | undefined, extra: Record<string, unknown> = {}) {
  return {
    Site: { physicalId: 'site', resourceType: 'AWS::S3::Bucket', properties: {} },
    Deployment: {
      physicalId: 'dep',
      resourceType: 'Custom::CDKBucketDeployment',
      properties: { ServiceToken: 'x' },
      attributes: { DestinationBucketArn: BUCKET_ARN },
    },
    Fn: {
      physicalId: 'fn',
      resourceType: 'AWS::Lambda::Function',
      properties: {
        Runtime: 'nodejs20.x',
        ...(fnVariables && { Environment: { Variables: fnVariables } }),
      },
    },
    ...extra,
  };
}

const PHASE1 = [entry('Site', 'AWS::S3::Bucket'), entry('Fn', 'AWS::Lambda::Function')];

function fnProperties(t: Record<string, unknown>): Record<string, unknown> {
  return ((t['Resources'] as Record<string, Record<string, unknown>>)['Fn']!['Properties'] ??
    {}) as Record<string, unknown>;
}

describe('the phase-1 template writes the recorded value for a reference to an omitted resource', () => {
  it('replaces the enclosing intrinsic, keeps a reference to an imported resource, and leaves the source template alone', () => {
    const t = template({ BUCKET: DEPLOYED_BUCKET_NAME, SITE: { Ref: 'Site' }, PLAIN: 'p' });
    const out = filterTemplateForImport(
      t,
      PHASE1,
      false,
      records({ BUCKET: 'deployed-bucket', SITE: 'site', PLAIN: 'p' })
    );

    expect(fnProperties(out)).toEqual({
      Runtime: 'nodejs20.x',
      Environment: { Variables: { BUCKET: 'deployed-bucket', SITE: { Ref: 'Site' }, PLAIN: 'p' } },
    });
    // Phase 2 submits the source template, intrinsic intact.
    expect(fnProperties(t)['Environment']).toEqual({
      Variables: { BUCKET: DEPLOYED_BUCKET_NAME, SITE: { Ref: 'Site' }, PLAIN: 'p' },
    });
    // No reference to an undeclared resource is left in the phase-1 template.
    expect(JSON.stringify(out)).not.toContain('Deployment');
  });

  it('covers the Fn::Sub placeholder, the string GetAtt, and a list element, but not a Sub variable', () => {
    const t = {
      Resources: {
        Policy: { Type: 'AWS::IAM::Policy', Properties: {} },
        Deployment: { Type: 'Custom::X', Properties: {} },
        Fn: {
          Type: 'AWS::Lambda::Function',
          Properties: {
            Environment: {
              Variables: {
                SUB: { 'Fn::Sub': 'arn:${Deployment.Arn}/x' },
                DOT: { 'Fn::GetAtt': 'Deployment.Arn' },
                BOUND: { 'Fn::Sub': ['${Deployment}', { Deployment: 'v' }] },
              },
            },
            Layers: ['layer-a', { Ref: 'Policy' }],
          },
        },
      },
    };
    const rec = records(undefined, {
      Policy: { physicalId: 'pol', resourceType: 'AWS::IAM::Policy', properties: {} },
      Deployment: { physicalId: 'd', resourceType: 'Custom::X', properties: {}, attributes: { Arn: 'a' } },
      Fn: {
        physicalId: 'fn',
        resourceType: 'AWS::Lambda::Function',
        properties: {
          Environment: { Variables: { SUB: 'arn:a/x', DOT: 'a', BOUND: 'v' } },
          // A recorded neighbour that differs shows the list was walked
          // element by element, not replaced whole.
          Layers: ['layer-a-recorded', 'pol'],
        },
      },
    });
    const out = filterTemplateForImport(t, [entry('Fn', 'AWS::Lambda::Function')], false, rec);

    expect(fnProperties(out)).toEqual({
      Environment: {
        Variables: {
          SUB: 'arn:a/x',
          DOT: 'a',
          BOUND: { 'Fn::Sub': ['${Deployment}', { Deployment: 'v' }] },
        },
      },
      Layers: ['layer-a', 'pol'],
    });
    expect(phase1ReferenceRefusals(t, ['Fn'], rec)).toEqual([]);
  });

  it('replaces a list whole when the record does not line up with it', () => {
    const t = {
      Resources: {
        Deployment: { Type: 'Custom::X', Properties: {} },
        Fn: {
          Type: 'AWS::Lambda::Function',
          Properties: {
            Layers: [{ 'Fn::If': ['C', 'l', { Ref: 'AWS::NoValue' }] }, { Ref: 'Deployment' }],
          },
        },
      },
    };
    const rec = {
      Deployment: { physicalId: 'd', resourceType: 'Custom::X', properties: {} },
      Fn: { physicalId: 'fn', resourceType: 'AWS::Lambda::Function', properties: { Layers: ['d'] } },
    };
    const out = filterTemplateForImport(t, [entry('Fn', 'AWS::Lambda::Function')], false, rec);
    expect(fnProperties(out)).toEqual({ Layers: ['d'] });
  });

  it('substitutes a nested-stack row reference in Phase 1A and a row parameter in Phase 1B', () => {
    const t = {
      Resources: {
        Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'u' } },
        Deployment: { Type: 'Custom::X', Properties: {} },
        Fn: {
          Type: 'AWS::Lambda::Function',
          Properties: {
            Environment: { Variables: { OUT: { 'Fn::GetAtt': ['Child', 'Outputs.Name'] } } },
          },
        },
        Child2: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: { TemplateURL: 'u', Parameters: { P: { 'Fn::GetAtt': ['Deployment', 'Arn'] } } },
        },
      },
    };
    const rec = {
      Child: {
        physicalId: 'c',
        resourceType: 'AWS::CloudFormation::Stack',
        properties: {},
        attributes: { 'Outputs.Name': 'child-out' },
      },
      Child2: {
        physicalId: 'c2',
        resourceType: 'AWS::CloudFormation::Stack',
        properties: { TemplateURL: 'u', Parameters: { P: 'arn-d' } },
      },
      Deployment: { physicalId: 'd', resourceType: 'Custom::X', properties: {}, attributes: { Arn: 'arn-d' } },
      Fn: {
        physicalId: 'fn',
        resourceType: 'AWS::Lambda::Function',
        properties: { Environment: { Variables: { OUT: 'child-out' } } },
      },
    };
    const phase1A = filterTemplateForImport(t, [entry('Fn', 'AWS::Lambda::Function')], true, rec);
    expect(fnProperties(phase1A)).toEqual({ Environment: { Variables: { OUT: 'child-out' } } });

    const kept = new Set(['Fn', 'Child', 'Child2']);
    const row = nestedRowWithPhase1References(
      t,
      'Child2',
      (t.Resources as Record<string, unknown>)['Child2'],
      rec,
      kept
    ) as { Properties: Record<string, unknown> };
    expect(row.Properties['Parameters']).toEqual({ P: 'arn-d' });
    expect(phase1ReferenceRefusals(t, ['Fn'], rec, ['Child', 'Child2'])).toEqual([]);
  });

  it('writes nothing when no record set is passed (the identifier-overlay callers)', () => {
    const t = template({ BUCKET: DEPLOYED_BUCKET_NAME });
    const out = filterTemplateForImport(t, PHASE1, false);
    expect(fnProperties(out)['Environment']).toEqual({ Variables: { BUCKET: DEPLOYED_BUCKET_NAME } });
  });
});

describe('a position cdkd cannot write is refused before the lock', () => {
  const refuse = (t: Record<string, unknown>, rec: Record<string, unknown>) => {
    const refusals = phase1ReferenceRefusals(t, ['Site', 'Fn'], rec);
    expect(refusals).toHaveLength(1);
    expect(() => filterTemplateForImport(t, PHASE1, false, rec)).toThrow(refusals[0]!.reason);
    return refusals[0]!;
  };

  it('when state records no value at the position', () => {
    const refusal = refuse(template({ BUCKET: DEPLOYED_BUCKET_NAME }), records({}));
    expect(refusal).toMatchObject({
      logicalId: 'Fn',
      path: ['Environment', 'Variables', 'BUCKET'],
      references: [{ target: 'Deployment', attribute: 'DestinationBucketArn' }],
      reason: 'cdkd state records no value at this position',
    });
    const message = phase1ReferenceRefusalMessage([refusal]);
    expect(message).toContain(
      'Fn (AWS::Lambda::Function): Environment.Variables.BUCKET reads Deployment.DestinationBucketArn'
    );
  });

  it('when the recorded property holds the mask, a NoEcho position or a dynamic reference', () => {
    const t = template({ BUCKET: DEPLOYED_BUCKET_NAME });
    for (const fn of [
      { Environment: { Variables: { BUCKET: '***' } } },
      { Environment: { Variables: { BUCKET: 'deployed-bucket', OTHER: 'x-***' } } },
      { Environment: { Variables: { BUCKET: '{{resolve:secretsmanager:s}}' } } },
    ]) {
      const rec = records(undefined, {
        Fn: { physicalId: 'fn', resourceType: 'AWS::Lambda::Function', properties: fn },
      });
      expect(refuse(t, rec).reason).toBe(
        'cdkd state records the property as secret-derived, or cannot tell'
      );
    }
    const marked = records(undefined, {
      Fn: {
        physicalId: 'fn',
        resourceType: 'AWS::Lambda::Function',
        properties: { Environment: { Variables: { BUCKET: 'deployed-bucket' } } },
        noEchoLeaves: [['Environment', 'Variables', 'OTHER']],
      },
    });
    expect(refuse(t, marked).reason).toBe(
      'cdkd state records the property as secret-derived, or cannot tell'
    );
  });

  it('when the referenced record marks the attribute secret', () => {
    const t = template({ BUCKET: DEPLOYED_BUCKET_NAME });
    const fnRecord = { BUCKET: 'deployed-bucket' };
    const withDeployment = (deployment: Record<string, unknown>) =>
      records(fnRecord, {
        Deployment: {
          physicalId: 'dep',
          resourceType: 'Custom::CDKBucketDeployment',
          properties: {},
          ...deployment,
        },
      });
    expect(
      refuse(
        t,
        withDeployment({
          attributes: { DestinationBucketArn: '***' },
          noEchoAttributeNames: ['DestinationBucketArn'],
        })
      ).reason
    ).toBe('cdkd state records the attribute as secret-derived, or cannot tell');
    expect(
      refuse(t, withDeployment({ attributes: { DestinationBucketArn: BUCKET_ARN }, secretNamedAttributes: ['DestinationBucketArn'] }))
        .reason
    ).toBe('the attribute holds a secret-derived name');
    expect(refuse(t, withDeployment({})).reason).toBe(
      'cdkd state records the attribute as secret-derived, or cannot tell'
    );

    const credential = template({ KEY: { 'Fn::GetAtt': ['Deployment', 'SecretAccessKey'] } });
    expect(
      refuse(credential, records({ KEY: 'k' })).reason
    ).toBe('the attribute is credential-bearing');
  });

  it("when the referenced resource's identifier is a credential", () => {
    const t = {
      Resources: {
        Site: { Type: 'AWS::S3::Bucket', Properties: {} },
        Handle: { Type: 'AWS::CloudFormation::WaitConditionHandle', Properties: {} },
        Fn: {
          Type: 'AWS::Lambda::Function',
          Properties: { Environment: { Variables: { URL: { Ref: 'Handle' } } } },
        },
      },
    };
    const rec = records(
      { URL: 'https://signal.example/x?Signature=abc' },
      {
        Handle: {
          physicalId: 'https://signal.example/x?Signature=abc',
          resourceType: 'AWS::CloudFormation::WaitConditionHandle',
          properties: {},
        },
      }
    );
    expect(refuse(t, rec).reason).toBe("the referenced resource's identifier is a credential");
  });

  it('when the referenced resource has no record', () => {
    const rec = records({ BUCKET: 'deployed-bucket' }) as Record<string, unknown>;
    delete rec['Deployment'];
    expect(refuse(template({ BUCKET: DEPLOYED_BUCKET_NAME }), rec).reason).toBe(
      'cdkd state holds no record of the referenced resource'
    );
  });
});
