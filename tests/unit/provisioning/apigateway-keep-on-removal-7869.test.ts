/**
 * go-to-k/cdkd#7869: CloudFormation keeps three API Gateway nested members a
 * template drops (real CloudFormation A/B, us-west-2):
 *
 * - a Stage `MethodSettings` entry's member, while the entry stays (a dropped
 *   ENTRY, or the whole list, is removed);
 * - a Stage canary `StageVariableOverrides` key, or the whole map, while the
 *   canary stays;
 * - with RestApi `Mode` omitted, a binary media type the new `Body` drops.
 *
 * Each is driven through every entry point that reaches its builder: a
 * template update, a rollback revert (`replayingState`, restoring from the
 * observed snapshot) and a `cdkd drift --revert` readback (still resets).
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

import { ApiGatewayProvider } from '../../../src/provisioning/providers/apigateway-provider.js';
import {
  METHOD_SETTING_PATCH_FIELDS,
  methodSettingKey,
  type CfnStageMethodSetting,
} from '../../../src/provisioning/providers/apigateway/shared.js';

const STAGE = 'AWS::ApiGateway::Stage';
const REST_API = 'AWS::ApiGateway::RestApi';
const STAGE_BASE = { RestApiId: 'api-1', StageName: 'live', DeploymentId: 'dep-1' };

type Command = { constructor: { name: string }; input: Record<string, unknown> };
const commands = (name: string): Command[] =>
  mockSend.mock.calls
    .map(([command]) => command as Command)
    .filter((command) => command.constructor.name === name);
const patchOps = (name: string): unknown[] =>
  commands(name).flatMap((command) => command.input['patchOperations'] as unknown[]);

const replay = (restoredObservedProperties?: Record<string, unknown>) => ({
  replayingState: true,
  ...(restoredObservedProperties !== undefined && { restoredObservedProperties }),
});
const readback = { desiredFromAwsReadback: true };

/** A value of each member's kind (every patched member set at once). */
const FULL_VALUES: Record<string, unknown> = {
  ThrottlingRateLimit: 10,
  ThrottlingBurstLimit: 20,
  MetricsEnabled: true,
  LoggingLevel: 'INFO',
  DataTraceEnabled: true,
  CachingEnabled: true,
  CacheTtlInSeconds: 60,
  CacheDataEncrypted: true,
  RequireAuthorizationForCacheControl: true,
  UnauthorizedCacheControlHeaderStrategy: 'SUCCEED_WITH_RESPONSE_HEADER',
};

const ENTRY_HEAD = { ResourcePath: '/*', HttpMethod: '*' };

