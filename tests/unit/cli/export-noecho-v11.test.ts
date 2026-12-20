import { describe, it, expect } from 'vite-plus/test';
import { buildImportPlan } from '../../../src/cli/commands/export.js';
import type { StackState } from '../../../src/types/state.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';

/**
 * go-to-k/cdkd#4043 (schema v11, Phase C): a property a `NoEcho` template
 * parameter fed holds `***` by design, at a coordinate its record names in
 * `noEchoLeaves`. The exported template reads the parameter, so `cdkd export`
 * lets such a record through, and blocks it only where the export itself
 * reads the masked value: an import identifier, or an `AWS::IAM::Policy`
 * pre-delete's principals or name. A mask outside the marked coordinates
 * keeps the general reason.
 */
const cfnClientStub = {
  send: () => {
    throw new Error('cfnClient.send should not be reached');
  },
} as unknown as AwsClients['cloudFormation'];

function stateWith(properties: Record<string, unknown>, noEchoLeaves?: (string | number)[][]) {
  return {
    version: 11,
    stackName: 'Root',
    region: 'us-east-1',
    resources: {
      Param: {
        physicalId: '/app/token',
        resourceType: 'AWS::SSM::Parameter',
        properties,
        attributes: {},
        dependencies: [],
        ...(noEchoLeaves !== undefined && { noEchoLeaves }),
      },
    },
    outputs: {},
    lastModified: 0,
  } as StackState;
}

const template = {
  Parameters: { Token: { Type: 'String', NoEcho: true } },
  Resources: {
    Param: {
      Type: 'AWS::SSM::Parameter',
      Properties: { Name: '/app/token', Value: { Ref: 'Token' } },
    },
  },
};

