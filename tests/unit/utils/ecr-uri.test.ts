import { describe, expect, it } from 'vite-plus/test';
import {
  ECR_REGISTRY_HOST_FORMS,
  hasEcrRegistryHostLabels,
  looksLikeEcrHostWithForeignSuffix,
  parseEcrRegistryHost,
} from '../../../src/utils/ecr-uri.js';

const uri = (region: string, suffix: string): string =>
  `123456789012.dkr.ecr.${region}.${suffix}/my-repo:latest`;

const verdict = (imageUri: string) => ({
  parse: parseEcrRegistryHost(imageUri),
  foreignSuffix: looksLikeEcrHostWithForeignSuffix(imageUri),
});

describe('parseEcrRegistryHost / looksLikeEcrHostWithForeignSuffix', () => {
  describe('baseline (all-lower-case)', () => {
    it('accepts a genuine commercial host', () => {
      expect(verdict(uri('us-east-1', 'amazonaws.com'))).toEqual({
        parse: { accountId: '123456789012', region: 'us-east-1' },
        foreignSuffix: false,
      });
    });

    it('accepts a genuine ISO host', () => {
      expect(verdict(uri('us-iso-east-1', 'c2s.ic.gov'))).toEqual({
        parse: { accountId: '123456789012', region: 'us-iso-east-1' },
        foreignSuffix: false,
      });
    });

    it('accepts a genuine China host', () => {
      expect(verdict(uri('cn-north-1', 'amazonaws.com.cn'))).toEqual({
        parse: { accountId: '123456789012', region: 'cn-north-1' },
        foreignSuffix: false,
      });
    });

    it('rejects a look-alike: commercial suffix on an ISO region', () => {
      expect(verdict(uri('us-iso-east-1', 'amazonaws.com'))).toEqual({
        parse: undefined,
        foreignSuffix: true,
      });
    });

    it('rejects a look-alike: an unrelated suffix cdkd does not own', () => {
      expect(verdict(uri('us-east-1', 'example.com'))).toEqual({
        parse: undefined,
        foreignSuffix: true,
      });
    });
  });

  describe('region casing does not change the verdict (issue #1786)', () => {
    const genuine = uri('us-iso-east-1', 'c2s.ic.gov');
    const lookAlike = uri('us-iso-east-1', 'amazonaws.com');

    it('GENUINE host + UPPER-case region matches the lower-case verdict', () => {
      expect(verdict(uri('US-ISO-EAST-1', 'c2s.ic.gov'))).toEqual(verdict(genuine));
    });

    it('GENUINE host + mixed-case region matches the lower-case verdict', () => {
      expect(verdict(uri('Us-IsO-eAsT-1', 'c2s.ic.gov'))).toEqual(verdict(genuine));
    });

    it('LOOK-ALIKE host + UPPER-case region matches the lower-case verdict', () => {
      expect(verdict(uri('US-ISO-EAST-1', 'amazonaws.com'))).toEqual(verdict(lookAlike));
    });

    it('LOOK-ALIKE host + mixed-case region matches the lower-case verdict', () => {
      expect(verdict(uri('Us-IsO-eAsT-1', 'amazonaws.com'))).toEqual(verdict(lookAlike));
    });

    it('the look-alike arms are actually REJECTED, not merely equal', () => {
      expect(verdict(uri('US-ISO-EAST-1', 'amazonaws.com'))).toEqual({
        parse: undefined,
        foreignSuffix: true,
      });
      expect(verdict(uri('Us-IsO-eAsT-1', 'amazonaws.com'))).toEqual({
        parse: undefined,
        foreignSuffix: true,
      });
    });

    it('the GENUINE arms are actually ACCEPTED, not merely equal', () => {
      expect(parseEcrRegistryHost(uri('US-ISO-EAST-1', 'c2s.ic.gov'))).toEqual({
        accountId: '123456789012',
        region: 'us-iso-east-1',
      });
      expect(parseEcrRegistryHost(uri('Us-IsO-eAsT-1', 'c2s.ic.gov'))).toEqual({
        accountId: '123456789012',
        region: 'us-iso-east-1',
      });
    });
  });

  describe('suffix casing does not change the verdict (issue #1786)', () => {
    const genuine = uri('us-east-1', 'amazonaws.com');

    it('UPPER-case suffix on a genuine commercial host is still accepted', () => {
      expect(verdict(uri('us-east-1', 'AMAZONAWS.COM'))).toEqual(verdict(genuine));
    });

    it('mixed-case suffix on a genuine commercial host is still accepted', () => {
      expect(verdict(uri('us-east-1', 'AmAzOnAwS.CoM'))).toEqual(verdict(genuine));
    });

    it('UPPER-case suffix on a genuine China host is still accepted', () => {
      expect(verdict(uri('cn-north-1', 'AMAZONAWS.COM.CN'))).toEqual(
        verdict(uri('cn-north-1', 'amazonaws.com.cn'))
      );
    });

    it('both region AND suffix upper-cased still matches the lower-case verdict', () => {
      expect(verdict(uri('US-EAST-1', 'AMAZONAWS.COM'))).toEqual(verdict(genuine));
    });

    it('the suffix-casing arms are actually ACCEPTED, not merely equal', () => {
      for (const suffix of ['AMAZONAWS.COM', 'AmAzOnAwS.CoM']) {
        expect(parseEcrRegistryHost(uri('us-east-1', suffix))).toEqual({
          accountId: '123456789012',
          region: 'us-east-1',
        });
      }
      expect(parseEcrRegistryHost(uri('US-ISO-EAST-1', 'C2S.IC.GOV'))).toEqual({
        accountId: '123456789012',
        region: 'us-iso-east-1',
      });
    });

    it('an upper-cased FOREIGN suffix is still rejected', () => {
      expect(verdict(uri('us-east-1', 'EXAMPLE.COM'))).toEqual({
        parse: undefined,
        foreignSuffix: true,
      });
    });
  });

  describe('the returned region is canonical (lower-case)', () => {
    it('lower-cases an UPPER-case region on a genuine host', () => {
      expect(parseEcrRegistryHost(uri('US-ISO-EAST-1', 'c2s.ic.gov'))?.region).toBe(
        'us-iso-east-1'
      );
    });

    it('lower-cases a mixed-case region on a genuine host', () => {
      expect(parseEcrRegistryHost(uri('Us-EaSt-1', 'amazonaws.com'))?.region).toBe('us-east-1');
    });
  });

  describe('a malformed region segment is refused (issue #1786 review)', () => {
    it.each([
      ['leading space', ' us-iso-east-1'],
      ['trailing space', 'us-iso-east-1 '],
      ['combining mark (not ASCII case-folding)', 'us-İso-east-1'],
      ['underscore', 'us_east_1'],
      ['leading hyphen', '-us-east-1'],
      ['empty-ish', '-'],
      ['Kelvin sign folding to ASCII k', 'us-e\u212Ast-1'],
      ['dotted capital I folding to i + combining dot', 'us-\u0130so-east-1'],
    ])('%s', (_label, region) => {
      expect(verdict(uri(region, 'amazonaws.com'))).toEqual({
        parse: undefined,
        foreignSuffix: false,
      });
    });

    it.each([
      // Pair each region with its own partition suffix, else it is rejected as a look-alike.
      ['commercial', 'us-east-1', 'amazonaws.com'],
      ['china', 'cn-north-1', 'amazonaws.com.cn'],
      ['govcloud', 'us-gov-west-1', 'amazonaws.com'],
      ['a higher-numbered region', 'ap-southeast-4', 'amazonaws.com'],
    ])('still accepts a real region id: %s', (_label, region, suffix) => {
      expect(parseEcrRegistryHost(uri(region, suffix))).toEqual({
        accountId: '123456789012',
        region,
      });
    });

    it('refuses a folded look-alike SUFFIX as well as a folded region', () => {
      expect(verdict(uri('eu-isoe-west-1', 'cloud.adc-e.uK'))).toEqual({
        parse: undefined,
        foreignSuffix: false,
      });
      expect(parseEcrRegistryHost(uri('eu-isoe-west-1', 'CLOUD.ADC-E.UK'))).toEqual({
        accountId: '123456789012',
        region: 'eu-isoe-west-1',
      });
    });

    it('withdraws the #1764 foreign-suffix diagnostic too, deliberately', () => {
      expect(verdict(uri('us_east_1', 'example.com'))).toEqual({
        parse: undefined,
        foreignSuffix: false,
      });
      expect(verdict(uri('us-east-1', 'example.com'))).toEqual({
        parse: undefined,
        foreignSuffix: true,
      });
    });
  });

  describe('label casing does not change the verdict (issue #1792)', () => {
    const labelled = (labels: string, region: string, suffix: string): string =>
      `123456789012.${labels}.${region}.${suffix}/my-repo:latest`;

    const genuine = labelled('dkr.ecr', 'us-east-1', 'amazonaws.com');
    const lookAlike = labelled('dkr.ecr', 'us-iso-east-1', 'amazonaws.com');

    it.each([
      ['UPPER-case', 'DKR.ECR'],
      ['mixed-case', 'Dkr.Ecr'],
    ])('GENUINE host + %s labels matches the lower-case verdict', (_label, labels) => {
      expect(verdict(labelled(labels, 'us-east-1', 'amazonaws.com'))).toEqual(verdict(genuine));
    });

    it.each([
      ['UPPER-case', 'DKR.ECR'],
      ['mixed-case', 'Dkr.Ecr'],
    ])('LOOK-ALIKE host + %s labels matches the lower-case verdict', (_label, labels) => {
      expect(verdict(labelled(labels, 'us-iso-east-1', 'amazonaws.com'))).toEqual(
        verdict(lookAlike)
      );
    });

    it('the GENUINE arms are actually ACCEPTED, not merely equal', () => {
      for (const labels of ['DKR.ECR', 'Dkr.Ecr']) {
        expect(parseEcrRegistryHost(labelled(labels, 'us-east-1', 'amazonaws.com'))).toEqual({
          accountId: '123456789012',
          region: 'us-east-1',
        });
      }
    });

    it('the LOOK-ALIKE arms are REJECTED and now DIAGNOSED, not silently inert', () => {
      for (const labels of ['DKR.ECR', 'Dkr.Ecr']) {
        expect(verdict(labelled(labels, 'us-iso-east-1', 'amazonaws.com'))).toEqual({
          parse: undefined,
          foreignSuffix: true,
        });
      }
    });

    it('folding the labels does not admit a shape AWS does not serve', () => {
      const notServed = [
        '123456789012.dkr-ecr.us-east-1.amazonaws.com/my-repo:latest',
        '123456789012.dkrxecr.us-east-1.amazonaws.com/my-repo:latest',
        '123456789012.evil-dkr.ecr.us-east-1.amazonaws.com/my-repo:latest',
        '123456789012.dkr.ecr2.us-east-1.amazonaws.com/my-repo:latest',
        '123456789012.d\u212Ar.ecr.us-east-1.amazonaws.com/my-repo:latest',
      ];
      for (const imageUri of notServed) {
        expect(parseEcrRegistryHost(imageUri), imageUri).toBeUndefined();
      }
    });
  });

  describe('every AWS-served host form is recognized (issue #1793)', () => {
    it.each([
      ['FIPS IPv4, commercial', '123456789012.dkr.ecr-fips.us-east-1.amazonaws.com/r:t', 'us-east-1'],
      [
        'FIPS IPv4, GovCloud',
        '123456789012.dkr.ecr-fips.us-gov-west-1.amazonaws.com/r:t',
        'us-gov-west-1',
      ],
      ['dual-stack', '123456789012.dkr-ecr.us-east-1.on.aws/r:t', 'us-east-1'],
      ['dual-stack FIPS', '123456789012.dkr-ecr-fips.us-gov-west-1.on.aws/r:t', 'us-gov-west-1'],
    ])('%s', (_label, imageUri, region) => {
      expect(verdict(imageUri)).toEqual({
        parse: { accountId: '123456789012', region },
        foreignSuffix: false,
      });
    });

    it('the dual-stack forms are case-insensitive too', () => {
      expect(verdict('123456789012.DKR-ECR.US-EAST-1.ON.AWS/r:t')).toEqual(
        verdict('123456789012.dkr-ecr.us-east-1.on.aws/r:t')
      );
      expect(parseEcrRegistryHost('123456789012.DKR-ECR-FIPS.us-east-1.ON.AWS/r:t')).toEqual({
        accountId: '123456789012',
        region: 'us-east-1',
      });
    });

    it('a FIPS host still has its suffix paired with the region', () => {
      expect(verdict('123456789012.dkr.ecr-fips.us-east-1.example.com/r:t')).toEqual({
        parse: undefined,
        foreignSuffix: true,
      });
      expect(verdict('123456789012.dkr.ecr-fips.us-iso-east-1.amazonaws.com/r:t')).toEqual({
        parse: undefined,
        foreignSuffix: true,
      });
    });

    it.each([
      ["dual-stack labels + a partition suffix", '123456789012.dkr-ecr.us-east-1.amazonaws.com/r:t'],
      [
        'dual-stack FIPS labels + a partition suffix',
        '123456789012.dkr-ecr-fips.us-east-1.amazonaws.com/r:t',
      ],
      ['IPv4 labels + the dual-stack suffix', '123456789012.dkr.ecr.us-east-1.on.aws/r:t'],
      ['FIPS IPv4 labels + the dual-stack suffix', '123456789012.dkr.ecr-fips.us-east-1.on.aws/r:t'],
    ])('rejects a form/suffix MISPAIRING: %s', (_label, imageUri) => {
      expect(verdict(imageUri)).toEqual({ parse: undefined, foreignSuffix: true });
    });

    it('the `on.aws` literal is exact, not a prefix', () => {
      expect(verdict('123456789012.dkr-ecr.us-east-1.on.aws.evil.com/r:t')).toEqual({
        parse: undefined,
        foreignSuffix: true,
      });
      expect(verdict('123456789012.dkr-ecr.us-east-1.not-on.aws/r:t')).toEqual({
        parse: undefined,
        foreignSuffix: true,
      });
    });

    it.each([
      ['aws-cn dual-stack', '123456789012.dkr-ecr.cn-north-1.on.aws/r:t'],
      ['aws-cn dual-stack FIPS', '123456789012.dkr-ecr-fips.cn-northwest-1.on.aws/r:t'],
      ['aws-iso dual-stack', '123456789012.dkr-ecr.us-iso-east-1.on.aws/r:t'],
      ['aws-iso-b dual-stack', '123456789012.dkr-ecr.us-isob-east-1.on.aws/r:t'],
      ['aws-iso-e dual-stack', '123456789012.dkr-ecr.eu-isoe-west-1.on.aws/r:t'],
      ['aws-eusc dual-stack', '123456789012.dkr-ecr.eusc-de-east-1.on.aws/r:t'],
    ])('refuses and diagnoses %s (#3670)', (_row, imageUri) => {
      expect(verdict(imageUri)).toEqual({ parse: undefined, foreignSuffix: true });
    });

    it.each([
      ['commercial dual-stack', '123456789012.dkr-ecr.eu-west-1.on.aws/r:t', 'eu-west-1'],
      ['GovCloud dual-stack', '123456789012.dkr-ecr.us-gov-east-1.on.aws/r:t', 'us-gov-east-1'],
      [
        'GovCloud dual-stack FIPS',
        '123456789012.dkr-ecr-fips.us-gov-west-1.on.aws/r:t',
        'us-gov-west-1',
      ],
    ])('still accepts %s (negative control for #3670)', (_row, imageUri, region) => {
      expect(verdict(imageUri)).toEqual({
        parse: { accountId: '123456789012', region },
        foreignSuffix: false,
      });
    });

    it('the served-partition list is exactly aws / aws-us-gov on the three non-plain rows', () => {
      const scoped = ECR_REGISTRY_HOST_FORMS.filter((form) => form.labels !== 'dkr.ecr');
      expect(scoped.map((form) => form.labels).sort()).toEqual([
        'dkr-ecr',
        'dkr-ecr-fips',
        'dkr.ecr-fips',
      ]);
      for (const form of scoped) expect(form.partitions, form.labels).toEqual(['aws', 'aws-us-gov']);
      expect(ECR_REGISTRY_HOST_FORMS.find((f) => f.labels === 'dkr.ecr')!.partitions).toBeUndefined();
    });

    it.each([
      ['aws-cn FIPS', '123456789012.dkr.ecr-fips.cn-north-1.amazonaws.com.cn/r:t'],
      ['aws-iso FIPS', '123456789012.dkr.ecr-fips.us-iso-east-1.c2s.ic.gov/r:t'],
      ['aws-iso-e FIPS', '123456789012.dkr.ecr-fips.eu-isoe-west-1.cloud.adc-e.uk/r:t'],
      ['aws-iso-f FIPS', '123456789012.dkr.ecr-fips.us-isof-south-1.csp.hci.ic.gov/r:t'],
      ['aws-eusc FIPS', '123456789012.dkr.ecr-fips.eusc-de-east-1.amazonaws.eu/r:t'],
    ])('refuses and diagnoses %s (#3670)', (_row, imageUri) => {
      expect(verdict(imageUri)).toEqual({ parse: undefined, foreignSuffix: true });
    });

    it.each([
      ['commercial FIPS', '123456789012.dkr.ecr-fips.us-west-2.amazonaws.com/r:t', 'us-west-2'],
      ['GovCloud FIPS', '123456789012.dkr.ecr-fips.us-gov-east-1.amazonaws.com/r:t', 'us-gov-east-1'],
      ['aws-cn plain', '123456789012.dkr.ecr.cn-north-1.amazonaws.com.cn/r:t', 'cn-north-1'],
      ['aws-iso-e plain', '123456789012.dkr.ecr.eu-isoe-west-1.cloud.adc-e.uk/r:t', 'eu-isoe-west-1'],
    ])('still accepts %s (negative control for the FIPS scoping)', (_row, imageUri, region) => {
      expect(verdict(imageUri)).toEqual({
        parse: { accountId: '123456789012', region },
        foreignSuffix: false,
      });
    });
  });

  describe('the issues #1792 / #1793 classification table is complete', () => {
    const A = '123456789012';
    const R = 'us-east-1';
    const S = 'amazonaws.com';
    const F = 'example.com';

    it.each([
      ['plain + partition suffix (unchanged)', `${A}.dkr.ecr.${R}.${S}/r:t`, true, false],
      ['plain + foreign suffix (unchanged)', `${A}.dkr.ecr.${R}.${F}/r:t`, false, true],
      ['plain + on.aws (unchanged, already diagnosed)', `${A}.dkr.ecr.${R}.on.aws/r:t`, false, true],
      ['UPPER labels + partition suffix', `${A}.DKR.ECR.${R}.${S}/r:t`, true, false],
      ['UPPER labels + foreign suffix', `${A}.DKR.ECR.${R}.${F}/r:t`, false, true],
      ['FIPS IPv4 + partition suffix', `${A}.dkr.ecr-fips.${R}.${S}/r:t`, true, false],
      ['dual-stack + on.aws', `${A}.dkr-ecr.${R}.on.aws/r:t`, true, false],
      ['dual-stack FIPS + on.aws', `${A}.dkr-ecr-fips.${R}.on.aws/r:t`, true, false],
      ['FIPS IPv4 + foreign suffix', `${A}.dkr.ecr-fips.${R}.${F}/r:t`, false, true],
      ['dual-stack labels + partition suffix', `${A}.dkr-ecr.${R}.${S}/r:t`, false, true],
      ['dual-stack FIPS labels + partition suffix', `${A}.dkr-ecr-fips.${R}.${S}/r:t`, false, true],
      ['FIPS IPv4 labels + on.aws', `${A}.dkr.ecr-fips.${R}.on.aws/r:t`, false, true],
    ])('%s', (_row, imageUri, parses, diagnoses) => {
      expect(verdict(imageUri)).toEqual({
        parse: parses ? { accountId: A, region: R } : undefined,
        foreignSuffix: diagnoses,
      });
    });

    it('covers every form in the table, in both suffix polarities', () => {
      expect(ECR_REGISTRY_HOST_FORMS).toHaveLength(4);
      for (const form of ECR_REGISTRY_HOST_FORMS) {
        const served = form.fixedUrlSuffix ?? S;
        const notServed = form.fixedUrlSuffix === undefined ? 'on.aws' : S;
        expect(parseEcrRegistryHost(`${A}.${form.labels}.${R}.${served}/r:t`), form.labels).toEqual({
          accountId: A,
          region: R,
        });
        expect(verdict(`${A}.${form.labels}.${R}.${notServed}/r:t`), form.labels).toEqual({
          parse: undefined,
          foreignSuffix: true,
        });
      }
    });
  });

  describe('the region segment must be a region id (#3670)', () => {
    it.each([
      ['a bare service label', '123456789012.dkr.ecr.s3.amazonaws.com/r:t'],
      ['a hyphenated service label', '123456789012.dkr.ecr.lambda-url.amazonaws.com/r:t'],
      ['a service label with a digit tail', '123456789012.dkr.ecr.s3-external-1.amazonaws.com/r:t'],
      ['a region with no number', '123456789012.dkr.ecr.us-east.amazonaws.com/r:t'],
      ['a FIPS host on a service label', '123456789012.dkr.ecr-fips.s3.amazonaws.com/r:t'],
      ['a dual-stack host on a service label', '123456789012.dkr-ecr.s3.on.aws/r:t'],
    ])('refuses %s at both entry points', (_row, imageUri) => {
      expect(verdict(imageUri)).toEqual({ parse: undefined, foreignSuffix: false });
    });

    it.each([
      ['a new commercial-style prefix', '123456789012.dkr.ecr.nz-north-1.amazonaws.com/r:t'],
      ['an unknown partition prefix', '123456789012.dkr.ecr.zz-east-1.amazonaws.com/r:t'],
      ['a fips- prefixed pseudo-region', '123456789012.dkr.ecr.fips-us-east-1.amazonaws.com/r:t'],
      ['a dual-stack host in an unknown region', '123456789012.dkr-ecr.nz-north-1.on.aws/r:t'],
    ])('refuses but diagnoses %s', (_row, imageUri) => {
      expect(verdict(imageUri)).toEqual({ parse: undefined, foreignSuffix: true });
    });

    it.each([
      ['us-east-1', 'amazonaws.com'],
      ['ap-southeast-7', 'amazonaws.com'],
      ['mx-central-1', 'amazonaws.com'],
      ['il-central-1', 'amazonaws.com'],
      ['us-gov-west-1', 'amazonaws.com'],
      ['cn-north-1', 'amazonaws.com.cn'],
      ['us-iso-east-1', 'c2s.ic.gov'],
      ['us-isob-east-1', 'sc2s.sgov.gov'],
      ['us-isof-south-1', 'csp.hci.ic.gov'],
      ['eu-isoe-west-1', 'cloud.adc-e.uk'],
      ['eusc-de-east-1', 'amazonaws.eu'],
      ['eusc-fr-east-1', 'amazonaws.eu'],
    ])('accepts the real region %s', (region, suffix) => {
      expect(parseEcrRegistryHost(`123456789012.dkr.ecr.${region}.${suffix}/r:t`)).toEqual({
        accountId: '123456789012',
        region,
      });
    });

    it('accepts an upper-case real region (the shape is checked after the fold)', () => {
      expect(parseEcrRegistryHost('123456789012.dkr.ecr.US-GOV-WEST-1.amazonaws.com/r:t')).toEqual({
        accountId: '123456789012',
        region: 'us-gov-west-1',
      });
    });
  });

  describe('non-ECR URIs are unaffected', () => {
    it.each([
      ['docker hub', 'nginx:latest'],
      ['public ECR', 'public.ecr.aws/lambda/nodejs:20'],
      ['gcr', 'gcr.io/project/image:tag'],
      ['too-short account id', '12345.dkr.ecr.us-east-1.amazonaws.com/r:t'],
      ['no repository path', '123456789012.dkr.ecr.us-east-1.amazonaws.com'],
    ])('%s', (_label, imageUri) => {
      expect(verdict(imageUri)).toEqual({ parse: undefined, foreignSuffix: false });
    });
  });
});

