import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import {
  AddTagsToCertificateCommand,
  DeleteCertificateCommand,
  DescribeCertificateCommand,
  ListTagsForCertificateCommand,
  RemoveTagsFromCertificateCommand,
  RequestCertificateCommand,
  ResourceNotFoundException,
  UpdateCertificateOptionsCommand,
} from '@aws-sdk/client-acm';

const mockSend = vi.fn();
const mockRoute53Send = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    acm: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
    route53: { send: mockRoute53Send },
  }),
}));

// Hoisted so tests can read what the provider actually PRINTED. The validation
// CNAMEs are user-facing output that nothing else observes, and since a failed
// create now deletes the certificate, that output is the user's only copy of
// them -- so it needs a fence like any other behaviour.
const loggerSpy = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = { ...loggerSpy, child: vi.fn(function (this: unknown) { return this; }) };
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
import {
  PASTE_PAYLOADS,
  expectNoCommandBesideDisplay,
  spansThatRun,
  withPasteDir,
} from '../utils/paste-harness.js';
import { resetIdempotencyTokensForTests } from '../../../src/provisioning/providers/idempotency-token.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { prepareRemovalForUpdate } from '../../../src/provisioning/update-removal.js';
import { loadSchemaFixture } from './_property-coverage-utils.js';
import { PROPERTY_COVERAGE_BY_TYPE } from '../../../src/provisioning/property-coverage.generated.js';
import {
  FORGED_CTRL,
  FORGED_QUOTE,
  expectWithheld,
} from './pasteable-aws-command-assert.js';
import { RESOURCE_NOT_FOUND, type ResourceNotFound } from '../../../src/types/resource.js';
/** Narrow a `readCurrentState` result to its property bag; fails on `RESOURCE_NOT_FOUND`. */
function bagOf(
  r: Record<string, unknown> | ResourceNotFound | undefined
): Record<string, unknown> | undefined {
  expect(r).not.toBe(RESOURCE_NOT_FOUND);
  return r as Record<string, unknown> | undefined;
}

const ARN = 'arn:aws:acm:us-east-1:123456789012:certificate/abc123';

function callsOfType(klass: { new (...args: any[]): any }): any[] {
  return mockSend.mock.calls
    .filter((call) => call[0].constructor.name === klass.name)
    .map((call) => call[0]);
}