describe('API Gateway keep-on-removal (go-to-k/cdkd#7869)', () => {
  let provider: ApiGatewayProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockResolvedValue({});
    provider = new ApiGatewayProvider();
  });

  it('FULL_VALUES covers every member the builder patches', () => {
    expect(Object.keys(FULL_VALUES).sort()).toEqual(
      METHOD_SETTING_PATCH_FIELDS.map(({ cfnKey }) => cfnKey).sort()
    );
  });

  describe('Stage MethodSettings: a member an entry drops', () => {
    const full: CfnStageMethodSetting = { ...ENTRY_HEAD, ...FULL_VALUES };
    const key = methodSettingKey(full);

    for (const { cfnKey } of METHOD_SETTING_PATCH_FIELDS) {
      const dropped = { ...full };
      delete (dropped as Record<string, unknown>)[cfnKey];

      it(`${cfnKey}: a template update keeps it and sends nothing`, async () => {
        await provider.update(
          'S',
          'live',
          STAGE,
          { ...STAGE_BASE, MethodSettings: [dropped] },
          { ...STAGE_BASE, MethodSettings: [full] }
        );
        expect(commands('UpdateStageCommand')).toHaveLength(0);
        expect(warn).not.toHaveBeenCalled();
      });

      it(`${cfnKey}: a rollback revert keeps it and names it`, async () => {
        await provider.update(
          'S',
          'live',
          STAGE,
          { ...STAGE_BASE, MethodSettings: [dropped] },
          { ...STAGE_BASE, MethodSettings: [full] },
          replay({ ...STAGE_BASE, MethodSettings: [dropped] })
        );
        expect(commands('UpdateStageCommand')).toHaveLength(0);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]?.[0])).toContain(`${key} declares no ${cfnKey}`);
      });

      it(`${cfnKey}: a drift --revert readback resets it (remove the entry, rebuild the rest)`, async () => {
        await provider.update(
          'S',
          'live',
          STAGE,
          { ...STAGE_BASE, MethodSettings: [dropped] },
          { ...STAGE_BASE, MethodSettings: [full] },
          readback
        );
        const ops = patchOps('UpdateStageCommand') as Array<{ op: string; path: string }>;
        expect(ops[0]).toEqual({ op: 'remove', path: `/${key}` });
        expect(ops).toHaveLength(METHOD_SETTING_PATCH_FIELDS.length);
      });
    }

    it('a changed member beside a dropped one patches only the changed member', async () => {
      await provider.update(
        'S',
        'live',
        STAGE,
        { ...STAGE_BASE, MethodSettings: [{ ...ENTRY_HEAD, ThrottlingRateLimit: 11 }] },
        { ...STAGE_BASE, MethodSettings: [full] }
      );
      expect(patchOps('UpdateStageCommand')).toEqual([
        { op: 'replace', path: `/${key}/throttling/rateLimit`, value: '11' },
      ]);
    });

    it('a dropped ENTRY is still removed, as CloudFormation removes it', async () => {
      await provider.update(
        'S',
        'live',
        STAGE,
        { ...STAGE_BASE, MethodSettings: [full] },
        {
          ...STAGE_BASE,
          MethodSettings: [full, { ResourcePath: '/', HttpMethod: 'GET', ThrottlingRateLimit: 5 }],
        }
      );
      expect(patchOps('UpdateStageCommand')).toEqual([{ op: 'remove', path: '/~1/GET' }]);
    });
  });

  describe('Stage canary StageVariableOverrides: a key the map drops', () => {
    const canary = (overrides?: Record<string, string>) => ({
      ...STAGE_BASE,
      CanarySetting: {
        DeploymentId: 'dep-2',
        PercentTraffic: 10,
        ...(overrides !== undefined && { StageVariableOverrides: overrides }),
      },
    });
    const removeK2 = { op: 'remove', path: '/canarySettings/stageVariableOverrides/k2' };

    for (const [name, desired] of [
      ['one key', canary({ k1: 'o1' })],
      ['the whole map', canary()],
    ] as const) {
      it(`${name}: a template update keeps it and sends nothing`, async () => {
        await provider.update('S', 'live', STAGE, desired, canary({ k1: 'o1', k2: 'o2' }));
        expect(commands('UpdateStageCommand')).toHaveLength(0);
      });

      it(`${name}: a drift --revert readback removes it`, async () => {
        await provider.update('S', 'live', STAGE, desired, canary({ k1: 'o1', k2: 'o2' }), readback);
        expect(patchOps('UpdateStageCommand')).toContainEqual(removeK2);
      });
    }

    it('a rollback revert puts back the observed value', async () => {
      await provider.update(
        'S',
        'live',
        STAGE,
        canary({ k1: 'o1' }),
        canary({ k1: 'o1', k2: 'new' }),
        replay(canary({ k1: 'o1', k2: 'was' }))
      );
      expect(patchOps('UpdateStageCommand')).toEqual([
        { op: 'replace', path: '/canarySettings/stageVariableOverrides/k2', value: 'was' },
      ]);
      expect(warn).not.toHaveBeenCalled();
    });

    it('a rollback revert whose snapshot holds no such key (or no map, or no canary) removes it', async () => {
      for (const snapshot of [canary({ k1: 'o1' }), canary(), STAGE_BASE]) {
        mockSend.mockClear();
        await provider.update(
          'S',
          'live',
          STAGE,
          canary({ k1: 'o1' }),
          canary({ k1: 'o1', k2: 'new' }),
          replay(snapshot)
        );
        expect(patchOps('UpdateStageCommand')).toEqual([removeK2]);
      }
      expect(warn).not.toHaveBeenCalled();
    });

    it('a rollback revert with no snapshot, or an unusable value, keeps and warns', async () => {
      for (const snapshot of [
        undefined,
        canary({ k1: 'o1', k2: '***' }),
        canary({ k1: 'o1', k2: '{{resolve:secretsmanager:s:SecretString:k}}' }),
      ]) {
        mockSend.mockClear();
        warn.mockClear();
        await provider.update(
          'S',
          'live',
          STAGE,
          canary({ k1: 'o1' }),
          canary({ k1: 'o1', k2: 'new' }),
          replay(snapshot)
        );
        expect(commands('UpdateStageCommand')).toHaveLength(0);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]?.[0])).toContain('StageVariableOverrides key k2');
        expect(String(warn.mock.calls[0]?.[0])).not.toContain('new');
      }
    });
  });

  describe('RestApi Body put with Mode omitted: a binary media type the definition drops', () => {
    const body = (types: string[], version: string) => ({
      openapi: '3.0.1',
      info: { title: 't', version },
      ...(types.length > 0 && { 'x-amazon-apigateway-binary-media-types': types }),
      paths: {},
    });
    const answer = (live: string[], putTypes: string[]) =>
      mockSend.mockImplementation((command: Command) =>
        Promise.resolve(
          command.constructor.name === 'GetRestApiCommand'
            ? { id: 'api-1', name: 'a', binaryMediaTypes: live }
            : command.constructor.name === 'PutRestApiCommand'
              ? { id: 'api-1', name: 'a', binaryMediaTypes: putTypes }
              : {}
        )
      );

    it('a template update puts back what AWS held, except a type the template dropped from its own list', async () => {
      // The measured pair: the definition drops image/png (kept) while the
      // template's own BinaryMediaTypes drops image/gif (removed).
      answer(['image/png', 'image/gif', 'image/jpeg'], []);
      await provider.update(
        'Api',
        'api-1',
        REST_API,
        { Name: 'a', Body: body([], '2') },
        { Name: 'a', Body: body(['image/png'], '1'), BinaryMediaTypes: ['image/gif'] }
      );
      expect(commands('PutRestApiCommand')[0]!.input['mode']).toBe('overwrite');
      expect(patchOps('UpdateRestApiCommand')).toEqual([
        { op: 'add', path: '/binaryMediaTypes/image~1png' },
        { op: 'add', path: '/binaryMediaTypes/image~1jpeg' },
      ]);
    });

    it('a rollback revert restores the observed list without reading AWS', async () => {
      answer(['image/png', 'image/webp'], []);
      await provider.update(
        'Api',
        'api-1',
        REST_API,
        { Name: 'a', Body: body([], '1') },
        { Name: 'a', Body: body(['image/webp'], '2') },
        replay({ Name: 'a', BinaryMediaTypes: ['image/png'] })
      );
      expect(commands('GetRestApiCommand')).toHaveLength(0);
      expect(patchOps('UpdateRestApiCommand')).toEqual([
        { op: 'add', path: '/binaryMediaTypes/image~1png' },
      ]);
      expect(warn).not.toHaveBeenCalled();
    });

    it('a rollback revert with no usable snapshot keeps what AWS holds and warns', async () => {
      for (const snapshot of [undefined, { Name: 'a', BinaryMediaTypes: '***' }]) {
        mockSend.mockReset();
        warn.mockClear();
        answer(['image/webp'], []);
        await provider.update(
          'Api',
          'api-1',
          REST_API,
          { Name: 'a', Body: body([], '1') },
          { Name: 'a', Body: body(['image/webp'], '2') },
          replay(snapshot)
        );
        expect(patchOps('UpdateRestApiCommand')).toEqual([
          { op: 'add', path: '/binaryMediaTypes/image~1webp' },
        ]);
        expect(warn).toHaveBeenCalledTimes(1);
      }
    });

    it('a rollback revert to a definition cdkd cannot read takes what AWS holds, not the snapshot', async () => {
      // The reader keeps only DECLARED types for an unreadable definition, so
      // its snapshot lacks a type an earlier deploy kept (here image/png).
      answer(['image/png', 'image/webp'], []);
      await provider.update(
        'Api',
        'api-1',
        REST_API,
        { Name: 'a', Body: 'openapi: 3.0.1', BinaryMediaTypes: ['image/gif'] },
        { Name: 'a', Body: 'openapi: 3.0.2', BinaryMediaTypes: ['image/gif'] },
        replay({ Name: 'a', BinaryMediaTypes: ['image/gif'] })
      );
      expect(commands('GetRestApiCommand')).toHaveLength(1);
      expect(patchOps('UpdateRestApiCommand')).toEqual([
        { op: 'add', path: '/binaryMediaTypes/image~1png' },
        { op: 'add', path: '/binaryMediaTypes/image~1webp' },
        { op: 'add', path: '/binaryMediaTypes/image~1gif' },
      ]);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('a rollback revert keeps a type the snapshot shows though the failed deploy declared it and the restored template does not', async () => {
      // #7507: the snapshot is what AWS held; the failed side's declared list
      // must not drop it. With a put (Mode omitted) both snapshot types come
      // back after the overwrite. Without one (the bag compare finds the body
      // unchanged, though the engine's forward verdict put it, e.g. a
      // re-pointed {{resolve:}}), AWS's real list is read and only what it
      // lacks is added.
      for (const [failedBody, live, expected] of [
        [
          body([], '2'),
          [],
          [
            { op: 'add', path: '/binaryMediaTypes/image~1x' },
            { op: 'add', path: '/binaryMediaTypes/image~1jpeg' },
          ],
        ],
        [body([], '1'), ['image/jpeg'], [{ op: 'add', path: '/binaryMediaTypes/image~1x' }]],
        [body([], '1'), ['image/jpeg', 'image/x'], []],
      ] as const) {
        mockSend.mockReset();
        answer([...live], []);
        await provider.update(
          'Api',
          'api-1',
          REST_API,
          { Name: 'a', Body: body([], '1') },
          { Name: 'a', Body: failedBody, BinaryMediaTypes: ['image/x'] },
          replay({ Name: 'a', BinaryMediaTypes: ['image/x', 'image/jpeg'] })
        );
        expect(patchOps('UpdateRestApiCommand')).toEqual(expected);
      }
    });

    it('a rollback revert still removes a type the failed deploy declared that the snapshot lacks', async () => {
      answer(['image/x'], []);
      await provider.update(
        'Api',
        'api-1',
        REST_API,
        { Name: 'a', Body: body([], '1') },
        { Name: 'a', Body: body([], '1'), BinaryMediaTypes: ['image/x'] },
        replay({ Name: 'a', BinaryMediaTypes: [] })
      );
      expect(commands('PutRestApiCommand')).toHaveLength(0);
      expect(patchOps('UpdateRestApiCommand')).toEqual([
        { op: 'remove', path: '/binaryMediaTypes/image~1x' },
      ]);
    });

    it('with no put, adds only what AWS lacks: a type the definition already holds is not added again', async () => {
      // P0 declares no list, P1 declares image/t, which the (unchanged)
      // definition also declares, so AWS already holds it.
      const withT = { ...body(['image/t'], '1') };
      answer(['image/t'], []);
      await provider.update(
        'Api',
        'api-1',
        REST_API,
        { Name: 'a', Body: withT, BinaryMediaTypes: ['image/t'] },
        { Name: 'a', Body: withT }
      );
      expect(commands('GetRestApiCommand')).toHaveLength(1);
      expect(commands('UpdateRestApiCommand')).toHaveLength(0);
    });

    it('with no put and unchanged declared lists, reads nothing', async () => {
      await provider.update(
        'Api',
        'api-1',
        REST_API,
        { Name: 'a', Description: 'new', BinaryMediaTypes: ['image/t'] },
        { Name: 'a', Description: 'old', BinaryMediaTypes: ['image/t'] }
      );
      expect(commands('GetRestApiCommand')).toHaveLength(0);
      expect(patchOps('UpdateRestApiCommand')).toEqual([
        { op: 'replace', path: '/description', value: 'new' },
      ]);
    });

    it('a failed live read throws before any write', async () => {
      mockSend.mockImplementation((command: Command) =>
        command.constructor.name === 'GetRestApiCommand'
          ? Promise.reject(new Error('AccessDenied'))
          : Promise.resolve({})
      );
      await expect(
        provider.update(
          'Api',
          'api-1',
          REST_API,
          { Name: 'a', BinaryMediaTypes: ['image/t'] },
          { Name: 'a' }
        )
      ).rejects.toThrow(/AccessDenied/);
      expect(commands('UpdateRestApiCommand')).toHaveLength(0);
    });

    it('names the types a failed patch leaves cleared after the put, with the command to add them back', async () => {
      mockSend.mockImplementation((command: Command) =>
        command.constructor.name === 'UpdateRestApiCommand'
          ? Promise.reject(new Error('TooManyRequests'))
          : Promise.resolve(
              command.constructor.name === 'GetRestApiCommand'
                ? { id: 'api-1', name: 'a', binaryMediaTypes: ['image/png'] }
                : { id: 'api-1', name: 'a' }
            )
      );
      await expect(
        provider.update(
          'Api',
          'api-1',
          REST_API,
          { Name: 'a', Body: body([], '2') },
          { Name: 'a', Body: body(['image/png'], '1') }
        )
      ).rejects.toThrow(/TooManyRequests/);
      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0]?.[0]);
      expect(message).toContain('image/png');
      expect(message).toContain('update-rest-api --rest-api-id api-1');
      expect(message).toContain('op=add,path=/binaryMediaTypes/image~1png');
    });

    it('an explicit Mode reads nothing first and holds nothing', async () => {
      for (const mode of ['overwrite', 'merge']) {
        mockSend.mockReset();
        answer(['image/png'], []);
        await provider.update(
          'Api',
          'api-1',
          REST_API,
          { Name: 'a', Mode: mode, Body: body([], '2') },
          { Name: 'a', Mode: mode, Body: body(['image/png'], '1') }
        );
        expect(commands('GetRestApiCommand')).toHaveLength(0);
        expect(commands('UpdateRestApiCommand')).toHaveLength(0);
      }
    });
  });
});
