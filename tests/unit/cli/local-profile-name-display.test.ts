import { readFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import { writeProfileCredentialsFile } from '../../../src/cli/commands/local-profile-credentials-file.js';
import { resolveProfileCredentials } from '../../../src/cli/commands/local-start-api.js';
import {
  assumeRoleFallbackWarning,
  resolveHostCredentialsForSigV4,
} from '../../../src/cli/commands/local-invoke-agentcore.js';
import { ConsoleLogger, getLogger, setLogger } from '../../../src/utils/logger.js';
import { resetAwsClientDefaults } from '../../../src/utils/aws-client-defaults.js';

/**
 * Call subjects directly: `formatError` and `ConsoleLogger` sanitize causes and extra args,
 * masking a broken site.
 */

const ESC = '\u001b';
const CSI_C1 = '\u009b';
const BIDI_OVERRIDE = '\u202e';

const credsProviderMock = vi.fn();
const stsSendMock = vi.fn();
const stsDestroyMock = vi.fn();

vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn(() => ({
    config: { credentials: credsProviderMock },
    send: stsSendMock,
    destroy: stsDestroyMock,
  })),
  AssumeRoleCommand: vi.fn((input: unknown) => ({ input })),
}));

describe('writeProfileCredentialsFile: the refusal renders the name it is refusing (issue #3377)', () => {
  it('strips the terminal-forging classes its own validator does not reject', async () => {
    // The `]` trips the validator; the control character only rides along.
    for (const hostile of [ESC, CSI_C1, BIDI_OVERRIDE, '\u0085', '\u2028']) {
      let message = '';
      try {
        await writeProfileCredentialsFile(`pro${hostile}d]`, {
          accessKeyId: 'AKIA',
          secretAccessKey: 'secret',
        });
        throw new Error('expected a refusal');
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(
        message,
        `U+${hostile.codePointAt(0)!.toString(16)} survived into the refusal`
      ).not.toContain(hostile);
      expect(message).toContain('contains a forbidden character');
    }
  });

  it('gives the name a visible BOUNDARY, since every value reaching it is non-plain', async () => {
    await expect(
      writeProfileCredentialsFile('prod]evil', { accessKeyId: 'A', secretAccessKey: 'S' })
    ).rejects.toThrow('"prod]evil"');
    await expect(
      writeProfileCredentialsFile('prod]evil', { accessKeyId: 'A', secretAccessKey: 'S' })
    ).rejects.not.toThrow(`'"prod]evil"'`);
  });

  it('still WRITES a legitimate name byte-identically', async () => {
    const file = await writeProfileCredentialsFile('dev-sso', {
      accessKeyId: 'AKIA-PLAIN',
      secretAccessKey: 'secret-plain',
    });
    try {
      expect(readFileSync(file.hostPath, 'utf8')).toContain('[dev-sso]');
      expect(file.profileName).toBe('dev-sso');
    } finally {
      await file.dispose();
    }
  });
});

describe('resolveProfileCredentials: the message half and the PASTEABLE half take different helpers (issue #3377)', () => {
  beforeEach(() => {
    credsProviderMock.mockReset();
    stsSendMock.mockReset();
    stsDestroyMock.mockReset();
    credsProviderMock.mockResolvedValue(undefined);
  });

  it('sanitizes the name in the MESSAGE half', async () => {
    for (const hostile of [ESC, CSI_C1, BIDI_OVERRIDE, '\u0085', '\u2028']) {
      let message = '';
      try {
        await resolveProfileCredentials(`pro${hostile}d`);
        throw new Error('expected a refusal');
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(
        message,
        `U+${hostile.codePointAt(0)!.toString(16)} survived into the message`
      ).not.toContain(hostile);
      expect(message).toContain('resolved without usable credentials');
    }
  });

  it('offers the `aws sso login` command for a name that is safe to paste', async () => {
    await expect(resolveProfileCredentials('dev-sso')).rejects.toThrow(
      'aws sso login --profile dev-sso'
    );
  });

  it('REFUSES to build the command out of a name the shell would reinterpret', async () => {
    // `~evil` and `-rf` are all plain identifier characters, so displayIdent renders them bare;
    // the shell misreads them.
    for (const name of ['~evil', '-rf', '~/x']) {
      let message = '';
      try {
        await resolveProfileCredentials(name);
        throw new Error('expected a refusal');
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message, `${name} was pasted into a command`).not.toContain(
        `aws sso login --profile ${name}`
      );
      expect(message).toContain('cdkd is not writing the command out');
      expect(message).toContain(name);
    }
  });

  it('keeps a long name out of the pasteable command via the same predicate', async () => {
    // Long enough that displayIdent truncates it.
    const long = 'a'.repeat(4000);
    await expect(resolveProfileCredentials(long)).rejects.toThrow(
      'cdkd is not writing the command out'
    );
  });
});

describe('local invoke-agentcore: the fallback notice sanitizes the profile name (issue #3377)', () => {
  const warnings: string[] = [];
  let previousLogger: ConsoleLogger;

  class CapturingLogger extends ConsoleLogger {
    override warn(message: string, ...args: unknown[]): void {
      warnings.push(message);
      void args;
    }
  }

  beforeEach(() => {
    warnings.length = 0;
    credsProviderMock.mockReset();
    stsSendMock.mockReset();
    stsDestroyMock.mockReset();
    resetAwsClientDefaults();
    // Save via `getLogger()`: restoring a fresh ConsoleLogger would lose the level or logger set
    // by sibling describes.
    previousLogger = getLogger();
    setLogger(new CapturingLogger());
  });

  afterEach(() => {
    setLogger(previousLogger);
    resetAwsClientDefaults();
  });

  it('renders the name through displayIdent on the --assume-role failure path', async () => {
    stsSendMock.mockRejectedValue(new Error('AccessDenied'));
    credsProviderMock.mockResolvedValue({
      accessKeyId: 'AKIA-PROFILE',
      secretAccessKey: 'SECRET-PROFILE',
    });

    const creds = await resolveHostCredentialsForSigV4(
      { profile: `pro${ESC}d`, assumeRole: 'arn:aws:iam::111122223333:role/Agent' } as never,
      {
        runtimeArn: 'arn:aws:bedrock-agentcore:us-east-1:111122223333:runtime/Agent',
        runtimeName: 'Agent',
      } as never,
      undefined,
      'us-east-1'
    );

    expect(creds.accessKeyId).toBe('AKIA-PROFILE');
    const fallback = warnings.find((w) => w.includes('Falling back to'));
    expect(fallback, 'the fallback notice did not fire').toBeDefined();
    expect(fallback, 'ESC survived into the fallback notice').not.toContain(ESC);
    expect(fallback).toContain('--profile');
    expect(fallback).toContain('"pro d"');
  });

  it('leaves a legitimate name bare on the same line', async () => {
    stsSendMock.mockRejectedValue(new Error('AccessDenied'));
    credsProviderMock.mockResolvedValue({
      accessKeyId: 'AKIA-PROFILE',
      secretAccessKey: 'SECRET-PROFILE',
    });

    await resolveHostCredentialsForSigV4(
      { profile: 'dev-sso', assumeRole: 'arn:aws:iam::111122223333:role/Agent' } as never,
      {
        runtimeArn: 'arn:aws:bedrock-agentcore:us-east-1:111122223333:runtime/Agent',
        runtimeName: 'Agent',
      } as never,
      undefined,
      'us-east-1'
    );

    expect(warnings.find((w) => w.includes('Falling back to'))).toContain(
      'Falling back to --profile dev-sso.'
    );
  });
});

describe('assumeRoleFallbackWarning: both untrusted values, both twins (issue #3377)', () => {
  const ARN = 'arn:aws:iam::111122223333:role/AgentExec';

  /**
   * `$fault` plus `$metadata` marks a modeled STS exception, whose message the fallback notice
   * keeps.
   */
  function stsServiceError(name: string, message: string): Error {
    return Object.assign(new Error(message), {
      name,
      $fault: 'client',
      $metadata: { httpStatusCode: 400 },
    });
  }

  it('sanitizes the PROFILE, and quotes it when the value was altered', () => {
    for (const hostile of [ESC, CSI_C1, BIDI_OVERRIDE, '\u0085', '\u2028']) {
      const line = assumeRoleFallbackWarning({
        assumeRoleArn: ARN,
        purpose: '--sigv4 signing',
        error: new Error('AccessDenied'),
        profile: `pro${hostile}d`,
        fallbackWithoutProfile: 'shell credentials',
      });
      expect(
        line,
        `U+${hostile.codePointAt(0)!.toString(16)} survived into the fallback notice`
      ).not.toContain(hostile);
      expect(line).toContain('"pro d"');
    }
  });

  it('sanitizes the ROLE ARN, which is the WIDER boundary of the two', () => {
    const line = assumeRoleFallbackWarning({
      assumeRoleArn: `arn:aws:iam::111122223333:role/A${ESC}[2Kgent`,
      purpose: 'the fromS3 bundle download',
      error: new Error('AccessDenied'),
      profile: 'dev-sso',
      fallbackWithoutProfile: 'the default credentials',
    });
    expect(line, 'ESC survived in the ARN').not.toContain(ESC);
  });

  it("sanitizes the ERROR, which is how the ARN comes back in (issue #3377)", () => {
    // The ARN is clean on purpose, so the hostile character can only arrive through the error.
    for (const hostile of [ESC, CSI_C1, BIDI_OVERRIDE, '\u0085', '\u2028']) {
      const line = assumeRoleFallbackWarning({
        assumeRoleArn: 'arn:aws:iam::111122223333:role/AgentExec',
        purpose: '--sigv4 signing',
        error: stsServiceError(
          'ValidationError',
          `1 validation error: Value 'arn:aws:iam::111122223333:role/A${hostile}X' at 'roleArn' failed`
        ),
        profile: 'dev-sso',
        fallbackWithoutProfile: 'shell credentials',
      });
      expect(
        line,
        `U+${hostile.codePointAt(0)!.toString(16)} survived through the error message`
      ).not.toContain(hostile);
      expect(line).toContain('1 validation error');
    }
    expect(
      assumeRoleFallbackWarning({
        assumeRoleArn: 'arn:aws:iam::111122223333:role/AgentExec',
        purpose: '--sigv4 signing',
        error: `plain${ESC}[2Kstring`,
        profile: undefined,
        fallbackWithoutProfile: 'shell credentials',
      })
    ).not.toContain(ESC);
  });

  it('is the IDENTITY on legitimate values, so no existing line changes', () => {
    expect(
      assumeRoleFallbackWarning({
        assumeRoleArn: ARN,
        purpose: '--sigv4 signing',
        error: stsServiceError('AccessDenied', 'not authorized to perform: sts:AssumeRole'),
        profile: 'dev-sso',
        fallbackWithoutProfile: 'shell credentials',
      })
    ).toBe(
      `--assume-role: STS AssumeRole(${ARN}) failed for --sigv4 signing: AccessDenied: not authorized to perform: sts:AssumeRole. ` +
        `Falling back to --profile dev-sso.`
    );
  });

  it('renders a LEGAL long role ARN without cutting it (issue go-to-k/cdkd#3390 round 3)', () => {
    const longArn = `arn:aws:iam::111122223333:role/${'p'.repeat(400)}/LongRoleName`;
    expect(longArn.length).toBeGreaterThan(255);
    const line = assumeRoleFallbackWarning({
      assumeRoleArn: longArn,
      purpose: '--sigv4 signing',
      error: new Error('AccessDenied'),
      profile: 'dev-sso',
      fallbackWithoutProfile: 'shell credentials',
    });
    expect(line, 'a legal ARN was truncated').not.toContain('more characters withheld');
    expect(line).toContain(longArn);
    const absurd = `arn:aws:iam::111122223333:role/${'p'.repeat(1200)}`;
    expect(
      assumeRoleFallbackWarning({
        assumeRoleArn: absurd,
        purpose: '--sigv4 signing',
        error: new Error('AccessDenied'),
        profile: 'dev-sso',
        fallbackWithoutProfile: 'shell credentials',
      })
    ).toContain('more characters withheld');
  });

  it('names the no-profile fallback its caller chose, per site', () => {
    expect(
      assumeRoleFallbackWarning({
        assumeRoleArn: ARN,
        purpose: '--sigv4 signing',
        error: 'plain string failure',
        profile: undefined,
        fallbackWithoutProfile: 'shell credentials',
      })
    ).toBe(
      `--assume-role: STS AssumeRole(${ARN}) failed for --sigv4 signing: ` +
        `unknown; 20-character message withheld, logged at debug level under --verbose. ` +
        `Falling back to shell credentials.`
    );
    expect(
      assumeRoleFallbackWarning({
        assumeRoleArn: ARN,
        purpose: 'the fromS3 bundle download',
        error: new Error('boom'),
        profile: undefined,
        fallbackWithoutProfile: 'the default credentials',
      })
    ).toContain('Falling back to the default credentials.');
  });
});
