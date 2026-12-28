/**
 * go-to-k/cdkd#7977: `readResourceAbsence` on the Lambda / EventBridge SDK
 * providers. `true` only on the typed `ResourceNotFoundException` for exactly
 * the id `create()` records, read through the delete client in the expected
 * region; every other answer is `false` (found) or not `true`.
 */
import { describe, it, expect, beforeEach, vi } from 'vite-plus/test';
import {
  GetEventSourceMappingCommand,
  GetFunctionEventInvokeConfigCommand,
  GetFunctionUrlConfigCommand,
  GetLayerVersionByArnCommand,
} from '@aws-sdk/client-lambda';
import { GetMicrovmImageCommand } from '@aws-sdk/client-lambda-microvms';
import { GetNetworkConnectorCommand } from '@aws-sdk/client-lambda-core';
import {
  GetWebFunctionEndpointCommand,
  GetWebFunctionRevisionCommand,
} from '@aws-sdk/client-lambda-web';
import {
  DescribeArchiveCommand,
  DescribeEventBusCommand,
  DescribeRuleCommand,
} from '@aws-sdk/client-eventbridge';

const mockSend = vi.fn();
let clientRegion = 'us-east-1';

vi.mock('../../../src/utils/aws-clients.js', () => {
  const client = () => ({
    send: (cmd: object) => mockSend(cmd),
    config: { region: () => Promise.resolve(clientRegion) },
  });
  return {
    getAwsClients: () => ({
      lambda: client(),
      lambdaCore: client(),
      lambdaMicrovms: client(),
      lambdaWeb: client(),
      eventBridge: client(),
    }),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return { getLogger: () => ({ child: () => childLogger }) };
});

import { LambdaEventInvokeConfigProvider } from '../../../src/provisioning/providers/lambda-event-invoke-config-provider.js';
import { LambdaEventSourceMappingProvider } from '../../../src/provisioning/providers/lambda-eventsource-provider.js';
import { LambdaLayerVersionProvider } from '../../../src/provisioning/providers/lambda-layer-provider.js';
import { LambdaMicrovmImageProvider } from '../../../src/provisioning/providers/lambda-microvm-image-provider.js';
import { LambdaNetworkConnectorProvider } from '../../../src/provisioning/providers/lambda-network-connector-provider.js';
import { LambdaUrlProvider } from '../../../src/provisioning/providers/lambda-url-provider.js';
import { LambdaWebFunctionEndpointProvider } from '../../../src/provisioning/providers/lambda-web-function-endpoint-provider.js';
import { LambdaWebFunctionRevisionProvider } from '../../../src/provisioning/providers/lambda-web-function-revision-provider.js';
import { EventBridgeArchiveProvider } from '../../../src/provisioning/providers/eventbridge-archive-provider.js';
import { EventBridgeBusProvider } from '../../../src/provisioning/providers/eventbridge-bus-provider.js';
import { EventBridgeRuleProvider } from '../../../src/provisioning/providers/eventbridge-rule-provider.js';

interface AbsenceReader {
  readResourceAbsence?(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined>;
}

function awsError(name: string): Error {
  const error = new Error(`${name} raised`);
  error.name = name;
  return error;
}

const ACCOUNT = '123456789012';
const FN_ARN = `arn:aws:lambda:us-east-1:${ACCOUNT}:function:my-fn`;
const WEB_FN = `arn:aws:lambda:us-east-1:${ACCOUNT}:web-function/web`;

interface Row {
  type: string;
  make: () => AbsenceReader;
  id: string;
  command: new (input: never) => object;
  input: Record<string, unknown>;
  found: Record<string, unknown>;
  /** A found item naming another resource: answered `undefined`. */
  other?: Record<string, unknown>;
  malformed: string[];
  /** The same id in another region: no call. */
  crossRegion?: string;
}

const ROWS: Row[] = [
  {
    type: 'AWS::Lambda::EventInvokeConfig',
    make: () => new LambdaEventInvokeConfigProvider(),
    id: 'my-fn|live',
    command: GetFunctionEventInvokeConfigCommand,
    input: { FunctionName: 'my-fn', Qualifier: 'live' },
    found: { FunctionArn: `${FN_ARN}:live` },
    malformed: ['my-fn', '|live', 'my-fn|', 'my-fn|live|x', 'my fn|live'],
    crossRegion: `arn:aws:lambda:eu-west-1:${ACCOUNT}:function:my-fn|$LATEST`,
  },
  {
    type: 'AWS::Lambda::EventSourceMapping',
    make: () => new LambdaEventSourceMappingProvider(),
    id: '6ba7b810-9dad-41d1-80b4-00c04fd430c8',
    command: GetEventSourceMappingCommand,
    input: { UUID: '6ba7b810-9dad-41d1-80b4-00c04fd430c8' },
    found: { UUID: '6ba7b810-9dad-41d1-80b4-00c04fd430c8' },
    other: { UUID: '00000000-0000-4000-8000-000000000000' },
    malformed: ['', 'not-a-uuid', `arn:aws:lambda:us-east-1:${ACCOUNT}:event-source-mapping:x`],
  },
  {
    type: 'AWS::Lambda::LayerVersion',
    make: () => new LambdaLayerVersionProvider(),
    id: `arn:aws:lambda:us-east-1:${ACCOUNT}:layer:my-layer:3`,
    command: GetLayerVersionByArnCommand,
    input: { Arn: `arn:aws:lambda:us-east-1:${ACCOUNT}:layer:my-layer:3` },
    found: { LayerVersionArn: `arn:aws:lambda:us-east-1:${ACCOUNT}:layer:my-layer:3` },
    other: { LayerVersionArn: `arn:aws:lambda:us-east-1:${ACCOUNT}:layer:my-layer:4` },
    malformed: ['my-layer', `arn:aws:lambda:us-east-1:${ACCOUNT}:layer:my-layer`],
    crossRegion: `arn:aws:lambda:eu-west-1:${ACCOUNT}:layer:my-layer:3`,
  },
  {
    type: 'AWS::Lambda::MicrovmImage',
    make: () => new LambdaMicrovmImageProvider(),
    id: `arn:aws:lambda:us-east-1:${ACCOUNT}:microvm-image:img`,
    command: GetMicrovmImageCommand,
    input: { imageIdentifier: `arn:aws:lambda:us-east-1:${ACCOUNT}:microvm-image:img` },
    found: { imageArn: `arn:aws:lambda:us-east-1:${ACCOUNT}:microvm-image:img`, state: 'DELETING' },
    other: { imageArn: `arn:aws:lambda:us-east-1:${ACCOUNT}:microvm-image:other` },
    malformed: ['img', `arn:aws:lambda:us-east-1:${ACCOUNT}:layer:img:1`],
    crossRegion: `arn:aws:lambda:eu-west-1:${ACCOUNT}:microvm-image:img`,
  },
  {
    type: 'AWS::Lambda::NetworkConnector',
    make: () => new LambdaNetworkConnectorProvider(),
    id: `arn:aws:lambda:us-east-1:${ACCOUNT}:network-connector:nc-1`,
    command: GetNetworkConnectorCommand,
    input: { Identifier: `arn:aws:lambda:us-east-1:${ACCOUNT}:network-connector:nc-1` },
    found: { Arn: `arn:aws:lambda:us-east-1:${ACCOUNT}:network-connector:nc-1` },
    other: { Arn: `arn:aws:lambda:us-east-1:${ACCOUNT}:network-connector:nc-2` },
    malformed: ['nc-1', `arn:aws:lambda:us-east-1:${ACCOUNT}:function:nc-1`],
    crossRegion: `arn:aws:lambda:eu-west-1:${ACCOUNT}:network-connector:nc-1`,
  },
  {
    type: 'AWS::Lambda::Url',
    make: () => new LambdaUrlProvider(),
    id: `${FN_ARN}:live`,
    command: GetFunctionUrlConfigCommand,
    input: { FunctionName: `${FN_ARN}:live` },
    found: { FunctionArn: `${FN_ARN}:live` },
    malformed: [
      'my-fn',
      `${ACCOUNT}:function:my-fn`,
      `arn:aws:lambda:us-east-1:${ACCOUNT}:layer:x:1`,
    ],
    crossRegion: `arn:aws:lambda:eu-west-1:${ACCOUNT}:function:my-fn`,
  },
  {
    type: 'AWS::Lambda::WebFunctionEndpoint',
    make: () => new LambdaWebFunctionEndpointProvider(),
    id: `${WEB_FN}/endpoint/prod`,
    command: GetWebFunctionEndpointCommand,
    input: { functionName: WEB_FN, endpointName: 'prod' },
    found: { endpointArn: `${WEB_FN}/endpoint/prod` },
    other: { endpointArn: `${WEB_FN}/endpoint/dev` },
    malformed: ['prod', `${WEB_FN}/revision/rev-1`, WEB_FN],
    crossRegion: `arn:aws:lambda:eu-west-1:${ACCOUNT}:web-function/web/endpoint/prod`,
  },
  {
    type: 'AWS::Lambda::WebFunctionRevision',
    make: () => new LambdaWebFunctionRevisionProvider(),
    id: `${WEB_FN}/revision/rev-1`,
    command: GetWebFunctionRevisionCommand,
    input: { functionName: WEB_FN, revisionId: `${WEB_FN}/revision/rev-1` },
    found: { revisionArn: `${WEB_FN}/revision/rev-1` },
    other: { revisionArn: `${WEB_FN}/revision/rev-2` },
    malformed: ['rev-1', `${WEB_FN}/endpoint/prod`],
    crossRegion: `arn:aws:lambda:eu-west-1:${ACCOUNT}:web-function/web/revision/rev-1`,
  },
  {
    type: 'AWS::Events::Archive',
    make: () => new EventBridgeArchiveProvider(),
    id: 'my-archive',
    command: DescribeArchiveCommand,
    input: { ArchiveName: 'my-archive' },
    found: { ArchiveName: 'my-archive' },
    other: { ArchiveName: 'another' },
    malformed: ['', `arn:aws:events:us-east-1:${ACCOUNT}:archive/my-archive`],
  },
  {
    type: 'AWS::Events::EventBus',
    make: () => new EventBridgeBusProvider(),
    id: 'my-bus',
    command: DescribeEventBusCommand,
    input: { Name: 'my-bus' },
    found: { Name: 'my-bus' },
    other: { Name: 'default' },
    malformed: ['', 'bad bus', `arn:aws:events:us-east-1:${ACCOUNT}:event-bus/my-bus`],
  },
  {
    type: 'AWS::Events::Rule',
    make: () => new EventBridgeRuleProvider(),
    id: `arn:aws:events:us-east-1:${ACCOUNT}:rule/my-bus/my-rule`,
    command: DescribeRuleCommand,
    input: { Name: 'my-rule', EventBusName: `arn:aws:events:us-east-1:${ACCOUNT}:event-bus/my-bus` },
    found: { Arn: `arn:aws:events:us-east-1:${ACCOUNT}:rule/my-bus/my-rule` },
    other: { Arn: `arn:aws:events:us-east-1:${ACCOUNT}:rule/my-rule` },
    malformed: ['my-rule', `arn:aws:events:us-east-1:${ACCOUNT}:event-bus/my-bus`],
    crossRegion: `arn:aws:events:eu-west-1:${ACCOUNT}:rule/my-bus/my-rule`,
  },
];

const CTX = { expectedRegion: 'us-east-1' };

beforeEach(() => {
  mockSend.mockReset();
  mockSend.mockResolvedValue({});
  clientRegion = 'us-east-1';
});

describe.each(ROWS)('$type readResourceAbsence (go-to-k/cdkd#7977)', (row) => {
  const read = (id: string, type = row.type, ctx = CTX) =>
    row.make().readResourceAbsence!(id, type, ctx);

  it('reads the exact id and answers true on ResourceNotFoundException', async () => {
    mockSend.mockRejectedValueOnce(awsError('ResourceNotFoundException'));
    await expect(read(row.id)).resolves.toBe(true);
    expect(mockSend).toHaveBeenCalledTimes(1);
    const sent = mockSend.mock.calls[0]![0] as { input: unknown };
    expect(sent).toBeInstanceOf(row.command);
    expect(sent.input).toEqual(row.input);
  });

  it('answers false when the resource is found', async () => {
    mockSend.mockResolvedValueOnce(row.found);
    await expect(read(row.id)).resolves.toBe(false);
  });

  if (row.other) {
    const other = row.other;
    it('answers undefined when the item found names another resource', async () => {
      mockSend.mockResolvedValueOnce(other);
      await expect(read(row.id)).resolves.toBeUndefined();
    });
  }

  it.each(['InternalFailure', 'ValidationException', 'AccessDeniedException', 'NotFoundException'])(
    'never answers true on %s',
    async (name) => {
      mockSend.mockRejectedValueOnce(awsError(name));
      const answer = await read(row.id).catch(() => 'threw');
      expect(answer).not.toBe(true);
    }
  );

  it('answers undefined with no call when the client is in another region', async () => {
    clientRegion = 'eu-west-1';
    mockSend.mockRejectedValue(awsError('ResourceNotFoundException'));
    await expect(read(row.id)).resolves.toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('answers undefined with no call for an empty expected region', async () => {
    mockSend.mockRejectedValue(awsError('ResourceNotFoundException'));
    await expect(read(row.id, row.type, { expectedRegion: '' })).resolves.toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });

  if (row.crossRegion) {
    const crossRegion = row.crossRegion;
    it('answers undefined with no call for an ARN of another region', async () => {
      mockSend.mockRejectedValue(awsError('ResourceNotFoundException'));
      await expect(read(crossRegion)).resolves.toBeUndefined();
      expect(mockSend).not.toHaveBeenCalled();
    });
  }

  it.each(row.malformed)('answers undefined with no call for the malformed id %j', async (id) => {
    mockSend.mockRejectedValue(awsError('ResourceNotFoundException'));
    await expect(read(id)).resolves.toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('answers undefined with no call for another resource type', async () => {
    mockSend.mockRejectedValue(awsError('ResourceNotFoundException'));
    await expect(read(row.id, 'AWS::SQS::Queue')).resolves.toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });
});

describe('readResourceAbsence id forms (go-to-k/cdkd#7977)', () => {
  it('EventInvokeConfig omits the Qualifier for $LATEST and reads an ARN function in region', async () => {
    mockSend.mockRejectedValueOnce(awsError('ResourceNotFoundException'));
    const id = `${FN_ARN}|$LATEST`;
    await expect(
      new LambdaEventInvokeConfigProvider().readResourceAbsence(
        id,
        'AWS::Lambda::EventInvokeConfig',
        CTX
      )
    ).resolves.toBe(true);
    expect((mockSend.mock.calls[0]![0] as { input: unknown }).input).toEqual({
      FunctionName: FN_ARN,
    });
  });

  it('Rule on the default bus names that bus by its ARN', async () => {
    mockSend.mockRejectedValueOnce(awsError('ResourceNotFoundException'));
    const id = `arn:aws:events:us-east-1:${ACCOUNT}:rule/my-rule`;
    await expect(
      new EventBridgeRuleProvider().readResourceAbsence(id, 'AWS::Events::Rule', CTX)
    ).resolves.toBe(true);
    expect((mockSend.mock.calls[0]![0] as { input: unknown }).input).toEqual({
      Name: 'my-rule',
      EventBusName: `arn:aws:events:us-east-1:${ACCOUNT}:event-bus/default`,
    });
  });

  it('Rule on a partner bus keeps the slashed bus name', async () => {
    mockSend.mockRejectedValueOnce(awsError('ResourceNotFoundException'));
    const id = `arn:aws:events:us-east-1:${ACCOUNT}:rule/aws.partner/acme/bus/my-rule`;
    await expect(
      new EventBridgeRuleProvider().readResourceAbsence(id, 'AWS::Events::Rule', CTX)
    ).resolves.toBe(true);
    expect((mockSend.mock.calls[0]![0] as { input: unknown }).input).toEqual({
      Name: 'my-rule',
      EventBusName: `arn:aws:events:us-east-1:${ACCOUNT}:event-bus/aws.partner/acme/bus`,
    });
  });
});
