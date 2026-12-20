import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  clearResolvedResourceTimeouts,
  setResolvedResourceTimeouts,
} from '../../../src/provisioning/resource-timeout-registry.js';

// Mock AWS clients before importing the provider
const mockSend = vi.fn();

vi.mock('@aws-sdk/client-route-53', async () => {
  const actual = await vi.importActual('@aws-sdk/client-route-53');
  return {
    ...actual,
    Route53Client: vi.fn(() => ({ send: mockSend, config: { region: () => Promise.resolve('us-east-1') } })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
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

import {
  Route53Provider,
  isZoneDisabledForMutationError,
} from '../../../src/provisioning/providers/route53-provider.js';
import {
  FORGED_CTRL,
  FORGED_QUOTE,
  expectWithheld,
} from './pasteable-aws-command-assert.js';
import {
  PASTE_PAYLOADS,
  expectNoCommandBesideDisplay,
  spansThatRun,
  withPasteDir,
} from '../utils/paste-harness.js';

describe('Route53Provider', () => {
  let provider: Route53Provider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new Route53Provider();
  });

  // ─── AWS::Route53::HostedZone ──────────────────────────────────────

  describe('HostedZone', () => {
    describe('create', () => {
      it('should create hosted zone and return zone ID without /hostedzone/ prefix', async () => {
        mockSend.mockResolvedValueOnce({
          HostedZone: { Id: '/hostedzone/Z1234567890' },
          DelegationSet: {
            NameServers: ['ns-1.example.com', 'ns-2.example.com'],
          },
        });

        const result = await provider.create(
          'MyZone',
          'AWS::Route53::HostedZone',
          { Name: 'example.com' }
        );

        expect(result.physicalId).toBe('Z1234567890');
        expect(result.attributes).toEqual({
          Id: 'Z1234567890',
          NameServers: ['ns-1.example.com', 'ns-2.example.com'],
        });
        expect(mockSend).toHaveBeenCalledTimes(1);

        const createCall = mockSend.mock.calls[0][0];
        expect(createCall.constructor.name).toBe('CreateHostedZoneCommand');
        expect(createCall.input.Name).toBe('example.com');
      });
    });

    describe('getAttribute', () => {
      it('returns NameServers using the CloudFormation list shape', async () => {
        mockSend.mockResolvedValueOnce({
          DelegationSet: {
            NameServers: ['ns-1.example.com', 'ns-2.example.com'],
          },
        });

        const result = await provider.getAttribute(
          'Z1234567890',
          'AWS::Route53::HostedZone',
          'NameServers'
        );

        expect(result).toEqual(['ns-1.example.com', 'ns-2.example.com']);
      });

      it('returns an empty LIST when the zone has no delegation set (issue #1873)', async () => {
        // The `?? []` fallback: GetHostedZone answers without a DelegationSet.
        mockSend.mockResolvedValueOnce({});

        const result = await provider.getAttribute(
          'Z1234567890',
          'AWS::Route53::HostedZone',
          'NameServers'
        );

        expect(result).toEqual([]);
        expect(Array.isArray(result)).toBe(true);
      });

      it('returns HostedZoneFeatures.ChangeHistory from HostedZone.Features (issue #7822)', async () => {
        mockSend.mockResolvedValueOnce({
          HostedZone: {
            Features: {
              ChangeHistory: {
                Status: 'ENABLED',
                // The millisecond text CloudFormation served for an ADVANCED zone (measured).
                RetentionStartsAt: new Date('2026-12-07T08:44:27.718Z'),
              },
            },
          },
        });

        const result = await provider.getAttribute(
          'Z1234567890',
          'AWS::Route53::HostedZone',
          'HostedZoneFeatures.ChangeHistory'
        );

        expect(result).toStrictEqual({
          Status: 'ENABLED',
          RetentionStartsAt: '2026-12-07T08:44:27.718Z',
        });
      });

      it('returns {Status: DISABLED} with no RetentionStartsAt key when change history is off (issue #7822)', async () => {
        mockSend.mockResolvedValueOnce({
          HostedZone: { Features: { ChangeHistory: { Status: 'DISABLED' } } },
        });

        const result = await provider.getAttribute(
          'Z1234567890',
          'AWS::Route53::HostedZone',
          'HostedZoneFeatures.ChangeHistory'
        );

        expect(result).toStrictEqual({ Status: 'DISABLED' });
        expect(Object.hasOwn(result as object, 'RetentionStartsAt')).toBe(false);
      });

      it('returns undefined for HostedZoneFeatures.ChangeHistory when AWS reports none (issue #7822)', async () => {
        mockSend.mockResolvedValueOnce({ HostedZone: { Features: {} } });

        const result = await provider.getAttribute(
          'Z1234567890',
          'AWS::Route53::HostedZone',
          'HostedZoneFeatures.ChangeHistory'
        );

        expect(result).toBeUndefined();
      });
    });

    describe('update', () => {
      it('returns NameServers using the CloudFormation list shape', async () => {
        mockSend.mockResolvedValueOnce({}); // UpdateHostedZoneComment
        mockSend.mockResolvedValueOnce({
          DelegationSet: {
            NameServers: ['ns-1.example.com', 'ns-2.example.com'],
          },
        });

        const result = await provider.update(
          'MyZone',
          'Z1234567890',
          'AWS::Route53::HostedZone',
          { Name: 'example.com' },
          { Name: 'example.com' }
        );

        expect(result.attributes).toEqual({
          Id: 'Z1234567890',
          NameServers: ['ns-1.example.com', 'ns-2.example.com'],
        });
      });

      it('returns an empty LIST when the post-update read has no delegation set (issue #1873)', async () => {
        mockSend.mockResolvedValueOnce({}); // UpdateHostedZoneComment
        mockSend.mockResolvedValueOnce({}); // GetHostedZone, no DelegationSet

        const result = await provider.update(
          'MyZone',
          'Z1234567890',
          'AWS::Route53::HostedZone',
          { Name: 'example.com' },
          { Name: 'example.com' }
        );

        expect(result.attributes).toEqual({ Id: 'Z1234567890', NameServers: [] });
        expect(Array.isArray(result.attributes?.['NameServers'])).toBe(true);
      });
    });

    describe('HostedZoneFeatures', () => {
      it('create: enables AcceleratedRecovery via post-create UpdateHostedZoneFeatures', async () => {
        // Create returns zone
        mockSend.mockResolvedValueOnce({
          HostedZone: { Id: '/hostedzone/Z1234567890' },
          DelegationSet: { NameServers: ['ns-1.example.com'] },
        });
        // UpdateHostedZoneFeatures resolves
        mockSend.mockResolvedValueOnce({});
        // The settle wait's GetHostedZone (#5465)
        mockSend.mockResolvedValueOnce({
          HostedZone: { Features: { AcceleratedRecoveryStatus: 'ENABLED' } },
        });

        await provider.create('MyZone', 'AWS::Route53::HostedZone', {
          Name: 'example.com',
          HostedZoneFeatures: { EnableAcceleratedRecovery: true },
        });

        expect(mockSend).toHaveBeenCalledTimes(3);
        const createCall = mockSend.mock.calls[0][0];
        const uhfCall = mockSend.mock.calls[1][0];
        expect(createCall.constructor.name).toBe('CreateHostedZoneCommand');
        expect(uhfCall.constructor.name).toBe('UpdateHostedZoneFeaturesCommand');
        expect(uhfCall.input).toEqual({
          HostedZoneId: 'Z1234567890',
          EnableAcceleratedRecovery: true,
        });
      });

      it('create: omits UpdateHostedZoneFeatures when HostedZoneFeatures is absent', async () => {
        mockSend.mockResolvedValueOnce({
          HostedZone: { Id: '/hostedzone/Z1234567890' },
          DelegationSet: { NameServers: [] },
        });

        const result = await provider.create('MyZone', 'AWS::Route53::HostedZone', {
          Name: 'example.com',
        });

        // An EMPTY delegation set stays an empty LIST (issue #1873). Pre-#1868
        // the provider flattened NameServers to a comma-joined string, so this
        // case produced `''`; a downstream Fn::Join / Fn::Select over the
        // attribute needs the list shape even when there is nothing in it.
        expect(result.attributes).toEqual({ Id: 'Z1234567890', NameServers: [] });

        expect(mockSend).toHaveBeenCalledTimes(1);
        expect(mockSend.mock.calls[0][0].constructor.name).toBe('CreateHostedZoneCommand');
      });

      it('create: an ABSENT DelegationSet still yields an empty NameServers LIST', async () => {
        // Pins the `?? []` default itself: the response carries no
        // DelegationSet at all, so the fallback — not the AWS payload — is
        // what decides the attribute shape.
        mockSend.mockResolvedValueOnce({
          HostedZone: { Id: '/hostedzone/Z1234567890' },
        });

        const result = await provider.create('MyZone', 'AWS::Route53::HostedZone', {
          Name: 'example.com',
        });

        expect(result.attributes).toEqual({ Id: 'Z1234567890', NameServers: [] });
        expect(Array.isArray(result.attributes?.['NameServers'])).toBe(true);
      });

      it('create: omits UpdateHostedZoneFeatures when EnableAcceleratedRecovery=false (matches AWS default)', async () => {
        mockSend.mockResolvedValueOnce({
          HostedZone: { Id: '/hostedzone/Z1234567890' },
          DelegationSet: { NameServers: [] },
        });

        const result = await provider.create('MyZone', 'AWS::Route53::HostedZone', {
          Name: 'example.com',
          HostedZoneFeatures: { EnableAcceleratedRecovery: false },
        });

        expect(result.attributes).toEqual({ Id: 'Z1234567890', NameServers: [] });

        // Only CreateHostedZone fires — disabled is the AWS default so we skip
        // the explicit toggle call.
        expect(mockSend).toHaveBeenCalledTimes(1);
        expect(mockSend.mock.calls[0][0].constructor.name).toBe('CreateHostedZoneCommand');
      });

      it('create: rolls back via DeleteHostedZone when UpdateHostedZoneFeatures fails (atomicity)', async () => {
        mockSend.mockResolvedValueOnce({
          HostedZone: { Id: '/hostedzone/Z1234567890' },
          DelegationSet: { NameServers: [] },
        });
        // UpdateHostedZoneFeatures fails
        mockSend.mockRejectedValueOnce(new Error('AccessDenied on UpdateHostedZoneFeatures'));
        // Rollback path also detaches any query logging config first
        // (HostedZoneNotEmpty would otherwise block DeleteHostedZone when
        // create() configured QueryLoggingConfig). ListQueryLoggingConfigs
        // returns empty → no DeleteQueryLoggingConfig fires.
        mockSend.mockResolvedValueOnce({ QueryLoggingConfigs: [] });
        // DeleteHostedZone (rollback) resolves
        mockSend.mockResolvedValueOnce({});

        await expect(
          provider.create('MyZone', 'AWS::Route53::HostedZone', {
            Name: 'example.com',
            HostedZoneFeatures: { EnableAcceleratedRecovery: true },
          })
        ).rejects.toThrow(/Failed to enable Accelerated Recovery/);

        // Sequence: CreateHostedZone → UpdateHostedZoneFeatures (fails) →
        // ListQueryLoggingConfigs (rollback QLC pre-cleanup) → DeleteHostedZone (rollback)
        expect(mockSend).toHaveBeenCalledTimes(4);
        expect(mockSend.mock.calls[0][0].constructor.name).toBe('CreateHostedZoneCommand');
        expect(mockSend.mock.calls[1][0].constructor.name).toBe('UpdateHostedZoneFeaturesCommand');
        expect(mockSend.mock.calls[2][0].constructor.name).toBe('ListQueryLoggingConfigsCommand');
        expect(mockSend.mock.calls[3][0].constructor.name).toBe('DeleteHostedZoneCommand');
      });

      it('update: prev=false → next=true fires UpdateHostedZoneFeatures', async () => {
        // updateHostedZone fires UpdateHostedZoneComment + (when diffed)
        // UpdateHostedZoneFeatures + final GetHostedZone for NS read.
        // applyHostedZoneTags / applyQueryLoggingConfig / syncVPCAssociations
        // no-op without their property set in `properties`.
        mockSend.mockResolvedValueOnce({}); // UpdateHostedZoneComment
        mockSend.mockResolvedValueOnce({}); // UpdateHostedZoneFeatures
        mockSend.mockResolvedValueOnce({
          HostedZone: { Features: { AcceleratedRecoveryStatus: 'ENABLED' } },
        }); // GetHostedZone (settle wait, #5465)
        mockSend.mockResolvedValueOnce({ DelegationSet: { NameServers: [] } }); // GetHostedZone (final, for NS)

        await provider.update(
          'MyZone',
          'Z1234567890',
          'AWS::Route53::HostedZone',
          { Name: 'example.com', HostedZoneFeatures: { EnableAcceleratedRecovery: true } },
          { Name: 'example.com', HostedZoneFeatures: { EnableAcceleratedRecovery: false } }
        );

        const uhfCalls = mockSend.mock.calls.filter(
          (c) => c[0].constructor.name === 'UpdateHostedZoneFeaturesCommand'
        );
        expect(uhfCalls).toHaveLength(1);
        expect(uhfCalls[0][0].input).toEqual({
          HostedZoneId: 'Z1234567890',
          EnableAcceleratedRecovery: true,
        });
      });

      it('update: prev=true → next=undefined fires UpdateHostedZoneFeatures(false) (treat absent as disabled)', async () => {
        mockSend.mockResolvedValueOnce({}); // UpdateHostedZoneComment
        mockSend.mockResolvedValueOnce({}); // UpdateHostedZoneFeatures
        mockSend.mockResolvedValueOnce({
          HostedZone: { Features: { AcceleratedRecoveryStatus: 'DISABLED' } },
        }); // GetHostedZone (settle wait, #5465)
        mockSend.mockResolvedValueOnce({ DelegationSet: { NameServers: [] } });

        await provider.update(
          'MyZone',
          'Z1234567890',
          'AWS::Route53::HostedZone',
          { Name: 'example.com' },
          { Name: 'example.com', HostedZoneFeatures: { EnableAcceleratedRecovery: true } }
        );

        const uhfCalls = mockSend.mock.calls.filter(
          (c) => c[0].constructor.name === 'UpdateHostedZoneFeaturesCommand'
        );
        expect(uhfCalls).toHaveLength(1);
        expect(uhfCalls[0][0].input).toEqual({
          HostedZoneId: 'Z1234567890',
          EnableAcceleratedRecovery: false,
        });
      });

      it('update: unchanged EnableAcceleratedRecovery does NOT fire UpdateHostedZoneFeatures', async () => {
        mockSend.mockResolvedValueOnce({}); // UpdateHostedZoneComment
        mockSend.mockResolvedValueOnce({ DelegationSet: { NameServers: [] } }); // GetHostedZone (final)

        await provider.update(
          'MyZone',
          'Z1234567890',
          'AWS::Route53::HostedZone',
          { Name: 'example.com', HostedZoneFeatures: { EnableAcceleratedRecovery: true } },
          { Name: 'example.com', HostedZoneFeatures: { EnableAcceleratedRecovery: true } }
        );

        const uhfCalls = mockSend.mock.calls.filter(
          (c) => c[0].constructor.name === 'UpdateHostedZoneFeaturesCommand'
        );
        expect(uhfCalls).toHaveLength(0);
      });
    });

    // Nested-container guard for the `??` defaulting class (issue #1493).
    // `HostedZoneConfig` is INDEXED on both paths, so a string / array /
    // unresolved intrinsic yielded `undefined` and the comment silently
    // vanished on create — and on update it WIPED a live comment, because
    // UpdateHostedZoneComment is a whole-value write.
    describe('malformed HostedZoneConfig (issue #1493)', () => {
      it('refuses a string container on create instead of dropping the comment', async () => {
        await expect(
          provider.create('MyZone', 'AWS::Route53::HostedZone', {
            Name: 'example.com',
            HostedZoneConfig: 'my comment',
          })
        ).rejects.toThrow(
          /AWS::Route53::HostedZone HostedZoneConfig must be an object \(got a string\)/
        );
        expect(mockSend).not.toHaveBeenCalled();
      });

      it('refuses an UNRESOLVED INTRINSIC container on update for the same reason', async () => {
        // Issue #3032. A string fails the SHAPE test; an intrinsic PASSES it,
        // so the row below cannot reach this arm. The refusal is the same
        // deliberate decision (#1493) -- the fallback is `''`, which wipes the
        // live comment -- and a review round proposed downgrading it to a
        // warning. This case is what reds if anyone does.
        await expect(
          provider.update(
            'MyZone',
            'Z1234567890',
            'AWS::Route53::HostedZone',
            { Name: 'example.com', HostedZoneConfig: { Ref: 'CommentParam' } },
            { Name: 'example.com' }
          )
        ).rejects.toThrow(
          /AWS::Route53::HostedZone HostedZoneConfig must be an object \(got an unresolved Ref intrinsic/
        );
        expect(mockSend).not.toHaveBeenCalled();
      });

      it('refuses a string container on update instead of wiping the live comment', async () => {
        await expect(
          provider.update(
            'MyZone',
            'Z1234567890',
            'AWS::Route53::HostedZone',
            { Name: 'example.com', HostedZoneConfig: 'my comment' },
            { Name: 'example.com' }
          )
        ).rejects.toThrow(/AWS::Route53::HostedZone HostedZoneConfig must be an object/);
        expect(mockSend).not.toHaveBeenCalled();
      });

      it('still sends the comment for a well-formed container', async () => {
        mockSend.mockResolvedValueOnce({
          HostedZone: { Id: '/hostedzone/Z1234567890', Name: 'example.com.' },
          DelegationSet: { NameServers: ['ns-1.example.com'] },
        });

        await provider.create('MyZone', 'AWS::Route53::HostedZone', {
          Name: 'example.com',
          HostedZoneConfig: { Comment: 'my comment' },
        });

        expect(mockSend.mock.calls[0][0].input.HostedZoneConfig).toMatchObject({
          Comment: 'my comment',
        });
      });

      // The rewrite swapped a truthiness gate (`cfg && cfg['Comment']`) for
      // `createComment !== ''`. These are the two inputs where the two forms
      // must agree, and neither was covered.
      it('still omits HostedZoneConfig for an EMPTY container object', async () => {
        mockSend.mockResolvedValueOnce({
          HostedZone: { Id: '/hostedzone/Z1234567890', Name: 'example.com.' },
          DelegationSet: { NameServers: ['ns-1.example.com'] },
        });

        await provider.create('MyZone', 'AWS::Route53::HostedZone', {
          Name: 'example.com',
          HostedZoneConfig: {},
        });

        expect(mockSend.mock.calls[0][0].input.HostedZoneConfig).toBeUndefined();
      });

      it('still omits HostedZoneConfig for a BLANK Comment', async () => {
        mockSend.mockResolvedValueOnce({
          HostedZone: { Id: '/hostedzone/Z1234567890', Name: 'example.com.' },
          DelegationSet: { NameServers: ['ns-1.example.com'] },
        });

        await provider.create('MyZone', 'AWS::Route53::HostedZone', {
          Name: 'example.com',
          HostedZoneConfig: { Comment: '' },
        });

        expect(mockSend.mock.calls[0][0].input.HostedZoneConfig).toBeUndefined();
      });

      it('still omits HostedZoneConfig entirely when the container is absent', async () => {
        mockSend.mockResolvedValueOnce({
          HostedZone: { Id: '/hostedzone/Z1234567890', Name: 'example.com.' },
          DelegationSet: { NameServers: ['ns-1.example.com'] },
        });

        await provider.create('MyZone', 'AWS::Route53::HostedZone', { Name: 'example.com' });

        expect(mockSend.mock.calls[0][0].input.HostedZoneConfig).toBeUndefined();
      });
    });

    describe('delete', () => {
      it('should delete hosted zone', async () => {
        // 1. ListQueryLoggingConfigs (cleanup before delete)
        mockSend.mockResolvedValueOnce({ QueryLoggingConfigs: [] });
        // 2. GetHostedZone (pre-delete AcceleratedRecovery probe; no
        //    Features block → short-circuits, no disable needed)
        mockSend.mockResolvedValueOnce({ HostedZone: { Id: '/hostedzone/Z1234567890' } });
        // 3. DeleteHostedZone
        mockSend.mockResolvedValueOnce({});

        await provider.delete(
          'MyZone',
          'Z1234567890',
          'AWS::Route53::HostedZone'
        );

        expect(mockSend).toHaveBeenCalledTimes(3);

        const listCall = mockSend.mock.calls[0][0];
        expect(listCall.constructor.name).toBe('ListQueryLoggingConfigsCommand');

        const probeCall = mockSend.mock.calls[1][0];
        expect(probeCall.constructor.name).toBe('GetHostedZoneCommand');

        const deleteCall = mockSend.mock.calls[2][0];
        expect(deleteCall.constructor.name).toBe('DeleteHostedZoneCommand');
        expect(deleteCall.input.Id).toBe('Z1234567890');
      });

      it('should handle NoSuchHostedZone', async () => {
        // ListQueryLoggingConfigs succeeds (or fails gracefully)
        mockSend.mockResolvedValueOnce({ QueryLoggingConfigs: [] });
        // GetHostedZone (AcceleratedRecovery probe) throws NoSuchHostedZone
        // → probe returns undefined and short-circuits; DeleteHostedZone
        // still fires and re-encounters NoSuchHostedZone, which the
        // existing idempotent-delete catch handles.
        const probeError = new Error('No such hosted zone');
        probeError.name = 'NoSuchHostedZone';
        mockSend.mockRejectedValueOnce(probeError);
        // DeleteHostedZone throws NoSuchHostedZone
        const error = new Error('No such hosted zone');
        error.name = 'NoSuchHostedZone';
        mockSend.mockRejectedValueOnce(error);

        await provider.delete(
          'MyZone',
          'Z1234567890',
          'AWS::Route53::HostedZone'
        );

        expect(mockSend).toHaveBeenCalledTimes(3);
      });

      it('disables AcceleratedRecovery and waits for DISABLED before DeleteHostedZone', async () => {
        // Speed up the test by overriding the poll interval to near-zero.
        process.env['CDKD_R53_ACCEL_RECOVERY_POLL_INTERVAL_MS'] = '1';
        process.env['CDKD_R53_ACCEL_RECOVERY_POLL_TIMEOUT_MS'] = '5000';
        try {
          // 1. ListQueryLoggingConfigs
          mockSend.mockResolvedValueOnce({ QueryLoggingConfigs: [] });
          // 2. GetHostedZone (probe) → ENABLED
          mockSend.mockResolvedValueOnce({
            HostedZone: {
              Id: '/hostedzone/Z1234567890',
              Features: { AcceleratedRecoveryStatus: 'ENABLED' },
            },
          });
          // 3. UpdateHostedZoneFeatures(false)
          mockSend.mockResolvedValueOnce({});
          // 4. Poll GetHostedZone → DISABLING
          mockSend.mockResolvedValueOnce({
            HostedZone: {
              Id: '/hostedzone/Z1234567890',
              Features: { AcceleratedRecoveryStatus: 'DISABLING' },
            },
          });
          // 5. Poll GetHostedZone → DISABLED (settle)
          mockSend.mockResolvedValueOnce({
            HostedZone: {
              Id: '/hostedzone/Z1234567890',
              Features: { AcceleratedRecoveryStatus: 'DISABLED' },
            },
          });
          // 6. DeleteHostedZone
          mockSend.mockResolvedValueOnce({});

          await provider.delete('MyZone', 'Z1234567890', 'AWS::Route53::HostedZone');

          expect(mockSend).toHaveBeenCalledTimes(6);
          const uhfCall = mockSend.mock.calls[2][0];
          expect(uhfCall.constructor.name).toBe('UpdateHostedZoneFeaturesCommand');
          expect(uhfCall.input).toEqual({
            HostedZoneId: 'Z1234567890',
            EnableAcceleratedRecovery: false,
          });
          expect(mockSend.mock.calls[5][0].constructor.name).toBe('DeleteHostedZoneCommand');
        } finally {
          delete process.env['CDKD_R53_ACCEL_RECOVERY_POLL_INTERVAL_MS'];
          delete process.env['CDKD_R53_ACCEL_RECOVERY_POLL_TIMEOUT_MS'];
        }
      });

      it('names no payload logical id or zone id beside the accelerated-recovery timeout commands (go-to-k/cdkd#4226)', async () => {
        // The refusal names `cdkd state destroy` and the manual `aws` command.
        // Pre-fix it printed the logical id and the state-borne zone id raw.
        process.env['CDKD_R53_ACCEL_RECOVERY_POLL_INTERVAL_MS'] = '1';
        process.env['CDKD_R53_ACCEL_RECOVERY_POLL_TIMEOUT_MS'] = '30';
        try {
          for (const { value } of PASTE_PAYLOADS) {
            for (const [logicalId, zoneId] of [
              [value, 'Z1CLEAN'],
              ['MyZone', value],
            ] as const) {
              let probes = 0;
              mockSend.mockImplementation((command: { constructor: { name: string } }) => {
                const name = command.constructor.name;
                if (name === 'ListQueryLoggingConfigsCommand') {
                  return Promise.resolve({ QueryLoggingConfigs: [] });
                }
                if (name === 'GetHostedZoneCommand') {
                  probes += 1;
                  return Promise.resolve({
                    HostedZone: {
                      Id: zoneId,
                      Features: {
                        AcceleratedRecoveryStatus: probes === 1 ? 'ENABLED' : 'DISABLING',
                      },
                    },
                  });
                }
                return Promise.resolve({});
              });
              const message = await provider
                .delete(logicalId, zoneId, 'AWS::Route53::HostedZone')
                .then(
                  () => '',
                  (e: unknown) => String((e as Error).message)
                );
              expect(message, value).toContain(
                logicalId === value
                  ? 'on hosted zone a logical id that is not a plain identifier (Z1CLEAN);'
                  : 'on hosted zone MyZone (not shown: it is not a plain identifier)'
              );
              withPasteDir((dir) => {
                expectNoCommandBesideDisplay(message, value);
                expect(spansThatRun(message, dir), `${value}: ${message}`).toEqual([]);
              });
            }
          }
        } finally {
          mockSend.mockReset();
          delete process.env['CDKD_R53_ACCEL_RECOVERY_POLL_INTERVAL_MS'];
          delete process.env['CDKD_R53_ACCEL_RECOVERY_POLL_TIMEOUT_MS'];
        }
      }, 120_000);

      // Issue #3136: the hosted zone id is the `state.json`-borne physical id,
      // so the manual-disable command in the timeout refusal (a THROWN
      // message, persisted to the events store) routes through
      // `pasteableAwsCommand` — bare, or withheld (a shell-active character
      // withholds it, go-to-k/cdkd#3950).
      it.each([
        ['bare', 'a clean', 'Z1CLEAN'],
        ['withheld', 'a shell-active', `Z1${FORGED_QUOTE}`],
        ['withheld', 'a control-byte', `Z1${FORGED_CTRL}`],
      ])('the accelerated-recovery timeout command is %s for %s zone id', async (outcome, _label, zoneId) => {
        process.env['CDKD_R53_ACCEL_RECOVERY_POLL_INTERVAL_MS'] = '1';
        process.env['CDKD_R53_ACCEL_RECOVERY_POLL_TIMEOUT_MS'] = '30';
        let probes = 0;
        mockSend.mockImplementation((command: { constructor: { name: string } }) => {
          const name = command.constructor.name;
          if (name === 'ListQueryLoggingConfigsCommand') {
            return Promise.resolve({ QueryLoggingConfigs: [] });
          }
          if (name === 'GetHostedZoneCommand') {
            probes += 1;
            return Promise.resolve({
              HostedZone: {
                Id: zoneId,
                Features: { AcceleratedRecoveryStatus: probes === 1 ? 'ENABLED' : 'DISABLING' },
              },
            });
          }
          return Promise.resolve({});
        });
        try {
          const message = await provider
            .delete('MyZone', zoneId, 'AWS::Route53::HostedZone')
            .then(
              () => '',
              (e: unknown) => String((e as Error).message)
            );
          expect(message).toContain('Timed out after 30ms');
          expect(message).not.toContain('`aws route53');
          if (outcome === 'bare') {
            expect(message).toContain(`aws route53 update-hosted-zone-features --hosted-zone-id ${zoneId}`);
          } else {
            expectWithheld(message, 'aws route53 update-hosted-zone-features');
          }
        } finally {
          mockSend.mockReset();
          delete process.env['CDKD_R53_ACCEL_RECOVERY_POLL_INTERVAL_MS'];
          delete process.env['CDKD_R53_ACCEL_RECOVERY_POLL_TIMEOUT_MS'];
        }
      });

      it('waits through DISABLING_HOSTED_ZONE_LOCKED (transient) to DISABLED before DeleteHostedZone', async () => {
        // Regression: AWS briefly locks the zone mid-disable, surfacing
        // DISABLING_HOSTED_ZONE_LOCKED. cdkd previously treated this as a
        // terminal "operator must resolve" failure; it is actually a
        // transient sub-state that settles to DISABLED on its own.
        process.env['CDKD_R53_ACCEL_RECOVERY_POLL_INTERVAL_MS'] = '1';
        process.env['CDKD_R53_ACCEL_RECOVERY_POLL_TIMEOUT_MS'] = '5000';
        try {
          // 1. ListQueryLoggingConfigs
          mockSend.mockResolvedValueOnce({ QueryLoggingConfigs: [] });
          // 2. GetHostedZone (probe) → ENABLED
          mockSend.mockResolvedValueOnce({
            HostedZone: {
              Id: '/hostedzone/Z1234567890',
              Features: { AcceleratedRecoveryStatus: 'ENABLED' },
            },
          });
          // 3. UpdateHostedZoneFeatures(false)
          mockSend.mockResolvedValueOnce({});
          // 4. Poll GetHostedZone → DISABLING
          mockSend.mockResolvedValueOnce({
            HostedZone: {
              Id: '/hostedzone/Z1234567890',
              Features: { AcceleratedRecoveryStatus: 'DISABLING' },
            },
          });
          // 5. Poll GetHostedZone → DISABLING_HOSTED_ZONE_LOCKED (transient)
          mockSend.mockResolvedValueOnce({
            HostedZone: {
              Id: '/hostedzone/Z1234567890',
              Features: { AcceleratedRecoveryStatus: 'DISABLING_HOSTED_ZONE_LOCKED' },
            },
          });
          // 6. Poll GetHostedZone → DISABLED (settle)
          mockSend.mockResolvedValueOnce({
            HostedZone: {
              Id: '/hostedzone/Z1234567890',
              Features: { AcceleratedRecoveryStatus: 'DISABLED' },
            },
          });
          // 7. DeleteHostedZone
          mockSend.mockResolvedValueOnce({});

          await provider.delete('MyZone', 'Z1234567890', 'AWS::Route53::HostedZone');

          expect(mockSend).toHaveBeenCalledTimes(7);
          expect(mockSend.mock.calls[2][0].constructor.name).toBe('UpdateHostedZoneFeaturesCommand');
          expect(mockSend.mock.calls[6][0].constructor.name).toBe('DeleteHostedZoneCommand');
        } finally {
          delete process.env['CDKD_R53_ACCEL_RECOVERY_POLL_INTERVAL_MS'];
          delete process.env['CDKD_R53_ACCEL_RECOVERY_POLL_TIMEOUT_MS'];
        }
      });

      it('initial probe already DISABLING_HOSTED_ZONE_LOCKED: waits to DISABLED without re-issuing disable', async () => {
        // The pre-delete probe can catch the zone already mid-disable AND
        // briefly locked. cdkd must NOT re-issue UpdateHostedZoneFeatures (a
        // disable is already in flight) — just wait through the lock transient
        // to DISABLED, then delete. Exercises the Phase-2 'already disabling'
        // branch directly from the initial probe (the branch the bug report
        // says AWS surfaces transiently).
        process.env['CDKD_R53_ACCEL_RECOVERY_POLL_INTERVAL_MS'] = '1';
        process.env['CDKD_R53_ACCEL_RECOVERY_POLL_TIMEOUT_MS'] = '5000';
        try {
          // 1. ListQueryLoggingConfigs
          mockSend.mockResolvedValueOnce({ QueryLoggingConfigs: [] });
          // 2. GetHostedZone (probe) → DISABLING_HOSTED_ZONE_LOCKED (transient)
          mockSend.mockResolvedValueOnce({
            HostedZone: {
              Id: '/hostedzone/Z1234567890',
              Features: { AcceleratedRecoveryStatus: 'DISABLING_HOSTED_ZONE_LOCKED' },
            },
          });
          // 3. Poll GetHostedZone → DISABLED (settle)
          mockSend.mockResolvedValueOnce({
            HostedZone: {
              Id: '/hostedzone/Z1234567890',
              Features: { AcceleratedRecoveryStatus: 'DISABLED' },
            },
          });
          // 4. DeleteHostedZone
          mockSend.mockResolvedValueOnce({});

          await provider.delete('MyZone', 'Z1234567890', 'AWS::Route53::HostedZone');

          expect(mockSend).toHaveBeenCalledTimes(4);
          // No UpdateHostedZoneFeatures: a disable was already in flight, and a
          // LOCKED transient must NOT be treated as a terminal failure.
          const uhfCalls = mockSend.mock.calls.filter(
            (c) => c[0].constructor.name === 'UpdateHostedZoneFeaturesCommand'
          );
          expect(uhfCalls).toHaveLength(0);
          expect(mockSend.mock.calls[3][0].constructor.name).toBe('DeleteHostedZoneCommand');
        } finally {
          delete process.env['CDKD_R53_ACCEL_RECOVERY_POLL_INTERVAL_MS'];
          delete process.env['CDKD_R53_ACCEL_RECOVERY_POLL_TIMEOUT_MS'];
        }
      });

      // go-to-k/cdkd#8742: the delete-side wait takes an explicit larger
      // --resource-timeout. Each read costs 10 ms of a stubbed clock against a
      // 50 ms environment cap, so the cap, not the runner, decides.
      async function deleteDisablingFor(reads: number): Promise<unknown> {
        process.env['CDKD_R53_ACCEL_RECOVERY_POLL_INTERVAL_MS'] = '1';
        process.env['CDKD_R53_ACCEL_RECOVERY_POLL_TIMEOUT_MS'] = '50';
        let polls = 0;
        let now = Date.now();
        const spy = vi.spyOn(Date, 'now').mockImplementation(() => (now += 10));
        mockSend.mockImplementation((command: { constructor: { name: string } }) => {
          switch (command.constructor.name) {
            case 'ListQueryLoggingConfigsCommand':
              return Promise.resolve({ QueryLoggingConfigs: [] });
            case 'GetHostedZoneCommand':
              polls++;
              return Promise.resolve({
                HostedZone: {
                  Id: '/hostedzone/Z1234567890',
                  Features: {
                    AcceleratedRecoveryStatus:
                      polls > reads ? 'DISABLED' : 'DISABLING_HOSTED_ZONE_LOCKED',
                  },
                },
              });
            default:
              return Promise.resolve({});
          }
        });
        try {
          return await provider
            .delete('MyZone', 'Z1234567890', 'AWS::Route53::HostedZone')
            .then(() => 'deleted', (e: unknown) => e);
        } finally {
          spy.mockRestore();
          delete process.env['CDKD_R53_ACCEL_RECOVERY_POLL_INTERVAL_MS'];
          delete process.env['CDKD_R53_ACCEL_RECOVERY_POLL_TIMEOUT_MS'];
        }
      }

      it('the delete-side Accelerated Recovery wait stops at its own cap with no flag (#8742)', async () => {
        expect(await deleteDisablingFor(20)).not.toBe('deleted');
      });

      it('the delete-side Accelerated Recovery wait waits on under an explicit larger value (#8742)', async () => {
        setResolvedResourceTimeouts({ perTypeMs: { 'AWS::Route53::HostedZone': 60_000 } });
        try {
          expect(await deleteDisablingFor(20)).toBe('deleted');
        } finally {
          clearResolvedResourceTimeouts();
        }
      });

      it('waits through ENABLING_HOSTED_ZONE_LOCKED (transient) before issuing disable', async () => {
        // Probe finds the zone mid-enable and briefly locked. cdkd must wait
        // for the enable to settle (AWS rejects a disable while enabling is in
        // flight), then issue the disable and wait for DISABLED — NOT bail.
        process.env['CDKD_R53_ACCEL_RECOVERY_POLL_INTERVAL_MS'] = '1';
        process.env['CDKD_R53_ACCEL_RECOVERY_POLL_TIMEOUT_MS'] = '5000';
        try {
          // 1. ListQueryLoggingConfigs
          mockSend.mockResolvedValueOnce({ QueryLoggingConfigs: [] });
          // 2. GetHostedZone (probe) → ENABLING_HOSTED_ZONE_LOCKED (transient)
          mockSend.mockResolvedValueOnce({
            HostedZone: {
              Id: '/hostedzone/Z1234567890',
              Features: { AcceleratedRecoveryStatus: 'ENABLING_HOSTED_ZONE_LOCKED' },
            },
          });
          // 3. Phase-1 poll → ENABLED (enable settled)
          mockSend.mockResolvedValueOnce({
            HostedZone: {
              Id: '/hostedzone/Z1234567890',
              Features: { AcceleratedRecoveryStatus: 'ENABLED' },
            },
          });
          // 4. UpdateHostedZoneFeatures(false)
          mockSend.mockResolvedValueOnce({});
          // 5. Phase-2 poll → DISABLED (settle)
          mockSend.mockResolvedValueOnce({
            HostedZone: {
              Id: '/hostedzone/Z1234567890',
              Features: { AcceleratedRecoveryStatus: 'DISABLED' },
            },
          });
          // 6. DeleteHostedZone
          mockSend.mockResolvedValueOnce({});

          await provider.delete('MyZone', 'Z1234567890', 'AWS::Route53::HostedZone');

          expect(mockSend).toHaveBeenCalledTimes(6);
          expect(mockSend.mock.calls[3][0].constructor.name).toBe('UpdateHostedZoneFeaturesCommand');
          expect(mockSend.mock.calls[5][0].constructor.name).toBe('DeleteHostedZoneCommand');
        } finally {
          delete process.env['CDKD_R53_ACCEL_RECOVERY_POLL_INTERVAL_MS'];
          delete process.env['CDKD_R53_ACCEL_RECOVERY_POLL_TIMEOUT_MS'];
        }
      });

      it('skips UpdateHostedZoneFeatures when AcceleratedRecovery already DISABLED', async () => {
        mockSend.mockResolvedValueOnce({ QueryLoggingConfigs: [] });
        // GetHostedZone (probe) → DISABLED — no disable + poll needed
        mockSend.mockResolvedValueOnce({
          HostedZone: {
            Id: '/hostedzone/Z1234567890',
            Features: { AcceleratedRecoveryStatus: 'DISABLED' },
          },
        });
        mockSend.mockResolvedValueOnce({}); // DeleteHostedZone

        await provider.delete('MyZone', 'Z1234567890', 'AWS::Route53::HostedZone');

        expect(mockSend).toHaveBeenCalledTimes(3);
        const uhfCalls = mockSend.mock.calls.filter(
          (c) => c[0].constructor.name === 'UpdateHostedZoneFeaturesCommand'
        );
        expect(uhfCalls).toHaveLength(0);
      });

      it('refuses delete when AcceleratedRecovery is in a failed state', async () => {
        mockSend.mockResolvedValueOnce({ QueryLoggingConfigs: [] });
        // GetHostedZone (probe) → ENABLE_FAILED — operator must resolve
        mockSend.mockResolvedValueOnce({
          HostedZone: {
            Id: '/hostedzone/Z1234567890',
            Features: { AcceleratedRecoveryStatus: 'ENABLE_FAILED' },
          },
        });

        await expect(
          provider.delete('MyZone', 'Z1234567890', 'AWS::Route53::HostedZone')
        ).rejects.toThrow(/AcceleratedRecoveryStatus is 'ENABLE_FAILED'/);

        // No UpdateHostedZoneFeatures, no DeleteHostedZone should fire.
        expect(mockSend.mock.calls).toHaveLength(2);
      });
    });
  });

  // ─── AWS::Route53::RecordSet ───────────────────────────────────────

  describe('RecordSet', () => {
    describe('create', () => {
      it('should create record set with composite physicalId (zoneId|name|type)', async () => {
        mockSend.mockResolvedValueOnce({});

        const result = await provider.create(
          'MyRecord',
          'AWS::Route53::RecordSet',
          {
            HostedZoneId: 'Z1234567890',
            Name: 'www.example.com.',
            Type: 'A',
            TTL: '300',
            ResourceRecords: ['1.2.3.4'],
          }
        );

        expect(result.physicalId).toBe('Z1234567890|www.example.com.|A');
        expect(mockSend).toHaveBeenCalledTimes(1);

        const changeCall = mockSend.mock.calls[0][0];
        expect(changeCall.constructor.name).toBe(
          'ChangeResourceRecordSetsCommand'
        );
        expect(changeCall.input.ChangeBatch.Changes[0].Action).toBe('CREATE');
      });

      it('should convert ResourceRecords strings to {Value} format', async () => {
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyRecord', 'AWS::Route53::RecordSet', {
          HostedZoneId: 'Z1234567890',
          Name: 'www.example.com.',
          Type: 'A',
          TTL: '300',
          ResourceRecords: ['1.2.3.4', '5.6.7.8'],
        });

        const changeCall = mockSend.mock.calls[0][0];
        const recordSet =
          changeCall.input.ChangeBatch.Changes[0].ResourceRecordSet;
        expect(recordSet.ResourceRecords).toEqual([
          { Value: '1.2.3.4' },
          { Value: '5.6.7.8' },
        ]);
      });

      it('should handle AliasTarget', async () => {
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyAlias', 'AWS::Route53::RecordSet', {
          HostedZoneId: 'Z1234567890',
          Name: 'www.example.com.',
          Type: 'A',
          AliasTarget: {
            HostedZoneId: 'Z2FDTNDATAQYW2',
            DNSName: 'd123456.cloudfront.net.',
            EvaluateTargetHealth: false,
          },
        });

        const changeCall = mockSend.mock.calls[0][0];
        const recordSet =
          changeCall.input.ChangeBatch.Changes[0].ResourceRecordSet;
        expect(recordSet.AliasTarget).toEqual({
          HostedZoneId: 'Z2FDTNDATAQYW2',
          DNSName: 'd123456.cloudfront.net.',
          EvaluateTargetHealth: false,
        });
        // AliasTarget records should not have TTL or ResourceRecords
        expect(recordSet.TTL).toBeUndefined();
        expect(recordSet.ResourceRecords).toBeUndefined();
      });

      it('should send GeoProximityLocation (AWSRegion + Bias) into the ChangeResourceRecordSets ResourceRecordSet', async () => {
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyGeoProximity', 'AWS::Route53::RecordSet', {
          HostedZoneId: 'Z1234567890',
          Name: 'geo.example.com.',
          Type: 'A',
          TTL: '300',
          ResourceRecords: ['198.51.100.1'],
          SetIdentifier: 'geo-use1',
          GeoProximityLocation: { AWSRegion: 'us-east-1', Bias: 10 },
        });

        const changeCall = mockSend.mock.calls[0][0];
        const recordSet =
          changeCall.input.ChangeBatch.Changes[0].ResourceRecordSet;
        expect(recordSet.SetIdentifier).toBe('geo-use1');
        expect(recordSet.GeoProximityLocation).toEqual({
          AWSRegion: 'us-east-1',
          Bias: 10,
        });
      });

      it('should coerce a string Bias to a number (CFn may emit numeric props as strings)', async () => {
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyGeoProximityStrBias', 'AWS::Route53::RecordSet', {
          HostedZoneId: 'Z1234567890',
          Name: 'geo3.example.com.',
          Type: 'A',
          TTL: '300',
          ResourceRecords: ['198.51.100.3'],
          SetIdentifier: 'geo-strbias',
          GeoProximityLocation: { AWSRegion: 'us-east-1', Bias: '10' },
        });

        const changeCall = mockSend.mock.calls[0][0];
        const recordSet =
          changeCall.input.ChangeBatch.Changes[0].ResourceRecordSet;
        // `Bias` must reach the SDK as a number, not the string '10'.
        expect(recordSet.GeoProximityLocation).toEqual({
          AWSRegion: 'us-east-1',
          Bias: 10,
        });
      });

      it('should map GeoProximityLocation Coordinates + LocalZoneGroup when present', async () => {
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyGeoProximityCoords', 'AWS::Route53::RecordSet', {
          HostedZoneId: 'Z1234567890',
          Name: 'geo2.example.com.',
          Type: 'A',
          TTL: '300',
          ResourceRecords: ['198.51.100.2'],
          SetIdentifier: 'geo-coords',
          GeoProximityLocation: {
            Coordinates: { Latitude: '49.22', Longitude: '-74.01' },
            Bias: 0,
          },
        });

        const changeCall = mockSend.mock.calls[0][0];
        const recordSet =
          changeCall.input.ChangeBatch.Changes[0].ResourceRecordSet;
        // Bias=0 must survive the omit-when-absent gate (falsy-value guard).
        expect(recordSet.GeoProximityLocation).toEqual({
          Coordinates: { Latitude: '49.22', Longitude: '-74.01' },
          Bias: 0,
        });
      });

      it('should omit GeoProximityLocation when absent', async () => {
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyPlainRecord', 'AWS::Route53::RecordSet', {
          HostedZoneId: 'Z1234567890',
          Name: 'www.example.com.',
          Type: 'A',
          TTL: '300',
          ResourceRecords: ['1.2.3.4'],
        });

        const changeCall = mockSend.mock.calls[0][0];
        const recordSet =
          changeCall.input.ChangeBatch.Changes[0].ResourceRecordSet;
        expect(recordSet.GeoProximityLocation).toBeUndefined();
      });

      it('should send CidrRoutingConfig (CollectionId + LocationName) into the ChangeResourceRecordSets ResourceRecordSet', async () => {
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyCidrRecord', 'AWS::Route53::RecordSet', {
          HostedZoneId: 'Z1234567890',
          Name: 'cidr.example.com.',
          Type: 'A',
          TTL: '300',
          ResourceRecords: ['198.51.100.4'],
          SetIdentifier: 'cidr-office',
          CidrRoutingConfig: { CollectionId: 'col-1234', LocationName: 'office' },
        });

        const changeCall = mockSend.mock.calls[0][0];
        const recordSet =
          changeCall.input.ChangeBatch.Changes[0].ResourceRecordSet;
        expect(recordSet.SetIdentifier).toBe('cidr-office');
        expect(recordSet.CidrRoutingConfig).toEqual({
          CollectionId: 'col-1234',
          LocationName: 'office',
        });
      });

      it('should map only the CidrRoutingConfig sub-fields that are present', async () => {
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyCidrPartial', 'AWS::Route53::RecordSet', {
          HostedZoneId: 'Z1234567890',
          Name: 'cidr2.example.com.',
          Type: 'A',
          TTL: '300',
          ResourceRecords: ['198.51.100.5'],
          SetIdentifier: 'cidr-default',
          // A default-location ('*') record still needs CollectionId.
          CidrRoutingConfig: { CollectionId: 'col-5678', LocationName: '*' },
        });

        const changeCall = mockSend.mock.calls[0][0];
        const recordSet =
          changeCall.input.ChangeBatch.Changes[0].ResourceRecordSet;
        expect(recordSet.CidrRoutingConfig).toEqual({
          CollectionId: 'col-5678',
          LocationName: '*',
        });
      });

      it('should omit CidrRoutingConfig when absent', async () => {
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyNoCidrRecord', 'AWS::Route53::RecordSet', {
          HostedZoneId: 'Z1234567890',
          Name: 'plain2.example.com.',
          Type: 'A',
          TTL: '300',
          ResourceRecords: ['1.2.3.4'],
        });

        const changeCall = mockSend.mock.calls[0][0];
        const recordSet =
          changeCall.input.ChangeBatch.Changes[0].ResourceRecordSet;
        expect(recordSet.CidrRoutingConfig).toBeUndefined();
      });
    });

    describe('update', () => {
      it('should UPSERT record', async () => {
        mockSend.mockResolvedValueOnce({});

        const result = await provider.update(
          'MyRecord',
          'Z1234567890|www.example.com.|A',
          'AWS::Route53::RecordSet',
          {
            HostedZoneId: 'Z1234567890',
            Name: 'www.example.com.',
            Type: 'A',
            TTL: '600',
            ResourceRecords: ['1.2.3.4'],
          },
          {
            HostedZoneId: 'Z1234567890',
            Name: 'www.example.com.',
            Type: 'A',
            TTL: '300',
            ResourceRecords: ['1.2.3.4'],
          }
        );

        expect(result.physicalId).toBe('Z1234567890|www.example.com.|A');
        expect(result.wasReplaced).toBe(false);
        expect(mockSend).toHaveBeenCalledTimes(1);

        const changeCall = mockSend.mock.calls[0][0];
        expect(changeCall.input.ChangeBatch.Changes[0].Action).toBe('UPSERT');
      });
    });

    describe('delete', () => {
      it('should DELETE record', async () => {
        mockSend.mockResolvedValueOnce({});

        await provider.delete(
          'MyRecord',
          'Z1234567890|www.example.com.|A',
          'AWS::Route53::RecordSet',
          {
            HostedZoneId: 'Z1234567890',
            Name: 'www.example.com.',
            Type: 'A',
            TTL: '300',
            ResourceRecords: ['1.2.3.4'],
          }
        );

        expect(mockSend).toHaveBeenCalledTimes(1);

        const changeCall = mockSend.mock.calls[0][0];
        expect(changeCall.constructor.name).toBe(
          'ChangeResourceRecordSetsCommand'
        );
        expect(changeCall.input.ChangeBatch.Changes[0].Action).toBe('DELETE');
      });

      it('should handle not-found error (InvalidChangeBatch)', async () => {
        const error = new Error(
          'Tried to delete resource record set but it was not found'
        );
        error.name = 'InvalidChangeBatch';
        mockSend.mockRejectedValueOnce(error);

        await provider.delete(
          'MyRecord',
          'Z1234567890|www.example.com.|A',
          'AWS::Route53::RecordSet',
          {
            HostedZoneId: 'Z1234567890',
            Name: 'www.example.com.',
            Type: 'A',
            TTL: '300',
            ResourceRecords: ['1.2.3.4'],
          }
        );

        expect(mockSend).toHaveBeenCalledTimes(1);
      });

      it('surfaces a protected record set as a failed delete, not as already deleted (issue #6549)', async () => {
        // Route 53's text for a record under a resource record set
        // protection, measured 2026-11-18: same `InvalidChangeBatch` name as
        // the not-found refusal, so a name-only check read it as gone.
        const protectedText =
          '[RRSet with DNS name www.example.com., type A is protected and cannot be changed. Call DeleteResourceRecordSetProtections for this record set before changing it.]';
        const error = new Error(protectedText);
        error.name = 'InvalidChangeBatch';
        mockSend.mockRejectedValueOnce(error);

        await expect(
          provider.delete('MyRecord', 'Z1234567890|www.example.com.|A', 'AWS::Route53::RecordSet', {
            HostedZoneId: 'Z1234567890',
            Name: 'www.example.com.',
            Type: 'A',
            TTL: '300',
            ResourceRecords: ['1.2.3.4'],
          })
        ).rejects.toThrow(`Failed to delete record set MyRecord: ${protectedText}`);
        expect(mockSend).toHaveBeenCalledTimes(1);
      });

      describe('a DELETE refused because the recorded values lag the live record (issue #6549)', () => {
        // Route 53's text, measured 2026-11-18.
        const mismatchText =
          "[Tried to delete resource record set [name='www.example.com.', type='A'] but the values provided do not match the current values]";
        const mismatch = () => Object.assign(new Error(mismatchText), { name: 'InvalidChangeBatch' });
        const recorded = {
          HostedZoneId: 'Z1234567890',
          Name: 'www.example.com.',
          Type: 'A',
          TTL: '300',
          ResourceRecords: ['1.2.3.4'],
        };
        const live = { Name: 'www.example.com.', Type: 'A', TTL: 60, ResourceRecords: [{ Value: '1.2.3.4' }] };

        it('deletes the live record instead', async () => {
          mockSend
            .mockRejectedValueOnce(mismatch())
            .mockResolvedValueOnce({ ResourceRecordSets: [live] })
            .mockResolvedValueOnce({});

          await provider.delete('MyRecord', 'Z1234567890|www.example.com.|A', 'AWS::Route53::RecordSet', recorded);

          expect(mockSend).toHaveBeenCalledTimes(3);
          expect(mockSend.mock.calls[1][0].constructor.name).toBe('ListResourceRecordSetsCommand');
          const retry = mockSend.mock.calls[2][0];
          expect(retry.constructor.name).toBe('ChangeResourceRecordSetsCommand');
          expect(retry.input.ChangeBatch.Changes[0]).toEqual({ Action: 'DELETE', ResourceRecordSet: live });
        });

        it('keeps the refusal when no live record answers the lookup', async () => {
          mockSend.mockRejectedValueOnce(mismatch()).mockResolvedValueOnce({ ResourceRecordSets: [] });

          await expect(
            provider.delete('MyRecord', 'Z1234567890|www.example.com.|A', 'AWS::Route53::RecordSet', recorded)
          ).rejects.toThrow(`Failed to delete record set MyRecord: ${mismatchText}`);
          expect(mockSend).toHaveBeenCalledTimes(2);
        });
      });

      // ─── issue #1467: zone mid AcceleratedRecovery transition ─────────
      // While the zone's AcceleratedRecoveryStatus is ENABLING, Route 53
      // refuses ChangeResourceRecordSets with "HostedZone <id> is marked
      // disabled for mutation". The delete path must wait for the
      // transition to settle and retry — without disabling the feature.
      const RECORD_PROPS = {
        HostedZoneId: 'Z1234567890',
        Name: 'www.example.com.',
        Type: 'A',
        TTL: '300',
        ResourceRecords: ['1.2.3.4'],
      };
      const deleteRecord = () =>
        provider.delete(
          'MyRecord',
          'Z1234567890|www.example.com.|A',
          'AWS::Route53::RecordSet',
          RECORD_PROPS
        );
      const disabledForMutation = () =>
        new Error('HostedZone Z1234567890 is marked disabled for mutation');
      const withFastPoll = async (fn: () => Promise<void>) => {
        process.env['CDKD_R53_ACCEL_RECOVERY_POLL_INTERVAL_MS'] = '1';
        process.env['CDKD_R53_ACCEL_RECOVERY_POLL_TIMEOUT_MS'] = '2000';
        try {
          await fn();
        } finally {
          delete process.env['CDKD_R53_ACCEL_RECOVERY_POLL_INTERVAL_MS'];
          delete process.env['CDKD_R53_ACCEL_RECOVERY_POLL_TIMEOUT_MS'];
        }
      };

      it('waits for the AcceleratedRecovery transition to settle and retries the delete (issue #1467)', async () =>
        withFastPoll(async () => {
          mockSend.mockReset();
          mockSend
            .mockRejectedValueOnce(disabledForMutation())
            .mockResolvedValueOnce({
              HostedZone: { Features: { AcceleratedRecoveryStatus: 'ENABLING' } },
            })
            .mockResolvedValueOnce({
              HostedZone: { Features: { AcceleratedRecoveryStatus: 'ENABLED' } },
            })
            .mockResolvedValueOnce({});

          await deleteRecord();

          expect(mockSend).toHaveBeenCalledTimes(4);
          expect(mockSend.mock.calls[0][0].constructor.name).toBe('ChangeResourceRecordSetsCommand');
          expect(mockSend.mock.calls[1][0].constructor.name).toBe('GetHostedZoneCommand');
          expect(mockSend.mock.calls[2][0].constructor.name).toBe('GetHostedZoneCommand');
          // The retry — the delete must NOT have issued any
          // UpdateHostedZoneFeatures (a record delete never flips the
          // zone-level feature).
          expect(mockSend.mock.calls[3][0].constructor.name).toBe('ChangeResourceRecordSetsCommand');
          expect(mockSend.mock.calls[3][0].input.ChangeBatch.Changes[0].Action).toBe('DELETE');
        }));

      it('surfaces an operator-recovery error when the transition lands in ENABLE_FAILED (issue #1467)', async () =>
        withFastPoll(async () => {
          mockSend.mockReset();
          mockSend
            .mockRejectedValueOnce(disabledForMutation())
            .mockResolvedValueOnce({
              HostedZone: { Features: { AcceleratedRecoveryStatus: 'ENABLE_FAILED' } },
            });

          const err: Error = await deleteRecord().then(
            () => {
              throw new Error('expected rejection');
            },
            (e: Error) => e
          );
          expect(err.message).toContain(
            "AcceleratedRecoveryStatus is 'ENABLE_FAILED' — operator must resolve before the record set MyRecord can be deleted"
          );
          // The wait helper's ProvisioningError must surface as-is — the
          // outer catch's re-throw guard prevents the generic
          // "Failed to delete record set" double-wrap that would bury the
          // operator-recovery text in the cause chain.
          expect(err.message).not.toContain('Failed to delete record set');
        }));

      it('surfaces the settle timeout as an operator-actionable error (issue #1467)', async () => {
        process.env['CDKD_R53_ACCEL_RECOVERY_POLL_INTERVAL_MS'] = '1';
        process.env['CDKD_R53_ACCEL_RECOVERY_POLL_TIMEOUT_MS'] = '30';
        try {
          mockSend.mockReset();
          mockSend.mockRejectedValueOnce(disabledForMutation()).mockResolvedValue({
            HostedZone: { Features: { AcceleratedRecoveryStatus: 'ENABLING' } },
          });

          const err: Error = await deleteRecord().then(
            () => {
              throw new Error('expected rejection');
            },
            (e: Error) => e
          );
          expect(err.message).toContain('Timed out after 30ms');
          // The record-delete wording, unchanged by #5465's settle-wait reuse.
          expect(err.message).toContain(
            '(record set MyRecord); re-run the destroy once the transition settles'
          );
          expect(err.message).not.toContain('Failed to delete record set');
        } finally {
          delete process.env['CDKD_R53_ACCEL_RECOVERY_POLL_INTERVAL_MS'];
          delete process.env['CDKD_R53_ACCEL_RECOVERY_POLL_TIMEOUT_MS'];
          // Explicit reset of the persistent mockResolvedValue above, redundant
          // with `mockReset: true` in vite.config.ts, which resets every mock
          // before each test.
          mockSend.mockReset();
        }
      });

      it('treats a zone deleted during the settle wait as idempotent success (issue #1467)', async () =>
        withFastPoll(async () => {
          mockSend.mockReset();
          const gone = new Error('No hosted zone found with ID: Z1234567890');
          gone.name = 'NoSuchHostedZone';
          mockSend
            .mockRejectedValueOnce(disabledForMutation())
            // GetHostedZone during the wait: zone is gone → helper returns,
            // the retried ChangeResourceRecordSets then also sees the zone
            // gone → outer NoSuchHostedZone idempotency path.
            .mockRejectedValueOnce(gone)
            .mockRejectedValueOnce(gone);

          await expect(deleteRecord()).resolves.toBeUndefined();
          expect(mockSend).toHaveBeenCalledTimes(3);
        }));

      it('routes a not-found failure of the RETRY through the idempotency path (issue #1467)', async () =>
        withFastPoll(async () => {
          mockSend.mockReset();
          // Deliberately message-only (default Error name): the outer catch
          // keys "already deleted" on the not-found text alone (#6549).
          const notFound = new Error(
            'Tried to delete resource record set but it was not found'
          );
          mockSend
            .mockRejectedValueOnce(disabledForMutation())
            .mockResolvedValueOnce({
              HostedZone: { Features: { AcceleratedRecoveryStatus: 'ENABLED' } },
            })
            // The retry finds the record already gone (deleted out-of-band
            // while we waited) → must land in the InvalidChangeBatch
            // idempotency path, not surface as a failure.
            .mockRejectedValueOnce(notFound);

          await expect(deleteRecord()).resolves.toBeUndefined();
          expect(mockSend).toHaveBeenCalledTimes(3);
        }));

      it('polls through every transient ARS status before retrying (issue #1467)', async () =>
        withFastPoll(async () => {
          mockSend.mockReset();
          mockSend
            .mockRejectedValueOnce(disabledForMutation())
            // Every documented in-flight status must be polled THROUGH (not
            // misclassified as terminal-failed): the *_HOSTED_ZONE_LOCKED
            // states are transient sub-states, DISABLING settles on its own.
            .mockResolvedValueOnce({
              HostedZone: { Features: { AcceleratedRecoveryStatus: 'ENABLING_HOSTED_ZONE_LOCKED' } },
            })
            .mockResolvedValueOnce({
              HostedZone: { Features: { AcceleratedRecoveryStatus: 'DISABLING_HOSTED_ZONE_LOCKED' } },
            })
            .mockResolvedValueOnce({
              HostedZone: { Features: { AcceleratedRecoveryStatus: 'DISABLING' } },
            })
            .mockResolvedValueOnce({
              HostedZone: { Features: { AcceleratedRecoveryStatus: 'DISABLED' } },
            })
            .mockResolvedValueOnce({});

          await expect(deleteRecord()).resolves.toBeUndefined();
          expect(mockSend).toHaveBeenCalledTimes(6);
          expect(mockSend.mock.calls[5][0].constructor.name).toBe('ChangeResourceRecordSetsCommand');
        }));

      it('retries immediately when the zone reports no Features block (issue #1467)', async () =>
        withFastPoll(async () => {
          mockSend.mockReset();
          mockSend
            .mockRejectedValueOnce(disabledForMutation())
            // GetHostedZone returns a zone with no Features → status
            // undefined → mutable, retry proceeds.
            .mockResolvedValueOnce({ HostedZone: {} })
            .mockResolvedValueOnce({});

          await expect(deleteRecord()).resolves.toBeUndefined();
          expect(mockSend).toHaveBeenCalledTimes(3);
        }));

      it('does not loop when the RETRY hits the mutation lock again (issue #1467)', async () =>
        withFastPoll(async () => {
          mockSend.mockReset();
          mockSend
            .mockRejectedValueOnce(disabledForMutation())
            .mockResolvedValueOnce({
              HostedZone: { Features: { AcceleratedRecoveryStatus: 'ENABLED' } },
            })
            // The retry fails with the SAME lock (zone re-entered a
            // transition). deleteRecordSet retries exactly once — the second
            // failure surfaces through the generic wrap, whose message still
            // matches RETRYABLE_ERROR_MESSAGE_PATTERNS so the engine-level
            // retry can pick it up.
            .mockRejectedValueOnce(disabledForMutation());

          const err: Error = await deleteRecord().then(
            () => {
              throw new Error('expected rejection');
            },
            (e: Error) => e
          );
          expect(err.message).toContain('Failed to delete record set MyRecord');
          expect(err.message).toContain('is marked disabled for mutation');
          // Exactly 3 sends: no second settle-wait, no unbounded loop.
          expect(mockSend).toHaveBeenCalledTimes(3);
        }));

      it('isZoneDisabledForMutationError matches the AWS wording and nothing else', () => {
        expect(
          isZoneDisabledForMutationError(
            new Error('HostedZone Z08017982576KEDFB5RGZ is marked disabled for mutation')
          )
        ).toBe(true);
        expect(isZoneDisabledForMutationError(new Error('Access Denied'))).toBe(false);
        expect(isZoneDisabledForMutationError('not-an-error')).toBe(false);
      });

      it('does not enter the settle-wait for unrelated mutation errors', async () => {
        mockSend.mockReset();
        mockSend.mockRejectedValueOnce(new Error('Access Denied'));

        await expect(deleteRecord()).rejects.toThrow(
          'Failed to delete record set MyRecord'
        );
        // No GetHostedZone poll — the error is not the mutation-disabled shape.
        expect(mockSend).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('import', () => {
    function makeInput(overrides: Record<string, unknown> = {}) {
      return {
        logicalId: 'MyZone',
        resourceType: 'AWS::Route53::HostedZone',
        stackName: 'MyStack',
        region: 'us-east-1',
        properties: {},
        ...overrides,
      };
    }

    it('explicit override (HostedZone): GetHostedZone verifies and returns id', async () => {
      mockSend.mockResolvedValueOnce({
        HostedZone: { Id: '/hostedzone/Z123' },
        DelegationSet: { NameServers: ['ns-1.example.com', 'ns-2.example.com'] },
      });

      const result = await provider.import(makeInput({ knownPhysicalId: 'Z123' }));

      // Issue #1875: the verification response IS the attribute read.
      expect(result).toEqual({
        physicalId: 'Z123',
        attributes: { Id: 'Z123', NameServers: ['ns-1.example.com', 'ns-2.example.com'] },
      });
      const call = mockSend.mock.calls[0][0];
      expect(call.constructor.name).toBe('GetHostedZoneCommand');
      expect(call.input).toEqual({ Id: 'Z123' });
    });

    it('returns null (HostedZone) without any AWS call when the template carries no Name', async () => {
      // The `aws:cdk:path` tag walk is gone (issue #1134) -- AWS rejects
      // `aws:`-prefixed tag writes, so the tag never exists and the walk could
      // not match. The remaining auto-resolution route is the template's own
      // `Name` (issue #1702); with neither an override nor a Name there is
      // nothing to look up, and the provider must not burn a
      // ListHostedZonesByName page discovering that.
      const result = await provider.import(makeInput());

      expect(result).toBeNull();
      expect(mockSend).not.toHaveBeenCalled();
    });

    // ─── issue #1702: auto-resolution from the template's Name ──────────

    function zone(id: string, name: string, privateZone: boolean) {
      return { Id: `/hostedzone/${id}`, Name: name, Config: { PrivateZone: privateZone } };
    }

    it('auto-resolves a HostedZone from the template Name with no --resource override', async () => {
      mockSend.mockResolvedValueOnce({
        HostedZones: [zone('Z1PUBLIC', 'example.com.', false)],
        IsTruncated: false,
      });
      // Issue #1875: the name-lookup branch pays one extra GetHostedZone for
      // the delegation set (ListHostedZonesByName does not return one).
      mockSend.mockResolvedValueOnce({ DelegationSet: { NameServers: ['ns-1.example.com'] } });

      const result = await provider.import(makeInput({ properties: { Name: 'example.com' } }));

      expect(result).toEqual({
        physicalId: 'Z1PUBLIC',
        attributes: { Id: 'Z1PUBLIC', NameServers: ['ns-1.example.com'] },
      });
      const call = mockSend.mock.calls[0][0];
      expect(call.constructor.name).toBe('ListHostedZonesByNameCommand');
      // Canonicalized to AWS's ordering key, not the template's spelling.
      expect(call.input.DNSName).toBe('example.com.');
    });

    it('picks the PRIVATE zone of a split-horizon pair when the template declares VPCs', async () => {
      mockSend.mockResolvedValueOnce({
        HostedZones: [
          zone('Z1PUBLIC', 'example.com.', false),
          zone('Z2PRIVATE', 'example.com.', true),
        ],
        IsTruncated: false,
      });
      mockSend.mockResolvedValueOnce({ DelegationSet: { NameServers: ['ns-1.example.com'] } });

      const result = await provider.import(
        makeInput({
          properties: {
            Name: 'example.com',
            VPCs: [{ VPCId: 'vpc-123', VPCRegion: 'us-east-1' }],
          },
        })
      );

      // Without the visibility narrowing this is TWO matches and the
      // ambiguity guard declines the row.
      expect(result).toEqual({
        physicalId: 'Z2PRIVATE',
        attributes: { Id: 'Z2PRIVATE', NameServers: ['ns-1.example.com'] },
      });
    });

    it('picks the PUBLIC zone of a split-horizon pair when the template declares no VPCs', async () => {
      mockSend.mockResolvedValueOnce({
        HostedZones: [
          zone('Z2PRIVATE', 'example.com.', true),
          zone('Z1PUBLIC', 'example.com.', false),
        ],
        IsTruncated: false,
      });
      mockSend.mockResolvedValueOnce({ DelegationSet: { NameServers: ['ns-1.example.com'] } });

      const result = await provider.import(makeInput({ properties: { Name: 'example.com' } }));

      // Note the private zone is listed FIRST: a "take the first match" fix
      // would return it, so this pins the filter rather than the ordering.
      expect(result).toEqual({
        physicalId: 'Z1PUBLIC',
        attributes: { Id: 'Z1PUBLIC', NameServers: ['ns-1.example.com'] },
      });
    });

    // The two ways of failing are DISTINCT and must stay so: a proven absence
    // returns null (`skipped-not-found`), while an ambiguous name or a failed
    // lookup THROWS, which `importOne` records as `failed` for that row alone.
    // Asserting both against `toBeNull()` would let the two catch arms be
    // swapped without a test noticing.
    it('REFUSES (does not guess) when the name is ambiguous and visibility is undecidable', async () => {
      mockSend.mockResolvedValueOnce({
        HostedZones: [
          zone('Z1PUBLIC', 'example.com.', false),
          zone('Z2PRIVATE', 'example.com.', true),
        ],
        IsTruncated: false,
      });

      await expect(
        provider.import(
          makeInput({
            // An unresolved intrinsic is a truthy OBJECT, so it says nothing
            // about visibility -- the split-horizon refusal must stand.
            properties: { Name: 'example.com', VPCs: { Ref: 'SomeParam' } },
          })
        )
      ).rejects.toThrow(/matches 2 hosted zones .*--resource MyZone='<hostedZoneId>'/s);
    });

    it('shows no payload logical id or zone name beside the --resource remedy (go-to-k/cdkd#4226)', async () => {
      // Both refusals that end in the hosted-zone `--resource` remedy: the
      // split-horizon ambiguity and the inconclusive listing. Pre-fix they
      // printed the logical id raw and the template's Name inside `"..."`,
      // where a shell still expands `$( )`, and the remedy's fragment named
      // the id raw beside a bare `<hostedZoneId>`.
      const refusal = async (logicalId: string, name: string, page: unknown): Promise<string> => {
        mockSend.mockResolvedValueOnce(page);
        const err: unknown = await provider
          // An unresolved `VPCs` says nothing about visibility, so nothing
          // narrows the split-horizon pair.
          .import(makeInput({ logicalId, properties: { Name: name, VPCs: { Ref: 'P' } } }))
          .then(
            () => undefined,
            (e: unknown) => e
          );
        expect(err, `${logicalId} ${name}`).toBeInstanceOf(Error);
        return (err as Error).message;
      };
      const ambiguous = (name: string) => ({
        HostedZones: [zone('Z1PUBLIC', name, false), zone('Z2PRIVATE', name, true)],
        IsTruncated: false,
      });
      const inconclusive = { HostedZones: [], IsTruncated: true };
      for (const { value } of PASTE_PAYLOADS) {
        const messages = [
          await refusal(value, 'example.com', ambiguous('example.com.')),
          await refusal(value, 'example.com', inconclusive),
          await refusal('MyZone', value, ambiguous(value)),
          await refusal('MyZone', value, inconclusive),
        ];
        expect(messages[0], value).toContain(
          'for a logical id that is not a plain identifier (split-horizon'
        );
        expect(messages[1], value).toContain(
          'for hosted zone a logical id that is not a plain identifier —'
        );
        for (const message of messages.slice(0, 2)) {
          expect(message, value).toContain("pass --resource '<logicalId>'='<hostedZoneId>'");
        }
        for (const message of messages.slice(2)) {
          expect(message, value).toContain(
            'HostedZoneName (not shown: it is not a plain identifier)'
          );
          expect(message, value).toContain("pass --resource MyZone='<hostedZoneId>'");
        }
        withPasteDir((dir) => {
          for (const message of messages) {
            expectNoCommandBesideDisplay(message, value);
            expect(spansThatRun(message, dir), `${value}: ${message}`).toEqual([]);
          }
        });
      }
    }, 120_000);

    it('still shows a zone name carrying a Route 53 octal escape (go-to-k/cdkd#4226)', async () => {
      // A backslash-escaped name is the spelling that reaches the
      // inconclusive-listing refusal, and `\0` is literal inside `"..."`.
      mockSend.mockResolvedValueOnce({ HostedZones: [], IsTruncated: true });
      await expect(
        provider.import(makeInput({ properties: { Name: '\\052.example.com' } }))
      ).rejects.toThrow('Could not determine whether HostedZoneName "\\052.example.com" exists');
    });

    it('REFUSES when the name is still ambiguous AFTER narrowing (two private zones)', async () => {
      // Two private zones can share a name in different VPCs, so narrowing to
      // one SIDE does not always leave one zone. Without this case the mutant
      // "narrowing means take the first survivor" passes the whole suite and
      // silently adopts an arbitrary zone — the same take-the-first-match bug
      // the public/private cases fence one level up.
      mockSend.mockResolvedValueOnce({
        HostedZones: [
          zone('ZPRIV1', 'example.com.', true),
          zone('ZPRIV2', 'example.com.', true),
        ],
        IsTruncated: false,
      });

      await expect(
        provider.import(
          makeInput({
            properties: { Name: 'example.com', VPCs: [{ VPCId: 'vpc-123' }] },
          })
        )
        // No split-horizon attribution: both survivors are on the SAME side,
        // so naming public/private as the cause would point at the wrong thing.
      ).rejects.toThrow(/matches 2 hosted zones for MyZone\. Refusing to guess/);
    });

    it('treats a zone with no Config block as PUBLIC', async () => {
      // `z.Config?.PrivateZone ?? false` — the default has to be public, or a
      // response shape without the block would be excluded from every
      // public-side narrowing.
      mockSend.mockResolvedValueOnce({
        HostedZones: [{ Id: '/hostedzone/ZNOCONFIG', Name: 'example.com.' }],
        IsTruncated: false,
      });
      mockSend.mockResolvedValueOnce({ DelegationSet: { NameServers: ['ns-1.example.com'] } });

      const result = await provider.import(makeInput({ properties: { Name: 'example.com' } }));

      expect(result).toEqual({
        physicalId: 'ZNOCONFIG',
        attributes: { Id: 'ZNOCONFIG', NameServers: ['ns-1.example.com'] },
      });
    });

    it('REFUSES when every VPCs element is intrinsic-only (conditionally absent)', async () => {
      mockSend.mockResolvedValueOnce({
        HostedZones: [
          zone('Z1PUBLIC', 'example.com.', false),
          zone('Z2PRIVATE', 'example.com.', true),
        ],
        IsTruncated: false,
      });

      // `[{Ref: 'AWS::NoValue'}]` is the CFn spelling of a conditionally
      // absent element: non-empty, but it may resolve to a PUBLIC zone. A
      // length-only test reads it as private and silently adopts the wrong
      // side.
      await expect(
        provider.import(
          makeInput({
            properties: { Name: 'example.com', VPCs: [{ Ref: 'AWS::NoValue' }] },
          })
        )
      ).rejects.toThrow(/matches 2 hosted zones/);
    });

    it('REFUSES on an empty VPCs list rather than reading it as public', async () => {
      mockSend.mockResolvedValueOnce({
        HostedZones: [
          zone('Z1PUBLIC', 'example.com.', false),
          zone('Z2PRIVATE', 'example.com.', true),
        ],
        IsTruncated: false,
      });

      await expect(
        provider.import(makeInput({ properties: { Name: 'example.com', VPCs: [] } }))
      ).rejects.toThrow(/matches 2 hosted zones/);
    });

    it('narrows on a VPCs element whose VPCId is itself an unresolved Ref', async () => {
      mockSend.mockResolvedValueOnce({
        HostedZones: [
          zone('Z1PUBLIC', 'example.com.', false),
          zone('Z2PRIVATE', 'example.com.', true),
        ],
        IsTruncated: false,
      });
      mockSend.mockResolvedValueOnce({ DelegationSet: { NameServers: ['ns-1.example.com'] } });

      // The ELEMENT is concrete even though the id inside it is not, so the
      // template does attach a VPC: private is decidable here.
      const result = await provider.import(
        makeInput({
          properties: { Name: 'example.com', VPCs: [{ VPCId: { Ref: 'Vpc' } }] },
        })
      );

      expect(result).toEqual({
        physicalId: 'Z2PRIVATE',
        attributes: { Id: 'Z2PRIVATE', NameServers: ['ns-1.example.com'] },
      });
    });

    it('does NOT treat a truncated page of other-side zones as a proven absence', async () => {
      // The page is full (MaxItems: 5) of same-named PRIVATE zones and is
      // truncated, so the PUBLIC zone we want may be the very next entry.
      // Reading that as "no such zone" would decline a zone that exists and
      // let the next deploy CREATE a duplicate.
      mockSend.mockResolvedValueOnce({
        HostedZones: [
          zone('ZP1', 'example.com.', true),
          zone('ZP2', 'example.com.', true),
          zone('ZP3', 'example.com.', true),
          zone('ZP4', 'example.com.', true),
          zone('ZP5', 'example.com.', true),
        ],
        IsTruncated: true,
      });

      // Inconclusive, so it must NOT return null (a proven absence). The
      // refusal has to say WHY and name the remedy — "specify a zone" would be
      // nonsense for a template that specified one.
      await expect(
        provider.import(makeInput({ properties: { Name: 'example.com' } }))
      ).rejects.toThrow(
        /Could not determine whether HostedZoneName "example\.com" exists .*--resource MyZone='<hostedZoneId>'/s
      );
    });

    it('DOES treat a truncated page as a proven absence once a later name appears', async () => {
      // A different name on the page proves the same-named run ended inside
      // it, so the negative is sound even though more pages follow.
      mockSend.mockResolvedValueOnce({
        HostedZones: [zone('ZP1', 'example.com.', true), zone('ZZ', 'zzz-later.com.', false)],
        IsTruncated: true,
      });

      const result = await provider.import(makeInput({ properties: { Name: 'example.com' } }));

      expect(result).toBeNull();
    });

    it('declines when the template Name matches no hosted zone', async () => {
      mockSend.mockResolvedValueOnce({
        HostedZones: [zone('Z9OTHER', 'zzz-other.com.', false)],
        IsTruncated: false,
      });

      const result = await provider.import(makeInput({ properties: { Name: 'example.com' } }));

      expect(result).toBeNull();
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('declines when a same-named zone exists only on the OTHER visibility side', async () => {
      mockSend.mockResolvedValueOnce({
        HostedZones: [zone('Z1PUBLIC', 'example.com.', false)],
        IsTruncated: false,
      });

      const result = await provider.import(
        makeInput({
          properties: { Name: 'example.com', VPCs: [{ VPCId: 'vpc-123' }] },
        })
      );

      expect(result).toBeNull();
      // Non-vacuous: this is a decline AFTER the lookup ran, not the no-Name
      // early return and not a catch-all null.
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('override path: a missing zone returns null rather than failing the row', async () => {
      const err = new Error('No hosted zone found');
      err.name = 'NoSuchHostedZone';
      mockSend.mockRejectedValueOnce(err);

      const result = await provider.import(
        makeInput({ knownPhysicalId: 'ZGONE', properties: { Name: 'example.com' } })
      );

      expect(result).toBeNull();
      // It must NOT fall through to the Name lookup — an explicit override is
      // ground truth, and searching would adopt a DIFFERENT zone than the one
      // the user named.
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('override path: any other verification error FAILS the row', async () => {
      // A denied or typo'd `--resource` must not be flattened into
      // `skipped-not-found` — the same policy the auto path applies.
      mockSend.mockRejectedValueOnce(new Error('AccessDenied: route53:GetHostedZone'));

      await expect(
        provider.import(makeInput({ knownPhysicalId: 'ZDENIED' }))
      ).rejects.toThrow(/AccessDenied/);
    });

    it('FAILS the row (not "not found") when the lookup itself is denied', async () => {
      mockSend.mockRejectedValueOnce(new Error('AccessDenied: route53:ListHostedZonesByName'));

      // `importOne` catches per resource and records `failed` with this
      // message, so the denial is reported as a denial. Returning null would
      // flatten it into `skipped-not-found`'s "no matching AWS resource" —
      // wrong, and wrong at exactly the moment `--migrate-from-cloudformation`
      // retires the CFn stack.
      await expect(
        provider.import(makeInput({ properties: { Name: 'example.com' } }))
      ).rejects.toThrow(/AccessDenied/);
    });

    it('prefers an explicit --resource override over the Name lookup', async () => {
      mockSend.mockResolvedValueOnce({
        HostedZone: { Id: '/hostedzone/ZOVERRIDE' },
        DelegationSet: { NameServers: ['ns-1.example.com'] },
      });

      const result = await provider.import(
        makeInput({ knownPhysicalId: 'ZOVERRIDE', properties: { Name: 'example.com' } })
      );

      expect(result).toEqual({
        physicalId: 'ZOVERRIDE',
        attributes: { Id: 'ZOVERRIDE', NameServers: ['ns-1.example.com'] },
      });
      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(mockSend.mock.calls[0][0].constructor.name).toBe('GetHostedZoneCommand');
    });

    it('RecordSet: explicit override returned as-is, no AWS calls', async () => {
      const result = await provider.import(
        makeInput({
          resourceType: 'AWS::Route53::RecordSet',
          knownPhysicalId: 'Z123|www.example.com.|A',
        })
      );
      expect(result).toEqual({ physicalId: 'Z123|www.example.com.|A', attributes: {} });
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('RecordSet: returns null without explicit override (not taggable)', async () => {
      const result = await provider.import(
        makeInput({ resourceType: 'AWS::Route53::RecordSet' })
      );
      expect(result).toBeNull();
      expect(mockSend).not.toHaveBeenCalled();
    });
  });
});