describe('ACMCertificateProvider', () => {
  let provider: ACMCertificateProvider;
  let originalNoWait: string | undefined;
  let originalPollAttempts: string | undefined;
  let originalPollInterval: string | undefined;

  beforeEach(() => {
    mockSend.mockReset();
    mockRoute53Send.mockReset();
    originalNoWait = process.env['CDKD_NO_WAIT'];
    originalPollAttempts = process.env['CDKD_ACM_POLL_ATTEMPTS'];
    originalPollInterval = process.env['CDKD_ACM_POLL_INTERVAL_MS'];
    // Fast polling so the poll-loop tests don't burn wall-clock.
    process.env['CDKD_ACM_POLL_ATTEMPTS'] = '10';
    process.env['CDKD_ACM_POLL_INTERVAL_MS'] = '50';
    // Default to --no-wait so create() tests don't enter the poll loop unless
    // they explicitly disable.
    process.env['CDKD_NO_WAIT'] = 'true';
    // The token store is module-global and keyed by (scope, region, stack,
    // logical id), so without this a token left in flight by one test would be
    // handed to the next one creating the same logical id -- which is exactly
    // what the "fresh token after a success" test must be able to see.
    resetIdempotencyTokensForTests();
    loggerSpy.info.mockClear();
    loggerSpy.warn.mockClear();
    provider = new ACMCertificateProvider();
  });

  afterEach(() => {
    process.env['CDKD_NO_WAIT'] = originalNoWait ?? '';
    process.env['CDKD_ACM_POLL_ATTEMPTS'] = originalPollAttempts ?? '';
    process.env['CDKD_ACM_POLL_INTERVAL_MS'] = originalPollInterval ?? '';
    if (!originalNoWait) delete process.env['CDKD_NO_WAIT'];
    if (!originalPollAttempts) delete process.env['CDKD_ACM_POLL_ATTEMPTS'];
    if (!originalPollInterval) delete process.env['CDKD_ACM_POLL_INTERVAL_MS'];
  });

  describe('create', () => {
    it('requests a certificate with the minimal property set and returns the ARN as physicalId', async () => {
      mockSend.mockResolvedValueOnce({ CertificateArn: ARN });

      const result = await provider.create('MyCert', 'AWS::CertificateManager::Certificate', {
        DomainName: 'example.com',
      });

      expect(result.physicalId).toBe(ARN);
      expect(result.attributes).toEqual({ Arn: ARN, CertificateArn: ARN });
      const req = callsOfType(RequestCertificateCommand)[0].input;
      expect(req.DomainName).toBe('example.com');
      expect(req.ValidationMethod).toBeUndefined();
    });

    it('forwards every supported property to RequestCertificate', async () => {
      mockSend.mockResolvedValueOnce({ CertificateArn: ARN });

      await provider.create('MyCert', 'AWS::CertificateManager::Certificate', {
        DomainName: 'example.com',
        ValidationMethod: 'DNS',
        SubjectAlternativeNames: ['www.example.com', 'api.example.com'],
        DomainValidationOptions: [{ DomainName: 'example.com', ValidationDomain: 'example.com' }],
        KeyAlgorithm: 'RSA_2048',
        CertificateTransparencyLoggingPreference: 'ENABLED',
        CertificateExport: 'ENABLED',
        Tags: [{ Key: 'env', Value: 'test' }],
      });

      const req = callsOfType(RequestCertificateCommand)[0].input;
      expect(req.ValidationMethod).toBe('DNS');
      expect(req.SubjectAlternativeNames).toEqual(['www.example.com', 'api.example.com']);
      expect(req.DomainValidationOptions).toEqual([
        { DomainName: 'example.com', ValidationDomain: 'example.com' },
      ]);
      expect(req.KeyAlgorithm).toBe('RSA_2048');
      expect(req.Options).toEqual({
        CertificateTransparencyLoggingPreference: 'ENABLED',
        Export: 'ENABLED',
      });
      expect(req.Tags).toEqual([{ Key: 'env', Value: 'test' }]);
      // Not declared, so not sent: a plain certificate is not an N2 one.
      expect('RootHierarchyType' in req).toBe(false);
      expect('CertificateUsage' in req).toBe(false);
    });

    it('forwards an Amazon N2 RootHierarchyType and CertificateUsage (go-to-k/cdkd#6799)', async () => {
      mockSend.mockResolvedValueOnce({ CertificateArn: ARN });

      await provider.create('MyCert', 'AWS::CertificateManager::Certificate', {
        DomainName: 'example.com',
        ValidationMethod: 'DNS',
        RootHierarchyType: 'N2_SFG2_AMAZON_MANAGED',
        CertificateUsage: 'CLIENT_AUTH_ONLY',
      });

      const req = callsOfType(RequestCertificateCommand)[0].input;
      expect(req.RootHierarchyType).toBe('N2_SFG2_AMAZON_MANAGED');
      expect(req.CertificateUsage).toBe('CLIENT_AUTH_ONLY');
    });

    it('strips CDK-only HostedZoneId from DomainValidationOptions (ACM SDK rejects it)', async () => {
      mockSend.mockResolvedValueOnce({ CertificateArn: ARN });

      await provider.create('MyCert', 'AWS::CertificateManager::Certificate', {
        DomainName: 'example.com',
        DomainValidationOptions: [
          { DomainName: 'example.com', HostedZoneId: 'Z123', ValidationDomain: 'example.com' },
        ],
      });

      const req = callsOfType(RequestCertificateCommand)[0].input;
      expect(req.DomainValidationOptions).toEqual([
        { DomainName: 'example.com', ValidationDomain: 'example.com' },
      ]);
    });

    it('sends no DomainValidationOptions for DNS validation by hosted zone (no ValidationDomain)', async () => {
      mockSend.mockResolvedValueOnce({ CertificateArn: ARN });

      // The shape the CDK writes for `CertificateValidation.fromDns(hostedZone)`.
      await provider.create('MyCert', 'AWS::CertificateManager::Certificate', {
        DomainName: 'example.com',
        ValidationMethod: 'DNS',
        DomainValidationOptions: [{ DomainName: 'example.com', HostedZoneId: 'Z123' }],
      });

      const req = callsOfType(RequestCertificateCommand)[0].input;
      expect(req.ValidationMethod).toBe('DNS');
      expect(req).not.toHaveProperty('DomainValidationOptions');
    });

    it('keeps only the entries that carry a ValidationDomain', async () => {
      mockSend.mockResolvedValueOnce({ CertificateArn: ARN });

      await provider.create('MyCert', 'AWS::CertificateManager::Certificate', {
        DomainName: 'example.com',
        SubjectAlternativeNames: ['www.example.com'],
        ValidationMethod: 'EMAIL',
        DomainValidationOptions: [
          { DomainName: 'example.com', ValidationDomain: 'example.com' },
          { DomainName: 'www.example.com', HostedZoneId: 'Z123' },
        ],
      });

      const req = callsOfType(RequestCertificateCommand)[0].input;
      expect(req.DomainValidationOptions).toEqual([
        { DomainName: 'example.com', ValidationDomain: 'example.com' },
      ]);
    });

    it('sends no DomainValidationOptions when the list is empty', async () => {
      mockSend.mockResolvedValueOnce({ CertificateArn: ARN });

      await provider.create('MyCert', 'AWS::CertificateManager::Certificate', {
        DomainName: 'example.com',
        DomainValidationOptions: [],
      });

      expect(callsOfType(RequestCertificateCommand)[0].input).not.toHaveProperty(
        'DomainValidationOptions'
      );
    });

    it('throws when DomainName is missing', async () => {
      await expect(
        provider.create('MyCert', 'AWS::CertificateManager::Certificate', {})
      ).rejects.toThrow(/DomainName is required/);
    });

    it('polls until ISSUED when --no-wait is not set', async () => {
      process.env['CDKD_NO_WAIT'] = '';
      mockSend.mockResolvedValueOnce({ CertificateArn: ARN });
      // First poll: PENDING_VALIDATION (logs validation options).
      mockSend.mockResolvedValueOnce({
        Certificate: {
          Status: 'PENDING_VALIDATION',
          DomainValidationOptions: [
            {
              DomainName: 'example.com',
              ValidationMethod: 'DNS',
              ResourceRecord: { Name: '_x.example.com.', Type: 'CNAME', Value: '_y.acm-validations.aws.' },
            },
          ],
        },
      });
      // Second poll: ISSUED.
      mockSend.mockResolvedValueOnce({ Certificate: { Status: 'ISSUED' } });

      const result = await provider.create('MyCert', 'AWS::CertificateManager::Certificate', {
        DomainName: 'example.com',
        ValidationMethod: 'DNS',
      });

      expect(result.physicalId).toBe(ARN);
      const describes = callsOfType(DescribeCertificateCommand);
      expect(describes).toHaveLength(2);
    });

    describe('DNS validation record for a HostedZoneId (as CloudFormation writes it)', () => {
      const ZONE = 'Z0123456789ABC';
      const record = (domain: string) => ({
        DomainName: domain,
        ValidationMethod: 'DNS',
        ResourceRecord: {
          Name: `_x.${domain}.`,
          Type: 'CNAME',
          Value: `_y.${domain}.acm-validations.aws.`,
        },
      });
      const pending = (...options: unknown[]) => ({
        Certificate: { Status: 'PENDING_VALIDATION', DomainValidationOptions: options },
      });
      /** ACM answers: RequestCertificate, each describe in turn (the last repeats), Delete. */
      const wireAcm = (...describes: unknown[]) => {
        let i = 0;
        mockSend.mockImplementation((cmd: { constructor: { name: string } }) => {
          const name = cmd.constructor.name;
          if (name === 'RequestCertificateCommand') return Promise.resolve({ CertificateArn: ARN });
          if (name === 'DescribeCertificateCommand') {
            return Promise.resolve(describes[Math.min(i++, describes.length - 1)]);
          }
          return Promise.resolve({});
        });
        mockRoute53Send.mockResolvedValue({});
      };
      const props = (extra: Record<string, unknown> = {}) => ({
        DomainName: 'example.com',
        ValidationMethod: 'DNS',
        DomainValidationOptions: [{ DomainName: 'example.com', HostedZoneId: ZONE }],
        ...extra,
      });
      const printed = () => loggerSpy.info.mock.calls.map((call) => String(call[0])).join('\n');

      beforeEach(() => {
        process.env['CDKD_NO_WAIT'] = '';
      });

      it('UPSERTs the CNAME ACM returns into the zone, once, and does not ask the user to add it', async () => {
        wireAcm(pending(record('example.com')), pending(record('example.com')), {
          Certificate: { Status: 'ISSUED' },
        });

        await provider.create('MyCert', 'AWS::CertificateManager::Certificate', props());

        expect(mockRoute53Send).toHaveBeenCalledTimes(1);
        const input = mockRoute53Send.mock.calls[0][0].input;
        expect(input.HostedZoneId).toBe(ZONE);
        expect(input.ChangeBatch.Changes).toEqual([
          {
            Action: 'UPSERT',
            ResourceRecordSet: {
              Name: '_x.example.com.',
              Type: 'CNAME',
              TTL: 300,
              ResourceRecords: [{ Value: '_y.example.com.acm-validations.aws.' }],
            },
          },
        ]);
        expect(printed()).toContain('Wrote DNS validation record _x.example.com.');
        expect(printed()).not.toContain('Add the following DNS records');
      });

      it('waits for the poll that carries the record before writing', async () => {
        wireAcm(pending({ DomainName: 'example.com', ValidationMethod: 'DNS' }), pending(record('example.com')), {
          Certificate: { Status: 'ISSUED' },
        });

        await provider.create('MyCert', 'AWS::CertificateManager::Certificate', props());

        expect(mockRoute53Send).toHaveBeenCalledTimes(1);
      });

      it('writes one record per domain that names a zone and shows the rest to the user', async () => {
        wireAcm(
          pending(record('example.com'), record('www.example.com')),
          { Certificate: { Status: 'ISSUED' } }
        );

        await provider.create(
          'MyCert',
          'AWS::CertificateManager::Certificate',
          props({
            SubjectAlternativeNames: ['www.example.com'],
            DomainValidationOptions: [{ DomainName: 'example.com', HostedZoneId: ZONE }],
          })
        );

        expect(mockRoute53Send).toHaveBeenCalledTimes(1);
        const written = mockRoute53Send.mock.calls[0][0].input;
        expect(written.HostedZoneId).toBe(ZONE);
        expect(written.ChangeBatch.Changes[0].ResourceRecordSet.Name).toBe('_x.example.com.');
        expect(printed()).toContain('_x.www.example.com.');
        expect(printed()).not.toContain('_x.example.com. with value');
      });

      it('writes a record name shared by two zoned domains once (apex and wildcard)', async () => {
        const shared = (domain: string) => ({
          DomainName: domain,
          ValidationMethod: 'DNS',
          ResourceRecord: { Name: '_x.example.com.', Type: 'CNAME', Value: '_y.acm-validations.aws.' },
        });
        wireAcm(pending(shared('example.com'), shared('*.example.com')), {
          Certificate: { Status: 'ISSUED' },
        });

        await provider.create(
          'MyCert',
          'AWS::CertificateManager::Certificate',
          props({
            SubjectAlternativeNames: ['*.example.com'],
            DomainValidationOptions: [
              { DomainName: 'example.com', HostedZoneId: ZONE },
              { DomainName: '*.example.com', HostedZoneId: ZONE },
            ],
          })
        );

        expect(mockRoute53Send).toHaveBeenCalledTimes(1);
      });

      it('makes no Route 53 call when no entry has a HostedZoneId, and still prints the record', async () => {
        wireAcm(pending(record('example.com')), { Certificate: { Status: 'ISSUED' } });

        await provider.create(
          'MyCert',
          'AWS::CertificateManager::Certificate',
          props({ DomainValidationOptions: undefined })
        );

        expect(mockRoute53Send).not.toHaveBeenCalled();
        expect(printed()).toContain('Add the following DNS records');
      });

      it('makes no Route 53 call when the validation method is not DNS', async () => {
        wireAcm(pending(record('example.com')), { Certificate: { Status: 'ISSUED' } });

        await provider.create(
          'MyCert',
          'AWS::CertificateManager::Certificate',
          props({ ValidationMethod: 'EMAIL' })
        );

        expect(mockRoute53Send).not.toHaveBeenCalled();
      });

      it('makes no Route 53 call under --no-wait', async () => {
        process.env['CDKD_NO_WAIT'] = 'true';
        wireAcm(pending(record('example.com')));

        await provider.create('MyCert', 'AWS::CertificateManager::Certificate', props());

        expect(mockRoute53Send).not.toHaveBeenCalled();
      });

      it('fails the create, names the permission, and retires the certificate when the write is refused', async () => {
        wireAcm(pending(record('example.com')));
        mockRoute53Send.mockRejectedValue(
          // Shaped like an SDK error, whose summary is reduced to the code: the
          // message does not name the permission, so only the provider's own
          // suffix can.
          Object.assign(new Error('Access denied'), {
            name: 'AccessDenied',
            $fault: 'client',
            $metadata: { httpStatusCode: 403 },
          })
        );

        const error = await provider
          .create('MyCert', 'AWS::CertificateManager::Certificate', props())
          .catch((e: unknown) => e);

        expect(error).toBeInstanceOf(ProvisioningError);
        expect((error as Error).message).toContain(
          'The caller needs route53:ChangeResourceRecordSets on that zone.'
        );
        expect(callsOfType(DeleteCertificateCommand)).toHaveLength(1);
        expect(mockRoute53Send).toHaveBeenCalledTimes(1);
      });

      it('leaves the record in place when the certificate is deleted', async () => {
        mockSend.mockResolvedValue({});
        await provider.delete('MyCert', ARN, 'AWS::CertificateManager::Certificate', props());

        expect(mockRoute53Send).not.toHaveBeenCalled();
      });
    });

    it('throws on terminal validation failure (VALIDATION_TIMED_OUT)', async () => {
      process.env['CDKD_NO_WAIT'] = '';
      mockSend.mockResolvedValueOnce({ CertificateArn: ARN });
      mockSend.mockResolvedValueOnce({
        Certificate: { Status: 'VALIDATION_TIMED_OUT' },
      });

      await expect(
        provider.create('MyCert', 'AWS::CertificateManager::Certificate', {
          DomainName: 'example.com',
          ValidationMethod: 'DNS',
        })
      ).rejects.toThrow(/VALIDATION_TIMED_OUT/);
    });

    it('names the FailureReason enum in a terminal-status message (go-to-k/cdkd#7864)', async () => {
      process.env['CDKD_NO_WAIT'] = '';
      mockSend.mockResolvedValueOnce({ CertificateArn: ARN });
      mockSend.mockResolvedValueOnce({
        Certificate: { Status: 'FAILED', FailureReason: 'CAA_ERROR' },
      });

      await expect(
        provider.create('MyCert', 'AWS::CertificateManager::Certificate', {
          DomainName: 'example.com',
          ValidationMethod: 'DNS',
        })
      ).rejects.toThrow(/entered terminal status FAILED during validation \(FailureReason CAA_ERROR\)\./);
    });

    it.each(['FAILED', 'INACTIVE', 'REVOKED', 'EXPIRED'] as const)(
      'throws when status is terminal: %s',
      async (status) => {
        process.env['CDKD_NO_WAIT'] = '';
        mockSend.mockResolvedValueOnce({ CertificateArn: ARN });
        mockSend.mockResolvedValueOnce({ Certificate: { Status: status } });

        await expect(
          provider.create('MyCert', 'AWS::CertificateManager::Certificate', {
            DomainName: 'example.com',
            ValidationMethod: 'DNS',
          })
        ).rejects.toThrow(new RegExp(status));
      }
    );

    it('throws "did not reach ISSUED" when polling cap exhausts', async () => {
      process.env['CDKD_NO_WAIT'] = '';
      // maxPollAttempts=10 was set in beforeEach. Feed PENDING_VALIDATION 11+ times.
      mockSend.mockResolvedValueOnce({ CertificateArn: ARN });
      for (let i = 0; i < 12; i++) {
        mockSend.mockResolvedValueOnce({
          Certificate: { Status: 'PENDING_VALIDATION', DomainValidationOptions: [] },
        });
      }

      await expect(
        provider.create('MyCert', 'AWS::CertificateManager::Certificate', {
          DomainName: 'example.com',
          ValidationMethod: 'DNS',
        })
      ).rejects.toThrow(/did not reach ISSUED/);
    });
  });

  it('names no payload logical id or ARN beside --resource-timeout on the ISSUED-wait refusal, and quotes its hole (go-to-k/cdkd#4295)', async () => {
    process.env['CDKD_NO_WAIT'] = '';
    const refusal = async (logicalId: string, arn: string): Promise<string> => {
      mockSend.mockReset();
      mockSend.mockResolvedValueOnce({ CertificateArn: arn });
      for (let i = 0; i < 12; i++) {
        mockSend.mockResolvedValueOnce({
          Certificate: { Status: 'PENDING_VALIDATION', DomainValidationOptions: [] },
        });
      }
      const err: unknown = await provider
        .create(logicalId, 'AWS::CertificateManager::Certificate', {
          DomainName: 'example.com',
          ValidationMethod: 'DNS',
        })
        .then(
          () => undefined,
          (e: unknown) => e
        );
      expect(err, `${logicalId} ${arn}`).toBeInstanceOf(Error);
      const message = (err as Error).message;
      expect(message).toContain('did not reach ISSUED');
      expect(message).toContain(
        "--resource-timeout AWS::CertificateManager::Certificate='<duration>', or the engine"
      );
      return message;
    };
    for (const { value } of PASTE_PAYLOADS) {
      const byId = await refusal(value, ARN);
      const byArn = await refusal('MyCert', `${ARN}${value}`);
      expect(byId, value).toContain(`ACM certificate a logical id that is not a plain identifier (${ARN})`);
      expect(byArn, value).toContain('ACM certificate MyCert (not shown: it is not a plain identifier) did not');
      // The survivor note joins the same line when the cleanup delete fails,
      // and it names the ARN too.
      mockSend.mockReset();
      mockSend.mockResolvedValueOnce({ CertificateArn: `${ARN}${value}` });
      // Exactly the 10-attempt poll cap, so the next call is the delete.
      for (let i = 0; i < 10; i++) {
        mockSend.mockResolvedValueOnce({
          Certificate: { Status: 'PENDING_VALIDATION', DomainValidationOptions: [] },
        });
      }
      mockSend.mockRejectedValue(new Error('AccessDenied: acm:DeleteCertificate'));
      const survivor = await provider
        .create('MyCert', 'AWS::CertificateManager::Certificate', {
          DomainName: 'example.com',
          ValidationMethod: 'DNS',
        })
        .then(
          () => '',
          (e: unknown) => (e as Error).message
        );
      expect(survivor, value).toContain(
        'The certificate (not shown: it is not a plain identifier) this attempt created could NOT be deleted'
      );
      withPasteDir((dir) => {
        for (const message of [byId, byArn, survivor]) {
          expectNoCommandBesideDisplay(message, value);
          expect(spansThatRun(message, dir), `${value}: ${message}`).toEqual([]);
        }
      });
    }
  }, 120_000);

  // Issue #2169: before this, a create whose ISSUED wait failed threw the ARN
  // away inside a message string. The certificate stayed in AWS with nothing
  // naming it -- absent from state, so `cdkd destroy` could not reach it -- and
  // every retry requested another one.
  describe('create: a failed create leaves no certificate behind (#2169)', () => {
    /** Primes RequestCertificate + enough PENDING polls to exhaust the cap. */
    function primeTimeout(): void {
      mockSend.mockResolvedValueOnce({ CertificateArn: ARN });
      for (let i = 0; i < 10; i++) {
        mockSend.mockResolvedValueOnce({
          Certificate: { Status: 'PENDING_VALIDATION', DomainValidationOptions: [] },
        });
      }
    }
    const PROPS = { DomainName: 'example.com', ValidationMethod: 'DNS' };

    it('deletes the certificate it requested when the ISSUED wait exhausts', async () => {
      process.env['CDKD_NO_WAIT'] = '';
      primeTimeout();
      mockSend.mockResolvedValueOnce({}); // DeleteCertificate

      await expect(
        provider.create('MyCert', 'AWS::CertificateManager::Certificate', PROPS)
      ).rejects.toThrow(/did not reach ISSUED/);

      const deletes = callsOfType(DeleteCertificateCommand);
      expect(deletes).toHaveLength(1);
      expect(deletes[0].input.CertificateArn).toBe(ARN);
    });

    it('deletes it when the wait ends on a terminal status too', async () => {
      process.env['CDKD_NO_WAIT'] = '';
      mockSend.mockResolvedValueOnce({ CertificateArn: ARN });
      mockSend.mockResolvedValueOnce({ Certificate: { Status: 'VALIDATION_TIMED_OUT' } });
      mockSend.mockResolvedValueOnce({}); // DeleteCertificate

      await expect(
        provider.create('MyCert', 'AWS::CertificateManager::Certificate', PROPS)
      ).rejects.toThrow(/VALIDATION_TIMED_OUT/);

      expect(callsOfType(DeleteCertificateCommand)[0].input.CertificateArn).toBe(ARN);
    });

    it('carries the requested ARN out on the error as physicalId, not only in the message', async () => {
      // The reporter's own ask. Kept even though the certificate is now
      // deleted: `physicalId` is the machine-readable half of the answer, and
      // the one field that still names the certificate when the cleanup
      // FAILED. (It is not consumed by any generic failed-CREATE handling --
      // the only reader in the repo is `cleanupFailedCreateRemnant`, which is
      // Cloud-Control-only.)
      process.env['CDKD_NO_WAIT'] = '';
      primeTimeout();
      mockSend.mockResolvedValueOnce({});

      const error = await provider
        .create('MyCert', 'AWS::CertificateManager::Certificate', PROPS)
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ProvisioningError);
      expect((error as ProvisioningError).physicalId).toBe(ARN);
      expect((error as ProvisioningError).resourceType).toBe(
        'AWS::CertificateManager::Certificate'
      );
      // The wait's OWN message must survive untouched. Without this, reverting
      // `waitForCertificateIssued` to a plain `Error` still passes everything
      // above: the outer catch would wrap it into a `ProvisioningError` that is
      // still the right class, still carries this `physicalId`, and still
      // contains "did not reach ISSUED" as a substring. This is the only
      // assertion that tells the pass-through apart from the re-wrap.
      expect((error as Error).message).not.toMatch(/^Failed to create ACM certificate/);
    });

    it('carries the ARN on a NON-cdkd failure after the request too', async () => {
      // The assertion above only exercises the pass-through branch: the wait's
      // own error is already a `ProvisioningError` carrying the ARN, so it
      // would pass even if `create()`'s own wrap still dropped it (which it
      // did before #2169). This drives a RAW AWS failure after
      // `RequestCertificate` has answered, which is the only path through that
      // wrap.
      process.env['CDKD_NO_WAIT'] = '';
      mockSend.mockResolvedValueOnce({ CertificateArn: ARN });
      mockSend.mockRejectedValueOnce(new Error('DescribeCertificate exploded'));
      mockSend.mockResolvedValueOnce({}); // DeleteCertificate

      const error = await provider
        .create('MyCert', 'AWS::CertificateManager::Certificate', PROPS)
        .catch((e: unknown) => e);

      expect((error as Error).message).toMatch(/Failed to create ACM certificate MyCert/);
      expect((error as ProvisioningError).physicalId).toBe(ARN);
      // ...and the certificate that raw failure left behind is still retired.
      expect(callsOfType(DeleteCertificateCommand)[0].input.CertificateArn).toBe(ARN);
    });

    it('deletes NOTHING when the failure happened before AWS returned an ARN', async () => {
      // Polarity twin. A rejected RequestCertificate created no certificate, so
      // a cleanup here would be a delete aimed at nothing -- or, with a
      // different id source, at something else.
      process.env['CDKD_NO_WAIT'] = '';
      mockSend.mockRejectedValueOnce(new Error('InvalidDomainValidationOptionsException'));

      const error = await provider
        .create('MyCert', 'AWS::CertificateManager::Certificate', PROPS)
        .catch((e: unknown) => e);

      expect(callsOfType(DeleteCertificateCommand)).toHaveLength(0);
      expect((error as ProvisioningError).physicalId).toBeUndefined();
    });

    it('does not delete anything when the create SUCCEEDS', async () => {
      process.env['CDKD_NO_WAIT'] = '';
      mockSend.mockResolvedValueOnce({ CertificateArn: ARN });
      mockSend.mockResolvedValueOnce({ Certificate: { Status: 'ISSUED' } });

      const result = await provider.create(
        'MyCert',
        'AWS::CertificateManager::Certificate',
        PROPS
      );

      expect(result.physicalId).toBe(ARN);
      expect(callsOfType(DeleteCertificateCommand)).toHaveLength(0);
    });

    it('names no payload logical id or ARN beside the survivor note aws command on the terminal-status and raw-failure arms (go-to-k/cdkd#4295)', async () => {
      process.env['CDKD_NO_WAIT'] = '';
      const failed = async (logicalId: string, arn: string, arm: 'terminal' | 'raw'): Promise<string> => {
        mockSend.mockReset();
        mockSend.mockResolvedValueOnce({ CertificateArn: arn });
        if (arm === 'terminal') {
          mockSend.mockResolvedValueOnce({ Certificate: { Status: 'FAILED', DomainValidationOptions: [] } });
        } else {
          mockSend.mockRejectedValueOnce(new Error('DescribeCertificate exploded'));
        }
        mockSend.mockRejectedValue(new Error('AccessDenied: acm:DeleteCertificate'));
        const message = await provider
          .create(logicalId, 'AWS::CertificateManager::Certificate', PROPS)
          .then(
            () => '',
            (e: unknown) => (e as Error).message
          );
        expect(message, `${arm} ${logicalId}`).toContain('could NOT be deleted');
        return message;
      };
      for (const { value } of PASTE_PAYLOADS) {
        const messages = [
          await failed(value, ARN, 'terminal'),
          await failed('MyCert', `${ARN}${value}`, 'terminal'),
          await failed(value, ARN, 'raw'),
        ];
        expect(messages[0], value).toContain(
          `ACM certificate a logical id that is not a plain identifier (${ARN}) entered terminal status FAILED`
        );
        expect(messages[1], value).toContain(
          'ACM certificate MyCert (not shown: it is not a plain identifier) entered terminal status'
        );
        expect(messages[2], value).toContain(
          'Failed to create ACM certificate a logical id that is not a plain identifier:'
        );
        withPasteDir((dir) => {
          for (const message of messages) {
            expectNoCommandBesideDisplay(message, value);
            expect(spansThatRun(message, dir), `${value}: ${message}`).toEqual([]);
          }
        });
      }
    }, 120_000);

    it('surfaces the survivor when the cleanup delete itself fails', async () => {
      // A cleanup that cannot retire the certificate must say so IN the error
      // the user sees -- a warn line alone is the thing they scroll past -- and
      // must not replace the original diagnosis.
      process.env['CDKD_NO_WAIT'] = '';
      primeTimeout();
      mockSend.mockRejectedValueOnce(new Error('ThrottlingException'));

      const message = await provider
        .create('MyCert', 'AWS::CertificateManager::Certificate', PROPS)
        .catch((e: unknown) => (e as Error).message);

      expect(message).toMatch(/did not reach ISSUED/);
      expect(message).toMatch(/could NOT be deleted/);
      expect(message).toContain(`aws acm delete-certificate --certificate-arn ${ARN}`);
      // A plain ARN is still named in the note's prose (go-to-k/cdkd#4295).
      expect(message).toContain(`The certificate ${ARN} this attempt created could NOT be deleted`);
      // Not wrapped in backticks: a copy including them runs as command
      // substitution (#3136).
      expect(message).not.toContain('`aws acm');
    });

    // Issue #3136: the ARN (AWS-minted, off the RequestCertificate response)
    // and the region parsed out of it route through `pasteableAwsCommand`,
    // which withholds a value holding a shell-active character
    // (go-to-k/cdkd#3950) as it does one holding a control byte.
    it.each([
      ['a shell-active character', `${ARN}${FORGED_QUOTE}`],
      ['a control byte', `${ARN}${FORGED_CTRL}`],
    ])('the survivor note command is withheld for a forged certificate ARN carrying %s', async (_label, arn) => {
      process.env['CDKD_NO_WAIT'] = '';
      mockSend.mockResolvedValueOnce({ CertificateArn: arn });
      for (let i = 0; i < 10; i++) {
        mockSend.mockResolvedValueOnce({
          Certificate: { Status: 'PENDING_VALIDATION', DomainValidationOptions: [] },
        });
      }
      mockSend.mockRejectedValueOnce(new Error('ThrottlingException'));

      const message = await provider
        .create('MyCert', 'AWS::CertificateManager::Certificate', PROPS)
        .then(
          () => '',
          (e: unknown) => (e as Error).message
        );

      expect(message).toMatch(/could NOT be deleted/);
      expectWithheld(message, 'aws acm delete-certificate');
    });

    it('appends the survivor note on the NON-cdkd path too', async () => {
      // The other polarity of the survivor test: that one drives the wait's own
      // `ProvisioningError` (the pass-through arm), this one drives a raw AWS
      // failure through `create()`'s own wrap. They are different concatenation
      // sites and only one of them was covered.
      process.env['CDKD_NO_WAIT'] = '';
      mockSend.mockResolvedValueOnce({ CertificateArn: ARN });
      mockSend.mockRejectedValueOnce(new Error('DescribeCertificate exploded'));
      mockSend.mockRejectedValueOnce(new Error('ThrottlingException'));

      const error = await provider
        .create('MyCert', 'AWS::CertificateManager::Certificate', PROPS)
        .catch((e: unknown) => e);

      expect((error as Error).message).toMatch(/Failed to create ACM certificate MyCert/);
      expect((error as Error).message).toMatch(/could NOT be deleted/);
      expect((error as ProvisioningError).physicalId).toBe(ARN);
    });

    it('keeps the raw AWS cleanup error OUT of the thrown message', async () => {
      // `isRetryableTransientError` substring-matches the THROWN message against
      // the transient-error table, so an AWS cleanup error carrying one of those
      // phrases would re-classify a terminal create failure as retryable — and
      // the engine would then re-enter `create()`. `does not exist` is a real
      // entry in that table.
      process.env['CDKD_NO_WAIT'] = '';
      primeTimeout();
      mockSend.mockRejectedValueOnce(new Error('The bucket does not exist'));

      const message = await provider
        .create('MyCert', 'AWS::CertificateManager::Certificate', PROPS)
        .catch((e: unknown) => (e as Error).message);

      expect(message).toMatch(/could NOT be deleted/);
      expect(message).not.toContain('does not exist');
    });

    it('releases the token when the cleanup found the certificate already gone', async () => {
      // Same hazard as the successful-delete case: the certificate is not there,
      // so a retry answered with that ARN would be answered with nothing.
      process.env['CDKD_NO_WAIT'] = '';
      primeTimeout();
      mockSend.mockRejectedValueOnce(
        new ResourceNotFoundException({ message: 'not found', $metadata: {} })
      );
      await expect(
        provider.create('MyCert', 'AWS::CertificateManager::Certificate', PROPS)
      ).rejects.toThrow();

      mockSend.mockResolvedValueOnce({ CertificateArn: ARN });
      process.env['CDKD_NO_WAIT'] = 'true';
      await provider.create('MyCert', 'AWS::CertificateManager::Certificate', PROPS);

      const tokens = callsOfType(RequestCertificateCommand).map(
        (c) => c.input.IdempotencyToken as string
      );
      expect(tokens[1]).not.toBe(tokens[0]);
    });

    it('recognises a not-found that kept its NAME but lost its SDK class', async () => {
      process.env['CDKD_NO_WAIT'] = '';
      primeTimeout();
      const wrapped = new Error('Could not find certificate');
      wrapped.name = 'ResourceNotFoundException';
      mockSend.mockRejectedValueOnce(wrapped);

      const message = await provider
        .create('MyCert', 'AWS::CertificateManager::Certificate', PROPS)
        .catch((e: unknown) => (e as Error).message);

      // Positive marker first: a bare negative assertion passes under ANY
      // unrelated early failure, so it has to be pinned to the run that
      // actually reached the cleanup.
      expect(message).toMatch(/did not reach ISSUED/);
      expect(message).not.toMatch(/could NOT be deleted/);
    });

    it('treats a not-found on the cleanup as already gone, with no survivor note', async () => {
      process.env['CDKD_NO_WAIT'] = '';
      primeTimeout();
      mockSend.mockRejectedValueOnce(
        new ResourceNotFoundException({ message: 'not found', $metadata: {} })
      );

      const message = await provider
        .create('MyCert', 'AWS::CertificateManager::Certificate', PROPS)
        .catch((e: unknown) => (e as Error).message);

      expect(message).toMatch(/did not reach ISSUED/);
      expect(message).not.toMatch(/could NOT be deleted/);
    });

    it('prints the validation CNAMEs on a LATER poll when the first one has none yet', async () => {
      // The first `DescribeCertificate` fires seconds after `RequestCertificate`
      // and ACM commonly answers it with `DomainValidationOptions` that have no
      // `ResourceRecord` yet. Latching on the CALL rather than on having
      // printed a record meant the header went out with nothing under it and
      // every later poll was suppressed -- so the CNAMEs were never shown.
      // Survivable while the certificate outlived the deploy; a dead end now
      // that a failed create deletes it.
      process.env['CDKD_NO_WAIT'] = '';
      mockSend.mockResolvedValueOnce({ CertificateArn: ARN });
      // Poll 1: options present, ResourceRecord absent.
      mockSend.mockResolvedValueOnce({
        Certificate: {
          Status: 'PENDING_VALIDATION',
          DomainValidationOptions: [{ DomainName: 'example.com', ValidationMethod: 'DNS' }],
        },
      });
      // Poll 2: AWS has filled it in.
      mockSend.mockResolvedValueOnce({
        Certificate: {
          Status: 'PENDING_VALIDATION',
          DomainValidationOptions: [
            {
              DomainName: 'example.com',
              ValidationMethod: 'DNS',
              ResourceRecord: { Type: 'CNAME', Name: '_abc.example.com.', Value: '_def.acm.aws.' },
            },
          ],
        },
      });
      mockSend.mockResolvedValueOnce({ Certificate: { Status: 'ISSUED' } });

      await provider.create('MyCert', 'AWS::CertificateManager::Certificate', PROPS);

      const printed = loggerSpy.info.mock.calls.map((c) => String(c[0])).join('\n');
      expect(printed).toContain('_abc.example.com.');
      expect(printed).toContain('_def.acm.aws.');
      // ...and the record-less poll printed no bare header claiming otherwise.
      const headers = loggerSpy.info.mock.calls.filter((c) =>
        String(c[0]).includes('Add the following DNS records')
      );
      expect(headers).toHaveLength(1);
    });

    it('keeps printing until EVERY domain has its record, not just the first', async () => {
      // A SAN certificate gets one DomainValidationOptions entry per domain and
      // ACM fills their ResourceRecords independently. Latching after any
      // successful print shows domain A's CNAME and hides domain B's forever --
      // the same dead end one level down, and unrecoverable now that the
      // certificate is deleted.
      process.env['CDKD_NO_WAIT'] = '';
      const recordFor = (d: string) => ({
        DomainName: d,
        ValidationMethod: 'DNS',
        ResourceRecord: { Type: 'CNAME', Name: `_x.${d}.`, Value: `_y.${d}.acm.aws.` },
      });
      mockSend.mockResolvedValueOnce({ CertificateArn: ARN });
      // Poll 1: only the apex has a record.
      mockSend.mockResolvedValueOnce({
        Certificate: {
          Status: 'PENDING_VALIDATION',
          DomainValidationOptions: [
            recordFor('example.com'),
            { DomainName: 'www.example.com', ValidationMethod: 'DNS' },
          ],
        },
      });
      // Poll 2: AWS has filled in the SAN too.
      mockSend.mockResolvedValueOnce({
        Certificate: {
          Status: 'PENDING_VALIDATION',
          DomainValidationOptions: [recordFor('example.com'), recordFor('www.example.com')],
        },
      });
      mockSend.mockResolvedValueOnce({ Certificate: { Status: 'ISSUED' } });

      await provider.create('MyCert', 'AWS::CertificateManager::Certificate', PROPS);

      const printed = loggerSpy.info.mock.calls.map((c) => String(c[0])).join('\n');
      expect(printed).toContain('_x.example.com.');
      expect(printed).toContain('_x.www.example.com.');
    });

    it('does not re-print the same records on every poll', async () => {
      // The other half of dropping the latch: identical content must not be
      // repeated once per 10s poll.
      process.env['CDKD_NO_WAIT'] = '';
      const opts = {
        Status: 'PENDING_VALIDATION',
        DomainValidationOptions: [
          {
            DomainName: 'example.com',
            ValidationMethod: 'DNS',
            ResourceRecord: { Type: 'CNAME', Name: '_abc.example.com.', Value: '_def.acm.aws.' },
          },
        ],
      };
      mockSend.mockResolvedValueOnce({ CertificateArn: ARN });
      mockSend.mockResolvedValueOnce({ Certificate: opts });
      mockSend.mockResolvedValueOnce({ Certificate: opts });
      mockSend.mockResolvedValueOnce({ Certificate: { Status: 'ISSUED' } });

      await provider.create('MyCert', 'AWS::CertificateManager::Certificate', PROPS);

      const headers = loggerSpy.info.mock.calls.filter((c) =>
        String(c[0]).includes('Add the following DNS records')
      );
      expect(headers).toHaveLength(1);
    });

    it('prints nothing for an EMAIL validation with no addresses yet', async () => {
      // The old printer emitted `confirmation email sent to: <none>`, which
      // counted as "something was shown" and closed the latch over a domain
      // that had nothing to show.
      process.env['CDKD_NO_WAIT'] = '';
      mockSend.mockResolvedValueOnce({ CertificateArn: ARN });
      mockSend.mockResolvedValueOnce({
        Certificate: {
          Status: 'PENDING_VALIDATION',
          DomainValidationOptions: [{ DomainName: 'example.com', ValidationMethod: 'EMAIL' }],
        },
      });
      mockSend.mockResolvedValueOnce({
        Certificate: {
          Status: 'PENDING_VALIDATION',
          DomainValidationOptions: [
            {
              DomainName: 'example.com',
              ValidationMethod: 'EMAIL',
              ValidationEmails: ['admin@example.com'],
            },
          ],
        },
      });
      mockSend.mockResolvedValueOnce({ Certificate: { Status: 'ISSUED' } });

      await provider.create('MyCert', 'AWS::CertificateManager::Certificate', PROPS);

      const printed = loggerSpy.info.mock.calls.map((c) => String(c[0])).join('\n');
      expect(printed).not.toContain('<none>');
      expect(printed).toContain('admin@example.com');
    });

    it('says records were NOT printed when AWS never published any', async () => {
      // The certificate is deleted on the way out, so "add the records printed
      // above" is actively misleading when nothing was printed.
      process.env['CDKD_NO_WAIT'] = '';
      mockSend.mockResolvedValueOnce({ CertificateArn: ARN });
      for (let i = 0; i < 10; i++) {
        mockSend.mockResolvedValueOnce({
          Certificate: {
            Status: 'PENDING_VALIDATION',
            DomainValidationOptions: [{ DomainName: 'example.com', ValidationMethod: 'DNS' }],
          },
        });
      }
      mockSend.mockResolvedValueOnce({});

      const message = await provider
        .create('MyCert', 'AWS::CertificateManager::Certificate', PROPS)
        .catch((e: unknown) => (e as Error).message);

      expect(message).toMatch(/had not published this certificate's validation records/);
      expect(message).not.toMatch(/printed above/);
      // ...and it still names the real lever for waiting longer.
      expect(message).toContain('CDKD_ACM_POLL_ATTEMPTS');
    });

    it('puts the cleanup reason in the warn, since the thrown note omits it', async () => {
      // The note says "the reason is in the warning above", so that warn is
      // load-bearing rather than decorative.
      process.env['CDKD_NO_WAIT'] = '';
      primeTimeout();
      mockSend.mockRejectedValueOnce(new Error('ThrottlingException: slow down'));

      await expect(
        provider.create('MyCert', 'AWS::CertificateManager::Certificate', PROPS)
      ).rejects.toThrow();

      const warned = loggerSpy.warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain(ARN);
      expect(warned).toContain('ThrottlingException: slow down');
    });

    it('leaves the OLD certificate alone when a REPLACEMENT create fails', async () => {
      // `update()` re-creates through this same `create()`, so its cleanup
      // retires the NEW certificate only. The claim that the old one survives
      // rests on `this.create(...)` sitting OUTSIDE update()'s try -- a future
      // refactor that wrapped it would delete the old certificate silently,
      // which is the failure this pins.
      process.env['CDKD_NO_WAIT'] = '';
      const OLD_ARN = 'arn:aws:acm:us-east-1:123456789012:certificate/old-one';
      primeTimeout();
      mockSend.mockResolvedValueOnce({}); // DeleteCertificate for the NEW cert

      await expect(
        provider.update(
          'MyCert',
          OLD_ARN,
          'AWS::CertificateManager::Certificate',
          { DomainName: 'new.example.com', ValidationMethod: 'DNS' },
          { DomainName: 'old.example.com', ValidationMethod: 'DNS' }
        )
      ).rejects.toThrow();

      const deleted = callsOfType(DeleteCertificateCommand).map(
        (c) => c.input.CertificateArn as string
      );
      expect(deleted).toEqual([ARN]);
      expect(deleted).not.toContain(OLD_ARN);
    });

    it('sends an IdempotencyToken ACM will accept (\w+, <= 32 chars)', async () => {
      mockSend.mockResolvedValueOnce({ CertificateArn: ARN });

      await provider.create('MyCert', 'AWS::CertificateManager::Certificate', {
        DomainName: 'example.com',
      });

      const token = callsOfType(RequestCertificateCommand)[0].input.IdempotencyToken as string;
      // ACM's documented constraints: `Pattern: \w+`, `Maximum length of 32`.
      // The helper's DEFAULT spelling is `cdkd-<hex>`, whose hyphen is not in
      // `\w` -- so this asserts the narrower charset was actually asked for,
      // and would fail on the default.
      expect(token).toMatch(/^\w{1,32}$/);
    });

    it('re-uses one token across retries of a create, and mints a fresh one once the certificate is gone', async () => {
      // Attempt 1 fails at the request itself -- the shape that mints a second
      // certificate when the failure was a 5xx whose request had landed.
      mockSend.mockRejectedValueOnce(new Error('503 Service Unavailable'));
      await expect(
        provider.create('MyCert', 'AWS::CertificateManager::Certificate', {
          DomainName: 'example.com',
        })
      ).rejects.toThrow(/503/);

      // Attempt 2 (what the engine's withRetry does) must send the SAME token,
      // so ACM answers with the certificate attempt 1 may already have made.
      mockSend.mockResolvedValueOnce({ CertificateArn: ARN });
      await provider.create('MyCert', 'AWS::CertificateManager::Certificate', {
        DomainName: 'example.com',
      });

      // A later create of the same logical id must NOT be answered with that
      // certificate.
      mockSend.mockResolvedValueOnce({ CertificateArn: ARN });
      await provider.create('MyCert', 'AWS::CertificateManager::Certificate', {
        DomainName: 'example.com',
      });

      const tokens = callsOfType(RequestCertificateCommand).map(
        (c) => c.input.IdempotencyToken as string
      );
      expect(tokens).toHaveLength(3);
      expect(tokens[0]).toBe(tokens[1]);
      expect(tokens[2]).not.toBe(tokens[1]);
    });

    it('retires the token when the cleanup deleted the certificate, so a retry is not handed a deleted ARN', async () => {
      // ACM answers a repeat of the same token within an hour with the SAME
      // certificate. Once cleanup has deleted it, reusing the token would hand
      // the next attempt an ARN that no longer exists.
      process.env['CDKD_NO_WAIT'] = '';
      primeTimeout();
      mockSend.mockResolvedValueOnce({}); // DeleteCertificate succeeds
      await expect(
        provider.create('MyCert', 'AWS::CertificateManager::Certificate', PROPS)
      ).rejects.toThrow();

      mockSend.mockResolvedValueOnce({ CertificateArn: ARN });
      process.env['CDKD_NO_WAIT'] = 'true';
      await provider.create('MyCert', 'AWS::CertificateManager::Certificate', PROPS);

      const tokens = callsOfType(RequestCertificateCommand).map(
        (c) => c.input.IdempotencyToken as string
      );
      expect(tokens[1]).not.toBe(tokens[0]);
    });

    it('KEEPS the token when the cleanup could not delete, so the retry is answered with the survivor', async () => {
      // The opposite polarity of the test above, and the reason the release is
      // conditional rather than unconditional: the certificate is still there,
      // so being handed that same one is the outcome we want.
      process.env['CDKD_NO_WAIT'] = '';
      primeTimeout();
      mockSend.mockRejectedValueOnce(new Error('ThrottlingException'));
      await expect(
        provider.create('MyCert', 'AWS::CertificateManager::Certificate', PROPS)
      ).rejects.toThrow();

      mockSend.mockResolvedValueOnce({ CertificateArn: ARN });
      process.env['CDKD_NO_WAIT'] = 'true';
      await provider.create('MyCert', 'AWS::CertificateManager::Certificate', PROPS);

      const tokens = callsOfType(RequestCertificateCommand).map(
        (c) => c.input.IdempotencyToken as string
      );
      expect(tokens[1]).toBe(tokens[0]);
    });
  });

  describe('update', () => {
    it('updates CertificateTransparencyLoggingPreference in place', async () => {
      mockSend.mockResolvedValue({});

      const result = await provider.update(
        'MyCert',
        ARN,
        'AWS::CertificateManager::Certificate',
        {
          DomainName: 'example.com',
          CertificateTransparencyLoggingPreference: 'DISABLED',
        },
        { DomainName: 'example.com', CertificateTransparencyLoggingPreference: 'ENABLED' }
      );

      expect(result.wasReplaced).toBe(false);
      expect(result.physicalId).toBe(ARN);
      const updates = callsOfType(UpdateCertificateOptionsCommand);
      expect(updates).toHaveLength(1);
      expect(updates[0].input.Options).toEqual({
        CertificateTransparencyLoggingPreference: 'DISABLED',
      });
    });

    it('replaces the certificate when DomainName changes (DomainName is immutable)', async () => {
      const newArn = 'arn:aws:acm:us-east-1:123456789012:certificate/new';
      // create() RequestCertificate
      mockSend.mockResolvedValueOnce({ CertificateArn: newArn });
      // delete() DeleteCertificate
      mockSend.mockResolvedValueOnce({});

      const result = await provider.update(
        'MyCert',
        ARN,
        'AWS::CertificateManager::Certificate',
        { DomainName: 'new.example.com', ValidationMethod: 'DNS' },
        { DomainName: 'example.com', ValidationMethod: 'DNS' }
      );

      expect(result.wasReplaced).toBe(true);
      expect(result.physicalId).toBe(newArn);
      expect(callsOfType(DeleteCertificateCommand)).toHaveLength(1);
    });

    it.each([
      [{ ValidationMethod: 'EMAIL' }, {}],
      [{}, { ValidationMethod: 'EMAIL' }],
    ])('keeps the certificate for the default ValidationMethod: %j from %j', async (next, old) => {
      mockSend.mockResolvedValue({});
      const result = await provider.update(
        'MyCert',
        ARN,
        'AWS::CertificateManager::Certificate',
        { DomainName: 'example.com', ...next },
        { DomainName: 'example.com', ...old }
      );
      expect(result.wasReplaced).toBe(false);
      expect(callsOfType(RequestCertificateCommand)).toHaveLength(0);
      expect(callsOfType(DeleteCertificateCommand)).toHaveLength(0);
    });

    // go-to-k/cdkd#2007: the update's masker reaches the replacement's delete.
    it("forwards update()'s masker into the replacement's inner delete", async () => {
      mockSend.mockResolvedValueOnce({ CertificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/new' });
      mockSend.mockResolvedValueOnce({});
      const maskSecrets = (t: string): string => t.split('example').join('***');
      const del = vi.spyOn(provider, 'delete');

      await provider.update(
        'MyCert',
        ARN,
        'AWS::CertificateManager::Certificate',
        { DomainName: 'new.example.com', ValidationMethod: 'DNS' },
        { DomainName: 'example.com', ValidationMethod: 'DNS' },
        { maskSecrets }
      );

      expect(del.mock.calls[0]![4]?.maskSecrets).toBe(maskSecrets);
      expect(del.mock.calls[0]![4]?.supersededCopy).toBe(true);
    });

    it('replaces on SubjectAlternativeNames change', async () => {
      const newArn = 'arn:aws:acm:us-east-1:123456789012:certificate/new';
      mockSend.mockResolvedValueOnce({ CertificateArn: newArn });
      mockSend.mockResolvedValueOnce({});

      const result = await provider.update(
        'MyCert',
        ARN,
        'AWS::CertificateManager::Certificate',
        { DomainName: 'example.com', SubjectAlternativeNames: ['www.example.com'] },
        { DomainName: 'example.com', SubjectAlternativeNames: ['api.example.com'] }
      );

      expect(result.wasReplaced).toBe(true);
    });

    // Issue #1922: the in-use rejection is the reported real-world failure.
    // Before #1819 gave update() an outcome channel this was a bare
    // logger.warn and the deploy exited 0 with the old certificate alive and
    // out of state.
    it('reports partial when the old certificate is still in use', async () => {
      const newArn = 'arn:aws:acm:us-east-1:123456789012:certificate/new';
      mockSend.mockResolvedValueOnce({ CertificateArn: newArn }); // create
      // AWS's OWN wording, not a phrase invented to match the classifier: ACM
      // says `Certificate <arn> is in use.` with the class in `name`.
      const inUse = new Error(`Certificate ${ARN} is in use.`);
      inUse.name = 'ResourceInUseException';
      mockSend.mockRejectedValueOnce(inUse); // delete refused

      const result = await provider.update(
        'MyCert',
        ARN,
        'AWS::CertificateManager::Certificate',
        { DomainName: 'example.com', SubjectAlternativeNames: ['www.example.com'] },
        { DomainName: 'example.com', SubjectAlternativeNames: ['api.example.com'] }
      );

      // The row itself still succeeded — the new certificate exists and is
      // what state must point at.
      expect(result.wasReplaced).toBe(true);
      expect(result.physicalId).toBe(newArn);
      // ...but the old one survived, and the reason names it, because state
      // now points at the new ARN and nothing else downstream knows the old.
      expect(result.outcome).toBe('partial');
      expect(result.reason).toContain(ARN);
      // go-to-k/cdkd#4911: in use means whole, with no deletion running.
      expect(result.outcome === 'partial' && result.oldResourceSurvivor).toBe('kept');
      // Asserted on wording ONLY the classifier produces. The raw SDK message
      // also contains "still in use", so a looser assertion here passes even
      // with the classifier disabled -- it would be testing the error text
      // rather than the branch.
      expect(result.reason).toContain('is still in use by another resource and was not deleted');
      expect(result.reason).not.toContain('could not be deleted');
    });

    // The classifier's two arms are pinned INDEPENDENTLY. With one input
    // carrying both signals they mask each other -- removing either still
    // passes because the other catches it, which is how the first version of
    // this suite left the whole classifier deletable.
    it('detects in-use from the CAUSE CHAIN when the message says nothing', async () => {
      const newArn = 'arn:aws:acm:us-east-1:123456789012:certificate/new';
      mockSend.mockResolvedValueOnce({ CertificateArn: newArn });
      // Name only. `delete()` wraps this in a ProvisioningError, so the class
      // sits one level down -- the sole signal, visible only to the cause walk.
      const inUse = new Error('Operation cannot be completed at this time.');
      inUse.name = 'ResourceInUseException';
      mockSend.mockRejectedValueOnce(inUse);

      const result = await provider.update(
        'MyCert',
        ARN,
        'AWS::CertificateManager::Certificate',
        { DomainName: 'example.com', SubjectAlternativeNames: ['www.example.com'] },
        { DomainName: 'example.com', SubjectAlternativeNames: ['api.example.com'] }
      );

      expect(result.outcome).toBe('partial');
      expect(result.reason).toContain('is still in use by another resource and was not deleted');
    });

    it('detects in-use from the MESSAGE when the SDK class was lost', async () => {
      const newArn = 'arn:aws:acm:us-east-1:123456789012:certificate/new';
      mockSend.mockResolvedValueOnce({ CertificateArn: newArn });
      // A re-thrown error that kept AWS's text but lost the class: nothing to
      // walk to, so only the message arm can classify it.
      mockSend.mockRejectedValueOnce(new Error(`Certificate ${ARN} is in use.`));

      const result = await provider.update(
        'MyCert',
        ARN,
        'AWS::CertificateManager::Certificate',
        { DomainName: 'example.com', SubjectAlternativeNames: ['www.example.com'] },
        { DomainName: 'example.com', SubjectAlternativeNames: ['api.example.com'] }
      );

      expect(result.outcome).toBe('partial');
      expect(result.reason).toContain('is still in use by another resource and was not deleted');
    });

    // The #1778 SKIP class: a non-throwing "I did not address this resource",
    // which sails straight past the catch. Every producer's throw arm was
    // tested and this one was not, at all three providers.
    it('reports partial when the inner delete SKIPS rather than throws', async () => {
      const newArn = 'arn:aws:acm:us-east-1:123456789012:certificate/new';
      mockSend.mockResolvedValueOnce({ CertificateArn: newArn });
      vi.spyOn(provider, 'delete').mockResolvedValue({
        outcome: 'skipped',
        reason: 'malformed physicalId in state — no delete issued',
      });

      const result = await provider.update(
        'MyCert',
        ARN,
        'AWS::CertificateManager::Certificate',
        { DomainName: 'example.com', SubjectAlternativeNames: ['www.example.com'] },
        { DomainName: 'example.com', SubjectAlternativeNames: ['api.example.com'] }
      );

      expect(result.outcome).toBe('partial');
      // go-to-k/cdkd#4911: a skip never proves the delete was not sent.
      expect(result.outcome === 'partial' && result.oldResourceSurvivor).toBeUndefined();
      // Prefixed with the OLD arn: the skip's own reason does not carry it, and
      // state now points at the replacement.
      expect(result.reason).toContain(ARN);
      expect(result.reason).toContain('no delete issued');
    });

    // The case below cannot tell `safeStringify(err)` from
    // `describeAwsFailure(err).detail`, because its fixture puts the wire code
    // in the MESSAGE, where both spellings find it. `reason` here is PERSISTED
    // as the row's `outcome: 'partial'` text, so its wording may not move --
    // and the spelling that moves it is the one a tidying sweep reaches for.
    // A real AWS failure carries the code as `name`, which only `String(err)`
    // renders.
    //
    // The spy is what reaches that path: this provider's delete wraps every
    // failure into a `ProvisioningError`, so in production the dropped prefix
    // is `ProvisioningError: ` rather than AWS's own code. The PROPERTY is the
    // same either way -- a persisted reason does not change wording -- and the
    // spy states it in the form where the two spellings visibly differ. `provider-swallowing-catch-out-throw.test.ts` fences the
    // spelling at all four persisted sites; this is the behavioural half here.
    it('persists the unwrapped delete failure verbatim, name included', async () => {
      const newArn = 'arn:aws:acm:us-east-1:123456789012:certificate/new';
      mockSend.mockResolvedValueOnce({ CertificateArn: newArn });
      vi.spyOn(provider, 'delete').mockRejectedValue(
        Object.assign(new Error('User is not authorized to perform: acm:DeleteCertificate'), {
          name: 'AccessDeniedException',
          $metadata: { httpStatusCode: 403 },
        })
      );

      const result = await provider.update(
        'MyCert',
        ARN,
        'AWS::CertificateManager::Certificate',
        { DomainName: 'example.com', SubjectAlternativeNames: ['www.example.com'] },
        { DomainName: 'example.com', SubjectAlternativeNames: ['api.example.com'] }
      );

      expect(result.outcome).toBe('partial');
      expect(result.reason).toBe(
        `old certificate ${ARN} could not be deleted: AccessDeniedException: ` +
          'User is not authorized to perform: acm:DeleteCertificate'
      );
    });

    it('reports partial with the raw cause for a non-in-use delete failure', async () => {
      const newArn = 'arn:aws:acm:us-east-1:123456789012:certificate/new';
      mockSend.mockResolvedValueOnce({ CertificateArn: newArn });
      mockSend.mockRejectedValueOnce(new Error('AccessDeniedException: no acm:DeleteCertificate'));

      const result = await provider.update(
        'MyCert',
        ARN,
        'AWS::CertificateManager::Certificate',
        { DomainName: 'example.com', SubjectAlternativeNames: ['www.example.com'] },
        { DomainName: 'example.com', SubjectAlternativeNames: ['api.example.com'] }
      );

      expect(result.outcome).toBe('partial');
      expect(result.reason).toContain('AccessDeniedException');
      // Not misreported as the in-use case, whose remediation is different.
      expect(result.reason).not.toContain('still in use');
      // go-to-k/cdkd#4911: an AWS name only in the message proves nothing.
      expect(result.outcome === 'partial' && result.oldResourceSurvivor).toBeUndefined();
    });

    it('never reads an in-use message as a kept verdict (#4911)', async () => {
      const newArn = 'arn:aws:acm:us-east-1:123456789012:certificate/new';
      mockSend.mockResolvedValueOnce({ CertificateArn: newArn });
      // The wording matches the classifier's message fallback; the name does not.
      mockSend.mockRejectedValueOnce(new Error(`Certificate ${ARN} is in use.`));

      const result = await provider.update(
        'MyCert',
        ARN,
        'AWS::CertificateManager::Certificate',
        { DomainName: 'example.com', SubjectAlternativeNames: ['www.example.com'] },
        { DomainName: 'example.com', SubjectAlternativeNames: ['api.example.com'] }
      );

      expect(result.outcome).toBe('partial');
      expect(result.reason).toContain('still in use');
      expect(result.outcome === 'partial' && result.oldResourceSurvivor).toBeUndefined();
    });

    it('reports the old certificate kept when AWS refused its delete by name (#4911)', async () => {
      const newArn = 'arn:aws:acm:us-east-1:123456789012:certificate/new';
      mockSend.mockResolvedValueOnce({ CertificateArn: newArn });
      const denied = new Error('User is not authorized to perform: acm:DeleteCertificate');
      denied.name = 'AccessDeniedException';
      mockSend.mockRejectedValueOnce(denied);

      const result = await provider.update(
        'MyCert',
        ARN,
        'AWS::CertificateManager::Certificate',
        { DomainName: 'example.com', SubjectAlternativeNames: ['www.example.com'] },
        { DomainName: 'example.com', SubjectAlternativeNames: ['api.example.com'] }
      );

      expect(result.outcome).toBe('partial');
      expect(result.outcome === 'partial' && result.oldResourceSurvivor).toBe('kept');
    });

    // The polarity that keeps the channel honest: a replacement whose delete
    // succeeds must NOT carry an outcome, or every clean replacement would be
    // counted and rendered as a partial.
    it('reports no outcome when the old certificate is deleted cleanly', async () => {
      const newArn = 'arn:aws:acm:us-east-1:123456789012:certificate/new';
      mockSend.mockResolvedValueOnce({ CertificateArn: newArn });
      mockSend.mockResolvedValueOnce({}); // delete succeeds

      const result = await provider.update(
        'MyCert',
        ARN,
        'AWS::CertificateManager::Certificate',
        { DomainName: 'example.com', SubjectAlternativeNames: ['www.example.com'] },
        { DomainName: 'example.com', SubjectAlternativeNames: ['api.example.com'] }
      );

      expect(result.wasReplaced).toBe(true);
      expect(result.outcome).toBeUndefined();
      expect(result.reason).toBeUndefined();
    });

    it('diffs and applies tag changes', async () => {
      mockSend.mockResolvedValue({});

      await provider.update(
        'MyCert',
        ARN,
        'AWS::CertificateManager::Certificate',
        {
          DomainName: 'example.com',
          Tags: [{ Key: 'env', Value: 'prod' }],
        },
        {
          DomainName: 'example.com',
          Tags: [{ Key: 'env', Value: 'staging' }, { Key: 'owner', Value: 'alice' }],
        }
      );

      const added = callsOfType(AddTagsToCertificateCommand)[0].input;
      expect(added.Tags).toEqual([{ Key: 'env', Value: 'prod' }]);
      const removed = callsOfType(RemoveTagsFromCertificateCommand)[0].input;
      expect(removed.Tags).toEqual([{ Key: 'owner' }]);
    });

    it('skips UpdateCertificateOptions when CT / Export did not change (tags-only update)', async () => {
      mockSend.mockResolvedValue({});

      await provider.update(
        'MyCert',
        ARN,
        'AWS::CertificateManager::Certificate',
        {
          DomainName: 'example.com',
          CertificateTransparencyLoggingPreference: 'ENABLED',
          Tags: [{ Key: 'a', Value: '1' }],
        },
        {
          DomainName: 'example.com',
          CertificateTransparencyLoggingPreference: 'ENABLED',
          Tags: [{ Key: 'a', Value: '0' }],
        }
      );

      expect(callsOfType(UpdateCertificateOptionsCommand)).toHaveLength(0);
      expect(callsOfType(AddTagsToCertificateCommand)).toHaveLength(1);
    });
  });

  // Issue #1160: a property removed from the template must reach AWS the way
  // CloudFormation applies it, not be dropped by UpdateCertificateOptions'
  // merge semantics.
  describe('update: removed properties (#1160)', () => {
    const TYPE = 'AWS::CertificateManager::Certificate';

    it('resets a removed CertificateTransparencyLoggingPreference to ENABLED', async () => {
      mockSend.mockResolvedValue({});

      const result = await provider.update(
        'MyCert',
        ARN,
        TYPE,
        { DomainName: 'example.com' },
        { DomainName: 'example.com', CertificateTransparencyLoggingPreference: 'DISABLED' }
      );

      expect(result.wasReplaced).toBe(false);
      const updates = callsOfType(UpdateCertificateOptionsCommand);
      expect(updates).toHaveLength(1);
      expect(updates[0].input).toEqual({
        CertificateArn: ARN,
        Options: { CertificateTransparencyLoggingPreference: 'ENABLED' },
      });
    });

    it('sends the reset the update CALLER injected, and injects nothing itself', async () => {
      mockSend.mockResolvedValue({});
      const previous = {
        DomainName: 'example.com',
        CertificateTransparencyLoggingPreference: 'DISABLED',
      };
      const prepared = prepareRemovalForUpdate(
        provider,
        TYPE,
        { DomainName: 'example.com' },
        previous
      );
      expect(prepared.injected).toEqual(['CertificateTransparencyLoggingPreference']);
      expect(prepared.unhandled).toEqual([]);

      await provider.update('MyCert', ARN, TYPE, prepared.properties, previous, prepared.context);

      const updates = callsOfType(UpdateCertificateOptionsCommand);
      expect(updates).toHaveLength(1);
      expect(updates[0].input.Options).toEqual({
        CertificateTransparencyLoggingPreference: 'ENABLED',
      });
    });

    it('issues no call when the removed preference was already ENABLED', async () => {
      mockSend.mockResolvedValue({});

      await provider.update(
        'MyCert',
        ARN,
        TYPE,
        { DomainName: 'example.com' },
        { DomainName: 'example.com', CertificateTransparencyLoggingPreference: 'ENABLED' }
      );

      expect(callsOfType(UpdateCertificateOptionsCommand)).toHaveLength(0);
    });

    it('issues no call when the preference was never declared', async () => {
      mockSend.mockResolvedValue({});

      const result = await provider.update(
        'MyCert',
        ARN,
        TYPE,
        { DomainName: 'example.com', Tags: [{ Key: 'a', Value: '1' }] },
        { DomainName: 'example.com' }
      );

      expect(result.wasReplaced).toBe(false);
      expect(callsOfType(UpdateCertificateOptionsCommand)).toHaveLength(0);
    });

    // An absent CertificateExport is DISABLED (the CloudFormation default), and
    // a readback can omit `Options.Export`: `drift --revert` hands update()
    // exactly that pair, which must not replace the certificate.
    it.each([
      ['previous absent, desired DISABLED', { CertificateExport: 'DISABLED' }, {}],
      ['previous DISABLED, desired absent', {}, { CertificateExport: 'DISABLED' }],
    ])('does not replace on an absent vs DISABLED CertificateExport (%s)', async (_, desired, previous) => {
      mockSend.mockResolvedValue({});

      const result = await provider.update(
        'MyCert',
        ARN,
        TYPE,
        { DomainName: 'example.com', ...desired },
        { DomainName: 'example.com', ...previous }
      );

      expect(result.wasReplaced).toBe(false);
      expect(result.physicalId).toBe(ARN);
      expect(callsOfType(RequestCertificateCommand)).toHaveLength(0);
      expect(callsOfType(DeleteCertificateCommand)).toHaveLength(0);
    });

    it.each([
      ['ENABLED vs absent', { CertificateExport: 'ENABLED' }, {}],
      ['ENABLED vs DISABLED', { CertificateExport: 'ENABLED' }, { CertificateExport: 'DISABLED' }],
      ['absent vs ENABLED', {}, { CertificateExport: 'ENABLED' }],
    ])('still replaces on a real CertificateExport change (%s)', async (_, desired, previous) => {
      const newArn = 'arn:aws:acm:us-east-1:123456789012:certificate/new';
      mockSend.mockResolvedValueOnce({ CertificateArn: newArn }); // RequestCertificate
      mockSend.mockResolvedValueOnce({}); // DeleteCertificate

      const result = await provider.update(
        'MyCert',
        ARN,
        TYPE,
        { DomainName: 'example.com', ...desired },
        { DomainName: 'example.com', ...previous }
      );

      expect(result.wasReplaced).toBe(true);
      expect(result.physicalId).toBe(newArn);
      expect(callsOfType(DeleteCertificateCommand)[0].input.CertificateArn).toBe(ARN);
    });

    // go-to-k/cdkd#6799: ACM reports an N2 certificate requested without a
    // CertificateUsage as CLIENT_AND_SERVER_AUTH, so `drift --revert` can hand
    // update() that pair, which must not replace the certificate.
    it.each([
      ['previous absent, desired default', { CertificateUsage: 'CLIENT_AND_SERVER_AUTH' }, {}],
      ['previous default, desired absent', {}, { CertificateUsage: 'CLIENT_AND_SERVER_AUTH' }],
    ])('does not replace on an absent vs CLIENT_AND_SERVER_AUTH CertificateUsage (%s)', async (_, desired, previous) => {
      mockSend.mockResolvedValue({});
      const n2 = { DomainName: 'example.com', RootHierarchyType: 'N2_AMAZON_MANAGED' };

      const result = await provider.update(
        'MyCert',
        ARN,
        TYPE,
        { ...n2, ...desired },
        { ...n2, ...previous }
      );

      expect(result.wasReplaced).toBe(false);
      expect(result.physicalId).toBe(ARN);
      expect(callsOfType(RequestCertificateCommand)).toHaveLength(0);
      expect(callsOfType(DeleteCertificateCommand)).toHaveLength(0);
    });

    it.each([
      ['CertificateUsage CLIENT_AUTH_ONLY vs absent', { CertificateUsage: 'CLIENT_AUTH_ONLY' }, {}],
      [
        'CertificateUsage CLIENT_AUTH_ONLY vs CLIENT_AND_SERVER_AUTH',
        { CertificateUsage: 'CLIENT_AUTH_ONLY' },
        { CertificateUsage: 'CLIENT_AND_SERVER_AUTH' },
      ],
      ['RootHierarchyType added', { RootHierarchyType: 'N2_AMAZON_MANAGED' }, {}],
      ['RootHierarchyType removed', {}, { RootHierarchyType: 'N2_AMAZON_MANAGED' }],
      [
        'RootHierarchyType changed',
        { RootHierarchyType: 'N2_SFG2_AMAZON_MANAGED' },
        { RootHierarchyType: 'N2_AMAZON_MANAGED' },
      ],
    ])('replaces on a real N2 change (%s), sending the desired values', async (_, desired, previous) => {
      const newArn = 'arn:aws:acm:us-east-1:123456789012:certificate/new';
      mockSend.mockResolvedValueOnce({ CertificateArn: newArn }); // RequestCertificate
      mockSend.mockResolvedValueOnce({}); // DeleteCertificate

      const result = await provider.update(
        'MyCert',
        ARN,
        TYPE,
        { DomainName: 'example.com', ...desired },
        { DomainName: 'example.com', ...previous }
      );

      expect(result.wasReplaced).toBe(true);
      expect(result.physicalId).toBe(newArn);
      const req = callsOfType(RequestCertificateCommand)[0].input;
      expect(req.RootHierarchyType).toBe((desired as Record<string, unknown>)['RootHierarchyType']);
      expect(req.CertificateUsage).toBe((desired as Record<string, unknown>)['CertificateUsage']);
      expect(callsOfType(DeleteCertificateCommand)[0].input.CertificateArn).toBe(ARN);
    });

    it('replaces the certificate when CertificateExport is removed, never dropping it', async () => {
      const newArn = 'arn:aws:acm:us-east-1:123456789012:certificate/new';
      mockSend.mockResolvedValueOnce({ CertificateArn: newArn }); // RequestCertificate
      mockSend.mockResolvedValueOnce({}); // DeleteCertificate

      const result = await provider.update(
        'MyCert',
        ARN,
        TYPE,
        { DomainName: 'example.com' },
        { DomainName: 'example.com', CertificateExport: 'ENABLED' }
      );

      expect(result.wasReplaced).toBe(true);
      expect(result.physicalId).toBe(newArn);
      expect(callsOfType(UpdateCertificateOptionsCommand)).toHaveLength(0);
      const request = callsOfType(RequestCertificateCommand)[0].input;
      expect(request.Options?.Export).toBeUndefined();
      expect(callsOfType(DeleteCertificateCommand)[0].input.CertificateArn).toBe(ARN);
    });

    it('replaces the certificate when CertificateExport changes (it cannot be updated)', async () => {
      const newArn = 'arn:aws:acm:us-east-1:123456789012:certificate/new';
      mockSend.mockResolvedValueOnce({ CertificateArn: newArn }); // RequestCertificate
      mockSend.mockResolvedValueOnce({}); // DeleteCertificate

      const result = await provider.update(
        'MyCert',
        ARN,
        TYPE,
        { DomainName: 'example.com', CertificateExport: 'ENABLED' },
        { DomainName: 'example.com', CertificateExport: 'DISABLED' }
      );

      expect(result.wasReplaced).toBe(true);
      expect(callsOfType(UpdateCertificateOptionsCommand)).toHaveLength(0);
      expect(callsOfType(RequestCertificateCommand)[0].input.Options).toEqual({ Export: 'ENABLED' });
    });

    it('sends only the transparency preference when Export is declared but unchanged', async () => {
      mockSend.mockResolvedValue({});

      await provider.update(
        'MyCert',
        ARN,
        TYPE,
        {
          DomainName: 'example.com',
          CertificateExport: 'ENABLED',
          CertificateTransparencyLoggingPreference: 'ENABLED',
        },
        {
          DomainName: 'example.com',
          CertificateExport: 'ENABLED',
          CertificateTransparencyLoggingPreference: 'DISABLED',
        }
      );

      const updates = callsOfType(UpdateCertificateOptionsCommand);
      expect(updates).toHaveLength(1);
      expect(updates[0].input.Options).toEqual({
        CertificateTransparencyLoggingPreference: 'ENABLED',
      });
    });

    it('declares every schema property as reset or handled, so only an unknown one warns', () => {
      const previous: Record<string, unknown> = {
        DomainName: 'example.com',
        ValidationMethod: 'DNS',
        SubjectAlternativeNames: ['www.example.com'],
        DomainValidationOptions: [{ DomainName: 'example.com', ValidationDomain: 'example.com' }],
        CertificateAuthorityArn: 'arn:aws:acm-pca:us-east-1:123456789012:certificate-authority/x',
        CertificateExport: 'ENABLED',
        CertificateTransparencyLoggingPreference: 'DISABLED',
        KeyAlgorithm: 'RSA_2048',
        RootHierarchyType: 'N2_AMAZON_MANAGED',
        CertificateUsage: 'CLIENT_AUTH_ONLY',
        Tags: [{ Key: 'a', Value: '1' }],
        NotInTheSchema: 'x',
      };
      // The bag is the type's writable CFn schema, read from the committed
      // fixture, and exactly what handledProperties names. A property the SDK
      // cannot send yet (sdkUnwired) routes the resource through Cloud Control,
      // so the SDK provider never sees it and it is not in the bag.
      const schema = loadSchemaFixture(TYPE)!;
      const sdkUnwired = PROPERTY_COVERAGE_BY_TYPE.get(TYPE)!.sdkUnwired;
      const writable = schema.properties.filter(
        (p) => !schema.readOnlyProperties.includes(p) && !sdkUnwired.has(p)
      );
      const declared = Object.keys(previous).filter((k) => k !== 'NotInTheSchema');
      expect(writable.length).toBeGreaterThan(0);
      expect(declared.sort()).toEqual([...writable].sort());
      expect([...provider.handledProperties.get(TYPE)!].sort()).toEqual([...writable].sort());

      const prepared = prepareRemovalForUpdate(provider, TYPE, {}, previous);

      expect(prepared.injected).toEqual(['CertificateTransparencyLoggingPreference']);
      expect(prepared.unhandled).toEqual(['NotInTheSchema']);
    });
  });

  describe('delete', () => {
    it('calls DeleteCertificate with the ARN', async () => {
      mockSend.mockResolvedValueOnce({});

      await provider.delete('MyCert', ARN, 'AWS::CertificateManager::Certificate');

      const dels = callsOfType(DeleteCertificateCommand);
      expect(dels).toHaveLength(1);
      expect(dels[0].input.CertificateArn).toBe(ARN);
    });

    it('treats ResourceNotFoundException as idempotent success', async () => {
      mockSend.mockRejectedValueOnce(
        new ResourceNotFoundException({ $metadata: {}, message: 'gone' })
      );

      await provider.delete('MyCert', ARN, 'AWS::CertificateManager::Certificate');
    });
  });

  describe('getAttribute', () => {
    it('returns the ARN for Arn / CertificateArn', async () => {
      expect(
        await provider.getAttribute(ARN, 'AWS::CertificateManager::Certificate', 'Arn')
      ).toBe(ARN);
      expect(
        await provider.getAttribute(ARN, 'AWS::CertificateManager::Certificate', 'CertificateArn')
      ).toBe(ARN);
    });
    it('returns undefined for unknown attributes', async () => {
      expect(
        await provider.getAttribute(ARN, 'AWS::CertificateManager::Certificate', 'DomainName')
      ).toBeUndefined();
    });
  });

  describe('readCurrentState', () => {
    it('fetches DescribeCertificate + ListTagsForCertificate', async () => {
      mockSend.mockResolvedValueOnce({
        Certificate: {
          DomainName: 'example.com',
          SubjectAlternativeNames: ['www.example.com'],
          KeyAlgorithm: 'RSA_2048',
          Options: { CertificateTransparencyLoggingPreference: 'ENABLED', Export: 'DISABLED' },
        },
      });
      mockSend.mockResolvedValueOnce({
        Tags: [
          { Key: 'env', Value: 'prod' },
          { Key: 'aws:cdk:path', Value: 'Stack/MyCert' },
        ],
      });

      const result = bagOf(await provider.readCurrentState(
        ARN,
        'MyCert',
        'AWS::CertificateManager::Certificate'
      ));

      expect(result).toBeDefined();
      expect(result!['DomainName']).toBe('example.com');
      expect(result!['SubjectAlternativeNames']).toEqual(['www.example.com']);
      expect(result!['KeyAlgorithm']).toBe('RSA_2048');
      expect(result!['CertificateTransparencyLoggingPreference']).toBe('ENABLED');
      expect(result!['CertificateExport']).toBe('DISABLED');
      // A non-N2 certificate carries neither (go-to-k/cdkd#6799).
      expect('RootHierarchyType' in result!).toBe(false);
      expect('CertificateUsage' in result!).toBe(false);
      // aws:* tag filtered out.
      expect(result!['Tags']).toEqual([{ Key: 'env', Value: 'prod' }]);
    });

    it('reads an Amazon N2 RootHierarchyType and CertificateUsage back (go-to-k/cdkd#6799)', async () => {
      mockSend.mockResolvedValueOnce({
        Certificate: {
          DomainName: 'example.com',
          RootHierarchyType: 'N2_AMAZON_MANAGED',
          CertificateUsage: 'CLIENT_AUTH_ONLY',
        },
      });
      mockSend.mockResolvedValueOnce({ Tags: [] });

      const result = bagOf(
        await provider.readCurrentState(ARN, 'MyCert', 'AWS::CertificateManager::Certificate')
      );

      expect(result!['RootHierarchyType']).toBe('N2_AMAZON_MANAGED');
      expect(result!['CertificateUsage']).toBe('CLIENT_AUTH_ONLY');
    });

    it('returns RESOURCE_NOT_FOUND when the certificate is gone', async () => {
      mockSend.mockRejectedValueOnce(
        new ResourceNotFoundException({ $metadata: {}, message: 'gone' })
      );
      expect(
        await provider.readCurrentState(ARN, 'MyCert', 'AWS::CertificateManager::Certificate')
      ).toBe(RESOURCE_NOT_FOUND);
    });

    it('omits CT / Export from the snapshot when AWS Options is undefined', async () => {
      mockSend.mockResolvedValueOnce({
        Certificate: {
          DomainName: 'example.com',
          KeyAlgorithm: 'RSA_2048',
          // No `Options` field at all.
        },
      });
      mockSend.mockResolvedValueOnce({ Tags: [] });

      const result = bagOf(await provider.readCurrentState(
        ARN,
        'MyCert',
        'AWS::CertificateManager::Certificate'
      ));

      expect(result).toBeDefined();
      expect(result!['DomainName']).toBe('example.com');
      expect(result!['KeyAlgorithm']).toBe('RSA_2048');
      // Neither CT nor Export are emitted — important for drift comparator
      // not to fire false drift on a cert deployed without Options.
      expect('CertificateTransparencyLoggingPreference' in result!).toBe(false);
      expect('CertificateExport' in result!).toBe(false);
    });
  });

  describe('getDriftUnknownPaths', () => {
    it('declares nothing drift-unknown for a literal template (go-to-k/cdkd#8510)', () => {
      expect(provider.getDriftUnknownPaths('AWS::CertificateManager::Certificate')).toEqual([]);
    });
  });

  describe('import', () => {
    function makeInput(overrides: Record<string, unknown> = {}) {
      return {
        logicalId: 'MyCert',
        resourceType: 'AWS::CertificateManager::Certificate',
        stackName: 'MyStack',
        region: 'us-east-1',
        properties: {} as Record<string, unknown>,
        ...overrides,
      };
    }

    it('verifies an explicit ARN override via DescribeCertificate', async () => {
      mockSend.mockResolvedValueOnce({ Certificate: { CertificateArn: ARN } });
      const result = await provider.import!(makeInput({ knownPhysicalId: ARN }));
      expect(result).toEqual({
        physicalId: ARN,
        attributes: { Arn: ARN, CertificateArn: ARN },
      });
    });

    it('refuses a knownPhysicalId that is not an ARN', async () => {
      await expect(
        provider.import!(makeInput({ knownPhysicalId: 'just-a-name' }))
      ).rejects.toThrow(/must be an ARN/);
    });

    it('shows no payload logical id or supplied id beside the --resource flag (go-to-k/cdkd#4273)', async () => {
      // Pre-fix the refusal printed the logical id raw and the supplied id
      // inside cdkd's own `'...'` on the line naming `--resource`.
      for (const { value } of PASTE_PAYLOADS) {
        const messages: string[] = [];
        for (const input of [
          makeInput({ logicalId: value, knownPhysicalId: 'just-a-name' }),
          makeInput({ knownPhysicalId: value }),
        ]) {
          const err: unknown = await provider.import!(input).then(
            () => undefined,
            (e: unknown) => e
          );
          expect(err, value).toBeInstanceOf(Error);
          messages.push((err as Error).message);
        }
        expect(messages[0], value).toContain(
          "--resource override for a logical id that is not a plain identifier must be an ARN (got 'just-a-name')."
        );
        expect(messages[1], value).toContain(
          'must be an ARN (got (not shown: it is not a plain identifier)).'
        );
        withPasteDir((dir) => {
          for (const message of messages) {
            expectNoCommandBesideDisplay(message, value);
            expect(spansThatRun(message, dir), `${value}: ${message}`).toEqual([]);
          }
        });
      }
    }, 120_000);

    it('returns null when an ARN override does not exist on AWS', async () => {
      mockSend.mockRejectedValueOnce(
        new ResourceNotFoundException({ $metadata: {}, message: 'gone' })
      );
      const result = await provider.import!(makeInput({ knownPhysicalId: ARN }));
      expect(result).toBeNull();
    });

    it('returns null without any AWS call when no override is supplied (no aws:cdk:path tag walk)', async () => {
      // The aws:cdk:path tag walk is gone (issue #1134): AWS rejects
      // aws:-prefixed tag writes, so the tag never exists on a real resource.
      // With no explicit override the provider resolves nothing and returns
      // null immediately — the import flow relies on --resource / CFn lookup.
      const result = await provider.import!(makeInput());
      expect(result).toBeNull();
      expect(mockSend).not.toHaveBeenCalled();
    });
  });
});
