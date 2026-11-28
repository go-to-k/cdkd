import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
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
import { withCcReadBackDefaultRemovals } from '../../../src/provisioning/cc-read-back-default-paths.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

const SA = 'AWS::AutoScaling::ScheduledAction';
const RHP = 'AWS::CloudFront::ResponseHeadersPolicy';
// The read model of a `scaleOnSchedule` action created without an end time
// (measured, go-to-k/cdkd#7212): `EndTime` is the STRING "null", and
// `StartTime` is the next run AWS computed.
const SA_LIVE = {
  ScheduledActionName: 'n',
  AutoScalingGroupName: 'g',
  Recurrence: '0 20 * * *',
  MinSize: 0,
  MaxSize: 1,
  EndTime: 'null',
  StartTime: '2026-11-28T20:00:00Z',
};
const SA_TEMPLATE = { AutoScalingGroupName: 'g', Recurrence: '0 21 * * *', MinSize: 0, MaxSize: 1 };
const RECURRENCE: JsonPatchOp[] = [{ op: 'replace', path: '/Recurrence', value: '0 21 * * *' }];
const REMOVE_END: JsonPatchOp = { op: 'remove', path: '/EndTime' };
const REMOVE_START: JsonPatchOp = { op: 'remove', path: '/StartTime' };

describe('withCcReadBackDefaultRemovals: AWS::AutoScaling::ScheduledAction (go-to-k/cdkd#7212)', () => {
  it('removes the read-back EndTime "null" and the computed StartTime the template omits', () => {
    expect(withCcReadBackDefaultRemovals(SA, RECURRENCE, SA_TEMPLATE, SA_LIVE)).toEqual([
      ...RECURRENCE,
      REMOVE_END,
      REMOVE_START,
    ]);
  });

  it('keeps a declared StartTime, whatever the live model holds', () => {
    const desired = { ...SA_TEMPLATE, StartTime: '2027-01-01T00:00:00Z' };
    const live = { ...SA_LIVE, StartTime: '2027-01-01T00:00:00Z' };
    expect(withCcReadBackDefaultRemovals(SA, RECURRENCE, desired, live)).toEqual([
      ...RECURRENCE,
      REMOVE_END,
    ]);
  });

  it('keeps a real EndTime (only the measured "null" is removed)', () => {
    const live = { ...SA_LIVE, EndTime: '2027-01-01T00:00:00Z' };
    const desired = { ...SA_TEMPLATE, EndTime: '2027-01-01T00:00:00Z' };
    expect(withCcReadBackDefaultRemovals(SA, RECURRENCE, desired, live)).toEqual([
      ...RECURRENCE,
      REMOVE_START,
    ]);
  });

  it('removes EndTime "null" when the desired bag is the read-back snapshot (drift --revert)', () => {
    // The revert's desired bag lacks the stripped StartTime echo, and its patch
    // already removes the live one: that op is left as written.
    const { StartTime: _s, ...snapshot } = { ...SA_LIVE, Recurrence: '0 21 * * *' };
    const patch: JsonPatchOp[] = [...RECURRENCE, REMOVE_START];
    expect(withCcReadBackDefaultRemovals(SA, patch, snapshot, SA_LIVE)).toEqual([
      ...patch,
      REMOVE_END,
    ]);
  });

  it('adds no remove for a path the live model lacks', () => {
    const { EndTime: _e, StartTime: _s, ...live } = SA_LIVE;
    expect(withCcReadBackDefaultRemovals(SA, RECURRENCE, SA_TEMPLATE, live)).toBe(RECURRENCE);
  });
});

const PLACEHOLDERS = {
  ContentSecurityPolicy: {},
  ContentTypeOptions: {},
  ReferrerPolicy: {},
  StrictTransportSecurity: {},
  XSSProtection: {},
};
const FRAME = { FrameOption: 'DENY', Override: true };
// The read model of a policy declaring only a frame option (measured, #7212).
function rhpLive(header: string): Record<string, unknown> {
  return {
    Id: 'p',
    ResponseHeadersPolicyConfig: {
      Name: 'n',
      Comment: 'c',
      SecurityHeadersConfig: { ...PLACEHOLDERS, FrameOptions: FRAME },
      CustomHeadersConfig: { Items: [{ Header: 'x-h', Value: header, Override: true }] },
    },
  };
}
function configOp(config: unknown): JsonPatchOp {
  return { op: 'replace', path: '/ResponseHeadersPolicyConfig', value: config };
}

