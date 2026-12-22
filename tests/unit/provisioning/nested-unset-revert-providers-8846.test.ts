/**
 * go-to-k/cdkd#8846 / #8910: the requests `drift --revert` sends where a provider, not a clearing
 * value, resets a nested member (measured us-east-1, 2026-12-23), and the launch template pair AWS
 * reads back but refuses in an update.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.hoisted(() => vi.fn());
const warn = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', async (importOriginal) => {
  const logger = { debug: () => {}, info: () => {}, warn, error: () => {}, child: () => logger };
  return {
    ...(await importOriginal<typeof import('../../../src/utils/logger.js')>()),
    getLogger: () => logger,
  };
});

vi.mock('@aws-sdk/client-apigatewayv2', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-apigatewayv2')>()),
  ApiGatewayV2Client: vi.fn(() => ({
    send: mockSend,
    config: { region: () => Promise.resolve('us-east-1') },
  })),
}));

vi.mock('@aws-sdk/client-auto-scaling', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-auto-scaling')>()),
  AutoScalingClient: vi.fn(() => ({
    send: mockSend,
    config: { region: () => Promise.resolve('us-east-1') },
  })),
}));

import { withCcReadBackDefaultRemovals } from '../../../src/provisioning/cc-read-back-default-paths.js';
import { ApiGatewayV2Provider } from '../../../src/provisioning/providers/apigatewayv2-provider.js';
import { ASGProvider } from '../../../src/provisioning/providers/asg-provider.js';
import { mixedInstancesPolicyFromReadback } from '../../../src/provisioning/providers/asg/core.js';

type Bag = Record<string, unknown>;

const REVERT = { desiredFromAwsReadback: true };

const calls = (): Array<{ name: string; input: Bag }> =>
  mockSend.mock.calls.map(([command]) => ({
    name: (command as object).constructor.name,
    input: (command as { input: Bag }).input,
  }));
const inputOf = (name: string): Bag | undefined => calls().find((c) => c.name === name)?.input;

beforeEach(() => {
  mockSend.mockResolvedValue({});
});

describe('AWS::ApiGatewayV2::Integration', () => {
  const TYPE = 'AWS::ApiGatewayV2::Integration';
  const BASE = { ApiId: 'api', IntegrationType: 'HTTP_PROXY' };
  const update = async (desired: Bag, live: Bag, context?: typeof REVERT) => {
    await new ApiGatewayV2Provider().update(
      'I',
      'int',
      TYPE,
      { ...BASE, ...desired },
      { ...BASE, ...live },
      context
    );
    return inputOf('UpdateIntegrationCommand');
  };

  it('clears a template and a response parameter added outside cdkd with an empty value', async () => {
    const input = await update(
      {
        RequestTemplates: { a: 'x' },
        ResponseParameters: { '200': { 'append:header.a': 'a' } },
      },
      {
        RequestTemplates: { a: 'x', b: 'y' },
        ResponseParameters: {
          '200': { 'append:header.a': 'a', 'append:header.b': 'b' },
          '404': { 'append:header.b': 'b' },
        },
      },
      REVERT
    );
    expect(input?.['RequestTemplates']).toEqual({ a: 'x', b: '' });
    expect(input?.['ResponseParameters']).toEqual({
      '200': { 'append:header.a': 'a', 'append:header.b': '' },
      '404': {},
    });
  });

  it('clears a parameter in the CloudFormation spelling too', async () => {
    const block = (...names: string[]): Bag => ({
      '200': { ResponseParameters: names.map((n) => ({ Destination: n, Source: 's' })) },
    });
    const input = await update(
      { ResponseParameters: block('append:header.a') },
      { ResponseParameters: block('append:header.a', 'append:header.b') },
      REVERT
    );
    expect(input?.['ResponseParameters']).toEqual({
      '200': { 'append:header.a': 's', 'append:header.b': '' },
    });
  });

  it('restores blocks deleted outside cdkd', async () => {
    const recorded = { RequestTemplates: { a: 'x' }, ResponseParameters: { '200': { x: 'x' } } };
    const input = await update(recorded, {}, REVERT);
    expect(input).toMatchObject(recorded);
  });

  it('sends a deploy unchanged: CloudFormation keeps a dropped key', async () => {
    const input = await update(
      { RequestTemplates: { a: 'z' }, ResponseParameters: { '200': { x: 'z' } } },
      { RequestTemplates: { a: 'x', b: 'y' }, ResponseParameters: { '200': { x: 'x', y: 'y' } } }
    );
    expect(input?.['RequestTemplates']).toEqual({ a: 'z' });
    expect(input?.['ResponseParameters']).toEqual({ '200': { x: 'z' } });
  });
});

describe('AWS::ApiGatewayV2::Stage', () => {
  const TYPE = 'AWS::ApiGatewayV2::Stage';
  const BASE = { ApiId: 'api', StageName: 's' };
  const recorded = {
    'GET /a': { ThrottlingBurstLimit: 10 },
    'GET /b': { ThrottlingBurstLimit: 20 },
  };
  const live = {
    'GET /a': { ThrottlingBurstLimit: 10, DetailedMetricsEnabled: true },
    'GET /b': { ThrottlingBurstLimit: 30 },
  };
  const update = (context?: typeof REVERT) =>
    new ApiGatewayV2Provider().update(
      'S',
      's',
      TYPE,
      { ...BASE, RouteSettings: recorded },
      { ...BASE, RouteSettings: live },
      context
    );

  it('resets a route that gained a member once AWS accepted the recorded settings', async () => {
    await update(REVERT);
    expect(calls().map((c) => c.name)).toEqual([
      'UpdateStageCommand',
      'DeleteRouteSettingsCommand',
      'UpdateStageCommand',
    ]);
    expect(calls()[0]!.input['RouteSettings']).toEqual(recorded);
    expect(calls()[1]!.input).toEqual({ ApiId: 'api', StageName: 's', RouteKey: 'GET /a' });
    expect(calls()[2]!.input).toEqual({
      ApiId: 'api',
      StageName: 's',
      RouteSettings: { 'GET /a': recorded['GET /a'] },
    });
  });

  it('deletes no route settings when AWS refuses the update', async () => {
    mockSend.mockRejectedValueOnce(new Error('refused'));
    await expect(update(REVERT)).rejects.toThrow('refused');
    expect(calls().map((c) => c.name)).toEqual(['UpdateStageCommand']);
  });

  it('names the route left on the defaults and withholds the text of the AWS refusal', async () => {
    const arn = 'arn:aws:sts::<ACCOUNT_ID>:assumed-role/r/s';
    mockSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(
        Object.assign(new Error(`User: ${arn} is not authorized`), {
          name: 'AccessDeniedException',
          $fault: 'client',
          $metadata: { httpStatusCode: 403 },
        })
      );
    const error = await update(REVERT).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(error?.message).toContain('AccessDeniedException');
    expect(error?.message).not.toContain(arn);
    const warned = warn.mock.calls.map(([m]) => String(m)).join('\n');
    expect(warned).toMatch(/Route "GET \/a" .*default settings.*--revert/);
    expect(warned).not.toContain(arn);
  });

  it('deletes a route the record lacks once', async () => {
    await new ApiGatewayV2Provider().update(
      'S',
      's',
      TYPE,
      { ...BASE, RouteSettings: { 'GET /b': { ThrottlingBurstLimit: 20 } } },
      { ...BASE, RouteSettings: live },
      REVERT
    );
    expect(calls().map((c) => c.name)).toEqual(['UpdateStageCommand', 'DeleteRouteSettingsCommand']);
  });

  it('deletes nothing on a deploy', async () => {
    await update();
    expect(calls().map((c) => c.name)).toEqual(['UpdateStageCommand']);
  });
});

describe('AWS::AutoScaling::AutoScalingGroup MixedInstancesPolicy (go-to-k/cdkd#8910)', () => {
  const TYPE = 'AWS::AutoScaling::AutoScalingGroup';
  const spec = { LaunchTemplateId: 'lt-1', LaunchTemplateName: 'n', Version: '1' };
  const byId = { LaunchTemplateId: 'lt-1', Version: '1' };
  const policy = (s: Bag): Bag => ({
    InstancesDistribution: { OnDemandBaseCapacity: 0 },
    LaunchTemplate: {
      LaunchTemplateSpecification: s,
      Overrides: [{ InstanceType: 't3.micro', LaunchTemplateSpecification: s }, { InstanceType: 'm5.large' }],
    },
  });

  it('sends the id alone on a revert, in the overrides too', async () => {
    const base = { MinSize: '0', MaxSize: '1', MixedInstancesPolicy: policy(spec) };
    await new ASGProvider().update('G', 'g', TYPE, base, { ...base, MaxSize: '2' }, REVERT);
    expect(inputOf('UpdateAutoScalingGroupCommand')?.['MixedInstancesPolicy']).toEqual(policy(byId));
  });

  it('sends a deploy unchanged', async () => {
    const base = { MinSize: '0', MaxSize: '1', MixedInstancesPolicy: policy(spec) };
    await new ASGProvider().update('G', 'g', TYPE, base, { ...base, MaxSize: '2' });
    expect(inputOf('UpdateAutoScalingGroupCommand')?.['MixedInstancesPolicy']).toEqual(policy(spec));
  });

  it('compares each place with the live launch template of the same place', async () => {
    const at = (main: Bag, override: Bag): Bag => ({
      LaunchTemplate: {
        LaunchTemplateSpecification: main,
        Overrides: [{ LaunchTemplateSpecification: override }],
      },
    });
    const a = { LaunchTemplateId: 'lt-a', LaunchTemplateName: 'a', Version: '1' };
    const b = { LaunchTemplateId: 'lt-b', LaunchTemplateName: 'b', Version: '1' };
    const base = { MinSize: '0', MaxSize: '1' };
    // A template naming lt-a by id, and another by name, each merged over a live lt-b.
    const desired = at({ ...b, LaunchTemplateId: 'lt-a' }, { ...b, LaunchTemplateName: 'c' });
    await new ASGProvider().update(
      'G',
      'g',
      TYPE,
      { ...base, MixedInstancesPolicy: desired },
      { ...base, MixedInstancesPolicy: at(b, b) },
      REVERT
    );
    const sent = at(
      { LaunchTemplateId: 'lt-a', Version: '1' },
      { LaunchTemplateName: 'c', Version: '1' }
    );
    expect(inputOf('UpdateAutoScalingGroupCommand')?.['MixedInstancesPolicy']).toEqual(sent);
    expect(mixedInstancesPolicyFromReadback(desired, at(b, a))).toEqual(
      at(
        { LaunchTemplateId: 'lt-a', Version: '1' },
        { LaunchTemplateId: 'lt-b', Version: '1' }
      )
    );
  });

  it('sends the name where the template names another launch template than the live id', () => {
    const live = policy(spec);
    const merged = policy({ ...spec, LaunchTemplateName: 'other' });
    expect(mixedInstancesPolicyFromReadback(merged, live)).toEqual(
      policy({ LaunchTemplateName: 'other', Version: '1' })
    );
    // A recorded pair of another launch template is consistent, so its id goes.
    const recorded = policy({ ...spec, LaunchTemplateId: 'lt-2', LaunchTemplateName: 'other' });
    expect(mixedInstancesPolicyFromReadback(recorded, live)).toEqual(
      policy({ ...byId, LaunchTemplateId: 'lt-2' })
    );
  });

  it('leaves every other shape as it is', () => {
    const byName = { LaunchTemplateName: 'n', Version: '1' };
    expect(mixedInstancesPolicyFromReadback(policy(byName))).toEqual(policy(byName));
    expect(mixedInstancesPolicyFromReadback(policy(byId))).toEqual(policy(byId));
    for (const other of [undefined, null, 'x', [], {}, { LaunchTemplate: null }]) {
      expect(mixedInstancesPolicyFromReadback(other)).toBe(other);
    }
    const bare = { LaunchTemplate: { LaunchTemplateSpecification: spec } };
    expect(mixedInstancesPolicyFromReadback(bare)).toEqual({
      LaunchTemplate: { LaunchTemplateSpecification: byId },
    });
  });
});

describe('AWS::CloudFront::ResponseHeadersPolicy security header added outside cdkd', () => {
  const TYPE = 'AWS::CloudFront::ResponseHeadersPolicy';
  const at = '/ResponseHeadersPolicyConfig/SecurityHeadersConfig/FrameOptions';
  const model = (frame: Bag): Bag => ({
    ResponseHeadersPolicyConfig: {
      Name: 'n',
      SecurityHeadersConfig: { ContentTypeOptions: { Override: true }, FrameOptions: frame },
    },
  });
  const live = model({ FrameOption: 'DENY', Override: true });

  it('removes the header instead of leaving the placeholder AWS refuses', () => {
    const patches = [
      [
        { op: 'remove' as const, path: `${at}/FrameOption` },
        { op: 'remove' as const, path: `${at}/Override` },
      ],
      [{ op: 'add' as const, path: at, value: {} }],
      [{ op: 'replace' as const, path: at, value: {} }],
    ];
    for (const patch of patches) {
      expect(withCcReadBackDefaultRemovals(TYPE, patch, model({}), live, true)).toEqual([
        { op: 'remove', path: at },
      ]);
    }
  });

  it('changes nothing on a deploy', () => {
    const emptied = [
      { op: 'remove' as const, path: `${at}/FrameOption` },
      { op: 'remove' as const, path: `${at}/Override` },
    ];
    expect(withCcReadBackDefaultRemovals(TYPE, emptied, model({}), live, false)).toEqual(emptied);
    const replaced = [{ op: 'replace' as const, path: at, value: {} }];
    expect(withCcReadBackDefaultRemovals(TYPE, replaced, model({}), live, false)).toEqual(replaced);
    const referrer = (value: Bag): Bag => ({
      ResponseHeadersPolicyConfig: { SecurityHeadersConfig: { ReferrerPolicy: value } },
    });
    const header = '/ResponseHeadersPolicyConfig/SecurityHeadersConfig/ReferrerPolicy';
    const sibling = [{ op: 'remove' as const, path: `${header}/Override` }];
    const held = referrer({ Override: true });
    expect(withCcReadBackDefaultRemovals(TYPE, sibling, referrer({}), held, false)).toEqual(sibling);
    expect(withCcReadBackDefaultRemovals(TYPE, sibling, referrer({}), held, true)).toEqual([
      { op: 'remove', path: header },
    ]);
    const comment = [{ op: 'add' as const, path: '/ResponseHeadersPolicyConfig/Comment', value: 'c' }];
    expect(withCcReadBackDefaultRemovals(TYPE, comment, model({}), model({}), false)).toEqual(comment);
  });

  it('keeps a patch that leaves the header with a value', () => {
    const desired = model({ FrameOption: 'SAMEORIGIN', Override: true });
    const patch = [{ op: 'replace' as const, path: `${at}/FrameOption`, value: 'SAMEORIGIN' }];
    expect(withCcReadBackDefaultRemovals(TYPE, patch, desired, live, true)).toEqual(patch);
  });
});
