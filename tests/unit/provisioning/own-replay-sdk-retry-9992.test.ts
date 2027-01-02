import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

/** A call as the real SDK client put it on the wire. */
interface Wire {
  /** The query protocol's `Action`, or `<method> <path>`. */
  action: string;
}
interface Answer {
  status?: number;
  body?: string;
  headers?: Record<string, string>;
}

const h = vi.hoisted(() => {
  const state = {
    service: (() => ({})) as (wire: Wire) => Answer,
    calls: [] as string[],
  };
  const requestHandler = () => ({
    metadata: { handlerProtocol: 'http/1.1' },
    destroy: () => undefined,
    updateHttpClientConfig: () => undefined,
    httpHandlerConfigs: () => ({}),
    handle: async (request: {
      method: string;
      path: string;
      body?: unknown;
    }) => {
      const sent = new URLSearchParams(typeof request.body === 'string' ? request.body : '');
      const action = sent.get('Action') ?? `${request.method} ${request.path}`;
      state.calls.push(action);
      const { status = 200, body = '', headers = {} } = state.service({ action });
      return { response: { statusCode: status, headers, body: new TextEncoder().encode(body) } };
    },
  });
  /** The real client, with only the network replaced. */
  const offline = <T extends new (config: object) => object>(Real: T): T =>
    class extends (Real as new (config: object) => object) {
      constructor(config: object = {}) {
        super({
          region: 'us-east-1',
          ...config,
          credentials: { accessKeyId: 'a', secretAccessKey: 'b' },
          requestHandler: requestHandler(),
        });
      }
    } as unknown as T;
  return { state, offline };
});

vi.mock('@aws-sdk/client-appconfig', async (original) => {
  const real = await original<typeof import('@aws-sdk/client-appconfig')>();
  return { ...real, AppConfigClient: h.offline(real.AppConfigClient) };
});
vi.mock('@aws-sdk/client-sts', async (original) => {
  const real = await original<typeof import('@aws-sdk/client-sts')>();
  return { ...real, STSClient: h.offline(real.STSClient) };
});

import { withRetry } from '../../../src/deployment/retry.js';
import { withStackRecords } from '../../../src/deployment/stack-records-scope.js';
import { resetEnvironmentReplayForTests } from '../../../src/provisioning/providers/appconfig-environment-own-replay.js';
import { AppConfigEnvironmentProvider } from '../../../src/provisioning/providers/appconfig-environment-provider.js';
import { AwsClients, getAwsClients, setAwsClients } from '../../../src/utils/aws-clients.js';

const xml = (body: string): Answer => ({ body, headers: { 'content-type': 'text/xml' } });
const json = (value: object): Answer => ({
  body: JSON.stringify(value),
  headers: { 'content-type': 'application/json' },
});
const jsonError = (code: string, message: string, status = 400): Answer => ({
  status,
  body: JSON.stringify({ __type: code, message }),
  headers: { 'content-type': 'application/json', 'x-amzn-errortype': code },
});

const sent = (action: string): number => h.state.calls.filter((c) => c === action).length;

describe('a create whose answer the SDK lost and sent again (go-to-k/cdkd#9992)', () => {
  let previous: AwsClients;
  beforeEach(() => {
    vi.stubEnv('AWS_REGION', 'us-east-1');
    previous = getAwsClients();
    setAwsClients(new AwsClients({ region: 'us-east-1' }));
    h.state.calls.length = 0;
    resetEnvironmentReplayForTests();
  });
  afterEach(() => {
    setAwsClients(previous);
    vi.unstubAllEnvs();
  });

  describe('AppConfig environment', () => {
    const TYPE = 'AWS::AppConfig::Environment';
    const view = {
      live: () => [
        ['App', { resourceType: 'AWS::AppConfig::Application', physicalId: 'app1', properties: {} }],
      ],
      writtenFreshThisRun: () => true,
    };
    it.each([
      ['a 500', (): never | Answer => ({ status: 500 })],
      [
        'a dropped connection',
        (): never => {
          throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        },
      ],
    ])('takes what a send that ended in %s made', async (_, lose) => {
      let made = false;
      h.state.service = ({ action }) => {
        if (action === 'POST /applications/app1/environments') {
          if (made) {
            return jsonError(
              'BadRequestException',
              'Environment with name prod already exists with id env1 in application app1'
            );
          }
          made = true;
          return lose();
        }
        if (action === 'GET /applications/app1/environments') {
          return json({ Items: [{ ApplicationId: 'app1', Id: 'env1', Name: 'prod' }] });
        }
        if (action.startsWith('GET /tags/')) return json({ Tags: {} });
        if (action.endsWith('/deployments')) return json({ Items: [] });
        if (action === 'GetCallerIdentity') {
          return xml(
            '<GetCallerIdentityResponse><GetCallerIdentityResult><Account>123456789012</Account></GetCallerIdentityResult></GetCallerIdentityResponse>'
          );
        }
        throw new Error(`unexpected ${action}`);
      };
      const provider = new AppConfigEnvironmentProvider();

      const result = await withStackRecords(view as never, () =>
        withRetry(
          () => provider.create('Env', TYPE, { ApplicationId: 'app1', Name: 'prod' }),
          'Env',
          { sleep: async () => undefined }
        )
      );

      expect(result.physicalId).toBe('app1|env1');
      expect(sent('POST /applications/app1/environments')).toBe(2);
    });
  });
});
