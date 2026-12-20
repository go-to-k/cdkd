import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { isRefusedBeforeApplying, priorAttemptLookup, withPriorAttempts } from '../../../src/deployment/prior-attempt-scope.js';
import {
  DeleteIntegrationResponseCommand,
  GetMethodCommand,
  NotFoundException,
  PutIntegrationCommand,
  UpdateMethodCommand,
} from '@aws-sdk/client-api-gateway';

// go-to-k/cdkd#5140: a Method update applies its Integration and responses,
// in the order API Gateway accepts (measured live: PutIntegration drops every
// integration response; PutIntegrationResponse overwrites; PutMethodResponse
// refuses an existing status code).
const mockSend = vi.fn();
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    apiGateway: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));
vi.mock('@aws-sdk/client-api-gateway', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-api-gateway')>();
  return {
    ...actual,
    APIGatewayClient: vi.fn(() => ({
      send: (command: unknown) => mockSend(command),
      config: { retryStrategy: () => Promise.resolve(undefined) },
    })),
  };
});

import {
  ApiGatewayProvider,
  methodChildCalls,
} from '../../../src/provisioning/providers/apigateway-provider.js';

const IDS = { restApiId: 'api', resourceId: 'res', httpMethod: 'GET' };
const OLD_URI = 'arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:123456789012:function:old/invocations';
const NEW_URI = OLD_URI.replace('function:old', 'function:new');
const IR200 = { StatusCode: '200', ResponseTemplates: { 'application/json': '{"v":1}' } };
const MR200 = { StatusCode: '200', ResponseParameters: { 'method.response.header.X-A': false } };
const integration = (uri: string, responses?: unknown[]): Record<string, unknown> => ({
  Type: 'AWS_PROXY',
  IntegrationHttpMethod: 'POST',
  Uri: uri,
  ...(responses !== undefined && { IntegrationResponses: responses }),
});

/** Each call as `<Command name> <statusCode?> <uri?>`, in order. */
function shape(calls: ReturnType<typeof methodChildCalls>): string[] {
  return calls.map(({ command }) => {
    const input = command.input as { statusCode?: string; uri?: string };
    return [command.constructor.name, input.statusCode, input.uri].filter(Boolean).join(' ');
  });
}

describe('methodChildCalls (go-to-k/cdkd#5140)', () => {
  it('calls nothing when neither side changed', () => {
    const props = { Integration: integration(OLD_URI, [IR200]), MethodResponses: [MR200] };
    expect(methodChildCalls(IDS, props, structuredClone(props))).toEqual([]);
  });

  it('puts a changed integration, then every integration response it dropped', () => {
    const calls = methodChildCalls(
      IDS,
      { Integration: integration(NEW_URI, [IR200]), MethodResponses: [MR200] },
      { Integration: integration(OLD_URI, [IR200]), MethodResponses: [MR200] }
    );
    expect(shape(calls)).toEqual([
      `PutIntegrationCommand ${NEW_URI}`,
      'PutIntegrationResponseCommand 200',
    ]);
  });

  it('overwrites only a changed integration response', () => {
    const changed = { ...IR200, ResponseTemplates: { 'application/json': '{"v":2}' } };
    expect(
      shape(
        methodChildCalls(
          IDS,
          { Integration: integration(OLD_URI, [changed]) },
          { Integration: integration(OLD_URI, [IR200]) }
        )
      )
    ).toEqual(['PutIntegrationResponseCommand 200']);
  });

  it('deletes a removed integration response', () => {
    expect(
      shape(
        methodChildCalls(
          IDS,
          { Integration: integration(OLD_URI, []) },
          { Integration: integration(OLD_URI, [IR200]) }
        )
      )
    ).toEqual(['DeleteIntegrationResponseCommand 200']);
  });

  it('deletes then puts a changed method response, its integration response around it', () => {
    const changedMr = { ...MR200, ResponseParameters: { 'method.response.header.X-B': false } };
    expect(
      shape(
        methodChildCalls(
          IDS,
          { Integration: integration(OLD_URI, [IR200]), MethodResponses: [changedMr] },
          { Integration: integration(OLD_URI, [IR200]), MethodResponses: [MR200] }
        )
      )
    ).toEqual([
      'DeleteIntegrationResponseCommand 200',
      'DeleteMethodResponseCommand 200',
      'PutMethodResponseCommand 200',
      'PutIntegrationResponseCommand 200',
    ]);
  });

  it('puts a new method response before the integration response mapping onto it', () => {
    expect(
      shape(
        methodChildCalls(
          IDS,
          { Integration: integration(OLD_URI, [IR200]), MethodResponses: [MR200] },
          { Integration: integration(OLD_URI) }
        )
      )
    ).toEqual(['PutMethodResponseCommand 200', 'PutIntegrationResponseCommand 200']);
  });

  it('deletes a removed integration and puts an added one', () => {
    expect(shape(methodChildCalls(IDS, {}, { Integration: integration(OLD_URI, [IR200]) }))).toEqual([
      'DeleteIntegrationCommand',
    ]);
    expect(shape(methodChildCalls(IDS, { Integration: integration(NEW_URI, [IR200]) }, {}))).toEqual([
      `PutIntegrationCommand ${NEW_URI}`,
      'PutIntegrationResponseCommand 200',
    ]);
  });

  it('reads an empty Integration as none, never putting an integration with no type', () => {
    expect(methodChildCalls(IDS, { Integration: {} }, {})).toEqual([]);
    expect(methodChildCalls(IDS, {}, { Integration: {} })).toEqual([]);
  });
});

