import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { displayIdent, SECRET_REF_MAX_CODE_POINTS } from '../../../src/utils/display-safe.js';

const { mockSend, clientRegion, warnSpy } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  clientRegion: { value: 'eu-west-1' },
  warnSpy: vi.fn(),
}));

// CreateBucket uses its own S3Client, so it is forwarded to the shared double.
vi.mock('@aws-sdk/client-s3', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-s3')>()),
  ...(await import('./s3-create-client-forward.js')).forwardedS3Client(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ssm: { send: mockSend, config: { region: () => Promise.resolve(clientRegion.value) } },
    s3: { send: mockSend, config: { region: () => Promise.resolve(clientRegion.value) } },
    // `getAccountInfo` reads `sts`; without it every create logs an unrelated unknown-account
    // warning.
    sts: { send: () => Promise.resolve({ Account: '111122223333' }) },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: warnSpy,
      error: vi.fn(),
    }),
  };
});

import { SSMParameterProvider } from '../../../src/provisioning/providers/ssm-parameter-provider.js';
import { S3BucketProvider } from '../../../src/provisioning/providers/s3-bucket-provider.js';
import type { MaskerFn } from '../../../src/provisioning/masked-retry-logger.js';
import {
  PASTE_PAYLOADS,
  expectNoCommandBesideDisplay,
  spansThatRun,
  withPasteDir,
} from '../utils/paste-harness.js';

const warnings = (): string => warnSpy.mock.calls.map((c) => String(c[0])).join('\n');

/**
 * Built, not written as a unicode escape: `vp run format` turns that into a raw byte the source
 * check rejects.
 */
const CONTROL_BYTE = String.fromCharCode(1);

