import { describe, it, expect, vi } from 'vite-plus/test';
import { GetResourceCommand, UpdateResourceCommand } from '@aws-sdk/client-cloudcontrol';

const mockCcSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCcSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: vi.fn() },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>()),
  getCreateOnlyPropertyPaths: () => Promise.resolve([]),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { withChangedElbv2Attributes } from '../../../src/provisioning/elbv2-attributes-patch.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

const cases = [
  ['LoadBalancer', 'LoadBalancerAttributes', 'idle_timeout.timeout_seconds'],
  ['TargetGroup', 'TargetGroupAttributes', 'deregistration_delay.timeout_seconds'],
  ['Listener', 'ListenerAttributes', 'routing.http.response.server.enabled'],
] as const;

describe.each(cases)('%s read-back attribute updates (#8332)', (resource, bag, key) => {
  const type = 'AWS::ElasticLoadBalancingV2::' + resource;
  const siblings = Array.from({ length: 22 }, (_, i) => ({
    Key: 'unchanged.' + i,
    Value: 'false',
  }));
  const wanted = { Key: key, Value: resource === 'Listener' ? 'false' : '90' };
  const drifted = { Key: key, Value: resource === 'Listener' ? 'true' : '80' };
  const current = { [bag]: [drifted, ...siblings] };
  const desired = { [bag]: [...siblings, wanted] };

  async function capture(revert: boolean): Promise<JsonPatchOp[]> {
    const sent: JsonPatchOp[] = [];
    mockCcSend.mockReset().mockImplementation((command: unknown) => {
      if (command instanceof GetResourceCommand) {
        return Promise.resolve({ ResourceDescription: { Properties: JSON.stringify(current) } });
      }
      if (command instanceof UpdateResourceCommand) {
        sent.push(...JSON.parse(command.input.PatchDocument as string));
        return Promise.reject(new Error('stop after UpdateResource'));
      }
      return Promise.reject(new Error('unexpected command'));
    });
    await expect(
      new CloudControlProvider().update(
        'Resource',
        'arn',
        type,
        desired,
        current,
        revert ? { desiredFromAwsReadback: true } : undefined
      )
    ).rejects.toThrow('stop after UpdateResource');
    return sent;
  }

  it('restores just the changed key, leaving the full verification snapshot intact', async () => {
    const original = structuredClone({ current, desired });
    expect(await capture(true)).toEqual([{ op: 'add', path: '/' + bag, value: [wanted] }]);
    expect({ current, desired }).toEqual(original);
  });

  it('does not send an empty patch when only an unowned attribute differs', async () => {
    mockCcSend.mockReset().mockImplementation((command: unknown) => {
      if (command instanceof GetResourceCommand)
        return Promise.resolve({ ResourceDescription: { Properties: JSON.stringify(current) } });
      return Promise.reject(new Error('unexpected write'));
    });
    const result = await new CloudControlProvider().update(
      'Resource', 'arn', type, { [bag]: [drifted] }, current, { desiredFromAwsReadback: true }
    );
    expect(result).toMatchObject({ physicalId: 'arn', wasReplaced: false, sentNothing: true });
    expect(mockCcSend.mock.calls.some(([cmd]) => cmd instanceof UpdateResourceCommand)).toBe(false);
  });

  it('keeps every declared attribute in a regular update', async () => {
    expect(await capture(false)).toEqual([{ op: 'add', path: '/' + bag, value: desired[bag] }]);
  });
});

describe('read-back attribute patch boundaries', () => {
  const lb = 'AWS::ElasticLoadBalancingV2::LoadBalancer';
  const path = '/LoadBalancerAttributes';
  const key = { Key: 'known', Value: 'true' };
  const extra = { Key: 'live-only', Value: 'false' };
  const tag: JsonPatchOp = { op: 'add', path: '/Tags', value: [] };
  const op: JsonPatchOp = { op: 'add', path, value: [key] };
  const live = { LoadBalancerAttributes: [extra, key] };

  it('does not send an empty list for an unchanged or live-only value', () => {
    expect(withChangedElbv2Attributes(lb, [op, tag], live)).toEqual([tag]);
    expect(withChangedElbv2Attributes(lb, [op], live)).toEqual([]);
  });

  it('sends absent and changed keys in desired order, including an empty string', () => {
    const missing = { Key: 'absent', Value: 'false' };
    const changed = { ...extra, Value: '' };
    const attr = { ...op, value: [missing, key, changed] };
    expect(withChangedElbv2Attributes(lb, [tag, attr], live)).toEqual([
      tag,
      { ...op, value: [missing, changed] },
    ]);
  });

  it.each([
    [null],
    [{ Key: 'missing-value' }],
    [{ Key: 'x', Value: 1 }],
    [{ ...extra, unknown: 'field' }],
    [key, key],
    [['bad']],
  ])('preserves a malformed list on either side (case %#)', (...bad) => {
    const invalid = [key, ...bad];
    const invalidOp = { ...op, value: invalid };
    expect(withChangedElbv2Attributes(lb, [invalidOp], live)).toEqual([invalidOp]);
    expect(withChangedElbv2Attributes(lb, [op], { LoadBalancerAttributes: invalid })).toEqual([op]);
  });

  it('leaves unrelated paths and types, remove operations and explicit clears alone', () => {
    const rest: JsonPatchOp[] = [tag, { ...op, path: '/ListenerAttributes' }];
    expect(withChangedElbv2Attributes(lb, rest, live)).toBe(rest);
    expect(withChangedElbv2Attributes('AWS::Other::Type', [op], live)).toEqual([op]);
    for (const item of [
      { ...op, value: [] },
      { op: 'remove' as const, path },
    ]) {
      expect(withChangedElbv2Attributes(lb, [item], live)).toEqual([item]);
    }
  });
});
