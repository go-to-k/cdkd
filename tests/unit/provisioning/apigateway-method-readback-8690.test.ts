import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { GetMethodCommand } from '@aws-sdk/client-api-gateway';

// go-to-k/cdkd#8690: a Method's `Integration` / `MethodResponses` read-back is
// in CloudFormation's shape, so `cdkd drift` compares it with the template and
// `drift --revert` sends it back through the write path. These cases are
// derived from the SDK model and the CFn schema fixture, so a member either
// side adds fails here until it is mapped.

const mockSend = vi.fn();
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    apiGateway: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

import {
  ApiGatewayProvider,
  methodChildCalls,
} from '../../../src/provisioning/providers/apigateway-provider.js';
import {
  SDK_TO_CFN_METHOD_MEMBERS,
  withCfnMethodChildShape,
} from '../../../src/provisioning/providers/apigateway/method-cfn-shape.js';
import { putIntegrationInput } from '../../../src/provisioning/providers/apigateway/shared.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';

const require = createRequire(import.meta.url);
const SDK_MODELS = readFileSync(
  join(
    dirname(require.resolve('@aws-sdk/client-api-gateway/package.json')),
    'dist-types/models/models_0.d.ts'
  ),
  'utf8'
);
const CFN_PATHS = (
  JSON.parse(
    readFileSync(
      new URL('../../fixtures/cfn-schemas/AWS-ApiGateway-Method.json', import.meta.url),
      'utf8'
    )
  ) as { nestedPropertyPaths: Record<string, string[]> }
).nestedPropertyPaths;

/** The optional members of an exported SDK interface, from its `.d.ts`. */
function sdkMembers(name: string): string[] {
  const start = SDK_MODELS.indexOf(`export interface ${name} {`);
  if (start < 0) throw new Error(`SDK interface ${name} not found`);
  const body = SDK_MODELS.slice(start, SDK_MODELS.indexOf('\n}', start));
  return [...body.matchAll(/^\s+([a-zA-Z]+)\?: /gm)].map((m) => m[1]!);
}

// `TlsConfig` is a member `PutIntegration` sends (see `putIntegrationInput`)
// that the CFn schema fixture does not list.
const NOT_IN_CFN_SCHEMA = new Set(['TlsConfig']);

const CASES = [
  {
    sdk: 'Integration',
    names: SDK_TO_CFN_METHOD_MEMBERS.integration,
    cfn: CFN_PATHS['Integration']!.filter((p) => !p.includes('.')),
    floor: 17,
  },
  {
    sdk: 'IntegrationResponse',
    names: SDK_TO_CFN_METHOD_MEMBERS.integrationResponse,
    cfn: CFN_PATHS['Integration']!.filter((p) => p.startsWith('IntegrationResponses.')).map(
      (p) => p.slice('IntegrationResponses.'.length)
    ),
    floor: 5,
  },
  {
    sdk: 'MethodResponse',
    names: SDK_TO_CFN_METHOD_MEMBERS.methodResponse,
    cfn: CFN_PATHS['MethodResponses']!,
    floor: 3,
  },
];

describe('SDK -> CloudFormation member map covers both models (go-to-k/cdkd#8690)', () => {
  for (const { sdk, names, cfn, floor } of CASES) {
    it(`maps every SDK ${sdk} member onto a CloudFormation member`, () => {
      const members = sdkMembers(sdk);
      expect(members.length).toBeGreaterThanOrEqual(floor);
      for (const member of members) {
        const cfnName = names[member];
        expect(cfnName, `SDK ${sdk}.${member} has no CloudFormation name`).toBeDefined();
        if (!NOT_IN_CFN_SCHEMA.has(cfnName!)) expect(cfn).toContain(cfnName);
      }
    });

    it(`reads back every CloudFormation ${sdk} member`, () => {
      expect(cfn.length).toBeGreaterThanOrEqual(Math.min(floor, 3));
      for (const member of cfn) expect(Object.values(names)).toContain(member);
    });
  }
});