describe('cdkd export of a NoEcho-parameter-fed property (schema v11)', () => {
  // Phase C (design section 4.8): the exported template reads the parameter
  // and CloudFormation receives its value as a parameter, so a record whose
  // only masks sit at marked coordinates is exported; its identifier (the
  // SSM name) reads no marked position.
  it('lets it through when every mask sits at a marked coordinate', async () => {
    const result = await buildImportPlan(
      stateWith({ Name: '/app/token', Value: '***' }, [['Value']]),
      template,
      cfnClientStub,
      'Root'
    );
    expect(result.blocked).toEqual([]);
    expect(JSON.stringify(result)).toContain('/app/token');
    expect(JSON.stringify(result)).not.toContain('"Value":"***"');
  });

  it.each([
    ['a whole marked leaf', '***', /import identifier cdkd resolved for this resource is the redaction mask/],
    // Not a whole mask, so no property check blocks it: another record's
    // masked attribute substituted into a string through Fn::Sub (review B1).
    ['an embedded one', 'fn-***', /embeds the redaction mask/],
  ])('blocks a record whose import identifier carries %s', async (_l, functionName, reason) => {
    const state = stateWith({}, [['FunctionName']]);
    state.resources['Param'] = {
      physicalId: 'fn|stmt-1',
      resourceType: 'AWS::Lambda::Permission',
      properties: { FunctionName: functionName, Action: 'lambda:InvokeFunction', Principal: 's3.amazonaws.com' },
      attributes: {},
      dependencies: [],
      noEchoLeaves: [['FunctionName']],
    };
    const result = await buildImportPlan(
      state,
      {
        Parameters: { Token: { Type: 'String', NoEcho: true } },
        Resources: {
          Param: {
            Type: 'AWS::Lambda::Permission',
            Properties: {
              FunctionName: { Ref: 'Token' },
              Action: 'lambda:InvokeFunction',
              Principal: 's3.amazonaws.com',
            },
          },
        },
      },
      {
        send: () =>
          Promise.resolve({
            ProvisioningType: 'FULLY_MUTABLE',
            Schema: JSON.stringify({
              primaryIdentifier: ['/properties/FunctionName', '/properties/Id'],
              handlers: { read: { permissions: [] } },
            }),
          }),
      } as unknown as AwsClients['cloudFormation'],
      'Root'
    );
    expect(result.blocked).toHaveLength(1);
    expect(result.blocked[0]!.reason).toMatch(reason);
  });

  it("blocks an IAM policy whose pre-delete would read a marked principal, with the NoEcho reason", async () => {
    const state = stateWith({}, [['Roles', 0]]);
    state.resources['Param'] = {
      physicalId: 'Root-Pol',
      resourceType: 'AWS::IAM::Policy',
      properties: { PolicyName: 'pol', Roles: ['***'], PolicyDocument: { Statement: [] } },
      attributes: {},
      dependencies: [],
      noEchoLeaves: [['Roles', 0]],
    };
    const result = await buildImportPlan(
      state,
      {
        Parameters: { Token: { Type: 'String', NoEcho: true } },
        Resources: {
          Param: {
            Type: 'AWS::IAM::Policy',
            Properties: { PolicyName: 'pol', Roles: [{ Ref: 'Token' }], PolicyDocument: { Statement: [] } },
          },
        },
      },
      cfnClientStub,
      'Root',
      { recreateImportUnsupported: true }
    );
    expect(result.blocked).toHaveLength(1);
    expect(result.blocked[0]!.reason).toMatch(/pre-delete reads \(its principals, its name/);
  });

  it('blocks a topic policy whose pre-delete would read a marked topic, with the NoEcho reason (go-to-k/cdkd#7437)', async () => {
    const topic = 'arn:aws:sns:us-east-1:123456789012:t';
    const state = stateWith({}, [['Topics', 0]]);
    state.resources['Param'] = {
      physicalId: topic,
      resourceType: 'AWS::SNS::TopicPolicy',
      properties: { Topics: ['***'], PolicyDocument: { Statement: [] } },
      attributes: {},
      dependencies: [],
      noEchoLeaves: [['Topics', 0]],
    };
    const result = await buildImportPlan(
      state,
      {
        Parameters: { Token: { Type: 'String', NoEcho: true } },
        Resources: {
          Param: {
            Type: 'AWS::SNS::TopicPolicy',
            Properties: { Topics: [{ Ref: 'Token' }], PolicyDocument: { Statement: [] } },
          },
        },
      },
      cfnClientStub,
      'Root',
      { recreateImportUnsupported: true }
    );
    expect(result.recreateBeforePhase2).toEqual([]);
    expect(result.blocked[0]!.reason).toMatch(/or the queues or topics it clears\), and cdkd state/);
  });

  it('blocks a queue policy whose pre-delete would read a marked queue, with the NoEcho reason (go-to-k/cdkd#7437)', async () => {
    const queue = 'https://sqs.us-east-1.amazonaws.com/123456789012/q';
    const state = stateWith({}, [['Queues', 0]]);
    state.resources['Param'] = {
      physicalId: queue,
      resourceType: 'AWS::SQS::QueuePolicy',
      properties: { Queues: ['***'], PolicyDocument: { Statement: [] } },
      attributes: {},
      dependencies: [],
      noEchoLeaves: [['Queues', 0]],
    };
    const result = await buildImportPlan(
      state,
      {
        Parameters: { Token: { Type: 'String', NoEcho: true } },
        Resources: {
          Param: {
            Type: 'AWS::SQS::QueuePolicy',
            Properties: { Queues: [{ Ref: 'Token' }], PolicyDocument: { Statement: [] } },
          },
        },
      },
      cfnClientStub,
      'Root',
      { recreateImportUnsupported: true }
    );
    expect(result.recreateBeforePhase2).toEqual([]);
    expect(result.blocked).toHaveLength(1);
    expect(result.blocked[0]!.reason).toMatch(/or the queues or topics it clears\), and cdkd state/);
  });

  it('lets an IAM policy through whose marked leaf is in its PolicyDocument, which the pre-delete never reads', async () => {
    const state = stateWith({}, [['PolicyDocument', 'Statement', 0, 'Resource']]);
    state.resources['Param'] = {
      physicalId: 'pol',
      resourceType: 'AWS::IAM::Policy',
      properties: {
        PolicyName: 'pol',
        Roles: ['role-a'],
        PolicyDocument: { Statement: [{ Effect: 'Allow', Action: 's3:GetObject', Resource: '***' }] },
      },
      attributes: {},
      dependencies: [],
      noEchoLeaves: [['PolicyDocument', 'Statement', 0, 'Resource']],
    };
    const result = await buildImportPlan(
      state,
      {
        Parameters: { Token: { Type: 'String', NoEcho: true } },
        Resources: {
          Param: {
            Type: 'AWS::IAM::Policy',
            Properties: {
              PolicyName: 'pol',
              Roles: ['role-a'],
              PolicyDocument: {
                Statement: [{ Effect: 'Allow', Action: 's3:GetObject', Resource: { Ref: 'Token' } }],
              },
            },
          },
        },
      },
      cfnClientStub,
      'Root',
      { recreateImportUnsupported: true }
    );
    expect(result.blocked).toEqual([]);
  });

  it('keeps the general reason when a mask sits OUTSIDE the marked coordinates', async () => {
    const result = await buildImportPlan(
      stateWith({ Name: '***', Value: '***' }, [['Value']]),
      template,
      cfnClientStub,
      'Root'
    );
    expect(result.blocked).toHaveLength(1);
    expect(result.blocked[0]!.reason).toMatch(/four ways a record comes to hold it/);
  });

  it('keeps the general reason for a record with no marker (pre-v11)', async () => {
    const result = await buildImportPlan(
      stateWith({ Name: '/app/token', Value: '***' }),
      template,
      cfnClientStub,
      'Root'
    );
    expect(result.blocked[0]!.reason).toMatch(/four ways a record comes to hold it/);
  });

  // go-to-k/cdkd#7189: the deploy also names a leaf that EMBEDS a custom
  // resource's NoEcho attribute; no parameter carries that value, so the
  // record is blocked with the general reason, as before it was named.
  it('keeps the general reason for a mask that embeds a NoEcho custom-resource attribute', async () => {
    const embeddedTemplate = {
      Resources: {
        Cr: { Type: 'Custom::Thing', Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:h' } },
        Param: {
          Type: 'AWS::SSM::Parameter',
          Properties: {
            Name: '/app/token',
            Value: { 'Fn::Join': ['', ['postgres://u:', { 'Fn::GetAtt': ['Cr', 'Secret'] }, '@db']] },
          },
        },
      },
    };
    const state = stateWith({ Name: '/app/token', Value: '***' }, [['Value']]);
    state.resources['Cr'] = {
      physicalId: 'cr-phys',
      resourceType: 'Custom::Thing',
      properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:h' },
      attributes: { Secret: '***' },
      noEchoAttributeNames: ['Secret'],
      dependencies: [],
    } as never;

    const result = await buildImportPlan(state, embeddedTemplate, cfnClientStub, 'Root');

    const param = result.blocked.find((b) => b.logicalId === 'Param');
    expect(param?.reason).toMatch(/four ways a record comes to hold it/);
  });

  it.each(['reordered', 'unpairable'])('recognizes an embedded attribute in a %s Method response list', async (order) => {
    const type = 'AWS::ApiGateway::Method';
    const response = (StatusCode: string, body: unknown) => ({ StatusCode, ResponseTemplates: { 'application/json': body } });
    const secret = { 'Fn::Join': ['', ['prefix-', { 'Fn::GetAtt': ['Cr', 'Secret'] }]] };
    const bag = (...items: unknown[]) => ({ Integration: { IntegrationResponses: items } });
    const path = ['Integration', 'IntegrationResponses'];
    const state = order === 'reordered'
      ? stateWith(bag(response('500', 'public'), response('200', '***')), [[...path, 1, 'ResponseTemplates', 'application/json']])
      : stateWith(bag(response('***', '***')), [path]);
    state.resources['Param']!.resourceType = type;
    state.resources['Cr'] = {
      physicalId: 'cr', resourceType: 'Custom::Thing', properties: {},
      attributes: { Secret: '***' }, noEchoAttributeNames: ['Secret'],
    };
    const plan = await buildImportPlan(state, { Resources: {
      Cr: { Type: 'Custom::Thing' },
      Param: { Type: type, Properties: bag(response('200', secret), response('500', 'public')) },
    } }, cfnClientStub, 'Root');
    expect(plan.blocked.find((b) => b.logicalId === 'Param')?.reason).toMatch(/four ways a record comes to hold it/);
  });

  it.each(['ResponseModels', 'ResponseTemplates'])('checks partially masked %s under a Ref status before exempting a NoEcho parameter', async (member) => {
    const method = member === 'ResponseModels';
    const path = method ? ['MethodResponses'] : ['Integration', 'IntegrationResponses'];
    const bag = (code: unknown, value: unknown) => {
      const items = [{ StatusCode: code, [member]: { 'application/json': value } }, { StatusCode: '500' }];
      return method ? { MethodResponses: items } : { Integration: { IntegrationResponses: items } };
    };
    const type = 'AWS::ApiGateway::Method';
    const state = stateWith(bag('200', '***'), [[...path, 0, member, 'application/json']]);
    state.resources['Param']!.resourceType = type;
    state.resources['Param']!.physicalId = 'api|root|POST';
    state.resources['Cr'] = {
      physicalId: 'cr', resourceType: 'Custom::Thing', properties: {},
      attributes: { Secret: '***' }, noEchoAttributeNames: ['Secret'],
    };
    for (const attribute of [false, true]) {
      const read = attribute ? { 'Fn::GetAtt': ['Cr', 'Secret'] } : { Ref: 'Token' };
      const source = { 'Fn::Join': ['', ['prefix-', read]] };
      const raw = bag({ Ref: 'Code' }, source);
      const conditional = (value: unknown) => ({ 'Fn::If': ['Show', value, { Ref: 'AWS::NoValue' }] });
      const variants = method ? [{ MethodResponses: conditional(raw.MethodResponses) }] : [
        { Integration: conditional(raw.Integration) },
        { Integration: { IntegrationResponses: conditional(raw.Integration?.IntegrationResponses) } },
      ];
      const mixed = [read, { Ref: 'Token' }].map((fallback) =>
        bag('200', { 'Fn::If': ['Show', source, fallback] }));
      for (const Properties of [raw, ...variants, ...mixed]) {
        const plan = await buildImportPlan(state, {
          Parameters: { Code: { Type: 'String' }, ...template.Parameters },
          Resources: { Cr: { Type: 'Custom::Thing' }, Param: { Type: type, Properties } },
        }, cfnClientStub, 'Root');
        const reason = plan.blocked.find((b) => b.logicalId === 'Param')?.reason ?? '';
        expect(reason.includes('four ways a record comes to hold it')).toBe(attribute);
      }
    }
  });

  it('still lets through a record whose embedded leaf reads a NoEcho PARAMETER', async () => {
    const result = await buildImportPlan(
      stateWith({ Name: '/app/token', Value: '***' }, [['Value']]),
      {
        ...template,
        Resources: {
          Param: {
            Type: 'AWS::SSM::Parameter',
            Properties: { Name: '/app/token', Value: { 'Fn::Join': ['', ['t-', { Ref: 'Token' }]] } },
          },
        },
      },
      cfnClientStub,
      'Root'
    );
    expect(result.blocked).toEqual([]);
  });
});
