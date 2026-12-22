import { describe, it, expect } from 'vite-plus/test';

import { buildDenyExternalAccessPolicy } from '../../../src/utils/deny-external-access-policy.js';

const BUCKET = 'cdkd-state-123456789012';
const ACCOUNT = '123456789012';

describe('buildDenyExternalAccessPolicy', () => {
  it('emits the pre-#1794 document byte-identically in the commercial partition', () => {
    // Keep as a literal: deployed buckets carry exactly this policy, and any change rewrites it on
    // the next `cdkd bootstrap`.
    expect(buildDenyExternalAccessPolicy(BUCKET, ACCOUNT, 'us-east-1')).toEqual({
      Version: '2012-10-17',
      Statement: [
        {
          Sid: 'DenyExternalAccess',
          Effect: 'Deny',
          Principal: '*',
          Action: 's3:*',
          Resource: [`arn:aws:s3:::${BUCKET}`, `arn:aws:s3:::${BUCKET}/*`],
          Condition: {
            StringNotEquals: {
              'aws:PrincipalAccount': ACCOUNT,
            },
          },
        },
      ],
    });
  });

  it('serializes byte-identically to the pre-#1794 literal', () => {
    expect(JSON.stringify(buildDenyExternalAccessPolicy(BUCKET, ACCOUNT, 'us-west-2'))).toBe(
      JSON.stringify({
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'DenyExternalAccess',
            Effect: 'Deny',
            Principal: '*',
            Action: 's3:*',
            Resource: [`arn:aws:s3:::${BUCKET}`, `arn:aws:s3:::${BUCKET}/*`],
            Condition: { StringNotEquals: { 'aws:PrincipalAccount': ACCOUNT } },
          },
        ],
      })
    );
  });

  it.each([
    ['cn-north-1', 'aws-cn'],
    ['cn-northwest-1', 'aws-cn'],
    ['us-gov-west-1', 'aws-us-gov'],
    ['us-gov-east-1', 'aws-us-gov'],
  ])('derives the resource ARNs partition from %s -> %s', (region, partition) => {
    const policy = buildDenyExternalAccessPolicy(BUCKET, ACCOUNT, region);

    expect(policy.Statement[0]!.Resource).toEqual([
      `arn:${partition}:s3:::${BUCKET}`,
      `arn:${partition}:s3:::${BUCKET}/*`,
    ]);
  });

  it('names no arn:aws: resource outside the commercial partition', () => {
    const policy = buildDenyExternalAccessPolicy(BUCKET, ACCOUNT, 'cn-north-1');

    for (const resource of policy.Statement[0]!.Resource) {
      expect(resource.startsWith('arn:aws:')).toBe(false);
    }
  });

  it('changes the resource ARNs across partitions and nothing else', () => {
    const commercial = buildDenyExternalAccessPolicy(BUCKET, ACCOUNT, 'us-east-1');
    const china = buildDenyExternalAccessPolicy(BUCKET, ACCOUNT, 'cn-north-1');

    expect(china.Statement[0]!.Resource).not.toEqual(commercial.Statement[0]!.Resource);
    expect({ ...china.Statement[0]!, Resource: commercial.Statement[0]!.Resource }).toEqual(
      commercial.Statement[0]
    );
    expect(china.Version).toBe(commercial.Version);
  });

  it('falls back to the commercial partition for an unknown region', () => {
    expect(buildDenyExternalAccessPolicy(BUCKET, ACCOUNT, 'xx-somewhere-1').Statement[0]!.Resource)
      .toEqual([`arn:aws:s3:::${BUCKET}`, `arn:aws:s3:::${BUCKET}/*`]);
  });
});