describe('methodChildCalls reads an SDK-shaped side in CloudFormation\'s shape (go-to-k/cdkd#8690)', () => {
  // The SDK's camelCase integration and a status-code-keyed map of method
  // responses: what `readCurrentState` emitted before go-to-k/cdkd#8690, and
  // what a drift baseline captured then still holds.
  const readBack = {
    Integration: {
      type: 'AWS_PROXY',
      httpMethod: 'POST',
      uri: OLD_URI,
      integrationResponses: { '200': { statusCode: '200' } },
    },
    MethodResponses: { '200': { statusCode: '200' } },
  };
  const template = { Integration: integration(NEW_URI, [IR200]), MethodResponses: [MR200] };

  it('plans the template against an SDK-shaped previous side', () => {
    expect(shape(methodChildCalls(IDS, template, readBack))).toEqual([
      'DeleteIntegrationResponseCommand 200',
      'DeleteMethodResponseCommand 200',
      'PutMethodResponseCommand 200',
      `PutIntegrationCommand ${NEW_URI}`,
      'PutIntegrationResponseCommand 200',
    ]);
  });

  it('restores an SDK-shaped baseline over a CloudFormation-shaped live side', () => {
    const live = { Integration: integration(NEW_URI, [{ StatusCode: '200' }]), MethodResponses: [{ StatusCode: '200' }] };
    expect(shape(methodChildCalls(IDS, readBack, live))).toEqual([`PutIntegrationCommand ${OLD_URI}`, 'PutIntegrationResponseCommand 200']);
  });

  it('plans nothing when both sides hold the same values in different shapes', () => {
    const same = { Integration: integration(OLD_URI, [{ StatusCode: '200' }]), MethodResponses: [{ StatusCode: '200' }] };
    expect(methodChildCalls(IDS, readBack, same)).toEqual([]);
    expect(methodChildCalls(IDS, same, readBack)).toEqual([]);
  });

  it('leaves a side in neither shape alone, never putting an integration with no type', () => {
    expect(methodChildCalls(IDS, template, { Integration: 'x', MethodResponses: 'y' })).toEqual([]);
  });
});

