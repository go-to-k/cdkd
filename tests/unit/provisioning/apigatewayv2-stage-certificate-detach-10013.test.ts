/**
 * go-to-k/cdkd#10013 (sibling of #10009): a WebSocket API stage keeps a removed
 * client certificate as CloudFormation does, so the certificate's refused delete
 * detaches it there too, through the V2 API, and never touches another stage.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { APIGatewayClient } from '@aws-sdk/client-api-gateway';
import { NotFoundException } from '@aws-sdk/client-apigatewayv2';
import { CC_TOP_LEVEL_REMOVALS, keepsRemovedValue } from '../../../src/provisioning/cc-top-level-removals.js';
import {
  detachStackStages,
  stageReferenceRemedy,
} from '../../../src/provisioning/providers/apigateway/stage-referent-detach.js';
import { deployStackRecordsView, withStackRecords } from '../../../src/deployment/stack-records-scope.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import type { ResourceState } from '../../../src/types/state.js';

const v2Send = vi.hoisted(() => vi.fn());
const v2Config = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-apigatewayv2', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-apigatewayv2')>()),
  ApiGatewayV2Client: class {
    constructor(config: unknown) {
      v2Config(config);
    }
    send = (command: unknown) => v2Send(command);
    destroy = () => undefined;
  },
}));

const credentials = vi.hoisted(() => ({ accessKeyId: 'a', secretAccessKey: 'b' }));
vi.mock('../../../src/utils/ambient-client-defaults.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/utils/ambient-client-defaults.js')>()),
  ambientClientDefaults: () => ({ credentials }),
}));

const V2_STAGE = 'AWS::ApiGatewayV2::Stage';
const stage = (physicalId: string, properties: Record<string, unknown> = {}, resourceType = V2_STAGE) =>
  ({
    resourceType,
    physicalId,
    properties: { [resourceType === V2_STAGE ? 'ApiId' : 'RestApiId']: 'api-1', ...properties },
    observedProperties: { ClientCertificateId: 'cert-1' },
  }) as ResourceState;

describe('a WebSocket stage that keeps a removed client certificate (go-to-k/cdkd#10013)', () => {
  const v1Send = vi.fn();
  const warn = vi.fn();
  const detach = (records: Record<string, ResourceState>, referent: Parameters<typeof detachStackStages>[1] = { kind: 'certificate', id: 'cert-1' }) =>
    withStackRecords(deployStackRecordsView(records, { ...records }, new Set()), () =>
      detachStackStages(
        { send: v1Send, config: { region: () => Promise.resolve('eu-west-1') } } as unknown as APIGatewayClient,
        referent,
        { warn }
      )
    );
  const sent = () =>
    v2Send.mock.calls.map(([c]) => [
      (c as { constructor: { name: string } }).constructor.name,
      (c as { input: unknown }).input,
    ]);

  beforeEach(() => {
    v1Send.mockResolvedValue({});
    v2Send.mockResolvedValue({ ClientCertificateId: 'cert-1' });
  });

  it.each(['live', 'api-1|live'])('detaches the stage recorded as %s with the run\'s credentials and region', async (physicalId) => {
    const records = { Kept: stage(physicalId) };
    expect(await detach(records)).toBe(1);
    const address = { ApiId: 'api-1', StageName: 'live' };
    expect(sent()).toEqual([
      ['GetStageCommand', address],
      ['UpdateStageCommand', { ...address, ClientCertificateId: '' }],
    ]);
    expect(v2Config).toHaveBeenCalledWith({ credentials, region: 'eu-west-1' });
    expect(v1Send).not.toHaveBeenCalled();
    expect(records.Kept.observedProperties).not.toHaveProperty('ClientCertificateId');
  });

  it('leaves a stage that declares one, or that holds another live', async () => {
    expect(await detach({ Declares: stage('live', { ClientCertificateId: 'cert-1' }) })).toBe(0);
    expect(v2Send).not.toHaveBeenCalled();
    v2Send.mockResolvedValue({ ClientCertificateId: 'cert-2' });
    expect(await detach({ Moved: stage('live') })).toBe(0);
    expect(sent().map(([name]) => name)).toEqual(['GetStageCommand']);
  });

  it('a stage already gone holds nothing; one it cannot read is left alone with a warning', async () => {
    v2Send.mockRejectedValueOnce(new NotFoundException({ message: 'gone', $metadata: {} }));
    expect(await detach({ Kept: stage('live') })).toBe(1);
    expect(warn).not.toHaveBeenCalled();
    v2Send.mockRejectedValueOnce(new Error('denied'));
    expect(await detach({ Kept: stage('live') })).toBe(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(V2_STAGE));
  });

  it('sends no update once the deadline passed during the live read', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    v2Send.mockImplementation(() => held.then(() => ({ ClientCertificateId: 'cert-1' })));
    let inner!: Promise<number>;
    await expect(
      withResourceDeadline(() => (inner = detach({ Kept: stage('live') })), {
        warnAfterMs: 50,
        timeoutMs: 200,
        onTimeout: () => new Error('timed out'),
      })
    ).rejects.toThrow('timed out');
    release();
    await expect(inner).rejects.toThrow();
    expect(sent().map(([name]) => name)).toEqual(['GetStageCommand']);
  });

  it('detaches a REST stage and a WebSocket stage holding the same certificate', async () => {
    v1Send.mockResolvedValue({ clientCertificateId: 'cert-1' });
    expect(await detach({ Rest: stage('live', {}, 'AWS::ApiGateway::Stage'), Ws: stage('live') })).toBe(2);
  });

  it('a stack without one builds no V2 client, and a REST-only referent never looks there', async () => {
    await detach({ Rest: stage('live', {}, 'AWS::ApiGateway::Stage') });
    await detach({ Ws: stage('live') }, { kind: 'documentation', id: 'v1', restApiId: 'api-1' });
    expect(v2Config).not.toHaveBeenCalled();
  });

  it('the remedy names the command of each kind of API', () => {
    const remedy = stageReferenceRemedy({ kind: 'certificate', id: 'cert-1' }, { stageName: 'live' });
    expect(remedy).toContain('aws apigateway update-stage --rest-api-id API_ID --stage-name STAGE_NAME ');
    expect(remedy).toContain(
      'aws apigatewayv2 update-stage --api-id API_ID --stage-name STAGE_NAME --client-certificate-id ""'
    );
  });

  it('every kept V2 stage setting has a referent verdict', () => {
    const verdicts = {
      ClientCertificateId: 'detached here',
      // Switching to AutoDeploy moves the stage off its deployment; a stage without either serves nothing.
      DeploymentId: 'left: clearing it would take the stage down',
      DefaultRouteSettings: 'names no resource',
      Description: 'names no resource',
      StageVariables: 'names no resource',
    };
    const kept = Object.entries(CC_TOP_LEVEL_REMOVALS.get(V2_STAGE) ?? {})
      .filter(([, row]) => keepsRemovedValue(row))
      .map(([key]) => key);
    expect(kept.sort()).toEqual(Object.keys(verdicts).sort());
  });
});