function accessDenied(): Error {
  const e = new Error('Access Denied');
  Object.assign(e, { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
  return e;
}

const CASES: ReadonlyArray<{
  readonly label: string;
  readonly suffix: string;
  readonly rendered: 'bare' | 'quoted' | 'suppressed';
}> = [
  { label: 'a clean value', suffix: 'clean', rendered: 'bare' },
  { label: 'a single quote', suffix: "it's-mine", rendered: 'suppressed' },
  { label: 'a control byte', suffix: `a${CONTROL_BYTE}b`, rendered: 'suppressed' },
  { label: 'a newline', suffix: 'a\nb', rendered: 'suppressed' },
  { label: 'a non-ASCII character', suffix: 'aΩb', rendered: 'suppressed' },
];

const RENDERED_VERB = { bare: 'renders bare', quoted: 'quotes', suppressed: 'suppresses' } as const;

function expectRendering(
  message: string,
  before: string,
  value: string,
  expected: 'bare' | 'quoted' | 'suppressed'
): void {
  const handQuoted = `${before} '${value}'`;
  expect(message).not.toContain(handQuoted);
  if (expected === 'suppressed') {
    expect(message).not.toContain(before);
    expect(message).toContain('via the console');
    return;
  }
  expect(message).toContain(before);
  if (expected === 'bare') {
    expect(message).toContain(`${before} ${value}`);
  } else {
    expect(message).toContain(`${before} '${value.replace(/'/g, `'\\''`)}'`);
  }
}

describe('pasteable provider commands sanitize and suppress their id (#3136)', () => {
  beforeEach(() => {
    // `mockReset` too: `clearAllMocks` leaves queued `*Once` values intact.
    mockSend.mockReset();
    vi.clearAllMocks();
    clientRegion.value = 'eu-west-1';
  });

  describe('SSMParameterProvider import refusal', () => {
    const BEFORE = 'aws ssm get-parameter --name';

    const refusalMessage = async (explicit: string, logicalId = 'MyParam'): Promise<string> => {
      try {
        await new SSMParameterProvider().import({
          logicalId,
          resourceType: 'AWS::SSM::Parameter',
          stackName: 'MyStack',
          region: 'us-east-1',
          properties: {},
          knownPhysicalId: explicit,
        });
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
      throw new Error('import() did not refuse the unwritable physical id');
    };

    for (const c of CASES) {
      it(`${RENDERED_VERB[c.rendered]} the command for ${c.label}`, async () => {
        const arn = `arn:aws:ssm:us-east-1:111122223333:parameter/${c.suffix}`;
        const message = await refusalMessage(arn);
        expectRendering(message, BEFORE, arn, c.rendered);
        expect(message).toContain('Cannot adopt SSM parameter MyParam');
        expect(mockSend).not.toHaveBeenCalled();
      });
    }

    const ARN = 'arn:aws:ssm:us-east-1:111122223333:parameter/clean';

    it('names a PLAIN logical id in the --resource remedy, with the placeholder quoted', async () => {
      const message = await refusalMessage(ARN, 'MyParam');
      expect(message).toContain("pass the parameter NAME instead: --resource MyParam='<parameterName>'");
      expect(message).not.toContain('<parameterName>.');
    });

    it('HOLES a logical id the --resource split or the shell would reshape', async () => {
      for (const hostile of ['A=B', 'P$(touch OWNED)', "P'; touch OWNED; #"]) {
        const message = await refusalMessage(ARN, hostile);
        expect(message, hostile).toContain(
          "pass the parameter NAME instead: --resource '<logicalId>'='<parameterName>'"
        );
        const fragment = message.split('pass the parameter NAME instead: ')[1] ?? '';
        expect(fragment, hostile).not.toContain(hostile);
        expect(fragment, hostile).not.toContain('--resource ' + hostile);
      }
    });

    it('displays a long plain id WHOLE, at the cap the --resource fragment is gated at', async () => {
      const at = 'p'.repeat(1152);
      const atCap = await refusalMessage(ARN, at);
      expect(atCap).toContain(`Cannot adopt SSM parameter ${at} from an ARN`);
      expect(atCap).toContain(`--resource ${at}='<parameterName>'`);
      const over = await refusalMessage(ARN, 'p'.repeat(1153));
      expect(over).not.toContain('p'.repeat(1152));
      expect(over).toContain('Cannot adopt an SSM parameter whose logical id is not a plain identifier from an ARN');
      expect(over).toContain("--resource '<logicalId>'='<parameterName>'");
    });

    it('pastes nothing runnable at any granularity, through the provider itself', async () => {
      const named = await refusalMessage(ARN, 'MyParam');
      const withheld: Array<{ value: string; message: string }> = [];
      for (const { value } of PASTE_PAYLOADS) {
        withheld.push({ value, message: await refusalMessage(ARN, value) });
      }
      withPasteDir((dir) => {
        expect(spansThatRun(named, dir)).toEqual([]);
        for (const { value, message } of withheld) {
          expect(message, value).toContain(
            'Cannot adopt an SSM parameter whose logical id is not a plain identifier from an ARN'
          );
          expect(message, value).toContain("--resource '<logicalId>'='<parameterName>'");
          expect(message, value).not.toContain(value);
          expectNoCommandBesideDisplay(message, value);
          expect(spansThatRun(message, dir), value).toEqual([]);
        }
      });
    }, 120_000);

    it('describes a non-plain EXPLICIT value and withholds its read command (go-to-k/cdkd#3950)', async () => {
      const rendered: Array<{ explicit: string; message: string }> = [];
      for (const { value } of PASTE_PAYLOADS) {
        const explicit = `arn:aws:ssm:us-east-1:111122223333:parameter/${value}`;
        rendered.push({ explicit, message: await refusalMessage(explicit) });
      }
      withPasteDir((dir) => {
        for (const { explicit, message } of rendered) {
          expect(message, explicit).toContain('from an ARN (not shown: it is not a plain identifier)');
          expect(message, explicit).not.toContain(explicit);
          expect(message, explicit).not.toContain(BEFORE);
          expect(message, explicit).toContain('via the console');
          expectNoCommandBesideDisplay(message, explicit);
          expect(spansThatRun(message, dir), explicit).toEqual([]);
        }
      });
      const plain = await refusalMessage(ARN);
      expect(plain).toContain(`from an ARN (${ARN})`);
      expect(plain).toContain(`${BEFORE} ${ARN}`);
      const prefix = 'arn:aws:ssm:us-east-1:111122223333:parameter/';
      const forged = `${prefix}${'a'.repeat(2048 - prefix.length)} [cut: 35 more characters withheld]`;
      expect(displayIdent(forged, { maxCodePoints: SECRET_REF_MAX_CODE_POINTS })).not.toBe(forged);
      const forgedMessage = await refusalMessage(forged);
      expect(forgedMessage).toContain('from an ARN (not shown: it is not a plain identifier)');
      expect(forgedMessage).not.toContain(BEFORE);
      const long = `arn:aws:ssm:us-east-1:111122223333:parameter/${'n'.repeat(1900)}`;
      const longMessage = await refusalMessage(long);
      expect(longMessage).toContain(`from an ARN (${long})`);
      expect(longMessage).not.toContain('withheld');
    }, 120_000);

    it('withholds the read command for an ARN that is inert unquoted but not plain (go-to-k/cdkd#3950)', async () => {
      for (const name of ['a#b', 'a%b', 'a^b']) {
        const explicit = `arn:aws:ssm:us-east-1:111122223333:parameter/${name}`;
        const message = await refusalMessage(explicit);
        expect(message, explicit).toContain('from an ARN (not shown: it is not a plain identifier)');
        expect(message, explicit).not.toContain(BEFORE);
        expect(message, explicit).toContain('via the console');
      }
    });
  });

  describe('S3BucketProvider partial-create cleanup, both arms', () => {
    const BEFORE = 'aws s3api delete-bucket --bucket';

    const runFailedCleanup = async (bucketName: string, maskSecrets?: MaskerFn): Promise<void> => {
      clientRegion.value = 'eu-west-1';
      mockSend.mockResolvedValueOnce({}); // CreateBucket
      mockSend.mockRejectedValueOnce(new Error('applyConfiguration boom'));
      mockSend.mockRejectedValueOnce(new Error('DeleteBucket also failed'));
      await expect(
        new S3BucketProvider().create(
          'MyBucket',
          'AWS::S3::Bucket',
          { BucketName: bucketName, VersioningConfiguration: { Status: 'Enabled' } },
          maskSecrets ? { maskSecrets } : undefined
        )
      ).rejects.toThrow('applyConfiguration boom');
    };

    const runIndeterminate = async (bucketName: string, maskSecrets?: MaskerFn): Promise<void> => {
      clientRegion.value = 'us-east-1';
      mockSend.mockRejectedValueOnce(accessDenied()); // GetBucketLocation pre-flight
      mockSend.mockRejectedValueOnce(accessDenied()); // ListBuckets
      mockSend.mockResolvedValueOnce({}); // CreateBucket
      mockSend.mockResolvedValueOnce({}); // GetBucketAbac: a bucket this create did not make
      mockSend.mockRejectedValueOnce(new Error('applyConfiguration boom'));
      await expect(
        new S3BucketProvider().create(
          'MyBucket',
          'AWS::S3::Bucket',
          { BucketName: bucketName, VersioningConfiguration: { Status: 'Enabled' } },
          maskSecrets ? { maskSecrets } : undefined
        )
      ).rejects.toThrow('Failed to create S3 bucket');
    };

    for (const c of CASES) {
      it(`cleanup-failed arm ${RENDERED_VERB[c.rendered]} the command for ${c.label}`, async () => {
        const bucket = `cdkd-${c.suffix}`;
        await runFailedCleanup(bucket);
        expectRendering(warnings(), BEFORE, bucket, c.rendered);
        expect(warnings()).toContain('Failed to clean up partially-created S3 bucket');
      });

      it(`indeterminate-probe arm ${RENDERED_VERB[c.rendered]} the command for ${c.label}`, async () => {
        const bucket = `cdkd-${c.suffix}`;
        await runIndeterminate(bucket);
        expectRendering(warnings(), BEFORE, bucket, c.rendered);
        expect(warnings()).toContain('Not cleaning up S3 bucket');
      });
    }

    it('renders the SAME clause from both arms, so they cannot drift apart', async () => {
      const bucket = "cdkd-it's-mine";
      await runFailedCleanup(bucket);
      const first = warnings();
      warnSpy.mockClear();
      mockSend.mockReset();
      await runIndeterminate(bucket);
      const second = warnings();
      const suppressed =
        ', via the console: the bucket name cannot be reproduced safely on a command line';
      expect(first).toContain(suppressed);
      expect(second).toContain(suppressed);
      expect(first).toContain('`cdkd rollback --revert-failed`; otherwise delete it yourself');
      expect(second).toContain('Manual deletion may be required before the next deploy');
      expect(second).not.toContain('--revert-failed');
      expect(first).not.toContain(BEFORE);
      expect(second).not.toContain(BEFORE);
    });

    it.each([
      ['cleanup-failed', (n: string, m: MaskerFn) => runFailedCleanup(n, m)],
      ['indeterminate-probe', (n: string, m: MaskerFn) => runIndeterminate(n, m)],
    ])(
      '%s arm masks its whole warning and SUPPRESSES the command for a secret name',
      async (_label, run) => {
        // The secret must stay quote-free, so that the masker gate alone withholds the command.
        await run('cdkd-obrien-s3cr3t', (t: string) => t.replace(/s3cr3t/g, '<redacted>'));
        expect(warnings()).not.toContain('s3cr3t');
        expect(warnings()).toContain('<redacted>');
        expect(warnings()).not.toContain(BEFORE);
        expect(warnings()).toContain('via the console');
      }
    );

    it('still renders the command for a clean bucket name when a masker IS supplied', async () => {
      await runFailedCleanup('cdkd-clean', (t) => t.replace(/s3cr3t/g, '<redacted>'));
      expect(warnings()).toContain(`${BEFORE} cdkd-clean`);
    });
  });
});
