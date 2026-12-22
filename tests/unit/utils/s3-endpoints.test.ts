import { describe, it, expect } from 'vite-plus/test';
import { RegionInfo } from 'aws-cdk-lib/region-info';
import {
  S3_WEBSITE_ENDPOINT_LEGACY_DASH_REGIONS,
  s3BucketArn,
  s3BucketDomainName,
  s3BucketDualStackDomainName,
  s3BucketRegionalDomainName,
  s3BucketWebsiteUrl,
} from '../../../src/utils/s3-endpoints.js';

describe('S3 bucket endpoint construction (issue #1745)', () => {
  describe('commercial output is byte-identical to the pre-fix hardcoded form', () => {
    it('builds the four attributes for us-east-1 exactly as before', () => {
      expect(s3BucketDomainName('my-bucket', 'us-east-1')).toBe('my-bucket.s3.amazonaws.com');
      expect(s3BucketRegionalDomainName('my-bucket', 'us-east-1')).toBe(
        'my-bucket.s3.us-east-1.amazonaws.com'
      );
      expect(s3BucketDualStackDomainName('my-bucket', 'us-east-1')).toBe(
        'my-bucket.s3.dualstack.us-east-1.amazonaws.com'
      );
      expect(s3BucketWebsiteUrl('my-bucket', 'us-east-1')).toBe(
        'http://my-bucket.s3-website-us-east-1.amazonaws.com'
      );
    });
  });

  describe('non-commercial partitions derive their own suffix', () => {
    it('builds cn-north-1 hosts under amazonaws.com.cn', () => {
      expect(s3BucketDomainName('my-bucket', 'cn-north-1')).toBe('my-bucket.s3.amazonaws.com.cn');
      expect(s3BucketRegionalDomainName('my-bucket', 'cn-north-1')).toBe(
        'my-bucket.s3.cn-north-1.amazonaws.com.cn'
      );
      expect(s3BucketDualStackDomainName('my-bucket', 'cn-north-1')).toBe(
        'my-bucket.s3.dualstack.cn-north-1.amazonaws.com.cn'
      );
      expect(s3BucketWebsiteUrl('my-bucket', 'cn-north-1')).toBe(
        'http://my-bucket.s3-website.cn-north-1.amazonaws.com.cn'
      );
    });

    it('builds us-iso-east-1 hosts under c2s.ic.gov', () => {
      expect(s3BucketDomainName('my-bucket', 'us-iso-east-1')).toBe('my-bucket.s3.c2s.ic.gov');
      expect(s3BucketRegionalDomainName('my-bucket', 'us-iso-east-1')).toBe(
        'my-bucket.s3.us-iso-east-1.c2s.ic.gov'
      );
      expect(s3BucketWebsiteUrl('my-bucket', 'us-iso-east-1')).toBe(
        'http://my-bucket.s3-website.us-iso-east-1.c2s.ic.gov'
      );
    });

    it('keeps the commercial suffix for GovCloud, which has none of its own', () => {
      expect(s3BucketRegionalDomainName('my-bucket', 'us-gov-west-1')).toBe(
        'my-bucket.s3.us-gov-west-1.amazonaws.com'
      );
      expect(s3BucketArn('my-bucket', 'us-gov-west-1')).toBe('arn:aws-us-gov:s3:::my-bucket');
    });

    it('derives the ARN partition, which is not decidable from the suffix', () => {
      expect(s3BucketArn('b', 'us-east-1')).toBe('arn:aws:s3:::b');
      expect(s3BucketArn('b', 'cn-north-1')).toBe('arn:aws-cn:s3:::b');
      expect(s3BucketArn('b', 'us-iso-east-1')).toBe('arn:aws-iso:s3:::b');
    });

    // Known limitation, kept to match CDK: the aws-cn host is NXDOMAIN and the GovCloud one hits
    // commercial S3. If changed, update docs/supported-features.md.
    it('pins the known-unresolvable global DomainName outside commercial (issue #1809)', () => {
      expect(s3BucketDomainName('my-bucket', 'cn-north-1')).toBe('my-bucket.s3.amazonaws.com.cn');
      expect(s3BucketDomainName('my-bucket', 'us-gov-west-1')).toBe('my-bucket.s3.amazonaws.com');
    });
  });

  describe('the website endpoint separator is per REGION, not per partition', () => {
    it('uses the legacy hyphen form only for the nine legacy regions', () => {
      expect(s3BucketWebsiteUrl('b', 'ap-northeast-1')).toBe(
        'http://b.s3-website-ap-northeast-1.amazonaws.com'
      );
      expect(s3BucketWebsiteUrl('b', 'eu-central-1')).toBe(
        'http://b.s3-website.eu-central-1.amazonaws.com'
      );
    });

    it('splits the two GovCloud regions across the two forms', () => {
      expect(s3BucketWebsiteUrl('b', 'us-gov-west-1')).toBe(
        'http://b.s3-website-us-gov-west-1.amazonaws.com'
      );
      expect(s3BucketWebsiteUrl('b', 'us-gov-east-1')).toBe(
        'http://b.s3-website.us-gov-east-1.amazonaws.com'
      );
    });

    it('falls back to the current dot form for an unknown region', () => {
      expect(s3BucketWebsiteUrl('b', 'zz-future-1')).toBe(
        'http://b.s3-website.zz-future-1.amazonaws.com'
      );
    });
  });

  describe('fence against the aws-cdk-lib region-info fact table', () => {
    const regionsWithEndpoint = RegionInfo.regions.filter((r) => r.s3StaticWebsiteEndpoint);

    it('sees a real region table', () => {
      expect(regionsWithEndpoint.length).toBeGreaterThanOrEqual(40);
      expect(S3_WEBSITE_ENDPOINT_LEGACY_DASH_REGIONS.size).toBe(9);
    });

    it('builds every known region the website endpoint AWS publishes for it', () => {
      for (const region of regionsWithEndpoint) {
        expect(s3BucketWebsiteUrl('b', region.name), region.name).toBe(
          `http://b.${region.s3StaticWebsiteEndpoint}`
        );
      }
    });

    it('declares exactly the regions whose published endpoint uses the hyphen form', () => {
      const dashRegions = regionsWithEndpoint
        .filter((r) => r.s3StaticWebsiteEndpoint!.startsWith('s3-website-'))
        .map((r) => r.name)
        .sort();
      expect(dashRegions).toEqual([...S3_WEBSITE_ENDPOINT_LEGACY_DASH_REGIONS].sort());
    });

    it('derives every known region the URL suffix AWS publishes for it', () => {
      const withSuffix = regionsWithEndpoint.filter((r) => r.domainSuffix);
      expect(withSuffix.length).toBeGreaterThanOrEqual(40);

      for (const region of withSuffix) {
        const suffix = region.domainSuffix;
        expect(s3BucketDomainName('b', region.name), region.name).toBe(`b.s3.${suffix}`);
        expect(s3BucketRegionalDomainName('b', region.name), region.name).toBe(
          `b.s3.${region.name}.${suffix}`
        );
        expect(s3BucketDualStackDomainName('b', region.name), region.name).toBe(
          `b.s3.dualstack.${region.name}.${suffix}`
        );
      }
    });
  });
  describe('region canonicalization (issue #1850)', () => {
    it('WebsiteURL picks the legacy-dash separator for an upper-cased legacy region', () => {
      expect(s3BucketWebsiteUrl('b', 'US-EAST-1')).toBe('http://b.s3-website-us-east-1.amazonaws.com');
    });

    it('WebsiteURL keeps the dot separator for an upper-cased NON-legacy region', () => {
      expect(s3BucketWebsiteUrl('b', 'EU-WEST-2')).toBe('http://b.s3-website.eu-west-2.amazonaws.com');
    });

    it.each([
      ['us-east-1', 'US-EAST-1'],
      ['eu-west-2', 'EU-WEST-2'],
      ['cn-north-1', 'CN-NORTH-1'],
    ])('an upper-cased %s yields the same values as the canonical spelling', (canonical, upper) => {
      expect(s3BucketWebsiteUrl('b', upper)).toBe(s3BucketWebsiteUrl('b', canonical));
      expect(s3BucketRegionalDomainName('b', upper)).toBe(s3BucketRegionalDomainName('b', canonical));
      expect(s3BucketDualStackDomainName('b', upper)).toBe(s3BucketDualStackDomainName('b', canonical));
      expect(s3BucketDomainName('b', upper)).toBe(s3BucketDomainName('b', canonical));
      expect(s3BucketArn('b', upper)).toBe(s3BucketArn('b', canonical));
    });

    it('keeps the partition correct while folding (aws-cn regional host)', () => {
      expect(s3BucketRegionalDomainName('b', 'CN-NORTH-1')).toBe(
        'b.s3.cn-north-1.amazonaws.com.cn'
      );
    });
  });
});
