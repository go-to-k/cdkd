import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { fakeAttempts } from './fake-attempts.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { applyDeploymentStage, DEPLOYMENT_TYPE, stagePatch } from '../../../src/provisioning/cloud-control/deployment-stage.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import {
  beginCommandInterruptScope,
  disarmInterruptWatchForTests,
} from '../../../src/provisioning/interrupt-watch.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';

const { cc, cfn, api } = vi.hoisted(() => ({ cc: vi.fn(), cfn: vi.fn(), api: vi.fn() }));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: cc, config: { region: () => Promise.resolve('us-west-2') } },
    cloudFormation: { send: cfn },
  }),
}));
vi.mock('@aws-sdk/client-api-gateway', async (original) => ({
  ...(await original<object>()),
  APIGatewayClient: class {
    private readonly attempts = fakeAttempts();
    middlewareStack = this.attempts.middlewareStack;
    send = (command: unknown) => this.attempts.attempt(async () => api(command));
    destroy = () => undefined;
  },
}));

type Bag = Record<string, unknown>;
type Command = { constructor: { name: string }; input: Bag };
type Context = NonNullable<Parameters<CloudControlProvider['update']>[5]>;
type Op = { op: string; path: string; value?: string };
const ID = 'dep-1|api-1';
const ARN = 'arn:aws:apigateway:us-west-2::/restapis/api-1/stages/s';

/** The stage as API Gateway holds it: `patch` maps a path to its value. */
let stage: { patch: Map<string, string>; tags: Record<string, string> };
let description: string | undefined;
let refuse: string | undefined;
let refusal: Bag;
let provider: CloudControlProvider;

const calls = () =>
  api.mock.calls
    .map(([c]) => (c as Command).constructor.name.replace('Command', ''))
    .filter((name) => name !== 'GetStage');
const inputOf = (kind: string) =>
  api.mock.calls.map(([c]) => c as Command).find((c) => c.constructor.name === `${kind}Command`)?.input;

const holds = (path: string) => [...stage.patch.keys()].some((key) => key.startsWith(`${path}/`));

function apiGateway({ constructor: { name }, input }: Command): Bag {
  if (`${refuse}Command` === name) {
    throw Object.assign(new Error(`${refuse} refused`), refusal);
  }
  switch (name) {
    case 'UpdateStageCommand':
      expect([input['restApiId'], input['stageName']]).toEqual(['api-1', 's']);
      for (const { op, path, value } of input['patchOperations'] as Op[]) {
        if (op === 'replace') stage.patch.set(path, value!);
        else if (/^\/[^/]+\/[^/]+$/.test(path) && !path.startsWith('/variables/') && !holds(path)) {
          throw Object.assign(new Error(`no method setting ${path}`), refusal);
        } else for (const key of [...stage.patch.keys()])
          if (key === path || key.startsWith(`${path}/`)) stage.patch.delete(key);
      }
      break;
    case 'TagResourceCommand':
      expect(input['resourceArn']).toBe(ARN);
      Object.assign(stage.tags, input['tags']);
      return {};
    case 'UntagResourceCommand':
      expect(input['resourceArn']).toBe(ARN);
      for (const key of input['tagKeys'] as string[]) delete stage.tags[key];
      return {};
    case 'UpdateDeploymentCommand':
      expect([input['restApiId'], input['deploymentId']]).toEqual(['api-1', 'dep-1']);
      description = (input['patchOperations'] as Op[])[0]!.value;
      return {};
  }
  const [variables, methodSettings]: Bag[] = [{}, {}];
  for (const [path, value] of stage.patch) {
    const [, first, ...rest] = path.split('/');
    if (first === 'variables') variables![rest[0]!] = value;
    else if (rest.length >= 2 && first !== 'canarySettings') methodSettings![`${first}/${rest[0]}`] = {};
  }
  const deploymentId = stage.patch.get('/deploymentId');
  return { stageName: 's', deploymentId, variables, methodSettings, tags: { ...stage.tags } };
}

