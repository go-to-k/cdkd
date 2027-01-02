/**
 * go-to-k/cdkd#7538: a stage keeps a removed client certificate / canary as
 * CloudFormation does; when a LATER deploy removes the certificate or the
 * canary's deployment, the delete API Gateway refuses detaches the stack's
 * holding stage and retries once. A stage outside the stack is never touched.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { BadRequestException, NotFoundException, type APIGatewayClient } from '@aws-sdk/client-api-gateway';

const mockSend = vi.fn();
const warn = vi.fn();
let apiGatewayRegion = 'us-east-1';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    apiGateway: { send: mockSend, config: { region: () => Promise.resolve(apiGatewayRegion) } },
  }),
}));

vi.mock('@aws-sdk/client-api-gateway', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-api-gateway')>()),
  APIGatewayClient: vi.fn(() => ({
    send: (command: unknown) => mockSend(command),
    config: { retryStrategy: () => Promise.resolve(undefined) },
  })),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => warn(...args),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({ child: () => childLogger, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

import { ApiGatewayProvider } from '../../../src/provisioning/providers/apigateway-provider.js';
import {
  detachStackStages,
  stackStagesNotDeclaring,
  stageReferenceRefusal,
} from '../../../src/provisioning/providers/apigateway/stage-referent-detach.js';
import { stageReferentRefusal } from '../../../src/provisioning/cloud-control/apigw-stage-referent.js';
import { CloudControlOperationFailedError } from '../../../src/provisioning/cloud-control/shared.js';
import {
  deployStackRecordsView,
  withStackRecords,
} from '../../../src/deployment/stack-records-scope.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import type { ResourceState } from '../../../src/types/state.js';

const CERT_TEXT =
  "Cannot delete client certificate. Certificate ID 'cert-1', is referenced in stage live. (Service: ApiGateway, Status Code: 400, Request ID: x) (SDK Attempt Count: 1)";
const DOC_TEXT =
  'Cannot delete documentation version because there are API Stages associated with it (Service: ApiGateway, Status Code: 400)';
const CANARY_TEXT =
  'Active stages with canary settings pointing to this deployment must be moved or deleted';

const stage = (
  physicalId: string,
  properties: Record<string, unknown>,
  observed: Record<string, unknown>
): ResourceState =>
  ({
    resourceType: 'AWS::ApiGateway::Stage',
    physicalId,
    properties: { RestApiId: 'api-1', DeploymentId: 'dep-1', ...properties },
    observedProperties: { RestApiId: 'api-1', ...observed },
  }) as ResourceState;

const bag = (records: Record<string, ResourceState>) => ({
  records,
  view: deployStackRecordsView(records, { ...records }, new Set()),
});

const sentNames = () =>
  mockSend.mock.calls.map(([c]) => (c as { constructor: { name: string } }).constructor.name);

describe('stage referent detach (go-to-k/cdkd#7538)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiGatewayRegion = 'us-east-1';
  });

  it('reads the certificate refusal (naming the stage) and the canary refusal, nothing else', () => {
    expect(stageReferenceRefusal(new Error(CERT_TEXT), 'certificate')).toEqual({ stageName: 'live' });
    expect(stageReferenceRefusal(new Error(CANARY_TEXT), 'canary')).toEqual({});
    expect(stageReferenceRefusal(new Error(CANARY_TEXT), 'certificate')).toBeUndefined();
    expect(stageReferenceRefusal(new Error('Too Many Requests'), 'canary')).toBeUndefined();
  });

  it('considers only stages of this stack (and API) whose template declares none', () => {
    const { view } = bag({
      Kept: stage('live', {}, { ClientCertificateId: 'cert-1' }),
      Declared: stage('s2', { ClientCertificateId: 'cert-1', CanarySetting: {}, DocumentationVersion: 'v1' }, {}),
      OtherApi: { ...stage('s5', {}, {}), properties: { RestApiId: 'api-2' } } as ResourceState,
      CcRouted: stage('api-1|s6', {}, {}),
      NotAStage: { ...stage('x', {}, {}), resourceType: 'AWS::ApiGateway::Model' } as ResourceState,
    });
    const names = (referent: Parameters<typeof stackStagesNotDeclaring>[0]) =>
      stackStagesNotDeclaring(referent).map((s) => `${s.logicalId}:${s.stageName}`);
    withStackRecords(view, () => {
      expect(names({ kind: 'certificate', id: 'cert-1' })).toEqual(['Kept:live', 'OtherApi:s5', 'CcRouted:s6']);
      for (const kind of ['canary', 'documentation'] as const) {
        expect(names({ kind, id: 'x', restApiId: 'api-1' })).toEqual(['Kept:live', 'CcRouted:s6']);
      }
    });
    expect(stackStagesNotDeclaring({ kind: 'certificate', id: 'cert-1' })).toEqual([]);
  });

  describe('client certificate (Cloud Control delete)', () => {
    const ccClient = { config: { region: () => Promise.resolve('us-east-1') } };
    const refused = () =>
      new CloudControlOperationFailedError(CERT_TEXT, 'AWS::ApiGateway::ClientCertificate', 'Cert', 'cert-1', 'InvalidRequest', 'DELETE');

    it('detaches the holding stage, drops its observed value, and asks for a retry', async () => {
      const { records, view } = bag({ Kept: stage('live', {}, { ClientCertificateId: 'cert-1' }) });
      mockSend.mockResolvedValueOnce({ clientCertificateId: 'cert-1' }).mockResolvedValueOnce({});
      const outcome = await withStackRecords(view, () =>
        stageReferentRefusal('AWS::ApiGateway::ClientCertificate', refused(), 'cert-1', ccClient, false, { warn })
      );
      expect(outcome).toBe('retry');
      expect(mockSend.mock.calls[1]?.[0]).toMatchObject({
        input: {
          restApiId: 'api-1',
          stageName: 'live',
          patchOperations: [{ op: 'replace', path: '/clientCertificateId', value: '' }],
        },
      });
      expect(records['Kept']!.observedProperties).not.toHaveProperty('ClientCertificateId');
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('a stage already gone still allows the retry, its record left as it is', async () => {
      const { records, view } = bag({ Kept: stage('live', {}, { ClientCertificateId: 'cert-1' }) });
      mockSend.mockRejectedValueOnce(new NotFoundException({ message: 'gone', $metadata: {} }));
      expect(
        await withStackRecords(view, () => stageReferentRefusal('AWS::ApiGateway::ClientCertificate', refused(), 'cert-1', ccClient, false, { warn }))
      ).toBe('retry');
      expect(records['Kept']!.observedProperties).toHaveProperty('ClientCertificateId', 'cert-1');
      expect(warn).not.toHaveBeenCalled();
    });

    it('a stage outside the stack, a second refusal, or a region mismatch keeps the refusal with the remedy', async () => {
      const { view } = bag({ Kept: stage('live', {}, { ClientCertificateId: 'cert-1' }) });
      const outside = await withStackRecords(bag({}).view, () =>
        stageReferentRefusal('AWS::ApiGateway::ClientCertificate', refused(), 'cert-1', ccClient, false, { warn })
      );
      expect(outside).toEqual({ remedy: expect.stringContaining('stage live still references it') });
      expect(
        await withStackRecords(view, () => stageReferentRefusal('AWS::ApiGateway::ClientCertificate', refused(), 'cert-1', ccClient, true, { warn }))
      ).toEqual({ remedy: expect.any(String) });
      apiGatewayRegion = 'eu-west-1';
      expect(
        await withStackRecords(view, () => stageReferentRefusal('AWS::ApiGateway::ClientCertificate', refused(), 'cert-1', ccClient, false, { warn }))
      ).toEqual({ remedy: expect.any(String) });
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('a failing detach keeps the refusal, with the remedy', async () => {
      const { view } = bag({ Kept: stage('live', {}, { ClientCertificateId: 'cert-1' }) });
      mockSend
        .mockResolvedValueOnce({ clientCertificateId: 'cert-1' })
        .mockRejectedValueOnce(new BadRequestException({ message: 'Too Many Requests', $metadata: {} }));
      expect(
        await withStackRecords(view, () => stageReferentRefusal('AWS::ApiGateway::ClientCertificate', refused(), 'cert-1', ccClient, false, { warn }))
      ).toEqual({ remedy: expect.any(String) });
    });

    it('ignores any other failure', async () => {
      const other = new CloudControlOperationFailedError('Throttling', 'T', 'L', 'p', 'Throttling', 'DELETE');
      expect(await stageReferentRefusal('AWS::ApiGateway::ClientCertificate', other, 'cert-1', ccClient, false, { warn })).toBeUndefined();
      expect(await stageReferentRefusal('AWS::ApiGateway::ClientCertificate', new Error(CERT_TEXT), 'cert-1', ccClient, false, { warn })).toBeUndefined();
    });
  });

  describe('documentation version (Cloud Control delete, #10009)', () => {
    const DOC = 'AWS::ApiGateway::DocumentationVersion';
    const ccClient = { config: { region: () => Promise.resolve('us-east-1') } };
    const refused = () =>
      new CloudControlOperationFailedError(DOC_TEXT, DOC, 'Doc', 'v|1|api-1', 'InvalidRequest', 'DELETE');
    const run = (records: Record<string, ResourceState>, type = DOC) =>
      withStackRecords(bag(records).view, () =>
        stageReferentRefusal(type, refused(), 'v|1|api-1', ccClient, false, { warn })
      );

    it('detaches the stage that keeps it and asks for a retry', async () => {
      const Kept = stage('live', {}, { DocumentationVersion: 'v|1' });
      mockSend.mockResolvedValueOnce({ documentationVersion: 'v|1' }).mockResolvedValueOnce({});
      expect(await run({ Kept })).toBe('retry');
      expect(mockSend.mock.calls.map(([c]) => (c as { input: unknown }).input)).toEqual([
        { restApiId: 'api-1', stageName: 'live' },
        {
          restApiId: 'api-1',
          stageName: 'live',
          patchOperations: [{ op: 'replace', path: '/documentationVersion', value: '' }],
        },
      ]);
    });

    it.each([
      ['names no version', {}, 'v|1', true],
      ['names no version, and it uses another', {}, 'v2', false],
      ['is older than a hand edit to another version', { DocumentationVersion: 'v|1' }, 'v2', false],
      ['is older than a hand edit to this version', { DocumentationVersion: 'v2' }, 'v|1', true],
    ])('the live stage decides when its record %s', async (_, observed, documentationVersion, detaches) => {
      mockSend.mockResolvedValueOnce({ documentationVersion }).mockResolvedValueOnce({});
      expect(await run({ Kept: stage('live', {}, observed) })).toEqual(
        detaches ? 'retry' : { remedy: expect.any(String) }
      );
      expect(sentNames()).toEqual(detaches ? ['GetStageCommand', 'UpdateStageCommand'] : ['GetStageCommand']);
    });

    it('never patches one stage twice at once when two of its referents go together', async () => {
      let patching = 0;
      let most = 0;
      mockSend.mockImplementation(async (command: { constructor: { name: string } }) => {
        if (command.constructor.name === 'GetStageCommand') {
          return { documentationVersion: 'v|1', clientCertificateId: 'cert-1' };
        }
        most = Math.max(most, ++patching);
        await new Promise((resolve) => setImmediate(resolve));
        patching--;
        return {};
      });
      const { view } = bag({ Kept: stage('live', {}, {}) });
      const client = { send: mockSend } as unknown as APIGatewayClient;
      const detached = await withStackRecords(view, () =>
        Promise.all([
          detachStackStages(client, { kind: 'certificate', id: 'cert-1' }, { warn }),
          detachStackStages(client, { kind: 'documentation', id: 'v|1', restApiId: 'api-1' }, { warn }),
        ])
      );
      expect(detached).toEqual([1, 1]);
      expect(most).toBe(1);
    });

    it('a stage deleted between the read and the patch no longer holds it', async () => {
      mockSend
        .mockResolvedValueOnce({ documentationVersion: 'v|1' })
        .mockRejectedValueOnce(new NotFoundException({ message: 'gone', $metadata: {} }));
      expect(await run({ Kept: stage('live', {}, {}) })).toBe('retry');
      expect(sentNames()).toEqual(['GetStageCommand', 'UpdateStageCommand']);
      expect(warn).not.toHaveBeenCalled();
    });

    it.each([
      ['the turn wait', [], false],
      ['the live read', ['GetStageCommand'], false],
      ['a live read that finds no stage', ['GetStageCommand'], true],
    ])('sends nothing more once the deadline passed during %s', async (_, sent: string[], gone) => {
      const { view } = bag({ Kept: stage('live', {}, {}) });
      const referent = { kind: 'documentation', id: 'v|1', restApiId: 'api-1' } as const;
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const holds = { documentationVersion: 'v|1' };
      const own: string[] = [];
      const ahead = { send: () => held.then(() => ({})) } as unknown as APIGatewayClient;
      const client = {
        send: async (command: { constructor: { name: string } }) => {
          own.push(command.constructor.name);
          if (sent.length > 0) await held;
          if (gone) throw new NotFoundException({ message: 'gone', $metadata: {} });
          return holds;
        },
      } as unknown as APIGatewayClient;
      await withStackRecords(view, async () => {
        const first = sent.length === 0 ? detachStackStages(ahead, referent, { warn }) : undefined;
        let inner!: Promise<number>;
        const outer = withResourceDeadline(() => (inner = detachStackStages(client, referent, { warn })), {
          warnAfterMs: 5,
          timeoutMs: 20,
          onTimeout: () => new Error('timed out'),
        });
        await expect(outer).rejects.toThrow('timed out');
        release();
        await first;
        await expect(inner).rejects.toThrow();
      });
      expect(own).toEqual(sent);
    });

    it('a destroy names the commands, never a template edit', async () => {
      const outcome = await withStackRecords(bag({}).view, () =>
        stageReferentRefusal(DOC, refused(), 'v|1|api-1', ccClient, false, { warn }, { stackDestroy: true })
      );
      expect(outcome).toEqual({ remedy: expect.stringContaining('with STAGE_NAME replaced), then re-run.') });
      expect(outcome).toEqual({ remedy: expect.not.stringContaining('from its template') });
    });

    it('leaves a declaring stage and another type alone, and names the remedy', async () => {
      const Declared = stage('live', { DocumentationVersion: 'v|1' }, { DocumentationVersion: 'v|1' });
      const outcome = await run({ Declared });
      expect(outcome).toEqual({
        remedy: expect.stringMatching(/--rest-api-id api-1 --stage-name STAGE_NAME .*path=\/documentationVersion,value=/),
      });
      expect(await run({ Declared }, 'AWS::ApiGateway::Model')).toBeUndefined();
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  describe('canary deployment (SDK delete)', () => {
    const refused = () => new BadRequestException({ message: CANARY_TEXT, $metadata: {} });

    it('detaches the holding stage and deletes again', async () => {
      const { records, view } = bag({
        Canary: stage('live', {}, { CanarySetting: { DeploymentId: 'dep-2', PercentTraffic: 10 } }),
      });
      mockSend
        .mockRejectedValueOnce(refused())
        .mockResolvedValueOnce({ canarySettings: { deploymentId: 'dep-2' } })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});
      await withStackRecords(view, () =>
        new ApiGatewayProvider().delete('CanaryDep', 'dep-2', 'AWS::ApiGateway::Deployment', { RestApiId: 'api-1' })
      );
      expect(sentNames()).toEqual(['DeleteDeploymentCommand', 'GetStageCommand', 'UpdateStageCommand', 'DeleteDeploymentCommand']);
      expect(mockSend.mock.calls[2]?.[0]).toMatchObject({
        input: { patchOperations: [{ op: 'remove', path: '/canarySettings' }] },
      });
      expect(records['Canary']!.observedProperties).not.toHaveProperty('CanarySetting');
    });

    it('a failing detach rethrows the original refusal with the remedy', async () => {
      const { view } = bag({
        Canary: stage('live', {}, { CanarySetting: { DeploymentId: 'dep-2' } }),
      });
      mockSend
        .mockRejectedValueOnce(refused())
        .mockResolvedValueOnce({ canarySettings: { deploymentId: 'dep-2' } })
        .mockRejectedValueOnce(new Error('throttled'));
      await expect(
        withStackRecords(view, () =>
          new ApiGatewayProvider().delete('CanaryDep', 'dep-2', 'AWS::ApiGateway::Deployment', { RestApiId: 'api-1' })
        )
      ).rejects.toThrow(/BadRequestException.*a stage with a canary still references it/);
    });

    it('with no holding stage of this stack, fails naming the remedy', async () => {
      mockSend.mockRejectedValueOnce(refused());
      await expect(
        withStackRecords(bag({}).view, () =>
          new ApiGatewayProvider().delete('CanaryDep', 'dep-2', 'AWS::ApiGateway::Deployment', { RestApiId: 'api-1' })
        )
      ).rejects.toThrow(/a stage with a canary still references it.*op=remove,path=\/canarySettings/);
      expect(sentNames()).toEqual(['DeleteDeploymentCommand']);
    });

    it('a stage whose template keeps the block but drops DeploymentId stays attached; the remedy never asks for an empty id (#7784)', async () => {
      // CloudFormation reports this delete done and leaves the deployment live,
      // still serving canary traffic; cdkd refuses instead (maintainer decision).
      const { records, view } = bag({
        Canary: stage(
          'live',
          { CanarySetting: { PercentTraffic: 10 } },
          { CanarySetting: { DeploymentId: 'dep-2', PercentTraffic: 10 } }
        ),
      });
      mockSend.mockRejectedValueOnce(refused());
      const failure = await withStackRecords(view, () =>
        new ApiGatewayProvider().delete('CanaryDep', 'dep-2', 'AWS::ApiGateway::Deployment', { RestApiId: 'api-1' })
      ).then(
        () => undefined,
        (error: unknown) => (error as Error).message
      );
      expect(failure).toMatch(/declare CanarySetting\.DeploymentId to a deployment that stays in the stack/);
      expect(failure).toMatch(/remove the CanarySetting block \(cdkd then detaches it\)/);
      expect(failure).not.toMatch(/empty/i);
      expect(sentNames()).toEqual(['DeleteDeploymentCommand']);
      expect(records['Canary']!.observedProperties).toHaveProperty('CanarySetting.DeploymentId', 'dep-2');
    });

    describe('a stage whose record names no canary deployment: a live read decides (#7784)', () => {
      // The re-run that removes the CanarySetting block: the in-place update
      // rebuilt the record with no observed side yet, so nothing recorded
      // names dep-2.
      const removedBlock = () => bag({ Member: { ...stage('member', {}, {}), observedProperties: undefined } as ResourceState });
      const del = (view: ReturnType<typeof bag>['view'], context?: Record<string, unknown>) =>
        withStackRecords(view, () =>
          new ApiGatewayProvider().delete('CanaryDep', 'dep-2', 'AWS::ApiGateway::Deployment', { RestApiId: 'api-1' }, context as never)
        );

      it('detaches a stage whose live canary points at the deployment, then deletes again', async () => {
        const { records, view } = removedBlock();
        mockSend
          .mockRejectedValueOnce(refused())
          .mockResolvedValueOnce({ canarySettings: { deploymentId: 'dep-2', percentTraffic: 10 } })
          .mockResolvedValueOnce({})
          .mockResolvedValueOnce({});
        await del(view);
        expect(sentNames()).toEqual([
          'DeleteDeploymentCommand',
          'GetStageCommand',
          'UpdateStageCommand',
          'DeleteDeploymentCommand',
        ]);
        expect(mockSend.mock.calls[1]?.[0]).toMatchObject({ input: { restApiId: 'api-1', stageName: 'member' } });
        expect(mockSend.mock.calls[2]?.[0]).toMatchObject({
          input: { stageName: 'member', patchOperations: [{ op: 'remove', path: '/canarySettings' }] },
        });
        expect(records['Member']).toBeDefined();
      });

      it('leaves a stage whose live canary points elsewhere, or that has none', async () => {
        for (const live of [{ canarySettings: { deploymentId: 'dep-9' } }, {}]) {
          mockSend.mockReset();
          mockSend.mockRejectedValueOnce(refused()).mockResolvedValueOnce(live);
          await expect(del(removedBlock().view)).rejects.toThrow(/a stage with a canary still references it/);
          expect(sentNames()).toEqual(['DeleteDeploymentCommand', 'GetStageCommand']);
        }
      });

      it('a failed live read detaches nothing (fail-closed) and says so', async () => {
        mockSend.mockRejectedValueOnce(refused()).mockRejectedValueOnce(new Error('AccessDenied'));
        await expect(del(removedBlock().view)).rejects.toThrow(/a stage with a canary still references it/);
        expect(sentNames()).toEqual(['DeleteDeploymentCommand', 'GetStageCommand']);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not read its live canary'));
      });

      it('never reads a stage that declares its canary, or one of another REST API', async () => {
        const { view } = bag({
          Declared: stage('live', { CanarySetting: { PercentTraffic: 10 } }, {}),
          OtherApi: { ...stage('s5', {}, {}), properties: { RestApiId: 'api-2' } } as ResourceState,
        });
        mockSend.mockRejectedValueOnce(refused());
        await expect(del(view)).rejects.toThrow(/still references it/);
        expect(sentNames()).toEqual(['DeleteDeploymentCommand']);
      });
    });

    it('with no stage of this stack declaring a canary on that API (a nested child holds it), names the commands, not the block removal (#7784)', async () => {
      const { view } = bag({
        OtherApi: { ...stage('s5', { CanarySetting: { PercentTraffic: 5 } }, {}), properties: { RestApiId: 'api-2', CanarySetting: { PercentTraffic: 5 } } } as ResourceState,
      });
      mockSend.mockRejectedValueOnce(refused());
      const failure = await withStackRecords(view, () =>
        new ApiGatewayProvider().delete('CanaryDep', 'dep-2', 'AWS::ApiGateway::Deployment', { RestApiId: 'api-1' })
      ).then(
        () => undefined,
        (error: unknown) => (error as Error).message
      );
      expect(failure).toMatch(/aws apigateway update-stage --rest-api-id api-1 --stage-name STAGE_NAME/);
      expect(failure).not.toMatch(/remove the CanarySetting block/);
    });

    it('a destroy-time refusal names the commands, never a template edit (#7784)', async () => {
      mockSend.mockRejectedValueOnce(refused());
      const failure = await withStackRecords(bag({}).view, () =>
        new ApiGatewayProvider().delete('CanaryDep', 'dep-2', 'AWS::ApiGateway::Deployment', { RestApiId: 'api-1' }, {
          stackDestroy: true,
        } as never)
      ).then(
        () => undefined,
        (error: unknown) => (error as Error).message
      );
      expect(failure).toMatch(/aws apigateway get-stages --rest-api-id api-1/);
      expect(failure).toMatch(/aws apigateway update-stage --rest-api-id api-1 --stage-name STAGE_NAME --patch-operations op=remove,path=\/canarySettings/);
      expect(failure).not.toMatch(/In that stage's template|CanarySetting\.DeploymentId/);
      expect(failure).not.toMatch(/empty/i);
    });
  });
});
