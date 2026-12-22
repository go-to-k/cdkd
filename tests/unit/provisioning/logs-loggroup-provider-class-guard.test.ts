import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { PutRetentionPolicyCommand } from '@aws-sdk/client-cloudwatch-logs';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudWatchLogs: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
    sts: {
      send: vi.fn(() => Promise.resolve({ Account: '123456789012' })),
      config: { region: () => Promise.resolve('us-east-1') },
    },
  }),
}));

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

import { LogsLogGroupProvider } from '../../../src/provisioning/providers/logs-loggroup-provider.js';
import { PASTE_PAYLOADS, spansThatRun, withPasteDir } from '../utils/paste-harness.js';
import { companionFiles } from '../../../scripts/provider-companion-files.ts';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';

const RESOURCE_TYPE = 'AWS::Logs::LogGroup';
const PHYSICAL_ID = '/cdkd/class-guard-test';

describe('LogsLogGroupProvider LogGroupClass update guard', () => {
  let provider: LogsLogGroupProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockResolvedValue({});
    provider = new LogsLogGroupProvider();
  });

  it('throws ResourceUpdateNotSupportedError on a STANDARD -> INFREQUENT_ACCESS change, before any mutation', async () => {
    await expect(
      provider.update(
        'ClassLg',
        PHYSICAL_ID,
        RESOURCE_TYPE,
        // RetentionInDays also changes, so a guard placed after the retention branch would send
        // PutRetentionPolicy first.
        { LogGroupClass: 'INFREQUENT_ACCESS', RetentionInDays: 7 },
        { LogGroupClass: 'STANDARD', RetentionInDays: 1 }
      )
    ).rejects.toMatchObject({ name: 'ResourceUpdateNotSupportedError' });

    expect(mockSend).not.toHaveBeenCalled();
  });

  it('treats an absent property as STANDARD (absent -> INFREQUENT_ACCESS throws)', async () => {
    await expect(
      provider.update('ClassLg', PHYSICAL_ID, RESOURCE_TYPE, { LogGroupClass: 'INFREQUENT_ACCESS' }, {})
    ).rejects.toThrow(ResourceUpdateNotSupportedError);
  });

  it('does NOT throw on an explicit-STANDARD <-> absent transition (both mean the default class)', async () => {
    await expect(
      provider.update('ClassLg', PHYSICAL_ID, RESOURCE_TYPE, {}, { LogGroupClass: 'STANDARD' })
    ).resolves.toBeDefined();
  });

  it('proceeds with unrelated updates when the class is unchanged', async () => {
    await provider.update(
      'ClassLg',
      PHYSICAL_ID,
      RESOURCE_TYPE,
      { LogGroupClass: 'INFREQUENT_ACCESS', RetentionInDays: 7 },
      { LogGroupClass: 'INFREQUENT_ACCESS', RetentionInDays: 1 }
    );

    const retention = mockSend.mock.calls.find(
      (c) => c[0] instanceof PutRetentionPolicyCommand
    );
    expect(retention).toBeDefined();
  });

  it('throws on a change to the DELIVERY class too', async () => {
    await expect(
      provider.update(
        'ClassLg',
        PHYSICAL_ID,
        RESOURCE_TYPE,
        { LogGroupClass: 'DELIVERY' },
        { LogGroupClass: 'STANDARD' }
      )
    ).rejects.toThrow(ResourceUpdateNotSupportedError);
  });

  it('names the class transition it refused, in both directions', async () => {
    const forward = await provider
      .update(
        'ClassLg',
        PHYSICAL_ID,
        RESOURCE_TYPE,
        { LogGroupClass: 'INFREQUENT_ACCESS' },
        { LogGroupClass: 'STANDARD', RetentionInDays: 30 }
      )
      .catch((e: Error) => e);
    expect((forward as Error).message).toMatch(/\(from STANDARD to INFREQUENT_ACCESS\)/);

    const backward = await provider
      .update(
        'ClassLg',
        PHYSICAL_ID,
        RESOURCE_TYPE,
        { LogGroupClass: 'STANDARD', RetentionInDays: 30 },
        { LogGroupClass: 'INFREQUENT_ACCESS' }
      )
      .catch((e: Error) => e);
    expect((backward as Error).message).toMatch(/\(from INFREQUENT_ACCESS to STANDARD\)/);
  });

  it('names --force-stateful-recreation when the log group retains data (stateful guard)', async () => {
    const err = await provider
      .update(
        'ClassLg',
        PHYSICAL_ID,
        RESOURCE_TYPE,
        { LogGroupClass: 'INFREQUENT_ACCESS', RetentionInDays: 7 },
        { LogGroupClass: 'STANDARD', RetentionInDays: 7 }
      )
      .catch((e: Error) => e);
    expect((err as Error).message).toMatch(/--replace --force-stateful-recreation/);
  });

  it('names it for a NEVER-EXPIRING log group too — the advice is unconditional (issue #2558)', async () => {
    const err = await provider
      .update(
        'ClassLg',
        PHYSICAL_ID,
        RESOURCE_TYPE,
        { LogGroupClass: 'INFREQUENT_ACCESS' },
        { LogGroupClass: 'STANDARD' }
      )
      .catch((e: Error) => e);
    expect((err as Error).message).toMatch(/--replace --force-stateful-recreation/);
    expect((err as Error).message).toMatch(/no per-resource granularity/i);
  });

  it('names it when only the DESIRED bag drops the retention (the recorded one still has it)', async () => {
    const err = await provider
      .update(
        'ClassLg',
        PHYSICAL_ID,
        RESOURCE_TYPE,
        { LogGroupClass: 'INFREQUENT_ACCESS' },
        { LogGroupClass: 'STANDARD', RetentionInDays: 7 }
      )
      .catch((e: Error) => e);
    expect((err as Error).message).toMatch(/--replace --force-stateful-recreation/);
  });
});