const rate = (HttpMethod: string, ThrottlingRateLimit: number, extra: Bag = {}) => ({
  HttpMethod,
  ResourcePath: '/',
  ThrottlingRateLimit,
  ...extra,
});
const tag = (tags: Record<string, string>) => Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));
const FULL = {
  Description: 'd1',
  TracingEnabled: true,
  CacheClusterEnabled: true,
  CacheClusterSize: '0.5',
  ClientCertificateId: 'cert-1',
  DocumentationVersion: 'v1',
  ThrottlingRateLimit: 50,
  ThrottlingBurstLimit: 20,
  MetricsEnabled: true,
  LoggingLevel: 'INFO',
  DataTraceEnabled: true,
  CachingEnabled: true,
  CacheTtlInSeconds: 100,
  CacheDataEncrypted: true,
  Variables: { a: '1', b: '2' },
  MethodSettings: [rate('GET', 5, { ThrottlingBurstLimit: 3 }), rate('POST', 7)],
  Tags: tag({ a: '1', b: '2' }),
  AccessLogSetting: { DestinationArn: 'arn:aws:logs:us-west-2:1:log-group:g:*', Format: 'f' },
  CanarySetting: { PercentTraffic: 10, UseStageCache: true, StageVariableOverrides: { a: 'c1', b: 'c2' } },
};
const PATHS: Record<string, string> = {
  '/deploymentId': 'dep-1',
  '/description': 'd1',
  '/tracingEnabled': 'true',
  '/cacheClusterEnabled': 'true',
  '/cacheClusterSize': '0.5',
  '/clientCertificateId': 'cert-1',
  '/documentationVersion': 'v1',
  '/*/*/throttling/rateLimit': '50',
  '/*/*/throttling/burstLimit': '20',
  '/*/*/metrics/enabled': 'true',
  '/*/*/logging/loglevel': 'INFO',
  '/*/*/logging/dataTrace': 'true',
  '/*/*/caching/enabled': 'true',
  '/*/*/caching/ttlInSeconds': '100',
  '/*/*/caching/dataEncrypted': 'true',
  '/variables/a': '1',
  '/variables/b': '2',
  '/~1/GET/throttling/rateLimit': '5',
  '/~1/GET/throttling/burstLimit': '3',
  '/~1/POST/throttling/rateLimit': '7',
  '/accessLogSettings/destinationArn': 'arn:aws:logs:us-west-2:1:log-group:g',
  '/accessLogSettings/format': 'f',
  '/canarySettings/percentTraffic': '10',
  '/canarySettings/useStageCache': 'true',
  '/canarySettings/stageVariableOverrides/a': 'c1',
  '/canarySettings/stageVariableOverrides/b': 'c2',
};

const bag = (settings?: Bag, extra: Bag = {}): Bag => ({
  RestApiId: 'api-1',
  StageName: 's',
  ...(settings && { StageDescription: settings }),
  ...extra,
});
const update = (desired: Bag, previous: Bag, context?: Context) =>
  provider.update('T', ID, DEPLOYMENT_TYPE, desired, previous, context);
const without = (...names: string[]): Bag =>
  Object.fromEntries(Object.entries(FULL).filter(([name]) => !names.includes(name)));
const warned = () => vi.mocked(provider['logger'].warn).mock.calls.map(([line]) => String(line));
const updatesOfCloudControl = () =>
  cc.mock.calls.filter(([c]) => (c as Command).constructor.name === 'UpdateResourceCommand');

afterEach(() => vi.useRealTimers());
beforeEach(() => {
  vi.clearAllMocks();
  clearCreateOnlyPropertiesCache();
  clearReadOnlyPropertiesCache();
  clearWriteOnlyPropertiesCache();
  stage = { patch: new Map(Object.entries(PATHS)), tags: { a: '1', b: '2' } };
  description = 'x';
  refuse = undefined;
  refusal = { $metadata: { httpStatusCode: 400 } };
  cfn.mockResolvedValue({
    Schema: JSON.stringify({
      properties: { StageDescription: {}, StageName: {}, RestApiId: {}, Description: {}, DeploymentId: {} },
      primaryIdentifier: ['/properties/DeploymentId', '/properties/RestApiId'],
      createOnlyProperties: ['/properties/DeploymentCanarySettings', '/properties/RestApiId'],
      readOnlyProperties: ['/properties/DeploymentId'],
      writeOnlyProperties: ['/properties/StageName', '/properties/StageDescription'],
    }),
  });
  cc.mockImplementation(async ({ constructor: { name } }: Command) => {
    if (name !== 'GetResourceCommand') throw new Error('StageName cannot be updated');
    const model = { DeploymentId: 'dep-1', RestApiId: 'api-1', Description: description };
    return { ResourceDescription: { Identifier: ID, Properties: JSON.stringify(model) } };
  });
  api.mockImplementation((command: Command) => apiGateway(command));
  provider = new CloudControlProvider();
  provider.sleep = () => Promise.resolve();
  vi.spyOn(provider['logger'], 'warn').mockImplementation(() => undefined);
});