/** A GetMethod answer setting every SDK Integration / response member. */
function fullGetMethod(): Record<string, unknown> {
  return {
    httpMethod: 'POST',
    authorizationType: 'NONE',
    apiKeyRequired: false,
    methodIntegration: {
      type: 'HTTP',
      httpMethod: 'POST',
      uri: 'https://example.com/a',
      connectionType: 'VPC_LINK',
      connectionId: 'vl-1',
      credentials: 'arn:aws:iam::123456789012:role/r',
      requestParameters: { 'integration.request.header.X': 'method.request.header.X' },
      requestTemplates: { 'application/json': '{}' },
      passthroughBehavior: 'NEVER',
      contentHandling: 'CONVERT_TO_TEXT',
      timeoutInMillis: 5000,
      cacheNamespace: 'res-1',
      cacheKeyParameters: ['method.request.header.X'],
      integrationResponses: {
        '500': { statusCode: '500', selectionPattern: '5\\d{2}' },
        '200': {
          statusCode: '200',
          selectionPattern: '',
          responseParameters: { 'method.response.header.Y': "'y'" },
          responseTemplates: { 'application/json': '{}' },
          contentHandling: 'CONVERT_TO_TEXT',
        },
      },
      tlsConfig: { insecureSkipVerification: true },
      responseTransferMode: 'BUFFERED',
      integrationTarget: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/net/n/1',
    },
    methodResponses: {
      '500': { statusCode: '500' },
      '200': {
        statusCode: '200',
        responseParameters: { 'method.response.header.Y': false },
        responseModels: { 'application/json': 'Empty' },
      },
    },
  };
}

describe('readCurrentState(AWS::ApiGateway::Method) in CloudFormation shape (go-to-k/cdkd#8690)', () => {
  beforeEach(() => mockSend.mockReset());

  async function readBack(answer: Record<string, unknown>): Promise<Record<string, unknown>> {
    mockSend.mockResolvedValueOnce(answer);
    const result = await new ApiGatewayProvider().readCurrentState(
      'api-1|res-1|POST',
      'M',
      'AWS::ApiGateway::Method'
    );
    expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(GetMethodCommand);
    return result as Record<string, unknown>;
  }

  it('emits no SDK-spelled member at any depth', async () => {
    const result = await readBack(fullGetMethod());
    const walk = (value: unknown, path: string): void => {
      if (Array.isArray(value)) value.forEach((v, i) => walk(v, `${path}[${i}]`));
      else if (value !== null && typeof value === 'object') {
        for (const [key, member] of Object.entries(value)) {
          // Map-valued members are keyed by AWS-defined strings, not names.
          if (/^(Request|Response)(Parameters|Templates|Models)$/.test(key)) continue;
          expect(key, `${path}.${key}`).toMatch(/^[A-Z]/);
          walk(member, `${path}.${key}`);
        }
      }
    };
    walk(result['Integration'], 'Integration');
    walk(result['MethodResponses'], 'MethodResponses');
    expect(Array.isArray(result['MethodResponses'])).toBe(true);
  });

  it('round-trips into the same PutIntegration request the SDK answered', async () => {
    const answer = fullGetMethod();
    const result = await readBack(answer);
    // The method's own verb differs from the integration's, so a member read
    // onto the wrong field shows.
    const ids = { restApiId: 'api-1', resourceId: 'res-1', httpMethod: 'GET' };
    const input = putIntegrationInput(ids, result['Integration'] as Record<string, unknown>) as unknown as Record<string, unknown>;
    const sdk = answer['methodIntegration'] as Record<string, unknown>;
    for (const member of sdkMembers('Integration')) {
      if (member === 'integrationResponses') continue; // put one by one
      const field = member === 'httpMethod' ? 'integrationHttpMethod' : member;
      expect(input[field], member).toEqual(sdk[member]);
    }
    // And the write path plans nothing for a read-back against itself.
    expect(methodChildCalls(ids, result, structuredClone(result))).toEqual([]);
  });

  it('emits {} and [] for a method with no integration and no responses', async () => {
    const result = await readBack({ httpMethod: 'GET', authorizationType: 'NONE' });
    expect(result['Integration']).toEqual({});
    expect(result['MethodResponses']).toEqual([]);
  });
});