describe('LogGroupClass refusal names the deletion-protection dead-end (#2579)', () => {
  let provider: LogsLogGroupProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockResolvedValue({});
    provider = new LogsLogGroupProvider();
  });

  const refuse = async (
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>
  ): Promise<string> => {
    const err = await provider
      .update('ClassLg', PHYSICAL_ID, RESOURCE_TYPE, properties, previousProperties)
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(ResourceUpdateNotSupportedError);
    expect(mockSend).not.toHaveBeenCalled();
    return (err as Error).message;
  };

  it('says the two flags alone will NOT succeed, and names the out-of-band disable command', async () => {
    const message = await refuse(
      { LogGroupClass: 'INFREQUENT_ACCESS', DeletionProtectionEnabled: true },
      { LogGroupClass: 'STANDARD', DeletionProtectionEnabled: true }
    );

    expect(message).toContain(
      '--replace --force-stateful-recreation alone will NOT succeed while AWS still has it on'
    );
    expect(message).toContain('cdkd deploy has no --remove-protection flag');
    expect(message).toContain("cdkd's recorded properties for this log group");
    expect(message).toContain('only cdkd destroy and cdkd state destroy act on one');
    // Unquoted on purpose: shellQuote leaves this id bare, the form
    // tests/integration/loggroup-class-guard/verify.sh greps.
    expect(message).toContain(
      `aws logs put-log-group-deletion-protection --log-group-identifier ${PHYSICAL_ID} --no-deletion-protection-enabled`
    );
    expect(message).toContain(
      'Read "Deletion protection blocks a replacement" at https://cdkd.dev/cli-deploy-safety/#deletion-protection-blocks-a-replacement-and-deploy-cannot-clear-it'
    );
    expect(message).toContain('depend on your UpdateReplacePolicy');
    expect(
      message.indexOf('https://cdkd.dev/cli-deploy-safety/#deletion-protection-blocks-a-replacement-and-deploy-cannot-clear-it'),
      'the doc hand-off must come BEFORE the disable command, not after it'
    ).toBeLessThan(message.indexOf('put-log-group-deletion-protection'));
    expect(message).not.toMatch(/re-enable it on the NEW log group/);
    expect(message).not.toMatch(/which the replacement deletes/);
    expect(message).not.toMatch(/stops tracking/);
    expect(message).toMatch(/no per-resource granularity/i);
    expect(message).toMatch(/\(from STANDARD to INFREQUENT_ACCESS\)/);
  });

  it('treats the boolean-as-string shape `"true"` as protected', async () => {
    const message = await refuse(
      { LogGroupClass: 'INFREQUENT_ACCESS', DeletionProtectionEnabled: 'true' },
      { LogGroupClass: 'STANDARD', DeletionProtectionEnabled: 'true' }
    );
    expect(message).toContain('cdkd deploy has no --remove-protection flag');
  });

  describe('the disable command sanitizes or suppresses the state-borne id (#2669)', () => {
    const refuseWithId = async (physicalId: string): Promise<string> => {
      const err = await provider
        .update(
          'ClassLg',
          physicalId,
          RESOURCE_TYPE,
          { LogGroupClass: 'INFREQUENT_ACCESS', DeletionProtectionEnabled: true },
          { LogGroupClass: 'STANDARD', DeletionProtectionEnabled: true }
        )
        .catch((e: Error) => e);
      expect(err).toBeInstanceOf(ResourceUpdateNotSupportedError);
      return (err as Error).message;
    };

    it('withholds the command for an id carrying a single quote instead of pasting it raw', async () => {
      const message = await refuseWithId("/cdkd/it's-a-group");
      expect(message).not.toContain('put-log-group-deletion-protection');
      expect(message).not.toContain("it's-a-group");
      expect(message).toContain('cannot be reproduced safely on a command line');
    });

    it('SUPPRESSES the whole command for an id carrying a control byte, and says why', async () => {
      const message = await refuseWithId('/cdkd/forged\u001b[2Kline');
      expect(message).not.toContain('put-log-group-deletion-protection');
      expect(message).not.toContain('\u001b');
      expect(message).toContain(
        'the physical id cdkd recorded for this resource cannot be reproduced safely on a command line'
      );
      expect(message).toContain('Then re-deploy with --replace --force-stateful-recreation');
      expect(message).toContain('Read "Deletion protection blocks a replacement" at https://cdkd.dev/cli-deploy-safety/#deletion-protection-blocks-a-replacement-and-deploy-cannot-clear-it');
      expect(message).toContain('cdkd deploy has no --remove-protection flag');
    });

    it('SUPPRESSES it for a non-ASCII id too (asciiOnly is a positive allowlist)', async () => {
      const message = await refuseWithId('/cdkd/gr\u00fcppe');
      expect(message).not.toContain('put-log-group-deletion-protection');
      expect(message).toContain('cannot be reproduced safely on a command line');
    });

    it('keeps the command for a real name with a mid-word # (go-to-k/cdkd#3950)', async () => {
      const message = await refuseWithId('/app#blue');
      expect(message).toContain('aws logs put-log-group-deletion-protection --log-group-identifier ');
      expect(message).toContain('/app#blue');
    });

    it('pastes nothing runnable for any payload as the log group name (go-to-k/cdkd#3950)', async () => {
      const ids = [...PASTE_PAYLOADS.map((p) => p.value), 'x`touch${IFS}OWNED`y', 'x;>OWNED;#'];
      const messages: Array<{ id: string; message: string }> = [];
      for (const id of ids) messages.push({ id, message: await refuseWithId(id) });
      withPasteDir((dir) => {
        for (const { id, message } of messages) {
          expect(spansThatRun(message, dir), id).toEqual([]);
          expect(message, id).not.toContain('put-log-group-deletion-protection');
        }
      });
    }, 120_000);

    it('leaves a clean id bare — the shape the loggroup-class-guard fixture greps', async () => {
      const message = await refuseWithId('/cdkd-integ/loggroup-class-guard/class');
      expect(message).toContain(
        'aws logs put-log-group-deletion-protection --log-group-identifier /cdkd-integ/loggroup-class-guard/class --no-deletion-protection-enabled'
      );
    });
  });

  it('leaves the existing advice untouched when the recorded bag has no protection', async () => {
    const message = await refuse(
      { LogGroupClass: 'INFREQUENT_ACCESS' },
      { LogGroupClass: 'STANDARD' }
    );
    // Anchor on the unprotected arm's tail: the protected arm has the same opening clause,
    // differing only in case.
    expect(message).toContain(
      '(its stored log events are lost), or revert the LogGroupClass change.'
    );
    expect(message).not.toMatch(/DeletionProtection/);
    expect(message).not.toMatch(/remove-protection/);
    expect(message).not.toMatch(/put-log-group-deletion-protection/);
  });

  it('leaves it untouched for an explicit `false` too (the always-present-field case)', async () => {
    const message = await refuse(
      { LogGroupClass: 'INFREQUENT_ACCESS', DeletionProtectionEnabled: false },
      { LogGroupClass: 'STANDARD', DeletionProtectionEnabled: false }
    );
    expect(message).toContain(
      '(its stored log events are lost), or revert the LogGroupClass change.'
    );
    expect(message).not.toMatch(/remove-protection/);
    expect(message).not.toMatch(/put-log-group-deletion-protection/);
  });

  it('ignores protection that only the DESIRED bag adds (AWS is still unprotected)', async () => {
    const message = await refuse(
      { LogGroupClass: 'INFREQUENT_ACCESS', DeletionProtectionEnabled: true },
      { LogGroupClass: 'STANDARD' }
    );
    expect(message).toContain(
      '(its stored log events are lost), or revert the LogGroupClass change.'
    );
    expect(message).not.toMatch(/remove-protection/);
    expect(message).not.toMatch(/put-log-group-deletion-protection/);
  });

  it('still warns when the DESIRED bag clears protection but the recorded bag has it', async () => {
    const message = await refuse(
      { LogGroupClass: 'INFREQUENT_ACCESS', DeletionProtectionEnabled: false },
      { LogGroupClass: 'STANDARD', DeletionProtectionEnabled: true }
    );
    expect(message).toContain('cdkd deploy has no --remove-protection flag');
    expect(message).toMatch(/does NOT clear it in the same deploy/);
  });
});