describe('hasEcrRegistryHostLabels (issue #1846)', () => {
  it.each(ECR_REGISTRY_HOST_FORMS.map((form) => [form.labels]))(
    'accepts the %s label run in a concrete, upper-cased and placeholder host',
    (labels) => {
      const suffix = labels.startsWith('dkr-ecr') ? 'on.aws' : 'amazonaws.com';
      expect(hasEcrRegistryHostLabels(`123456789012.${labels}.us-east-1.${suffix}`)).toBe(true);
      expect(
        hasEcrRegistryHostLabels(`123456789012.${labels.toUpperCase()}.US-EAST-1.${suffix}`)
      ).toBe(true);
      expect(
        hasEcrRegistryHostLabels('${AWS::AccountId}.' + labels + '.${AWS::Region}.${AWS::URLSuffix}')
      ).toBe(true);
    }
  );

  it.each([
    ['China partition plain form', '123456789012.dkr.ecr.cn-north-1.amazonaws.com.cn'],
    ['mixed-case FIPS labels', '123456789012.Dkr.Ecr-Fips.us-gov-west-1.amazonaws.com'],
  ])('accepts a %s', (_label, host) => {
    expect(hasEcrRegistryHostLabels(host)).toBe(true);
  });

  it.each([
    ['a Docker Hub host', 'docker.io'],
    ['the public ECR gallery', 'public.ecr.aws'],
    ['labels without a leading dot', '123456789012dkr.ecr.us-east-1.amazonaws.com'],
    ['labels glued to a longer label', '123456789012.xdkr-ecr.us-east-1.on.aws'],
    ['labels without a trailing dot', '123456789012.dkr.ecrfips.us-east-1.amazonaws.com'],
    ['an underscore spelling', '123456789012.dkr_ecr.us-east-1.amazonaws.com'],
    ['a Kelvin-sign label', '123456789012.d\u212Ar.ecr.us-east-1.amazonaws.com'],
  ])('refuses %s', (_label, host) => {
    expect(hasEcrRegistryHostLabels(host)).toBe(false);
  });
});