describe('withCcReadBackDefaultRemovals: AWS::CloudFront::ResponseHeadersPolicy (go-to-k/cdkd#7212)', () => {
  it("prunes the read-back placeholders from drift --revert's whole-config replace", () => {
    const snapshot = rhpLive('v1');
    const live = rhpLive('oob');
    const patch = [configOp(snapshot['ResponseHeadersPolicyConfig'])];
    const out = withCcReadBackDefaultRemovals(RHP, patch, snapshot, live);
    expect(out).toEqual([
      configOp({
        Name: 'n',
        Comment: 'c',
        SecurityHeadersConfig: { FrameOptions: FRAME },
        CustomHeadersConfig: { Items: [{ Header: 'x-h', Value: 'v1', Override: true }] },
      }),
    ]);
    // Copy-on-write: neither the patch nor the snapshot is mutated.
    expect(patch[0]!.value).toBe(snapshot['ResponseHeadersPolicyConfig']);
    expect(
      (snapshot['ResponseHeadersPolicyConfig'] as Record<string, Record<string, unknown>>)[
        'SecurityHeadersConfig'
      ]
    ).toHaveProperty('XSSProtection');
  });

  it('prunes a placeholder the op carries even where the live header was enabled out of band', () => {
    const snapshot = rhpLive('v1');
    const live = rhpLive('v1');
    const liveConfig = live['ResponseHeadersPolicyConfig'] as Record<string, Record<string, unknown>>;
    liveConfig['SecurityHeadersConfig'] = {
      ...liveConfig['SecurityHeadersConfig'],
      XSSProtection: { Override: true, Protection: true, ModeBlock: true },
    };
    const out = withCcReadBackDefaultRemovals(
      RHP,
      [configOp(snapshot['ResponseHeadersPolicyConfig'])],
      snapshot,
      live
    );
    expect(
      ((out[0]!.value as Record<string, unknown>)['SecurityHeadersConfig'] as Record<string, unknown>)
    ).toEqual({ FrameOptions: FRAME });
  });

  it("leaves a deploy's replace (the template's config, without placeholders) as written", () => {
    const template = {
      Name: 'n',
      Comment: 'c',
      SecurityHeadersConfig: { FrameOptions: FRAME },
      CustomHeadersConfig: { Items: [{ Header: 'x-h', Value: 'v2', Override: true }] },
    };
    const patch = [configOp(template)];
    expect(
      withCcReadBackDefaultRemovals(RHP, patch, { ResponseHeadersPolicyConfig: template }, rhpLive('v1'))
    ).toBe(patch);
  });

  it('keeps a configured header the op carries (not the empty placeholder)', () => {
    const hsts = { AccessControlMaxAgeSec: 600, Override: true };
    const config = {
      Name: 'n',
      SecurityHeadersConfig: { FrameOptions: FRAME, StrictTransportSecurity: hsts },
    };
    const out = withCcReadBackDefaultRemovals(RHP, [configOp(config)], {}, rhpLive('v1'));
    expect(
      ((out[0]!.value as Record<string, unknown>)['SecurityHeadersConfig'] as Record<string, unknown>)[
        'StrictTransportSecurity'
      ]
    ).toEqual(hsts);
  });

  it('removes a live placeholder by path when no op touches the config', () => {
    const patch: JsonPatchOp[] = [{ op: 'replace', path: '/Other', value: 1 }];
    const out = withCcReadBackDefaultRemovals(RHP, patch, {}, rhpLive('v1'));
    expect(out).toContainEqual({
      op: 'remove',
      path: '/ResponseHeadersPolicyConfig/SecurityHeadersConfig/XSSProtection',
    });
    expect(out).toHaveLength(1 + Object.keys(PLACEHOLDERS).length);
  });
});

describe('withCcReadBackDefaultRemovals: an ancestor op on a real setting (go-to-k/cdkd#7212 review)', () => {
  it('keeps an OpenSearch AdvancedOptions change TO the measured value while live holds another', () => {
    const live = {
      DomainName: 'd',
      AdvancedOptions: { override_main_response_version: 'true' },
    };
    const patch: JsonPatchOp[] = [
      { op: 'replace', path: '/AdvancedOptions', value: { override_main_response_version: 'false' } },
    ];
    expect(
      withCcReadBackDefaultRemovals('AWS::OpenSearchService::Domain', patch, {}, live)
    ).toBe(patch);
  });
});

describe('CloudControlProvider.update wiring: AWS::AutoScaling::ScheduledAction (go-to-k/cdkd#7212)', () => {
  let sentPatch: JsonPatchOp[] | undefined;

  beforeEach(() => {
    mockCcSend.mockReset();
    sentPatch = undefined;
    mockCcSend.mockImplementation((command: unknown) => {
      if (command instanceof GetResourceCommand) {
        return Promise.resolve({ ResourceDescription: { Properties: JSON.stringify(SA_LIVE) } });
      }
      if (command instanceof UpdateResourceCommand) {
        sentPatch = JSON.parse(command.input.PatchDocument as string) as JsonPatchOp[];
        return Promise.reject(new Error('stop after UpdateResource'));
      }
      return Promise.reject(new Error(`unexpected command ${String(command)}`));
    });
  });

  it('sends a recurrence change without the read-back EndTime and StartTime', async () => {
    await new CloudControlProvider()
      .update('Sa', 'n|g', SA, SA_TEMPLATE, { ...SA_TEMPLATE, Recurrence: '0 20 * * *' })
      .catch(() => undefined);

    expect(mockCcSend.mock.calls.filter(([c]) => c instanceof GetResourceCommand)).toHaveLength(1);
    expect(sentPatch).toEqual([...RECURRENCE, REMOVE_END, REMOVE_START]);
  });
});
