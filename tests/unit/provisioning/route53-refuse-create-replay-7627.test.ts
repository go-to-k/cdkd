import { describe, it, expect } from 'vite-plus/test';
import { Route53Provider } from '../../../src/provisioning/providers/route53-provider.js';

/**
 * go-to-k/cdkd#7627: the CloudFormation zone-shape refusals of a RecordSet /
 * RecordSetGroup (a `HostedZoneName` other than the zone's exact spelling, a
 * group naming both zone keys, a group record naming a zone) are refused on a
 * deploy, while a state replay (the rollback's delete-first reversal) warns
 * and goes on. `refuseCreate` must hand its pre-flight the same replay flag
 * `create()` does, or the reversal refuses a record `create()` would restore.
 * The wire fence's probes never build these shapes, so these cases pin it.
 */
const RECORD = { Name: 'a.example.com.', Type: 'A', TTL: '60', ResourceRecords: ['192.0.2.1'] };

const CASES: { type: string; props: Record<string, unknown>; refusal: RegExp }[] = [
  {
    type: 'AWS::Route53::RecordSet',
    props: { ...RECORD, HostedZoneName: 'Example.com' },
    refusal: /is not the zone's exact name/,
  },
  {
    type: 'AWS::Route53::RecordSetGroup',
    props: { HostedZoneName: 'Example.com', RecordSets: [RECORD] },
    refusal: /is not the zone's exact name/,
  },
  {
    type: 'AWS::Route53::RecordSetGroup',
    props: { HostedZoneId: 'Z1', HostedZoneName: 'example.com.', RecordSets: [RECORD] },
    refusal: /exactly one of HostedZoneId and HostedZoneName must be specified/,
  },
  {
    type: 'AWS::Route53::RecordSetGroup',
    props: { RecordSets: [{ ...RECORD, HostedZoneId: 'Z1' }] },
    refusal: /RecordSets\[0\] declares a hosted zone/,
  },
];

describe('Route 53 refuseCreate under a state replay (#7627)', () => {
  it.each(CASES)('$type: refused on a deploy ($refusal)', ({ type, props, refusal }) => {
    expect(() => new Route53Provider().refuseCreate('R', type, structuredClone(props))).toThrow(
      refusal
    );
  });

  it.each(CASES)('$type: not refused on a replay ($refusal)', ({ type, props }) => {
    expect(() =>
      new Route53Provider().refuseCreate('R', type, structuredClone(props), {
        replayingState: true,
      })
    ).not.toThrow();
  });
});
