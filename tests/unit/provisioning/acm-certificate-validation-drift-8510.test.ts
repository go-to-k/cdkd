import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DescribeCertificateCommand } from '@aws-sdk/client-acm';

const mockSend = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    acm: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
    route53: { send: vi.fn() },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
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

import { ACMCertificateProvider } from '../../../src/provisioning/providers/acm-certificate-provider.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';
import { getSettledWriteOnlyPropertyPaths } from '../../../src/provisioning/write-only-properties.js';
import {
  sdkRevertFillPaths,
  sdkRevertWriteOnlyNames,
} from '../../../src/cli/commands/drift/write-only-gaps.js';

/**
 * go-to-k/cdkd#8510: `ValidationMethod` and `DomainValidationOptions` were
 * declared drift-unknown although `DescribeCertificate` returns both, per
 * domain. They are now read back where the template declares them, compared
 * by `cdkd drift` (an entry's `HostedZoneId`, which the read never returns, is
 * stripped from the baseline), completed on a baseline captured before the
 * read, and a revert of
 * either is refused before any write: neither can change on a certificate.
 */

const TYPE = 'AWS::CertificateManager::Certificate';
const ARN = 'arn:aws:acm:us-east-1:123456789012:certificate/abc123';
const APEX = 'app.example.com';
const ALT = 'alt.example.com';
const ZONE = 'Z0123456789ABCDEFGHIJ';

/**
 * One DescribeCertificate entry in the shape measured on a DNS-validated
 * request (us-east-1): the method, the validation domain, the status, and a
 * record CloudFormation has no property for.
 */
function liveEntry(domain: string, overrides: Record<string, unknown> = {}) {
  return {
    DomainName: domain,
    ValidationDomain: domain,
    ValidationStatus: 'PENDING_VALIDATION',
    ValidationMethod: 'DNS',
    ResourceRecord: { Name: `_x.${domain}.`, Type: 'CNAME', Value: '_y.acm-validations.aws.' },
    ...overrides,
  };
}

function primeRead(entries: unknown[] | undefined): void {
  mockSend.mockResolvedValueOnce({
    Certificate: {
      CertificateArn: ARN,
      DomainName: APEX,
      SubjectAlternativeNames: [APEX, ALT],
      KeyAlgorithm: 'RSA_2048',
      ...(entries !== undefined && { DomainValidationOptions: entries }),
    },
  });
  mockSend.mockResolvedValueOnce({ Tags: [] });
}

async function read(
  provider: ACMCertificateProvider,
  properties: Record<string, unknown> | undefined
): Promise<Record<string, unknown>> {
  const out = await provider.readCurrentState(ARN, 'Cert', TYPE, properties);
  expect(out).not.toBe(RESOURCE_NOT_FOUND);
  expect(out).toBeDefined();
  return out as Record<string, unknown>;
}

/** CDK's `CertificateValidation.fromDns(zone)` shape. */
const declaredDns = {
  DomainName: APEX,
  SubjectAlternativeNames: [ALT],
  ValidationMethod: 'DNS',
  DomainValidationOptions: [
    { DomainName: APEX, HostedZoneId: ZONE },
    { DomainName: ALT, HostedZoneId: ZONE },
  ],
};