describe('a deployment that makes its own stage (go-to-k/cdkd#9832)', () => {
  it('sends every declared setting to its own path', () => {
    const ops = stagePatch({ Variables: [], MethodSettings: [] }, FULL, 'dep-1');
    expect(Object.fromEntries(ops.map(({ path, value }) => [path, value]))).toEqual(PATHS);
    expect(new Set(ops.map(({ op }) => op))).toEqual(new Set(['replace']));
  });

  /** As measured with CloudFormation: the paths AWS no longer holds, and the tags. */
  it.each<[string, Bag | undefined, string[], Record<string, string>]>([
    ['one method setting', { ...FULL, MethodSettings: [FULL.MethodSettings[0]] }, ['/~1/POST'], { a: '1', b: '2' }],
    ['a field of a method setting', { ...FULL, MethodSettings: [rate('GET', 5), rate('POST', 7)] }, [], { a: '1', b: '2' }],
    ['one variable', { ...FULL, Variables: { a: '1' } }, ['/variables/b'], { a: '1', b: '2' }],
    ['one tag', { ...FULL, Tags: tag({ a: '1' }) }, [], { a: '1' }],
    [
      'one canary override',
      { ...FULL, CanarySetting: { ...FULL.CanarySetting, StageVariableOverrides: { a: 'c1' } } },
      [],
      { a: '1', b: '2' },
    ],
    ['every method setting', without('MethodSettings'), ['/~1/GET', '/~1/POST'], { a: '1', b: '2' }],
    ['every variable', without('Variables'), ['/variables/a', '/variables/b'], { a: '1', b: '2' }],
    ['every tag', without('Tags'), [], {}],
    ...Object.keys(FULL)
      .filter((name) => !['MethodSettings', 'Variables', 'Tags'].includes(name))
      .map((name): [string, Bag, string[], Record<string, string>] => [name, without(name), [], { a: '1', b: '2' }]),
    ['the whole StageDescription', undefined, ['/~1/GET', '/~1/POST', '/variables/a', '/variables/b'], {}],
  ])('takes out %s as CloudFormation does', async (_, settings, gone, tags) => {
    const result = await update(bag(settings), bag(FULL));
    const kept = Object.entries(PATHS).filter(([path]) => !gone.some((p) => path === p || path.startsWith(`${p}/`)));
    expect(Object.fromEntries(stage.patch)).toEqual(Object.fromEntries(kept));
    expect(stage.tags).toEqual(tags);
    expect(updatesOfCloudControl()).toEqual([]);
    expect(result).toMatchObject({ wasReplaced: false, sentTopLevelKeys: ['StageDescription'] });
    expect(result.leftUnsettled).toBeUndefined();
    expect(result.leftOutProperties).toEqual(['StageName']);
  });

  it('changes and adds entries, and puts back a setting someone else changed', async () => {
    stage.patch.set('/variables/a', 'other');
    stage.patch.delete('/~1/GET/throttling/rateLimit');
    const settings = { ...FULL, Variables: { a: '1', b: '3', c: '4' }, Tags: tag({ a: '9', b: '2', c: '3' }) };
    await update(bag(settings), bag(FULL));
    expect(Object.fromEntries(stage.patch)).toEqual({ ...PATHS, '/variables/b': '3', '/variables/c': '4' });
    expect(stage.tags).toEqual({ a: '9', b: '2', c: '3' });
    expect(inputOf('TagResource')!['tags']).toEqual({ a: '9', c: '3' });
  });

  it('names what an ordinary update leaves on the stage', async () => {
    await update(bag(without('TracingEnabled')), bag(FULL));
    expect(warned()).toEqual([
      'T: the stage s keeps its TracingEnabled, which the template does not declare, as with CloudFormation. To change it, declare the value you want.',
    ]);
  });

  it('a new Description alone leaves the stage', async () => {
    const result = await update(bag(FULL, { Description: 'y' }), bag(FULL, { Description: 'x' }));
    expect(calls()).toEqual(['UpdateDeployment']);
    expect(description).toBe('y');
    expect(result.sentTopLevelKeys).toEqual(['Description']);
    expect(result.leftOutProperties).toEqual(['StageName', 'StageDescription']);
  });

  it('a drift revert puts back the Description and the declared settings', async () => {
    stage.patch.set('/variables/a', 'other');
    const declared = bag(FULL, { Description: 'y' });
    const live = { RestApiId: 'api-1', Description: 'x' };
    const result = await update(declared, live, {
      desiredFromAwsReadback: true,
      revertTemplateProperties: { StageName: 's' },
    });
    expect(calls()).toEqual(['UpdateStage', 'UpdateDeployment']);
    expect(description).toBe('y');
    expect(Object.fromEntries(stage.patch)).toEqual(PATHS);
    expect(result.leftUnsettled).toBeUndefined();
  });

  it('a removed Description is cleared', async () => {
    await update(bag(FULL), bag(FULL, { Description: 'x' }));
    expect(description).toBe('');
  });

  it.each([
    ['changed', 't', 's'],
    ['added', 't', undefined],
    ['removed', undefined, 's'],
  ])('refuses a StageName that is %s, with nothing sent', async (_, StageName, before) => {
    const markUnsettled = vi.fn();
    await expect(
      update(bag(FULL, { StageName }), bag(FULL, { StageName: before }), { markUnsettled })
    ).rejects.toThrow('cannot change the StageName of T, so nothing was changed');
    expect(api).not.toHaveBeenCalled();
    expect(updatesOfCloudControl()).toEqual([]);
    expect(markUnsettled).not.toHaveBeenCalled();
  });

  it('leaves a deployment without a stage to Cloud Control', async () => {
    const plain = (Description: string) => ({ RestApiId: 'api-1', Description });
    await expect(update(plain('y'), plain('x'))).rejects.toThrow('StageName cannot be updated');
    expect(api).not.toHaveBeenCalled();
  });

  it('a rollback of a completed update takes out what it added, and names what stays', async () => {
    const old = {
      Variables: { a: '1' },
      Tags: tag({ a: '1' }),
      MethodSettings: [rate('GET', 5)],
      AccessLogSetting: { DestinationArn: FULL.AccessLogSetting.DestinationArn },
      CanarySetting: { StageVariableOverrides: { a: 'c1' } },
    };
    await update(bag(old), bag(FULL), { replayingState: true });
    expect([...stage.patch.keys()].filter((p) => /^\/(variables|~1)/.test(p))).toEqual([
      '/variables/a',
      '/~1/GET/throttling/rateLimit',
      '/~1/GET/throttling/burstLimit',
    ]);
    expect(stage.tags).toEqual({ a: '1' });
    expect(warned()).toEqual([
      'T: the stage s keeps its Description, TracingEnabled, CacheClusterEnabled, CacheClusterSize, ClientCertificateId, DocumentationVersion, ThrottlingRateLimit, ThrottlingBurstLimit, MetricsEnabled, LoggingLevel, DataTraceEnabled, CachingEnabled, CacheTtlInSeconds, CacheDataEncrypted, AccessLogSetting.Format, CanarySetting.PercentTraffic, CanarySetting.UseStageCache, CanarySetting.StageVariableOverrides.b, MethodSettings GET.ThrottlingBurstLimit, which the restored template does not declare, as with CloudFormation. To change it, declare the value you want.',
    ]);
  });

  /**
   * Who holds an entry that the next template does not declare, and what each command does with it:
   * "goes", "stays", or "stays, warned". "sent beside" is an entry someone else holds, which a failed
   * update overwrote or was refused for: cdkd did not add it.
   */
  describe('an entry the template does not declare', () => {
    const OLD = { Variables: { keep: '1' }, MethodSettings: [rate('GET', 5)], Tags: tag({ keep: '1' }) };
    const ENTRY = {
      variable: { Variables: { keep: '1', x: '1' } },
      'method setting': { MethodSettings: [rate('GET', 5), rate('PUT', 9)] },
      tag: { Tags: tag({ keep: '1', x: '1' }) },
      scalar: { TracingEnabled: true },
    };
    type Kind = keyof typeof ENTRY;
    const put = (kind: Kind) =>
      kind === 'tag'
        ? (stage.tags['x'] = 'v')
        : stage.patch.set(
            { variable: '/variables/x', 'method setting': '/~1/PUT/throttling/rateLimit', scalar: '/tracingEnabled' }[kind],
            'v'
          );
    const isHeld = (kind: Kind) =>
      kind === 'tag'
        ? Object.hasOwn(stage.tags, 'x')
        : { variable: () => stage.patch.has('/variables/x'), 'method setting': () => holds('/~1/PUT'), scalar: () => stage.patch.has('/tracingEnabled') }[kind]();

    const HOLDERS = ['sent and applied', 'sent and refused', 'sent beside, applied', 'sent beside, refused', 'set by hand'] as const;
    const ROUTES = ['own rollback', '--revert-failed', 'drift --revert', 'retry'] as const;
    const EXPECTED: Record<(typeof HOLDERS)[number], Record<(typeof ROUTES)[number], string>> = {
      'sent and applied': { 'own rollback': 'goes', '--revert-failed': 'goes', 'drift --revert': 'stays', retry: 'goes' },
      'sent and refused': { 'own rollback': 'absent', '--revert-failed': 'absent', 'drift --revert': 'absent', retry: 'absent' },
      'sent beside, applied': { 'own rollback': 'stays, warned', '--revert-failed': 'stays, warned', 'drift --revert': 'stays', retry: 'stays, warned' },
      'sent beside, refused': { 'own rollback': 'stays', '--revert-failed': 'stays', 'drift --revert': 'stays', retry: 'stays' },
      'set by hand': { 'own rollback': 'stays', '--revert-failed': 'stays', 'drift --revert': 'stays', retry: 'stays' },
    };
    const cells = (Object.keys(ENTRY) as Kind[]).flatMap((kind) =>
      HOLDERS.flatMap((holder) => ROUTES.map((route) => [kind, holder, route] as const))
    );

    it.each(cells)('a %s, %s: %s', async (kind, holder, route) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      provider.sleep = (ms) => Promise.resolve(void vi.setSystemTime(Date.now() + ms));
      stage = {
        patch: new Map([['/deploymentId', 'dep-1'], ['/variables/keep', '1'], ['/~1/GET/throttling/rateLimit', '5']]),
        tags: { keep: '1' },
      };
      if (holder.includes('beside') || holder === 'set by hand') put(kind);
      const sent = holder === 'set by hand' ? { ...OLD, Variables: { keep: '2' } } : { ...OLD, ...ENTRY[kind] };
      const refusedCall = kind === 'tag' ? 'TagResource' : 'UpdateStage';
      refuse = holder.endsWith('refused') ? refusedCall : 'UpdateDeployment';
      const marks = new Set<string>();
      const items = new Map<string, Set<string>>();
      await expect(
        update(bag(sent, { Description: 'y' }), bag(OLD, { Description: 'x' }), {
          markUnsettled: (name) => void marks.add(name),
          markAttempted: (path, names) => void items.set(path, new Set(names)),
        })
      ).rejects.toThrow('refused');
      expect(marks.has('StageDescription')).toBe(!(holder.endsWith('refused') && kind !== 'tag'));

      refuse = undefined;
      vi.mocked(provider['logger'].warn).mockClear();
      const { StageDescription: _, ...unread } = bag(OLD, { Description: 'x' });
      const failed = {
        ...(marks.size > 0 && { unsettledProperties: marks }),
        ...(items.size > 0 && { unsettledItems: items }),
      };
      const recorded = { StageDescription: OLD };
      const attempted = { StageDescription: sent };
      const settled = !marks.has('StageDescription');
      const [previous, context]: [Bag, Context] = {
        'own rollback': [
          settled ? bag(OLD, { Description: 'x' }) : unread,
          { ...failed, replayingState: true, unsettledRecordedValues: recorded, unsettledForwardValues: attempted },
        ],
        '--revert-failed': [
          settled ? bag(sent, { Description: 'y' }) : unread,
          { ...failed, replayingState: true, previousIsAttempted: true, unsettledRecordedValues: attempted },
        ],
        'drift --revert': [
          { RestApiId: 'api-1', Description: 'x' },
          { desiredFromAwsReadback: true, revertTemplateProperties: { StageName: 's' } },
        ],
        retry: [
          settled ? bag(OLD, { Description: 'x' }) : unread,
          { ...failed, unsettledRecordedValues: recorded, sentByFailedUpdates: [attempted] },
        ],
      }[route] as [Bag, Context];
      await update(bag(OLD, { Description: 'x' }), previous, context);

      const expected = EXPECTED[holder][route];
      const scalarStays = kind === 'scalar' && expected === 'goes';
      // The settings before the refused tag call applied, so cdkd cannot tell whether that one did.
      const unsure = kind === 'tag' && holder === 'sent beside, refused' && route !== 'drift --revert';
      const lines = warned();
      expect({ held: isHeld(kind), warned: lines.length > 0 }).toEqual({
        held: scalarStays || expected.startsWith('stays'),
        warned: scalarStays || unsure || expected.endsWith('warned'),
      });
      if (lines.length > 0) {
        expect(lines.join()).toContain(kind === 'scalar' ? 'keeps its TracingEnabled' : 'cdkd has no record that it added it');
        // It can have been overwritten: the key is named, never a value.
        if (kind !== 'scalar') expect(lines.join()).toMatch(/for (Variables x|MethodSettings ~1\/PUT|Tags x) on .* can have replaced its value/);
      }
      // Nothing else on the stage moves.
      expect([stage.patch.get('/variables/keep'), stage.patch.get('/~1/GET/throttling/rateLimit'), stage.tags['keep']]).toEqual(['1', '5', '1']);
    });
  });

  it('after a failed update, takes out an entry the record declared', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    provider.sleep = (ms) => Promise.resolve(void vi.setSystemTime(Date.now() + ms));
    const { StageDescription, StageName, ...rest } = bag(FULL);
    const settings = { ...FULL, Variables: { a: '1' }, MethodSettings: [rate('GET', 5)], Tags: tag({ a: '1' }) };
    await update(bag(settings), rest, {
      unsettledProperties: new Set(['StageName', 'StageDescription']),
      unsettledRecordedValues: { StageDescription, StageName },
    });
    expect([stage.patch.has('/variables/b'), holds('/~1/POST'), stage.tags]).toEqual([false, false, { a: '1' }]);
  });

  it('without recorded values, the entries the record cannot vouch for stay, and are named', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    provider.sleep = (ms) => Promise.resolve(void vi.setSystemTime(Date.now() + ms));
    await update(bag({ Variables: { a: '1' } }), bag(FULL), { unsettledProperties: new Set(['StageDescription']) });
    expect([...stage.patch.keys()].filter((path) => path.startsWith('/variables/'))).toEqual(['/variables/a', '/variables/b']);
    expect(warned().join()).toContain('asked for Variables b, MethodSettings ~1/GET, MethodSettings ~1/POST, Tags a, Tags b on');
  });

  it.each<[string, Context]>([
    ['its own rollback', { replayingState: true, unsettledForwardValues: { StageDescription: { Variables: { x: '1' } } } }],
    ['the next deploy', { sentByFailedUpdates: [{ StageDescription: { Variables: { x: '1' } } }] }],
  ])('%s takes out what a failed update added to a deployment with a StageName alone', async (_, context) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    provider.sleep = (ms) => Promise.resolve(void vi.setSystemTime(Date.now() + ms));
    stage.patch = new Map([['/deploymentId', 'dep-1'], ['/variables/x', '1'], ['/variables/other', '1']]);
    await update(bag(), bag(), {
      ...context,
      unsettledProperties: new Set(['StageDescription']),
      unsettledItems: new Map([['StageDescription.Variables', new Set(['x'])]]),
    });
    expect([...stage.patch.keys()]).toEqual(['/deploymentId', '/variables/other']);
  });

  /** As measured: CloudFormation points a moved stage back with any change of its settings, and only then. */
  it.each<[string, Bag, Bag, Context | undefined, string, string]>([
    ['a tag', bag({ Tags: tag({ a: '2' }) }), bag({ Tags: tag({ a: '1' }) }), undefined, 'dep-1', 'points it to this deployment again'],
    ['the Description of the deployment', bag(FULL, { Description: 'y' }), bag(FULL, { Description: 'x' }), undefined, 'dep-2', ''],
    ['the removal of every setting', bag(), bag({ Variables: { a: '1' } }), undefined, 'dep-2', ''],
    ['a drift revert', bag(FULL), { RestApiId: 'api-1' }, { desiredFromAwsReadback: true, revertTemplateProperties: { StageName: 's' } }, 'dep-2', 'the revert leaves that'],
  ])('a stage someone pointed to another deployment, after %s', async (_, desired, previous, context, serves, warning) => {
    stage.patch.set('/deploymentId', 'dep-2');
    await update(desired, previous, context);
    expect(stage.patch.get('/deploymentId')).toBe(serves);
    expect(warned().join()).toContain(warning);
    expect(warned()).toHaveLength(warning ? 1 : 0);
  });

  it.each<[string, Context, boolean, boolean]>([
    ['with the record of what it added', { unsettledItems: new Map([['StageDescription.Variables', new Set(['x'])]]) }, false, false],
    ['without it', {}, true, true],
  ])('a replay whose marks were lost, %s', async (_, items, held, named) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    provider.sleep = (ms) => Promise.resolve(void vi.setSystemTime(Date.now() + ms));
    stage.patch = new Map([['/deploymentId', 'dep-1'], ['/variables/x', '1'], ['/variables/other', '1']]);
    await update(bag({ TracingEnabled: true }), bag({ TracingEnabled: true, Variables: { x: '1' } }), {
      ...items,
      ...(items.unsettledItems && { unsettledProperties: new Set(['StageDescription']) }),
      replayingState: true,
      previousIsAttempted: 'marks-lost',
    });
    expect([stage.patch.has('/variables/x'), stage.patch.has('/variables/other')]).toEqual([held, true]);
    expect(warned().join().includes('asked for Variables x on')).toBe(named);
  });

  /** API Gateway names a path with `~1` for each `/`, however the template spells it. */
  it.each(['/pets', '/~1pets', '/a/{id}', '/~1a~1{id}'])('the method setting of %s: dropped, kept, and added by a failed update', async (path) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    provider.sleep = (ms) => Promise.resolve(void vi.setSystemTime(Date.now() + ms));
    const at = (ResourcePath: string) => ({ ...rate('GET', 5), ResourcePath });
    const key = path.includes('{id}') ? '/~1a~1{id}/GET' : '/~1pets/GET';
    const sentPaths = () => (inputOf('UpdateStage')!['patchOperations'] as Op[]).map((op) => `${op.op} ${op.path}`);
    const other = '/~1kept/GET/throttling/rateLimit';
    const only = () => (stage.patch = new Map([['/deploymentId', 'dep-1'], [`${key}/throttling/rateLimit`, '5'], [other, '5']]));
    const keptOnly = bag({ MethodSettings: [at('/kept')] });
    const both = bag({ MethodSettings: [at('/kept'), at(path)] });
    only();
    await update(keptOnly, both);
    expect([...stage.patch.keys()]).toEqual(['/deploymentId', other]);
    expect(sentPaths()).toEqual([`remove ${key}`, 'replace /deploymentId', `replace ${other}`]);
    only();
    api.mockClear();
    await update({ ...both, Description: 'y' }, keptOnly);
    expect(sentPaths()).toEqual(['replace /deploymentId', `replace ${other}`, `replace ${key}/throttling/rateLimit`]);
    expect([holds(key), stage.patch.has(other)]).toEqual([true, true]);
    stage.patch.delete(`${key}/throttling/rateLimit`);
    const items = new Map<string, Set<string>>();
    refuse = 'UpdateDeployment';
    await expect(
      update({ ...both, Description: 'z' }, keptOnly, { markAttempted: (at, names) => void items.set(at, new Set(names)) })
    ).rejects.toThrow('refused');
    refuse = undefined;
    expect(holds(key)).toBe(true);
    api.mockClear();
    await update(keptOnly, both, {
      unsettledProperties: new Set(['StageDescription']),
      unsettledItems: items,
      replayingState: true,
      previousIsAttempted: true,
    });
    expect(sentPaths()[0]).toBe(`remove ${key}`);
    expect([...stage.patch.keys()]).toEqual(['/deploymentId', other]);
    expect(warned()).toEqual([]);
  });

  it('an entry already gone from the stage does not fail its removal', async () => {
    stage.patch = new Map([...stage.patch].filter(([path]) => !path.startsWith('/~1/POST') && path !== '/variables/b'));
    delete stage.tags['b'];
    await update(bag({ ...FULL, Variables: { a: '1' }, MethodSettings: [rate('GET', 5)], Tags: tag({ a: '1' }) }), bag(FULL));
    expect(calls()).toEqual(['UpdateStage']);
    expect((inputOf('UpdateStage')!['patchOperations'] as Op[]).filter(({ op }) => op === 'remove')).toEqual([]);
  });

  it('a dropped setting of every method leaves the declared stage-wide one', async () => {
    stage.patch.set('/*/*/throttling/rateLimit', '5');
    const all = { HttpMethod: '*', ResourcePath: '/*', ThrottlingRateLimit: 5 };
    await update(bag({ ThrottlingRateLimit: 50 }), bag({ ThrottlingRateLimit: 50, MethodSettings: [all] }));
    expect(stage.patch.get('/*/*/throttling/rateLimit')).toBe('50');
    expect(stage.patch.has('/*/*/throttling/burstLimit')).toBe(false);
  });

  it('escapes the keys of variables and canary overrides', async () => {
    const ops = stagePatch({ Variables: ['x~/y'], MethodSettings: ['~1p~1{id}/GET'] }, {}, 'dep-1');
    expect(ops.map(({ path }) => path)).toEqual(['/variables/x~0~1y', '/~1p~1{id}/GET']);
    const odd = { 'a/b~c': '1' };
    await update(bag({ Variables: odd, CanarySetting: { StageVariableOverrides: odd } }), bag({}));
    expect(stage.patch.get('/variables/a~1b~0c')).toBe('1');
    expect(stage.patch.get('/canarySettings/stageVariableOverrides/a~1b~0c')).toBe('1');
  });

  it.each([
    ['/*', '/*/*'],
    [undefined, '/*/*'],
    ['/', '/~1/*'],
    ['/a/{id}', '/~1a~1{id}/*'],
    ['/~1a~1{id}', '/~1a~1{id}/*'],
  ])('sets the methods of the path %s at %s', (ResourcePath, at) => {
    const setting = { HttpMethod: '*', ResourcePath, ThrottlingRateLimit: 5 };
    expect(stagePatch({ Variables: [], MethodSettings: [] }, { MethodSettings: [setting] })).toEqual([
      { op: 'replace', path: `${at}/throttling/rateLimit`, value: '5' },
    ]);
  });

  it('uses the ARN partition of the Region', async () => {
    const region = vi.spyOn(provider['cloudControlClient'].config, 'region').mockResolvedValue('cn-north-1');
    let arn: unknown;
    api.mockImplementation((command: Command) => {
      arn ??= command.input['resourceArn'];
      return {};
    });
    await update(bag({ Tags: tag({ a: '1' }) }), bag({ Tags: [] }));
    expect(arn).toBe('arn:aws-cn:apigateway:cn-north-1::/restapis/api-1/stages/s');
    region.mockRestore();
  });

  it('leaves the stage when only the resolved value of an unchanged secret differs', async () => {
    const settings = (value: string) => ({ Variables: { a: value } });
    const result = await update(
      bag(settings('plain'), { Description: 'y' }),
      bag(settings('{{resolve:secretsmanager:s:SecretString:k}}'), { Description: 'x' }),
      { changedProperties: new Set(['Description']), maskSecrets: (text: string) => text.replaceAll('plain', '***') }
    );
    expect(calls()).toEqual(['UpdateDeployment']);
    expect(result.leftOutProperties).toEqual(['StageName', 'StageDescription']);
  });

  it('sends a variable that moved from one secret to another', async () => {
    const settings = (value: string) => ({ Variables: { a: value } });
    await update(bag(settings('new')), bag(settings('{{resolve:secretsmanager:first:SecretString:k}}')), {
      changedProperties: new Set(['StageDescription']),
      maskSecrets: (text: string) => text.replaceAll('new', '***'),
    });
    expect(stage.patch.get('/variables/a')).toBe('new');
  });

  it('says nothing stays of the settings that went with the entry of every method', async () => {
    const every = { ...rate('*', 5), ResourcePath: '/*' };
    stage.patch.set('/variables/a', '1');
    await update(bag({}), bag({ ThrottlingRateLimit: 50, TracingEnabled: true, MethodSettings: [every] }));
    expect(holds('/*/*')).toBe(false);
    expect(warned().join()).toContain('keeps its TracingEnabled,');
    expect(warned().join()).not.toContain('ThrottlingRateLimit');
  });

  it.each<[string, Bag, Context]>([
    ['a drift revert', { RestApiId: 'api-1' }, { desiredFromAwsReadback: true, revertTemplateProperties: { StageName: '{{resolve:secretsmanager:s}}' } }],
    ['a rollback', bag(), { replayingState: true, recordSecretProperties: new Set(['StageName']) }],
    ['a deploy', bag(undefined, { StageName: '***' }), {}],
  ])('%s does not take a StageName from a secret as proof of the stage', async (_, previous, context) => {
    await expect(update(bag(FULL), previous, context)).rejects.toThrow('The StageName of T comes from a secret');
    expect(api).not.toHaveBeenCalled();
  });

  describe('stops between two writes', () => {
    const changed = bag({ ...FULL, Tags: tag({ c: '1' }) });
    afterEach(() => disarmInterruptWatchForTests());

    it.each([
      ['before the first', undefined, []],
      ['after the first', 'UpdateStage', ['UpdateStage']],
      ['after the second', 'UntagResource', ['UpdateStage', 'UntagResource']],
    ])('on a Ctrl-C %s', async (_, after, sent) => {
      beginCommandInterruptScope();
      const others = () => undefined;
      process.on('SIGINT', others);
      const markUnsettled = vi.fn();
      const interruptAt = after ?? 'GetStage';
      api.mockImplementation((command: Command) => {
        const answer = apiGateway(command);
        if (command.constructor.name === `${interruptAt}Command`) process.emit('SIGINT');
        return answer;
      });
      await expect(update(changed, bag(FULL), { markUnsettled })).rejects.toThrow('interrupted by user');
      process.off('SIGINT', others);
      expect(calls()).toEqual(sent);
      expect(markUnsettled).toHaveBeenCalledTimes(sent.length);
    });

    it.each([
      ['before the first', 'GetStage', []],
      ['after the first', 'UpdateStage', ['UpdateStage']],
    ])('at --resource-timeout %s', async (_, last, sent) => {
      const markUnsettled = vi.fn();
      const run = withResourceDeadline(
        async () => {
          api.mockImplementation(async (command: Command) => {
            const answer = apiGateway(command);
            if (command.constructor.name === `${last}Command`) await new Promise((r) => setTimeout(r, 600));
            return answer;
          });
          return update(changed, bag(FULL), { markUnsettled });
        },
        { warnAfterMs: 100, timeoutMs: 400, onTimeout: () => new Error('deadline fired') }
      );
      await expect(run).rejects.toThrow('deadline fired');
      await new Promise((r) => setTimeout(r, 400));
      expect(calls()).toEqual(sent);
    });
  });

  it('marks nothing for a refused call, and everything a call with no answer can have set', async () => {
    for (const [status, marked] of [[400, false], [500, true]] as const) {
      refuse = 'UpdateStage';
      refusal = { $metadata: { httpStatusCode: status } };
      const [markUnsettled, markAttempted] = [vi.fn(), vi.fn()];
      const desired = bag({ Variables: { a: '1', n: '1' }, MethodSettings: [rate('PUT', 1)] });
      await expect(update(desired, bag(FULL), { markUnsettled, markAttempted })).rejects.toThrow('refused');
      expect(markUnsettled.mock.calls).toEqual(marked ? [['StageDescription']] : []);
      expect(markAttempted.mock.calls).toEqual(
        marked ? [['StageDescription.Variables', ['n']], ['StageDescription.MethodSettings', ['~1/PUT']]] : []
      );
    }
  });

  it('answers from what it wrote, so a later read cannot call the update unsent', async () => {
    const reads = () => cc.mock.calls.filter(([c]) => (c as Command).constructor.name === 'GetResourceCommand').length;
    const result = await update(bag(FULL, { Description: 'y' }), bag(without('Tags'), { Description: 'x' }));
    expect(result.sentNothing).toBeUndefined();
    expect(result.attributes).toHaveProperty('Description');
    expect(reads()).toBe(1);
  });

  it.each([
    ['UpdateStage', [], ['UpdateStage']],
    ['UntagResource', ['StageDescription'], ['UpdateStage', 'UntagResource']],
    ['UpdateDeployment', ['StageDescription'], ['UpdateStage', 'UntagResource', 'UpdateDeployment']],
  ])('marks what AWS took when %s is refused, and stops', async (kind, marked, sent) => {
    refuse = kind;
    const markUnsettled = vi.fn();
    const desired = bag({ ...FULL, Description: 'd2', Tags: tag({ a: '1' }) }, { Description: 'y' });
    await expect(update(desired, bag(FULL, { Description: 'x' }), { markUnsettled })).rejects.toThrow('refused');
    expect(calls()).toEqual(sent);
    expect([...new Set(markUnsettled.mock.calls.flat())]).toEqual(marked);
  });

  it.each([[true], [false]])('two equal sides go out only while the stage is unsettled (%s)', async (isUnsettled) => {
    const invalidate = vi.fn();
    const model = { RestApiId: 'api-1', DeploymentId: 'dep-1' };
    await applyDeploymentStage({
      logicalId: 'T',
      physicalId: ID,
      previous: bag(FULL),
      desired: bag(FULL),
      patch: [],
      context: isUnsettled ? { unsettledProperties: new Set(['StageDescription']) } : undefined,
      unapplied: [],
      live: { readRequired: async () => model, invalidate } as unknown as Parameters<typeof applyDeploymentStage>[0]['live'],
      region: async () => 'us-west-2',
      warn: () => undefined,
      sleep: async () => undefined,
    });
    expect(calls()).toEqual(isUnsettled ? ['UpdateStage'] : []);
    expect(invalidate).toHaveBeenCalledTimes(isUnsettled ? 1 : 0);
  });

  it('refuses a masked value before any call', async () => {
    const masked = { ...FULL, Variables: { a: '***' } };
    await expect(update(bag(masked), bag(FULL))).rejects.toThrow('masked or unresolved value for StageDescription');
    expect(api).not.toHaveBeenCalled();
  });
});