describe('cdkd drift compares a Method like with like (go-to-k/cdkd#8690)', () => {
  beforeEach(() => mockSend.mockReset());
  const provider = new ApiGatewayProvider();
  const canon = (p: Record<string, unknown>): Record<string, unknown> =>
    provider.canonicalizeDriftProperties('AWS::ApiGateway::Method', p);
  const drift = (base: Record<string, unknown>, aws: Record<string, unknown>): string[] =>
    calculateResourceDrift(canon(base), canon(aws), {
      resourceType: 'AWS::ApiGateway::Method',
    }).map((d) => d.path);

  async function live(answer: Record<string, unknown>): Promise<Record<string, unknown>> {
    mockSend.mockResolvedValueOnce(answer);
    return (await provider.readCurrentState(
      'api-1|res-1|POST',
      'M',
      'AWS::ApiGateway::Method'
    )) as Record<string, unknown>;
  }

  const lambdaUri =
    'arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:f/invocations';
  const proxyAnswer = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    httpMethod: 'POST',
    authorizationType: 'NONE',
    methodIntegration: {
      type: 'AWS_PROXY',
      httpMethod: 'POST',
      uri: lambdaUri,
      passthroughBehavior: 'WHEN_NO_MATCH',
      timeoutInMillis: 29000,
      cacheNamespace: 'res-1',
      cacheKeyParameters: [],
      responseTransferMode: 'BUFFERED',
      ...overrides,
    },
  });

  it('reports no drift for a template baseline AWS matches (no observed baseline)', async () => {
    const template = {
      HttpMethod: 'POST',
      AuthorizationType: 'NONE',
      Integration: { IntegrationHttpMethod: 'POST', Type: 'AWS_PROXY', Uri: lambdaUri },
    };
    expect(drift(template, await live(proxyAnswer()))).toEqual([]);
  });

  it('reports a re-pointed integration on that template baseline', async () => {
    const template = { Integration: { IntegrationHttpMethod: 'POST', Type: 'AWS_PROXY', Uri: lambdaUri } };
    const other = lambdaUri.replace('function:f', 'function:g');
    expect(drift(template, await live(proxyAnswer({ uri: other })))).toEqual(['Integration.Uri']);
  });

  it('compares a baseline an older cdkd captured in the SDK shape', async () => {
    const legacy = {
      Integration: (proxyAnswer()['methodIntegration'] as Record<string, unknown>),
      MethodResponses: {},
    };
    expect(drift(legacy, await live(proxyAnswer()))).toEqual([]);
    expect(drift(legacy, await live(proxyAnswer({ timeoutInMillis: 5000 })))).toEqual([
      'Integration.TimeoutInMillis',
    ]);
  });

  it('reads responses keyed by status code, not by list position', () => {
    const a = { MethodResponses: [{ StatusCode: '500' }, { StatusCode: '200' }] };
    const b = withCfnMethodChildShape({ MethodResponses: { '200': { statusCode: '200' }, '500': { statusCode: '500' } } });
    expect(drift(a, b)).toEqual([]);
  });
});

describe('the deploy own-write capture reads Method responses by status code (go-to-k/cdkd#8690 review)', () => {
  it('does not name a reordered MethodResponses list unapplied', async () => {
    const { unappliedSentKeys } = await import(
      '../../../src/deployment/deploy-engine/observed-capture-unapplied.js'
    );
    const base = { RestApiId: 'api-1', ResourceId: 'res-1', HttpMethod: 'GET', AuthorizationType: 'NONE' };
    const ordered = [{ StatusCode: '200' }, { StatusCode: '400' }];
    const record = (responses: unknown[]): Record<string, unknown> => ({
      resourceType: 'AWS::ApiGateway::Method',
      physicalId: 'api-1|res-1|GET',
      provisionedBy: 'sdk',
      properties: { ...base, MethodResponses: responses },
      observedProperties: { ...base, MethodResponses: ordered },
    });
    const keys = await unappliedSentKeys({
      provider: new ApiGatewayProvider(),
      prior: record(ordered) as never,
      record: record([{ StatusCode: '400' }, { StatusCode: '200' }]) as never,
      readback: { ...base, MethodResponses: ordered },
    });
    expect(keys).toEqual([]);
  });
});

describe('method-cfn-shape leaves what is not an SDK response map alone (go-to-k/cdkd#8690 review)', () => {
  const IDS = { restApiId: 'api', resourceId: 'res', httpMethod: 'GET' };
  const live = {
    Integration: { Type: 'MOCK', IntegrationResponses: [{ StatusCode: '200' }] },
    MethodResponses: [{ StatusCode: '200' }],
  };

  it('never reads an unresolved intrinsic as a response map', () => {
    const recorded = {
      Integration: { Type: 'MOCK', IntegrationResponses: { 'Fn::If': ['C', [], []] } },
      MethodResponses: { 'Fn::If': ['C', [{ StatusCode: '200' }], []] },
    };
    expect(withCfnMethodChildShape(recorded)).toEqual(recorded);
    expect(methodChildCalls(IDS, recorded, live)).toEqual([]);
  });

  it('plans nothing for equal responses held in null-prototype objects', () => {
    const nullProto = (o: Record<string, unknown>): Record<string, unknown> =>
      Object.assign(Object.create(null) as Record<string, unknown>, o);
    const rebuilt = {
      Integration: nullProto({ Type: 'MOCK', IntegrationResponses: [nullProto({ StatusCode: '200' })] }),
      MethodResponses: [nullProto({ StatusCode: '200' })],
    };
    expect(methodChildCalls(IDS, rebuilt, live)).toEqual([]);
  });
});