describe('ACM certificate ValidationMethod / DomainValidationOptions drift (go-to-k/cdkd#8510)', () => {
  let provider: ACMCertificateProvider;

  beforeEach(() => {
    mockSend.mockReset();
    provider = new ACMCertificateProvider();
  });

  describe('readCurrentState', () => {
    it('reads both back in CloudFormation shape, the declared members only', async () => {
      primeRead([liveEntry(APEX), liveEntry(ALT)]);

      const out = await read(provider, declaredDns);

      expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(DescribeCertificateCommand);
      expect(out['ValidationMethod']).toBe('DNS');
      expect(out['DomainValidationOptions']).toEqual([{ DomainName: APEX }, { DomainName: ALT }]);
    });

    it('keeps the declared order and spelling, and a declared ValidationDomain as AWS holds it', async () => {
      primeRead([liveEntry(ALT), liveEntry(APEX, { ValidationDomain: 'example.com' })]);

      const out = await read(provider, {
        ValidationMethod: 'DNS',
        DomainValidationOptions: [
          { DomainName: 'App.Example.com', ValidationDomain: 'example.com' },
          { DomainName: ALT },
        ],
      });

      expect(out['DomainValidationOptions']).toEqual([
        { DomainName: 'App.Example.com', ValidationDomain: 'example.com' },
        { DomainName: ALT },
      ]);
    });

    it('keeps the declared spelling of a ValidationDomain that differs only in case', async () => {
      primeRead([liveEntry(APEX, { ValidationDomain: 'example.com' })]);

      const out = await read(provider, {
        DomainValidationOptions: [{ DomainName: APEX, ValidationDomain: 'Example.COM' }],
      });

      expect(out['DomainValidationOptions']).toEqual([
        { DomainName: APEX, ValidationDomain: 'Example.COM' },
      ]);
    });

    it('leaves DomainValidationOptions out while a declared ValidationDomain is not listed yet', async () => {
      primeRead([liveEntry(APEX, { ValidationDomain: undefined })]);

      const out = await read(provider, {
        DomainValidationOptions: [{ DomainName: APEX, ValidationDomain: 'example.com' }],
      });

      expect(out).not.toHaveProperty('DomainValidationOptions');
    });

    it('reports a ValidationDomain other than the declared one', async () => {
      primeRead([liveEntry(APEX, { ValidationDomain: 'other.example.com' })]);

      const out = await read(provider, {
        DomainValidationOptions: [{ DomainName: APEX, ValidationDomain: 'example.com' }],
      });

      expect(out['DomainValidationOptions']).toEqual([
        { DomainName: APEX, ValidationDomain: 'other.example.com' },
      ]);
    });

    it('reads only the declared entries, of a certificate listing more names', async () => {
      primeRead([liveEntry(APEX), liveEntry(ALT)]);

      const out = await read(provider, { DomainValidationOptions: [{ DomainName: ALT }] });

      expect(out['DomainValidationOptions']).toEqual([{ DomainName: ALT }]);
      expect(out).not.toHaveProperty('ValidationMethod');
    });

    it('reads neither key where the template declares neither, or no template is given', async () => {
      for (const properties of [{ DomainName: APEX }, {}, undefined]) {
        primeRead([liveEntry(APEX)]);
        const out = await read(provider, properties);
        expect(out).not.toHaveProperty('ValidationMethod');
        expect(out).not.toHaveProperty('DomainValidationOptions');
      }
    });

    it('reads neither while AWS lists no validation entry yet', async () => {
      for (const entries of [undefined, []]) {
        primeRead(entries);
        const out = await read(provider, declaredDns);
        expect(out).not.toHaveProperty('ValidationMethod');
        expect(out).not.toHaveProperty('DomainValidationOptions');
      }
    });

    it('leaves DomainValidationOptions out while a declared domain is not listed yet', async () => {
      primeRead([liveEntry(APEX)]);

      const out = await read(provider, declaredDns);

      expect(out).not.toHaveProperty('DomainValidationOptions');
      expect(out['ValidationMethod']).toBe('DNS');
    });

    it('reads the method an EMAIL-validated certificate names', async () => {
      primeRead([liveEntry(APEX, { ValidationMethod: 'EMAIL', ResourceRecord: undefined })]);

      expect((await read(provider, { ValidationMethod: 'DNS' }))['ValidationMethod']).toBe('EMAIL');
    });

    it('leaves ValidationMethod out when the entries disagree or name none', async () => {
      for (const entries of [
        [liveEntry(APEX), liveEntry(ALT, { ValidationMethod: 'EMAIL' })],
        [liveEntry(APEX, { ValidationMethod: undefined })],
      ]) {
        primeRead(entries);
        expect(await read(provider, { ValidationMethod: 'DNS' })).not.toHaveProperty(
          'ValidationMethod'
        );
      }
    });

    it('ignores a declared value it cannot compare', async () => {
      for (const properties of [
        { ValidationMethod: { 'Fn::If': [] } },
        { DomainValidationOptions: [{ HostedZoneId: ZONE }] },
        { DomainValidationOptions: [] },
        { DomainValidationOptions: 'x' },
      ]) {
        primeRead([liveEntry(APEX)]);
        const out = await read(provider, properties);
        expect(out).not.toHaveProperty('ValidationMethod');
        expect(out).not.toHaveProperty('DomainValidationOptions');
      }
    });

    it('declares nothing drift-unknown for a literal template', () => {
      expect(provider.getDriftUnknownPaths(TYPE, declaredDns)).toEqual([]);
    });
  });

  describe('cdkd drift comparison', () => {
    const record = (
      properties: Record<string, unknown>,
      observedProperties?: Record<string, unknown>
    ): ResourceState =>
      ({
        resourceType: TYPE,
        physicalId: ARN,
        provisionedBy: 'sdk',
        properties,
        ...(observedProperties !== undefined && { observedProperties }),
        attributes: {},
        dependencies: [],
      }) as unknown as ResourceState;

    const changes = async (
      properties: Record<string, unknown>,
      baseline: Record<string, unknown>,
      aws: Record<string, unknown>,
      observed = true
    ): Promise<string[]> =>
      (
        await computeDriftChanges({
          resource: record(properties, observed ? baseline : undefined),
          logicalId: 'Cert',
          provider,
          comparisonBaseline: baseline,
          aws,
          resolvePrincipalUniqueId: async () => undefined,
        })
      ).map((c) => c.path);

    /** What the read returns for `declaredDns`, as captured into the baseline. */
    const readShape = {
      DomainName: APEX,
      SubjectAlternativeNames: [APEX, ALT],
      ValidationMethod: 'DNS',
      DomainValidationOptions: [{ DomainName: APEX }, { DomainName: ALT }],
    };

    it('compares a captured baseline with the read clean', async () => {
      expect(await changes(declaredDns, readShape, readShape)).toEqual([]);
    });

    it('compares a template baseline (no capture) clean, its HostedZoneId left out', async () => {
      expect(
        await changes(
          declaredDns,
          { ...declaredDns, SubjectAlternativeNames: [APEX, ALT] },
          readShape,
          false
        )
      ).toEqual([]);
    });

    it('reports neither as removed while the read cannot compare them (no entries listed yet)', async () => {
      const unlisted = { DomainName: APEX, SubjectAlternativeNames: [APEX, ALT] };
      expect(
        await changes(declaredDns, { ...declaredDns, SubjectAlternativeNames: [APEX, ALT] }, unlisted, false)
      ).toEqual([]);
      expect(await changes(declaredDns, readShape, unlisted)).toEqual([]);
    });

    it('reports a ValidationMethod other than the captured one', async () => {
      expect(
        await changes(declaredDns, readShape, { ...readShape, ValidationMethod: 'EMAIL' })
      ).toEqual(['ValidationMethod']);
    });

    it('reports DomainValidationOptions other than the captured ones', async () => {
      const declared = {
        ...declaredDns,
        DomainValidationOptions: [{ DomainName: APEX, ValidationDomain: 'example.com' }],
      };
      const captured = {
        ...readShape,
        DomainValidationOptions: [{ DomainName: APEX, ValidationDomain: 'example.com' }],
      };
      expect(
        await changes(declared, captured, {
          ...captured,
          DomainValidationOptions: [{ DomainName: APEX, ValidationDomain: APEX }],
        })
      ).toEqual(['DomainValidationOptions']);
    });

    describe('a declared value carrying a dynamic reference', () => {
      const ref = '{{resolve:secretsmanager:dom:SecretString:domain}}';
      const recorded = {
        DomainName: ref,
        ValidationMethod: 'DNS',
        DomainValidationOptions: [{ DomainName: ref, HostedZoneId: ZONE }],
      };

      it('is drift-unknown for that resource, and not read from the recorded reference', async () => {
        expect(provider.getDriftUnknownPaths(TYPE, recorded)).toEqual(['DomainValidationOptions']);
        expect(
          provider.getDriftUnknownPaths(TYPE, { ValidationMethod: `{{resolve:ssm:vm}}` })
        ).toContain('ValidationMethod');
        const vdRef = {
          ValidationMethod: 'DNS',
          DomainValidationOptions: [{ DomainName: APEX, ValidationDomain: ref }],
        };
        expect(provider.getDriftUnknownPaths(TYPE, vdRef)).toContain('DomainValidationOptions');
        // Nor is a legacy baseline completed with the unresolved reference.
        const legacy = { DomainName: APEX };
        expect(
          (
            await provider.canonicalizeDriftPair(
              TYPE,
              legacy,
              { DomainValidationOptions: [{ DomainName: APEX, ValidationDomain: 'example.com' }] },
              vdRef
            )
          ).baseline
        ).toBe(legacy);
        primeRead([liveEntry(APEX)]);
        const out = await read(provider, recorded);
        expect(out).not.toHaveProperty('DomainValidationOptions');
        expect(out['ValidationMethod']).toBe('DNS');
      });

      it('compares clean against a deploy capture that read the resolved value', async () => {
        // The capture read with the resolved template, so it holds the entry;
        // drift reads with the recorded reference, which matches no domain.
        const captured = {
          DomainName: APEX,
          ValidationMethod: 'DNS',
          DomainValidationOptions: [{ DomainName: APEX }],
        };
        expect(
          await changes(recorded, captured, { DomainName: APEX, ValidationMethod: 'DNS' })
        ).toEqual([]);
      });
    });

    describe('a baseline captured before the read returned them', () => {
      const legacy = { DomainName: APEX, SubjectAlternativeNames: [APEX, ALT] };

      it('is clean when the live values are the declared ones', async () => {
        expect(await changes(declaredDns, legacy, readShape)).toEqual([]);
      });

      it('still reports a live value differing from the declared one', async () => {
        expect(
          await changes(declaredDns, legacy, { ...readShape, ValidationMethod: 'EMAIL' })
        ).toEqual(['ValidationMethod']);
        expect(
          await changes(declaredDns, legacy, {
            ...readShape,
            DomainValidationOptions: [{ DomainName: APEX }],
          })
        ).toEqual(['DomainValidationOptions']);
      });
    });
  });

  describe('canonicalizeDriftPair', () => {
    it('leaves a baseline holding both, the readback, and another type by identity', async () => {
      const baseline = { ValidationMethod: 'DNS', DomainValidationOptions: [{ DomainName: APEX }] };
      const aws = { ValidationMethod: 'EMAIL', DomainValidationOptions: [{ DomainName: ALT }] };
      const out = await provider.canonicalizeDriftPair(TYPE, baseline, aws, declaredDns);
      expect(out.baseline).toBe(baseline);
      expect(out.aws).toBe(aws);
      const other = {};
      expect((await provider.canonicalizeDriftPair('AWS::S3::Bucket', other, aws, declaredDns)).baseline).toBe(other);
    });

    it('completes a legacy baseline from the template without mutating either', async () => {
      const baseline = { DomainName: APEX };
      const aws = { ValidationMethod: 'DNS', DomainValidationOptions: [{ DomainName: APEX }] };
      const declared = structuredClone(declaredDns);
      const out = await provider.canonicalizeDriftPair(TYPE, baseline, aws, declared);
      expect(out.baseline).toEqual({
        DomainName: APEX,
        ValidationMethod: 'DNS',
        DomainValidationOptions: [{ DomainName: APEX }, { DomainName: ALT }],
      });
      expect(baseline).toEqual({ DomainName: APEX });
      expect(declared).toEqual(declaredDns);
    });

    it('strips each entry\'s HostedZoneId from a baseline holding one, without mutating it', async () => {
      const baseline = structuredClone(declaredDns);
      const aws = { ValidationMethod: 'DNS', DomainValidationOptions: [{ DomainName: APEX }, { DomainName: ALT }] };
      const out = await provider.canonicalizeDriftPair(TYPE, baseline, aws, declaredDns);
      expect(out.baseline['DomainValidationOptions']).toEqual([{ DomainName: APEX }, { DomainName: ALT }]);
      expect(out.aws).toBe(aws);
      expect(baseline).toEqual(declaredDns);
    });

    it('drops a key the readback lacks from the baseline, without mutating it', async () => {
      const baseline = { DomainName: APEX, ValidationMethod: 'DNS', DomainValidationOptions: [{ DomainName: APEX }] };
      const out = await provider.canonicalizeDriftPair(TYPE, baseline, { DomainName: APEX }, declaredDns);
      expect(out.baseline).toEqual({ DomainName: APEX });
      expect(baseline).toHaveProperty('ValidationMethod', 'DNS');
    });

    it('completes nothing the template does not declare usably, or the read lacks', async () => {
      const baseline = {};
      const aws = { ValidationMethod: 'DNS', DomainValidationOptions: [{ DomainName: APEX }] };
      for (const properties of [
        undefined,
        {},
        { ValidationMethod: 1, DomainValidationOptions: [{ HostedZoneId: ZONE }] },
      ]) {
        expect((await provider.canonicalizeDriftPair(TYPE, baseline, aws, properties)).baseline).toBe(
          baseline
        );
      }
      expect((await provider.canonicalizeDriftPair(TYPE, baseline, {}, declaredDns)).baseline).toBe(
        baseline
      );
    });
  });

  describe('drift --revert', () => {
    const live = {
      DomainName: APEX,
      SubjectAlternativeNames: [APEX, ALT],
      KeyAlgorithm: 'RSA_2048',
      Tags: [],
    };
    const revert = { desiredFromAwsReadback: true } as const;

    it('announces no write-only fill of DomainValidationOptions for a fromDns(zone) certificate', () => {
      // The names `runRevert` prints as "fills in the template's write-only
      // fields of <key>" (revert.ts), built exactly as it builds them: the
      // HostedZoneId is schema write-only, and the read now holds the list.
      const aws = { ...live, ValidationMethod: 'DNS', DomainValidationOptions: [{ DomainName: APEX }, { DomainName: ALT }] };
      const names = (unknown: string[]): string[] =>
        sdkRevertWriteOnlyNames(
          declaredDns,
          aws,
          sdkRevertFillPaths(getSettledWriteOnlyPropertyPaths(TYPE), unknown, []),
          declaredDns
        );

      expect(names(provider.getDriftUnknownPaths(TYPE, declaredDns))).toEqual([]);
      // Control: declaring the member unknown is what made the line print.
      expect(names(['DomainValidationOptions.*.HostedZoneId'])).toEqual(['DomainValidationOptions']);
    });

    it('refuses a ValidationMethod revert before any AWS call', async () => {
      const update = provider.update(
        'Cert',
        ARN,
        TYPE,
        { ...live, ValidationMethod: 'DNS' },
        { ...live, ValidationMethod: 'EMAIL' },
        revert
      );

      await expect(update).rejects.toBeInstanceOf(ResourceUpdateNotSupportedError);
      await expect(update).rejects.toThrow(/ValidationMethod differs/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('refuses a DomainValidationOptions revert before any AWS call', async () => {
      const update = provider.update(
        'Cert',
        ARN,
        TYPE,
        { ...live, DomainValidationOptions: [{ DomainName: APEX, ValidationDomain: 'example.com' }] },
        { ...live, DomainValidationOptions: [{ DomainName: APEX, ValidationDomain: APEX }] },
        revert
      );

      await expect(update).rejects.toBeInstanceOf(ResourceUpdateNotSupportedError);
      await expect(update).rejects.toThrow(/DomainValidationOptions differs/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('reverts another key with both read back unchanged', async () => {
      mockSend.mockResolvedValue({});
      const both = { ValidationMethod: 'DNS', DomainValidationOptions: [{ DomainName: APEX }] };

      await expect(
        provider.update(
          'Cert',
          ARN,
          TYPE,
          { ...live, ...both, Tags: [{ Key: 'k', Value: 'v' }] },
          { ...live, ...both },
          revert
        )
      ).resolves.toMatchObject({ physicalId: ARN, wasReplaced: false });
    });
  });
});
