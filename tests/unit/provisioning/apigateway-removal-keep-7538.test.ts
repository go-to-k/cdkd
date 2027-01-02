/**
 * go-to-k/cdkd#7538: CloudFormation keeps a TOKEN authorizer's removed
 * AuthType / AuthorizerCredentials / AuthorizerResultTtlInSeconds /
 * IdentitySource / IdentityValidationExpression, and a stage's removed
 * AccessLogSetting / CacheClusterEnabled / CanarySetting /
 * ClientCertificateId / Description / DocumentationVersion / TracingEnabled
 * (real CloudFormation A/B, us-east-1). A template removal keeps the live
 * value; a rollback revert puts back what the restored record observed.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.fn();
const warn = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    apiGateway: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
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
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { NotFoundException } from '@aws-sdk/client-api-gateway';
import { ApiGatewayProvider } from '../../../src/provisioning/providers/apigateway-provider.js';

const AUTHORIZER = 'AWS::ApiGateway::Authorizer';
const STAGE = 'AWS::ApiGateway::Stage';
const ROLE = 'arn:aws:iam::123456789012:role/invoke';
const LOG = 'arn:aws:logs:us-east-1:123456789012:log-group:access';

const AUTH_BASE = {
  RestApiId: 'api-1',
  Name: 'tok',
  Type: 'TOKEN',
  AuthorizerUri: 'arn:aws:apigateway:us-east-1:lambda:path/fn/invocations',
};
const AUTH_FULL = {
  ...AUTH_BASE,
  AuthType: 'custom',
  AuthorizerCredentials: ROLE,
  AuthorizerResultTtlInSeconds: 60,
  IdentitySource: 'method.request.header.Authorization',
  IdentityValidationExpression: '^x',
};

const STAGE_BASE = { RestApiId: 'api-1', StageName: 'live', DeploymentId: 'dep-1' };
const STAGE_FULL = {
  ...STAGE_BASE,
  AccessLogSetting: { DestinationArn: LOG, Format: '$context.requestId' },
  CacheClusterEnabled: true,
  CanarySetting: { PercentTraffic: 10, DeploymentId: 'dep-2', UseStageCache: false },
  ClientCertificateId: 'cert-1',
  Description: 'sd',
  DocumentationVersion: 'v1',
  TracingEnabled: true,
};

/** The patch operations of every call named `commandName`. */
const patches = (commandName: string): unknown[] =>
  mockSend.mock.calls
    .map(([command]) => command as { constructor: { name: string }; input: Record<string, unknown> })
    .filter((command) => command.constructor.name === commandName)
    .map((command) => command.input['patchOperations']);

const replay = (restoredObservedProperties?: Record<string, unknown>) => ({
  replayingState: true,
  ...(restoredObservedProperties !== undefined && { restoredObservedProperties }),
});