describe('the LogGroupClass protection remedy stays in step with its doc (#2579)', () => {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const providerPath = join(repoRoot, 'src', 'provisioning', 'providers', 'logs-loggroup-provider.ts');
  const familyPaths = [providerPath, ...companionFiles(providerPath)];
  const familyCode = familyPaths.map((path) => ({
    path,
    code: readFileSync(path, 'utf8')
      .split('\n')
      .map((line) => (line.trim().startsWith('//') ? '' : line))
      .join('\n')
      .replace(/\/\*[\s\S]*?\*\//g, ''),
  }));
  const providerSrc = familyCode.map(({ code }) => code).join('\n');
  const doc = readFileSync(join(repoRoot, 'docs', 'cli-deploy-safety.md'), 'utf8');
  /**
   * Fenced code blocks only: prose naming the command must not keep this green after the runnable
   * example is deleted.
   */
  const docFenced = [...doc.matchAll(/^[ \t]*```[^\n]*\n([\s\S]*?)^[ \t]*```/gm)]
    .map((m) => m[1])
    .join('\n')
    .replace(/\s+/g, ' ');

  const PHRASES = [
    // Not `--remove-protection`: it occurs more than once in the provider and would fail the
    // uniqueness check.
    'aws logs put-log-group-deletion-protection',
    '--log-group-identifier',
    '--no-deletion-protection-enabled',
  ] as const;

  it('the phrase set is non-empty (guards the sweep below from passing vacuously)', () => {
    expect(PHRASES.length).toBeGreaterThanOrEqual(3);
  });

  it('reads the whole provider family, and every file in it holds code', () => {
    expect(familyPaths.length).toBeGreaterThan(1);
    for (const { path, code } of familyCode) {
      expect(/\bexport\b/.test(code), `${path} has no code left after stripping comments`).toBe(
        true
      );
    }
  });

  it('the doc SECTION the refusal tells the reader to open still exists', () => {
    const matches = [
      ...providerSrc.matchAll(/Read "([^"]+)" at https:\/\/cdkd\.dev\/cli-deploy-safety\//g),
    ];
    expect(
      matches.length,
      'expected EXACTLY one doc hand-off in the logs-loggroup provider code. ZERO means ' +
        'the refusal no longer sends the reader anywhere — if that was deliberate, ' +
        'drop this fence; if not, the reader has been left with no next step. MORE ' +
        'THAN ONE (a second copy in code; comments are stripped) makes this fence ' +
        'inert, because it would then validate whichever copy comes first'
    ).toBe(1);
    const section = matches[0][1];
    const headings = [...doc.matchAll(/^#{2,6} (.+)$/gm)].map((m) => m[1]);
    expect(
      headings.filter((h) => h.includes(section)),
      `the logs-loggroup provider sends the reader to "${section}"; exactly one heading in ` +
        'docs/cli-deploy-safety.md must contain it — zero means the reference is ' +
        'dangling, more than one means it is ambiguous. Headings: ' +
        headings.join(' | ')
    ).toHaveLength(1);
  });

  for (const phrase of PHRASES) {
    it(`\`${phrase}\` appears in the provider and in docs/cli-deploy-safety.md`, () => {
      const inSource = providerSrc.split(phrase).length - 1;
      expect(
        inSource,
        `"${phrase}" must appear EXACTLY once in the logs-loggroup provider code — a ` +
          'second copy (comments are stripped, so one in code) makes this fence inert'
      ).toBe(1);
      expect(
        docFenced,
        `the logs-loggroup provider emits "${phrase}" but no fenced example in ` +
          'docs/cli-deploy-safety.md contains it — the message and its documented ' +
          'runnable example have to move together'
      ).toContain(phrase);
    });
  }
});
