/**
 * go-to-k/cdkd#7445: an imported resource's property that reads a resource
 * the phase-1 IMPORT template leaves out (a custom resource or a re-created
 * `AWS::IAM::Policy` phase 2 creates, a nested-stack row Phase 1A omits) takes
 * the value cdkd state records at that position, since CloudFormation refuses
 * an IMPORT template naming an undeclared resource. A position with no
 * recorded value, or a secret-derived one, is refused before the lock.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const infoSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: infoSpy,
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

beforeEach(() => {
  infoSpy.mockReset();
});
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
        Deployment: { Type: 'Custom::CDKBucketDeployment', Properties: {} },
        Fn: {
          Type: 'AWS::Lambda::Function',
          Properties: {
            Environment: {
              Variables: {
                SUB: { 'Fn::Sub': 'arn:${Deployment.DestinationBucketArn}/x' },
                DOT: { 'Fn::GetAtt': 'Deployment.DestinationBucketArn' },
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
      Deployment: { physicalId: 'd', resourceType: 'Custom::CDKBucketDeployment', properties: {}, attributes: { DestinationBucketArn: 'a' } },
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

  it('walks a list element by element only while the record lines up with it', () => {
    const tpl = (layers: unknown[]) => ({
      Resources: {
        Deployment: { Type: 'Custom::CDKBucketDeployment', Properties: {} },
        Fn: { Type: 'AWS::Lambda::Function', Properties: { Layers: layers } },
      },
    });
    const rec = (layers: unknown[]) => ({
      Deployment: { physicalId: 'd', resourceType: 'Custom::CDKBucketDeployment', properties: {} },
      Fn: { physicalId: 'fn', resourceType: 'AWS::Lambda::Function', properties: { Layers: layers } },
    });
    const run = (layers: unknown[], recorded: unknown[]) =>
      fnProperties(
        filterTemplateForImport(tpl(layers), [entry('Fn', 'AWS::Lambda::Function')], false, rec(recorded))
      )['Layers'];
    // Same length, but an element may have resolved to nothing: the indexes
    // need not line up, so the list is replaced whole.
    const maybe = { 'Fn::If': ['C', 'l', { Ref: 'AWS::NoValue' }] };
    expect(run([maybe, 'b', { Ref: 'Deployment' }], ['b', 'd', 'extra'])).toEqual(['b', 'd', 'extra']);
    // No such element, but the lengths differ: replaced whole too.
    expect(run(['a', { Ref: 'Deployment' }], ['a-rec', 'd', 'x'])).toEqual(['a-rec', 'd', 'x']);
    // Aligned: only the reference's element takes the recorded value.
    expect(run(['a', { Ref: 'Deployment' }], ['a-rec', 'd'])).toEqual(['a', 'd']);
  });

  it('follows references inside an Fn::Sub variable map and an Fn::GetAtt argument', () => {
    const t = {
      Resources: {
        Deployment: { Type: 'Custom::CDKBucketDeployment', Properties: {} },
        Fn: {
          Type: 'AWS::Lambda::Function',
          Properties: {
            Environment: {
              Variables: {
                SUBVAR: { 'Fn::Sub': ['x-${V}', { V: { Ref: 'Deployment' } }] },
                ATTR: { 'Fn::GetAtt': ['Fn', { Ref: 'Deployment' }] },
              },
            },
          },
        },
      },
    };
    const rec = {
      Deployment: { physicalId: 'd', resourceType: 'Custom::CDKBucketDeployment', properties: {} },
      Fn: {
        physicalId: 'fn',
        resourceType: 'AWS::Lambda::Function',
        properties: { Environment: { Variables: { SUBVAR: 'x-d', ATTR: 'v' } } },
      },
    };
    // SUBVAR takes the recorded value; ATTR reads an attribute named by an
    // intrinsic, which no secrecy rule can judge, so it is refused.
    expect(phase1ReferenceRefusals(t, ['Fn'], rec)).toMatchObject([
      {
        path: ['Environment', 'Variables', 'ATTR'],
        references: [{ target: 'Deployment', attribute: 'Ref' }],
        reason: 'the attribute name is not a literal',
      },
    ]);
    const noAttr = structuredClone(t);
    delete (noAttr.Resources.Fn.Properties.Environment.Variables as Record<string, unknown>)['ATTR'];
    const out = filterTemplateForImport(noAttr, [entry('Fn', 'AWS::Lambda::Function')], false, rec);
    expect(fnProperties(out)).toEqual({ Environment: { Variables: { SUBVAR: 'x-d' } } });
  });

  it('announces the substitutions once, on the pass that owns the message', () => {
    const t = template({ BUCKET: DEPLOYED_BUCKET_NAME });
    const rec = records({ BUCKET: 'deployed-bucket' });
    filterTemplateForImport(t, PHASE1, false, rec);
    expect(infoSpy).not.toHaveBeenCalled();
    filterTemplateForImport(t, PHASE1, true, rec);
    expect(infoSpy).toHaveBeenCalledTimes(1);
    expect(String(infoSpy.mock.calls[0]![0])).toContain(
      'Fn: Environment.Variables.BUCKET (reads Deployment.DestinationBucketArn)'
    );
    // The value itself is never printed.
    expect(String(infoSpy.mock.calls[0]![0])).not.toContain('deployed-bucket');
  });

  it('replaces a list whole when the record does not line up with it', () => {
    const t = {
      Resources: {
        Deployment: { Type: 'Custom::CDKBucketDeployment', Properties: {} },
        Fn: {
          Type: 'AWS::Lambda::Function',
          Properties: {
            Layers: [{ 'Fn::If': ['C', 'l', { Ref: 'AWS::NoValue' }] }, { Ref: 'Deployment' }],
          },
        },
      },
    };
    const rec = {
      Deployment: { physicalId: 'd', resourceType: 'Custom::CDKBucketDeployment', properties: {} },
      Fn: { physicalId: 'fn', resourceType: 'AWS::Lambda::Function', properties: { Layers: ['d'] } },
    };
    const out = filterTemplateForImport(t, [entry('Fn', 'AWS::Lambda::Function')], false, rec);
    expect(fnProperties(out)).toEqual({ Layers: ['d'] });
  });

  it('substitutes a nested-stack row reference in Phase 1A and a row parameter in Phase 1B', () => {
    const t = {
      Resources: {
        Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'u' } },
        Deployment: { Type: 'Custom::CDKBucketDeployment', Properties: {} },
        Fn: {
          Type: 'AWS::Lambda::Function',
          Properties: {
            Environment: { Variables: { OUT: { 'Fn::GetAtt': ['Child', 'Outputs.Name'] } } },
          },
        },
        Child2: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: { TemplateURL: 'u', Parameters: { P: { 'Fn::GetAtt': ['Deployment', 'DestinationBucketArn'] } } },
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
      Deployment: { physicalId: 'd', resourceType: 'Custom::CDKBucketDeployment', properties: {}, attributes: { DestinationBucketArn: 'arn-d' } },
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

  it('does not pre-judge the row keys Phase 1B replaces (TemplateURL, Tags)', () => {
    const t = {
      Resources: {
        Deployment: { Type: 'Custom::CDKBucketDeployment', Properties: {} },
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: {
            TemplateURL: { 'Fn::Sub': 'https://x/${Deployment}' },
            Tags: [{ Key: 'k', Value: { Ref: 'Deployment' } }],
          },
        },
      },
    };
    const rec = {
      Deployment: { physicalId: 'd', resourceType: 'Custom::CDKBucketDeployment', properties: {} },
      // The nested-stack record keeps neither key.
      Child: { physicalId: 'c', resourceType: 'AWS::CloudFormation::Stack', properties: {} },
    };
    expect(phase1ReferenceRefusals(t, [], rec, ['Child'])).toEqual([]);
    // Any other row key is judged.
    const withParams = structuredClone(t) as typeof t & {
      Resources: { Child: { Properties: Record<string, unknown> } };
    };
    withParams.Resources.Child.Properties['Parameters'] = { P: { Ref: 'Deployment' } };
    expect(phase1ReferenceRefusals(withParams, [], rec, ['Child'])).toMatchObject([
      { logicalId: 'Child', path: ['Parameters'], reason: 'cdkd state records no value at this position' },
    ]);
  });

  it('writes nothing when no record set is passed (the identifier-overlay callers)', () => {
    const t = template({ BUCKET: DEPLOYED_BUCKET_NAME });
    const out = filterTemplateForImport(t, PHASE1, false, undefined);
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

  it("when the property's template reads a NoEcho parameter or a dynamic reference, whatever an older record says", () => {
    // A record written before cdkd positioned NoEcho values holds the
    // plaintext with no provenance mark.
    for (const [value, extra, reason] of [
      [
        { 'Fn::Join': ['-', [{ Ref: 'Secret' }, DEPLOYED_BUCKET_NAME]] },
        { Parameters: { Secret: { Type: 'String', NoEcho: true } } },
        'the property reads a NoEcho parameter',
      ],
      [
        { 'Fn::Sub': ['${S}-${B}', { S: '{{resolve:secretsmanager:s}}', B: DEPLOYED_BUCKET_NAME }] },
        {},
        'the property reads a dynamic reference',
      ],
    ] as const) {
      const t = { ...template({ BUCKET: value }), ...extra };
      expect(refuse(t, records({ BUCKET: 'plaintext-deployed-bucket' })).reason).toBe(reason);
    }
    // A parameter without NoEcho is no reason.
    const plain = {
      ...template({ BUCKET: { 'Fn::Join': ['-', [{ Ref: 'Stage' }, DEPLOYED_BUCKET_NAME]] } }),
      Parameters: { Stage: { Type: 'String' } },
    };
    expect(phase1ReferenceRefusals(plain, ['Site', 'Fn'], records({ BUCKET: 'prod-b' }))).toEqual([]);
  });

  it('when the recorded property carries a masked-property fingerprint', () => {
    const rec = records(undefined, {
      Fn: {
        physicalId: 'fn',
        resourceType: 'AWS::Lambda::Function',
        properties: { Environment: { Variables: { BUCKET: 'deployed-bucket' } } },
        maskedPropertyFingerprints: { Environment: 'sha256:x' },
      },
    });
    expect(refuse(template({ BUCKET: DEPLOYED_BUCKET_NAME }), rec).reason).toBe(
      'cdkd state records the property as secret-derived, or cannot tell'
    );
  });

  it("when a Ref names a resource whose name is derived from a secret", () => {
    const t = {
      Resources: {
        Site: { Type: 'AWS::S3::Bucket', Properties: {} },
        Policy: { Type: 'AWS::IAM::Policy', Properties: {} },
        Fn: {
          Type: 'AWS::Lambda::Function',
          Properties: { Environment: { Variables: { P: { Ref: 'Policy' } } } },
        },
      },
    };
    const rec = records(
      { P: 'secret-policy' },
      {
        Policy: {
          physicalId: 'secret-policy',
          resourceType: 'AWS::IAM::Policy',
          properties: { PolicyName: '{{resolve:secretsmanager:name}}' },
        },
      }
    );
    expect(refuse(t, rec).reason).toBe("the referenced resource's name is derived from a secret");
  });

  it("when the replaced expression also reads an imported resource's credential attribute", () => {
    const t = {
      Resources: {
        Site: { Type: 'AWS::S3::Bucket', Properties: {} },
        Client: { Type: 'AWS::Cognito::UserPoolClient', Properties: {} },
        Deployment: { Type: 'Custom::CDKBucketDeployment', Properties: {} },
        Fn: {
          Type: 'AWS::Lambda::Function',
          Properties: {
            Environment: {
              Variables: {
                X: {
                  'Fn::Join': [
                    '',
                    [
                      { 'Fn::GetAtt': ['Client', 'ClientSecret'] },
                      { 'Fn::GetAtt': ['Deployment', 'DestinationBucketArn'] },
                    ],
                  ],
                },
              },
            },
          },
        },
      },
    };
    const rec = records(
      { X: 'plaintext-secretarn' },
      {
        Client: {
          physicalId: 'c',
          resourceType: 'AWS::Cognito::UserPoolClient',
          properties: {},
          attributes: { ClientSecret: 'plaintext-secret' },
        },
      }
    );
    const refusals = phase1ReferenceRefusals(t, ['Site', 'Client', 'Fn'], rec);
    expect(refusals).toMatchObject([{ logicalId: 'Fn', reason: 'the attribute is credential-bearing' }]);
  });

  it('when an Fn::GetAtt reads a resource whose name is derived from a secret', () => {
    const t = {
      Resources: {
        Site: { Type: 'AWS::S3::Bucket', Properties: {} },
        Policy: { Type: 'AWS::IAM::Policy', Properties: {} },
        Fn: {
          Type: 'AWS::Lambda::Function',
          Properties: { Environment: { Variables: { P: { 'Fn::GetAtt': ['Policy', 'Id'] } } } },
        },
      },
    };
    const rec = records(
      { P: 'secret-policy' },
      {
        Policy: {
          physicalId: 'secret-policy',
          resourceType: 'AWS::IAM::Policy',
          properties: { PolicyName: '{{resolve:secretsmanager:name}}' },
          attributes: {},
        },
      }
    );
    expect(refuse(t, rec).reason).toBe("the referenced resource's name is derived from a secret");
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

  it("when it reads a custom resource's attribute outside a known handler's", () => {
    // `AwsCustomResource.getResponseField('Parameter.Value')` over an
    // `SSM.getParameter` WithDecryption call: the decrypted value, unmarked.
    const t = template({ VALUE: { 'Fn::GetAtt': ['Deployment', 'Parameter.Value'] } });
    const rec = records(
      { VALUE: 'decrypted' },
      {
        Deployment: {
          physicalId: 'dep',
          resourceType: 'Custom::AWS',
          properties: {},
          attributes: { 'Parameter.Value': 'decrypted' },
        },
      }
    );
    expect(refuse(t, rec).reason).toMatch(/^a custom resource's attribute is whatever its handler returned/);
    // So is a Ref to it: `PhysicalResourceId.fromResponse(...)` makes its
    // physical id a response value too.
    const ref = template({ ID: { Ref: 'Deployment' } });
    expect(refuse(ref, { ...rec, Fn: (records({ ID: 'dep' }) as Record<string, unknown>)['Fn'] }).reason).toMatch(
      /^a custom resource's physical id is whatever its handler returned/
    );
    // A Ref to a known handler's resource is written.
    expect(phase1ReferenceRefusals(ref, ['Site', 'Fn'], records({ ID: 'dep' }))).toEqual([]);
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

  it('when the resource itself has no record', () => {
    const rec = records({ BUCKET: 'deployed-bucket' }) as Record<string, unknown>;
    delete rec['Fn'];
    expect(refuse(template({ BUCKET: DEPLOYED_BUCKET_NAME }), rec).reason).toBe(
      'cdkd state holds no record of the resource'
    );
  });

  it('when a secret-derived name is recorded under the attribute\'s top-level key', () => {
    // A nested-stack row (Phase 1A omits it) naming the child output's key.
    const t = template({ OUT: { 'Fn::GetAtt': ['Deployment', 'Outputs.Name'] } });
    const rec = records(
      { OUT: 'o' },
      {
        Deployment: {
          physicalId: 'dep',
          resourceType: 'AWS::CloudFormation::Stack',
          properties: {},
          attributes: { 'Outputs.Name': 'o' },
          secretNamedAttributes: ['Outputs'],
        },
      }
    );
    expect(refuse(t, rec).reason).toBe('the attribute holds a secret-derived name');
  });

  it("when the replaced expression also reads another stack's output", () => {
    for (const other of [
      { 'Fn::ImportValue': 'SharedName' },
      { 'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'Name' } },
    ]) {
      const t = template({
        X: { 'Fn::Join': ['-', [other, { 'Fn::GetAtt': ['Deployment', 'DestinationBucketArn'] }]] },
      });
      expect(refuse(t, records({ X: 'shared-arn' })).reason).toBe(
        "reads another stack's output, which cdkd cannot classify here"
      );
    }
  });

  it('when the referenced record has no resource type', () => {
    const rec = records({ BUCKET: 'deployed-bucket' }) as Record<string, Record<string, unknown>>;
    delete rec['Deployment']!['resourceType'];
    expect(refuse(template({ BUCKET: DEPLOYED_BUCKET_NAME }), rec).reason).toBe(
      'the referenced record has no resource type'
    );
  });

  it('when the referenced resource has no record', () => {
    const rec = records({ BUCKET: 'deployed-bucket' }) as Record<string, unknown>;
    delete rec['Deployment'];
    expect(refuse(template({ BUCKET: DEPLOYED_BUCKET_NAME }), rec).reason).toBe(
      'cdkd state holds no record of the referenced resource'
    );
  });
});