describe('API Gateway removal keep (go-to-k/cdkd#7538)', () => {
  let provider: ApiGatewayProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockResolvedValue({});
    provider = new ApiGatewayProvider();
  });

  describe('AWS::ApiGateway::Authorizer', () => {
    it('a template removing all five sends nothing for them', async () => {
      await provider.update('Auth', 'auth-1', AUTHORIZER, { ...AUTH_BASE }, AUTH_FULL);
      expect(patches('UpdateAuthorizerCommand')).toEqual([]);
    });

    it('with a companion change, the update carries only that change', async () => {
      await provider.update('Auth', 'auth-1', AUTHORIZER, { ...AUTH_BASE, Name: 'tok2' }, AUTH_FULL);
      expect(patches('UpdateAuthorizerCommand')).toEqual([
        [{ op: 'replace', path: '/name', value: 'tok2' }],
      ]);
    });

    it('an explicit value is still sent', async () => {
      await provider.update(
        'Auth',
        'auth-1',
        AUTHORIZER,
        { ...AUTH_BASE, IdentityValidationExpression: '', AuthorizerResultTtlInSeconds: 0 },
        AUTH_FULL
      );
      expect(patches('UpdateAuthorizerCommand')).toEqual([
        [
          { op: 'replace', path: '/identityValidationExpression', value: '' },
          { op: 'replace', path: '/authorizerResultTtlInSeconds', value: '0' },
        ],
      ]);
    });

    it('a rollback revert restores the observed pre-deploy values', async () => {
      await provider.update(
        'Auth',
        'auth-1',
        AUTHORIZER,
        { ...AUTH_BASE },
        AUTH_FULL,
        replay({
          ...AUTH_BASE,
          AuthType: 'custom',
          AuthorizerCredentials: '',
          AuthorizerResultTtlInSeconds: 300,
          IdentitySource: 'method.request.header.Authorization',
          IdentityValidationExpression: '',
        })
      );
      expect(patches('UpdateAuthorizerCommand')).toEqual([
        [
          { op: 'replace', path: '/authorizerCredentials', value: '' },
          { op: 'replace', path: '/identityValidationExpression', value: '' },
          { op: 'replace', path: '/authorizerResultTtlInSeconds', value: '300' },
        ],
      ]);
      expect(warn).not.toHaveBeenCalled();
    });

    it('a rollback revert whose snapshot lacks an emit-when-present key resets it', async () => {
      await provider.update(
        'Auth',
        'auth-1',
        AUTHORIZER,
        { ...AUTH_BASE },
        { ...AUTH_BASE, AuthType: 'custom' },
        replay({ ...AUTH_BASE })
      );
      expect(patches('UpdateAuthorizerCommand')).toEqual([
        [{ op: 'replace', path: '/authType', value: '' }],
      ]);
    });

    it('a rollback revert with no snapshot, or a redacted / malformed value, keeps and warns', async () => {
      await provider.update('Auth', 'auth-1', AUTHORIZER, { ...AUTH_BASE }, AUTH_FULL, replay());
      await provider.update(
        'Auth',
        'auth-1',
        AUTHORIZER,
        { ...AUTH_BASE },
        { ...AUTH_BASE, AuthorizerCredentials: ROLE, AuthorizerResultTtlInSeconds: 60 },
        replay({ ...AUTH_BASE, AuthorizerCredentials: '***', AuthorizerResultTtlInSeconds: 9000 })
      );
      expect(patches('UpdateAuthorizerCommand')).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(7);
      expect(String(warn.mock.calls[0]?.[0])).toContain(
        'Auth (AWS::ApiGateway::Authorizer): the restored template declares no AuthType'
      );
    });

    it('a rollback revert of a failed deploy that declared nothing sends nothing', async () => {
      await provider.update(
        'Auth',
        'auth-1',
        AUTHORIZER,
        { ...AUTH_BASE },
        { ...AUTH_BASE },
        replay({ ...AUTH_FULL })
      );
      expect(patches('UpdateAuthorizerCommand')).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
    });
  });

  describe('AWS::ApiGateway::Stage', () => {
    /** A deploy's `removedInThisDeploy` over `records` ([type, physicalId, properties]). */
    const removing = (
      ...records: Array<[string, string, Record<string, unknown>]>
    ): { removedInThisDeploy: (t: string, id: string) => Record<string, unknown> | undefined } => ({
      removedInThisDeploy: (t, id) => records.find(([rt, rid]) => rt === t && rid === id)?.[2],
    });

    const DOC_VERSION = 'AWS::ApiGateway::DocumentationVersion';
    const detachDoc = { op: 'replace', path: '/documentationVersion', value: '' };

    it('detaches a documentation version removed with its setting; one kept since an earlier deploy is left to its delete (#10009)', async () => {
      const removal = removing([DOC_VERSION, 'v1|api-1', { RestApiId: 'api-1' }]);
      mockSend.mockResolvedValue({ documentationVersion: 'v1' });
      await provider.update('Stage', 'live', STAGE, { ...STAGE_BASE }, { ...STAGE_BASE, DocumentationVersion: 'v1' }, {
        ...removal,
        recordObservedProperties: { DocumentationVersion: 'v1' },
      });
      await provider.update('Stage', 'live', STAGE, { ...STAGE_BASE, DeploymentId: 'dep-9' }, { ...STAGE_BASE }, {
        ...removal,
        recordObservedProperties: { DocumentationVersion: 'v1' },
      });
      expect(patches('UpdateStageCommand')).toEqual([
        [detachDoc],
        [{ op: 'replace', path: '/deploymentId', value: 'dep-9' }],
      ]);
    });

    it('keeps a documentation version when another version, or the same one of another API, is removed (#10009)', async () => {
      await provider.update('Stage', 'live', STAGE, { ...STAGE_BASE }, { ...STAGE_BASE, DocumentationVersion: 'v1' },
        removing([DOC_VERSION, 'v2|api-1', {}], [DOC_VERSION, 'v1|api-other', {}])
      );
      expect(patches('UpdateStageCommand')).toEqual([]);
    });

    it.each([
      ['DocumentationVersion', 'v1', DOC_VERSION, 'v1|api-1', { documentationVersion: 'v2' }],
      ['ClientCertificateId', 'cert-1', 'AWS::ApiGateway::ClientCertificate', 'cert-1', { clientCertificateId: 'cert-2' }],
      ['CanarySetting', { DeploymentId: 'dep-2' }, 'AWS::ApiGateway::Deployment', 'dep-2', { canarySettings: { deploymentId: 'dep-3' } }],
    ])('leaves a %s moved by hand to another resource, or one it cannot read (#10009)', async (key, value, type, id, moved) => {
      const update = () =>
        provider.update('Stage', 'live', STAGE, { ...STAGE_BASE }, { ...STAGE_BASE, [key]: value },
          removing([type, id, { RestApiId: 'api-1' }])
        );
      mockSend.mockResolvedValue(moved);
      await update();
      mockSend.mockImplementation((command: { constructor: { name: string } }) =>
        command.constructor.name === 'GetStageCommand' ? Promise.reject(new Error('denied')) : Promise.resolve({})
      );
      await update();
      expect(patches('GetStageCommand')).toHaveLength(2);
      expect(patches('UpdateStageCommand')).toEqual([]);
    });

    it('a stage deleted outside cdkd still fails the update that lets its setting go (#10009)', async () => {
      mockSend.mockRejectedValue(new NotFoundException({ message: 'Invalid stage identifier specified', $metadata: {} }));
      await expect(
        provider.update('Stage', 'live', STAGE, { ...STAGE_BASE }, { ...STAGE_BASE, DocumentationVersion: 'v1' },
          removing([DOC_VERSION, 'v1|api-1', { RestApiId: 'api-1' }])
        )
      ).rejects.toThrow();
      expect(patches('UpdateStageCommand')).toEqual([[detachDoc]]);
    });

    it('detaches a kept client certificate and canary whose referents this deploy deletes', async () => {
      mockSend.mockResolvedValue({ clientCertificateId: 'cert-1', canarySettings: { deploymentId: 'dep-2' } });
      await provider.update(
        'Stage',
        'live',
        STAGE,
        { ...STAGE_BASE },
        STAGE_FULL,
        {
          ...removing(
            ['AWS::ApiGateway::ClientCertificate', 'cert-1', { Description: 'c' }],
            ['AWS::ApiGateway::Deployment', 'dep-2', { RestApiId: 'api-1' }]
          ),
          // The record's observed side holds them too: detached once, not twice.
          recordObservedProperties: {
            ClientCertificateId: 'cert-1',
            CanarySetting: { DeploymentId: 'dep-2', PercentTraffic: 10 },
          },
        }
      );
      expect(patches('UpdateStageCommand')).toEqual([
        [
          { op: 'replace', path: '/clientCertificateId', value: '' },
          { op: 'remove', path: '/canarySettings' },
        ],
      ]);
    });

    it('keeps them when the deleted records are other ones (another id, type or REST API)', async () => {
      await provider.update(
        'Stage',
        'live',
        STAGE,
        { ...STAGE_BASE },
        STAGE_FULL,
        removing(
          ['AWS::ApiGateway::ClientCertificate', 'cert-2', {}],
          ['AWS::ApiGateway::Deployment', 'cert-1', { RestApiId: 'api-1' }],
          ['AWS::ApiGateway::Deployment', 'dep-2', { RestApiId: 'api-other' }]
        )
      );
      expect(patches('UpdateStageCommand')).toEqual([]);
    });

    it('an update never detaches a referent kept since an EARLIER deploy: a rollback could not restore it (#10009)', async () => {
      await provider.update(
        'Stage',
        'live',
        STAGE,
        { ...STAGE_BASE, DeploymentId: 'dep-9' },
        { ...STAGE_BASE },
        {
          ...removing(
            ['AWS::ApiGateway::ClientCertificate', 'cert-1', {}],
            ['AWS::ApiGateway::Deployment', 'dep-2', { RestApiId: 'api-1' }]
          ),
          recordObservedProperties: {
            ClientCertificateId: 'cert-1',
            CanarySetting: { DeploymentId: 'dep-2', PercentTraffic: 10 },
          },
        }
      );
      expect(patches('UpdateStageCommand')).toEqual([
        [
          { op: 'replace', path: '/deploymentId', value: 'dep-9' },
        ],
      ]);
    });

    it('does not detach an earlier-kept reference whose referent stays', async () => {
      await provider.update('Stage', 'live', STAGE, { ...STAGE_BASE, DeploymentId: 'dep-9' }, { ...STAGE_BASE }, {
        ...removing(['AWS::ApiGateway::ClientCertificate', 'cert-2', {}]),
        recordObservedProperties: { ClientCertificateId: 'cert-1' },
      });
      expect(patches('UpdateStageCommand')).toEqual([[{ op: 'replace', path: '/deploymentId', value: 'dep-9' }]]);
    });

    it('a rollback revert ignores the deploy-only removal set', async () => {
      await provider.update('Stage', 'live', STAGE, { ...STAGE_BASE }, STAGE_FULL, {
        ...replay(STAGE_FULL),
        ...removing(['AWS::ApiGateway::ClientCertificate', 'cert-1', {}]),
      });
      expect(patches('UpdateStageCommand')).toEqual([]);
    });

    it('a template removing all seven sends nothing for them', async () => {
      await provider.update('Stage', 'live', STAGE, { ...STAGE_BASE }, STAGE_FULL);
      expect(patches('UpdateStageCommand')).toEqual([]);
      // An update that lets nothing go pays no extra read.
      expect(patches('GetStageCommand')).toEqual([]);
    });

    it('with a companion change, the update carries only that change', async () => {
      await provider.update(
        'Stage',
        'live',
        STAGE,
        { ...STAGE_BASE, Variables: { v: 'a' } },
        STAGE_FULL
      );
      expect(patches('UpdateStageCommand')).toEqual([
        [{ op: 'replace', path: '/variables/v', value: 'a' }],
      ]);
    });

    it('a rollback revert to a stage that had none of them resets each', async () => {
      await provider.update(
        'Stage',
        'live',
        STAGE,
        { ...STAGE_BASE },
        STAGE_FULL,
        replay({ ...STAGE_BASE, Description: '', CacheClusterEnabled: false })
      );
      expect(patches('UpdateStageCommand')).toEqual([
        [
          { op: 'replace', path: '/description', value: '' },
          { op: 'replace', path: '/tracingEnabled', value: 'false' },
          { op: 'replace', path: '/cacheClusterEnabled', value: 'false' },
          { op: 'replace', path: '/clientCertificateId', value: '' },
          { op: 'replace', path: '/documentationVersion', value: '' },
          { op: 'remove', path: '/accessLogSettings' },
          { op: 'remove', path: '/canarySettings' },
        ],
      ]);
      expect(warn).not.toHaveBeenCalled();
    });

    it('a rollback revert restores observed blocks and scalars that differ from the failed side', async () => {
      await provider.update(
        'Stage',
        'live',
        STAGE,
        { ...STAGE_BASE },
        STAGE_FULL,
        replay({
          ...STAGE_FULL,
          AccessLogSetting: { DestinationArn: LOG, Format: '$context.status' },
          CanarySetting: { PercentTraffic: 5, DeploymentId: 'dep-2', UseStageCache: false },
          Description: 'before',
        })
      );
      expect(patches('UpdateStageCommand')).toEqual([
        [
          { op: 'replace', path: '/description', value: 'before' },
          { op: 'replace', path: '/accessLogSettings/format', value: '$context.status' },
          { op: 'replace', path: '/canarySettings/percentTraffic', value: '5' },
        ],
      ]);
    });

    it('a rollback revert with an unusable snapshot keeps and warns', async () => {
      await provider.update(
        'Stage',
        'live',
        STAGE,
        { ...STAGE_BASE },
        { ...STAGE_BASE, TracingEnabled: true, AccessLogSetting: STAGE_FULL.AccessLogSetting },
        replay({
          ...STAGE_BASE,
          TracingEnabled: 'yes',
          AccessLogSetting: { DestinationArn: LOG, Format: '{{resolve:ssm:/fmt}}' },
        })
      );
      expect(patches('UpdateStageCommand')).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(2);
    });

    describe('a CanarySetting member dropped while the block stays (go-to-k/cdkd#7776)', () => {
      const FAILED = {
        ...STAGE_BASE,
        CanarySetting: { PercentTraffic: 25, DeploymentId: 'dep-2', UseStageCache: true },
      };
      const RESTORED = { ...STAGE_BASE, CanarySetting: { DeploymentId: 'dep-2' } };

      it('a template removal sends nothing', async () => {
        await provider.update('Stage', 'live', STAGE, RESTORED, FAILED);
        expect(patches('UpdateStageCommand')).toEqual([]);
      });

      it('a rollback revert restores the observed members', async () => {
        await provider.update(
          'Stage',
          'live',
          STAGE,
          RESTORED,
          FAILED,
          replay({
            ...STAGE_BASE,
            CanarySetting: { PercentTraffic: 10, DeploymentId: 'dep-2', UseStageCache: false },
          })
        );
        expect(patches('UpdateStageCommand')).toEqual([
          [
            { op: 'replace', path: '/canarySettings/percentTraffic', value: '10' },
            { op: 'replace', path: '/canarySettings/useStageCache', value: 'false' },
          ],
        ]);
        expect(warn).not.toHaveBeenCalled();
      });

      it('a rollback revert whose snapshot lacks a member resets it, never DeploymentId', async () => {
        await provider.update(
          'Stage',
          'live',
          STAGE,
          { ...STAGE_BASE, CanarySetting: { PercentTraffic: 25 } },
          FAILED,
          replay({ ...STAGE_BASE, CanarySetting: { PercentTraffic: 25 } })
        );
        // No empty deploymentId: API Gateway refuses it, so it stays, said aloud.
        expect(patches('UpdateStageCommand')).toEqual([
          [{ op: 'replace', path: '/canarySettings/useStageCache', value: 'false' }],
        ]);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]?.[0])).toContain('no DeploymentId');
      });

      it('a rollback revert restores an observed DeploymentId the failed deploy changed', async () => {
        await provider.update(
          'Stage',
          'live',
          STAGE,
          { ...STAGE_BASE, CanarySetting: { PercentTraffic: 25, UseStageCache: true } },
          FAILED,
          replay({ ...STAGE_BASE, CanarySetting: { ...FAILED.CanarySetting, DeploymentId: 'dep-1' } })
        );
        expect(patches('UpdateStageCommand')).toEqual([
          [{ op: 'replace', path: '/canarySettings/deploymentId', value: 'dep-1' }],
        ]);
        expect(warn).not.toHaveBeenCalled();
      });

      it('a rollback revert whose snapshot holds an unusable canary block keeps and warns', async () => {
        await provider.update(
          'Stage',
          'live',
          STAGE,
          RESTORED,
          FAILED,
          replay({ ...STAGE_BASE, CanarySetting: '{{resolve:ssm:/canary}}' })
        );
        expect(patches('UpdateStageCommand')).toEqual([]);
        expect(warn).toHaveBeenCalledTimes(2);
      });

      it('a rollback revert with no snapshot, or an unusable member, keeps and warns', async () => {
        await provider.update('Stage', 'live', STAGE, RESTORED, FAILED, replay());
        await provider.update(
          'Stage',
          'live',
          STAGE,
          RESTORED,
          FAILED,
          replay({
            ...STAGE_BASE,
            CanarySetting: { PercentTraffic: 'ten', DeploymentId: 'dep-2', UseStageCache: 'no' },
          })
        );
        expect(patches('UpdateStageCommand')).toEqual([]);
        expect(warn).toHaveBeenCalledTimes(4);
        expect(String(warn.mock.calls[0]?.[0])).toContain('CanarySetting.PercentTraffic');
      });

      it('a drift --revert readback still resets an absent member, never DeploymentId', async () => {
        await provider.update('Stage', 'live', STAGE, { ...STAGE_BASE, CanarySetting: {} }, FAILED, {
          desiredFromAwsReadback: true,
        });
        expect(patches('UpdateStageCommand')).toEqual([
          [
            { op: 'replace', path: '/canarySettings/percentTraffic', value: '0' },
            { op: 'replace', path: '/canarySettings/useStageCache', value: 'false' },
          ],
        ]);
        // The DeploymentId it cannot reset is said aloud, its value never.
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]?.[0])).toContain('Stage (AWS::ApiGateway::Stage)');
        expect(String(warn.mock.calls[0]?.[0])).toContain('DeploymentId');
        expect(String(warn.mock.calls[0]?.[0])).not.toContain('dep-2');
      });
    });

    it('a drift --revert readback is left alone: an absent key still resets', async () => {
      await provider.update('Stage', 'live', STAGE, { ...STAGE_BASE }, {
        ...STAGE_BASE,
        TracingEnabled: true,
      }, { desiredFromAwsReadback: true });
      expect(patches('UpdateStageCommand')).toEqual([
        [{ op: 'replace', path: '/tracingEnabled', value: 'false' }],
      ]);
    });
  });
});