describe('ApiGatewayProvider.update Method applies the integration (go-to-k/cdkd#5140)', () => {
  beforeEach(() => mockSend.mockReset());

  const base = {
    RestApiId: 'api',
    ResourceId: 'res',
    HttpMethod: 'GET',
    AuthorizationType: 'NONE',
  };

  it.each([{}, { replayingState: true }, { desiredFromAwsReadback: true }])('reads masked response targets before any writes (%j)', async (context) => {
    const provider = new ApiGatewayProvider();
    const previous = { ...base, MethodResponses: [{ StatusCode: '***' }],
      Integration: { Type: 'MOCK', IntegrationResponses: [{ StatusCode: '***', SelectionPattern: '***' }] } };
    const desired = { ...base, MethodResponses: [{ StatusCode: '200' }],
      Integration: { Type: 'MOCK', IntegrationResponses: [{ StatusCode: '200', SelectionPattern: 'ok' }] } };
    mockSend.mockResolvedValueOnce({
      methodResponses: { '200': { statusCode: '200' } },
      methodIntegration: { type: 'MOCK', integrationResponses: { '200': { statusCode: '200', selectionPattern: 'old' } } },
    }).mockResolvedValue({});
    await provider.update('M', 'api|res|GET', 'AWS::ApiGateway::Method', desired, previous, context);
    expect(mockSend.mock.calls.map(([c]) => c.constructor.name)).toEqual(['GetMethodCommand', 'PutIntegrationResponseCommand']);
    expect(mockSend.mock.calls[1]![0].input.statusCode).toBe('200');
    expect(previous.MethodResponses[0]!.StatusCode).toBe('***');
    const live = (method: string, integration: string) => ({
      methodResponses: { [method]: { statusCode: method } },
      methodIntegration: { type: 'MOCK', integrationResponses: { [integration]: { statusCode: integration } } },
    });
    for (const read of [{}, live('500', '200'), live('200', '500'), new Error('read failed')]) {
      mockSend.mockReset();
      if (read instanceof Error) mockSend.mockRejectedValueOnce(read);
      else mockSend.mockResolvedValueOnce(read);
      await expect(provider.update('M', 'api|res|GET', 'AWS::ApiGateway::Method',
        { ...desired, ApiKeyRequired: true }, previous, context)).rejects.toThrow();
      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(mockSend.mock.calls[0]![0]).toBeInstanceOf(GetMethodCommand);
    }
  });

  const responseBag = (method: string, integration: string) => ({
    ...base, MethodResponses: [{ StatusCode: method }],
    Integration: { Type: 'MOCK', IntegrationResponses: [{ StatusCode: integration }] },
  });
  const known = responseBag('200', '200');
  const masked = responseBag('***', '***');
  const send = (previous = masked, desired = known) =>
    new ApiGatewayProvider().update('M', 'api|res|GET', 'AWS::ApiGateway::Method', desired, previous);

  it.each([true, false])('reads only the unknown list (unknown MethodResponses: %s)', async (method) => {
    const entries = (unknown: boolean) => ({ '200': {}, ...(!unknown && { '400': {} }) });
    mockSend.mockResolvedValueOnce({
      methodResponses: entries(method),
      methodIntegration: { type: 'MOCK', integrationResponses: entries(!method) },
    });
    await send(method ? responseBag('***', '200') : responseBag('200', '***'));
    expect(mockSend.mock.calls.map(([c]) => c.constructor.name)).toEqual(['GetMethodCommand']);
  });

  it('allows additions when GetMethod confirms an empty response set', async () => {
    mockSend.mockResolvedValueOnce({ httpMethod: 'GET', methodIntegration: { type: 'MOCK' } }).mockResolvedValue({});
    await send();
    expect(mockSend.mock.calls.map(([c]) => c.constructor.name)).toEqual([
      'GetMethodCommand', 'PutMethodResponseCommand', 'PutIntegrationResponseCommand',
    ]);
  });

  it('recreates the missing integration before its responses', async () => {
    mockSend.mockResolvedValueOnce({ httpMethod: 'GET' }).mockResolvedValue({});
    await send();
    expect(mockSend.mock.calls.map(([c]) => c.constructor.name)).toEqual([
      'GetMethodCommand', 'PutMethodResponseCommand', 'PutIntegrationCommand', 'PutIntegrationResponseCommand',
    ]);
  });

  it('keeps rejected plans out of rollback evidence unless a previous write may have landed', async () => {
    const attempts = priorAttemptLookup('M', async () => []);
    const rejected = async (desired = known) => {
      const failure = await withPriorAttempts(attempts, () => send(masked, desired)).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      return isRefusedBeforeApplying(failure, 'M');
    };
    for (const error of [new Error('read failed'), new NotFoundException({ message: 'gone', $metadata: {} })]) {
      mockSend.mockRejectedValueOnce(error);
      expect(await rejected()).toBe(true);
    }
    mockSend.mockResolvedValueOnce({ httpMethod: 'GET', methodResponses: { '400': {} } });
    expect(await rejected()).toBe(true);
    for (const duplicate of [
      { ...known, MethodResponses: [...known.MethodResponses, ...known.MethodResponses] },
      { ...known, Integration: { Type: 'MOCK', IntegrationResponses: [...known.Integration.IntegrationResponses, ...known.Integration.IntegrationResponses] } },
    ]) {
      mockSend.mockResolvedValueOnce({ httpMethod: 'GET' });
      expect(await rejected(duplicate)).toBe(true);
    }
    expect(mockSend.mock.calls.every(([command]) => command instanceof GetMethodCommand)).toBe(true);
    mockSend.mockResolvedValueOnce({ httpMethod: 'GET' }).mockRejectedValueOnce(new Error('write interrupted'));
    expect(await rejected()).toBe(false);
    mockSend.mockRejectedValueOnce(new Error('read failed on retry'));
    expect(await rejected()).toBe(false);
  });

  it('sends the new Uri to AWS without an UpdateMethod when only the integration changed', async () => {
    mockSend.mockResolvedValue({});
    const provider = new ApiGatewayProvider();
    await provider.update(
      'M',
      'api|res|GET',
      'AWS::ApiGateway::Method',
      { ...base, Integration: integration(NEW_URI) },
      { ...base, Integration: integration(OLD_URI) }
    );
    const sent = mockSend.mock.calls.map(([c]) => c as { constructor: { name: string }; input: { uri?: string } });
    expect(sent.some((c) => c instanceof UpdateMethodCommand)).toBe(false);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toBeInstanceOf(PutIntegrationCommand);
    expect(sent[0]!.input.uri).toBe(NEW_URI);
  });

  it('treats a delete of an already-gone sub-resource as done, but not a failed put', async () => {
    mockSend.mockImplementation(async (command: unknown) => {
      if (command instanceof DeleteIntegrationResponseCommand) {
        throw new NotFoundException({ message: 'Invalid Response status code specified', $metadata: {} });
      }
      return {};
    });
    const provider = new ApiGatewayProvider();
    await expect(
      provider.update(
        'M',
        'api|res|GET',
        'AWS::ApiGateway::Method',
        { ...base, Integration: integration(OLD_URI, []) },
        { ...base, Integration: integration(OLD_URI, [IR200]) }
      )
    ).resolves.toMatchObject({ wasReplaced: false });

    mockSend.mockReset();
    mockSend.mockImplementation(async (command: unknown) => {
      if (command instanceof PutIntegrationCommand) {
        throw new NotFoundException({ message: 'Invalid Method identifier specified', $metadata: {} });
      }
      return {};
    });
    await expect(
      provider.update(
        'M',
        'api|res|GET',
        'AWS::ApiGateway::Method',
        { ...base, Integration: integration(NEW_URI) },
        { ...base, Integration: integration(OLD_URI) }
      )
    ).rejects.toThrow(/Failed to update API Gateway Method M/);
  });
});

describe('methodChildCalls never reads a non-list IntegrationResponses as none (go-to-k/cdkd#8690 review)', () => {
  it('plans nothing rather than deleting the live integration responses', () => {
    const recorded = { Integration: { Type: 'MOCK', IntegrationResponses: { 'Fn::If': ['C', [], []] } } };
    const live = { Integration: { Type: 'MOCK', IntegrationResponses: [{ StatusCode: '200' }] } };
    expect(methodChildCalls(IDS, recorded, live)).toEqual([]);
  });
});
