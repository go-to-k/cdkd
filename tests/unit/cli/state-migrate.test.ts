import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { ENUM_ABSENT_REGION } from '../_enum-absent-region.js';
/**
 * Issue [#2275](https://github.com/go-to-k/cdkd/issues/2275): the confirmation
 * prompt this file drives now REFUSES a non-interactive stdin
 * (`CdkdError` / `NON_INTERACTIVE_CONFIRM`, from the shared
 * `confirmOrRefuse` helper) instead of hanging on a `question` an EOF stdin
 * can never settle. Vitest's stdin is NOT a TTY, so every case that exercises
 * the PROMPT has to present as interactive; the refusal cases set it back.
 */
import { setStdinIsTty } from '../../stdin-tty.js';

const errorSpy = vi.hoisted(() => vi.fn());
const infoSpy = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: infoSpy,
    warn: warnSpy,
    error: errorSpy,
    child: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  }),
}));

/**
 * The region the AWS SDK's own chain answers (go-to-k/cdkd#2100): `undefined`
 * by default, so a bare run falls back to `us-east-1` as every case below was
 * written against.
 */
const profileRegion = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock('@aws-sdk/client-sts', async (importActual) => {
  const actual = await importActual<typeof import('@aws-sdk/client-sts')>();
  return {
    ...actual,
    STSClient: vi.fn(() => ({
      config: {
        region: async (): Promise<string> => {
          if (!profileRegion.value) throw new Error('Region is missing');
          return profileRegion.value;
        },
      },
      destroy: vi.fn(),
    })),
  };
});

const mockStsSend = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: vi.fn(() => ({
    sts: { send: mockStsSend },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: vi.fn(),
}));

const mockResolveBucketRegion = vi.hoisted(() => vi.fn<(name: string) => Promise<string>>());
vi.mock('../../../src/utils/aws-region-resolver.js', () => ({
  resolveBucketRegion: mockResolveBucketRegion,
}));

// S3 client mock — every command we send is a class instance whose constructor
// name we match against. Each test wires up `s3SendImpl` to drive the responses.
const s3SendImpl = vi.hoisted(() => vi.fn<(cmd: { constructor: { name: string }; input?: unknown }) => Promise<unknown>>());
const s3DestroySpy = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-s3', async (importActual) => {
  const actual = await importActual<typeof import('@aws-sdk/client-s3')>();
  return {
    ...actual,
    // `config.region()` reports the region the client was constructed with, as
    // the real SDK client does. The destination bucket's policy derives its
    // ARN partition from it (issue #1794).
    S3Client: vi.fn((cfg?: { region?: string }) => ({
      send: s3SendImpl,
      destroy: s3DestroySpy,
      config: { region: async () => cfg?.region ?? 'us-east-1' },
    })),
  };
});

// readline confirmation prompt — scriptable via readlineQuestion.mockResolvedValue('y'/'n').
const readlineQuestion = vi.hoisted(() => vi.fn<(p: string) => Promise<string>>());
const readlineClose = vi.hoisted(() => vi.fn());
vi.mock('node:readline/promises', () => ({
  createInterface: vi.fn(() => ({
    question: readlineQuestion,
    close: readlineClose,
  })),
}));

import { createStateCommand } from '../../../src/cli/commands/state.js';

function captureStdout(): { output: string[]; restore: () => void } {
  const output: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    output.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
    return true;
  }) as typeof process.stdout.write;
  return {
    output,
    restore: () => {
      process.stdout.write = original;
    },
  };
}

async function runMigrate(args: string[]): Promise<string> {
  const cap = captureStdout();
  try {
    const stateCmd = createStateCommand();
    stateCmd.exitOverride();
    stateCmd.commands.forEach((sub) => sub.exitOverride());
    await stateCmd.parseAsync(args, { from: 'user' });
  } finally {
    cap.restore();
  }
  return cap.output.join('');
}

/**
 * Build an S3 send-mock plan keyed by command-class name. Each entry is a
 * function returning the desired response (or throwing). A command may be
 * called multiple times — the array entry is consumed sequentially per
 * invocation, and the last entry is sticky after exhaustion.
 */
function planS3(plan: Record<string, Array<() => unknown>>): void {
  // A plan that does not script it reads an SSE-S3 source (go-to-k/cdkd#8828).
  plan = {
    GetBucketEncryptionCommand: [
      () =>
        Object.assign(new Error('none'), { name: 'ServerSideEncryptionConfigurationNotFoundError' }),
    ],
    ...plan,
  };
  const counters: Record<string, number> = {};
  s3SendImpl.mockImplementation((cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    const handlers = plan[name];
    if (!handlers || handlers.length === 0) {
      throw new Error(`Unexpected S3 command: ${name}`);
    }
    const idx = Math.min(counters[name] ?? 0, handlers.length - 1);
    counters[name] = (counters[name] ?? 0) + 1;
    const result = handlers[idx]!();
    if (result instanceof Error) throw result;
    return Promise.resolve(result);
  });
}

let originalIsTTY: boolean | undefined;
beforeEach(() => {
  originalIsTTY = process.stdin.isTTY;
  setStdinIsTty(true);
});
afterEach(() => {
  setStdinIsTty(originalIsTTY);
});

describe('cdkd state migrate', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    s3SendImpl.mockReset();
    s3DestroySpy.mockReset();
    mockStsSend.mockReset();
    mockResolveBucketRegion.mockReset();
    readlineQuestion.mockReset();
    readlineClose.mockReset();
    errorSpy.mockReset();
    infoSpy.mockReset();
    warnSpy.mockReset();

    mockStsSend.mockResolvedValue({ Account: '123456789012' });
    mockResolveBucketRegion.mockResolvedValue('us-east-1');

    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit-mock');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    vi.clearAllMocks();
  });

  it('refuses when source bucket does not exist', async () => {
    planS3({
      HeadBucketCommand: [
        () => {
          const e = new Error('NotFound') as Error & { name: string };
          e.name = 'NotFound';
          return e;
        },
      ],
    });

    await expect(
      runMigrate(['migrate', '--region', 'us-east-1', '--yes'])
    ).rejects.toThrow();
    const msg = String(errorSpy.mock.calls[0]?.[0] ?? '');
    expect(msg).toMatch(/Source bucket .* does not exist/);
  });

  it('refuses to migrate while a stack lock is held', async () => {
    planS3({
      HeadBucketCommand: [() => ({})], // source exists
      ListObjectsV2Command: [
        () => ({
          Contents: [
            { Key: 'cdkd/MyStack/us-east-1/state.json' },
            { Key: 'cdkd/MyStack/us-east-1/lock.json' }, // active lock
          ],
        }),
      ],
    });

    await expect(runMigrate(['migrate', '--region', 'us-east-1', '--yes'])).rejects.toThrow();
    const msg = String(errorSpy.mock.calls[0]?.[0] ?? '');
    expect(msg).toMatch(/active lock file/);
    expect(msg).toMatch(/lock\.json/);
  });

  describe('a bare run under a non-us-east-1 profile (go-to-k/cdkd#2100)', () => {
    const headPlan = (
      existing: string[],
      withState: string[] = existing,
      listFails: string[] = [],
      forbidden: string[] = []
    ) =>
      s3SendImpl.mockImplementation((cmd: { constructor: { name: string }; input?: unknown }) => {
        const name = cmd.constructor.name;
        const bucket = (cmd.input as { Bucket: string }).Bucket;
        if (name === 'HeadBucketCommand' && forbidden.includes(bucket)) {
          return Promise.reject(
            Object.assign(new Error('Forbidden'), { name: 'Forbidden', $metadata: { httpStatusCode: 403 } })
          );
        }
        if (name === 'HeadBucketCommand') {
          if (existing.includes(bucket)) return Promise.resolve({});
          return Promise.reject(Object.assign(new Error('NotFound'), { name: 'NotFound' }));
        }
        if (name === 'ListObjectsV2Command') {
          if (listFails.includes(bucket)) return Promise.reject(new Error('throttled'));
          return Promise.resolve(
            withState.includes(bucket)
              ? { KeyCount: 1, Contents: [{ Key: 'cdkd/MyStack/us-east-1/state.json' }] }
              : { KeyCount: 0 }
          );
        }
        return Promise.reject(new Error(`Unexpected S3 command: ${name}`));
      });
    afterEach(() => {
      profileRegion.value = undefined;
    });

    it('migrates the legacy bucket the OLD us-east-1 default named when the profile region has none', async () => {
      profileRegion.value = 'ap-northeast-1';
      headPlan(['cdkd-state-123456789012-us-east-1']);
      await runMigrate(['migrate', '--yes', '--dry-run']);
      expect(infoSpy).toHaveBeenCalledWith(
        '  source:      cdkd-state-123456789012-us-east-1 (resolved for --region us-east-1)'
      );
    });

    it("takes the profile region's own legacy bucket when the old default's is EMPTY", async () => {
      profileRegion.value = 'ap-northeast-1';
      headPlan(
        ['cdkd-state-123456789012-ap-northeast-1', 'cdkd-state-123456789012-us-east-1'],
        ['cdkd-state-123456789012-ap-northeast-1']
      );
      await runMigrate(['migrate', '--yes', '--dry-run']);
      expect(infoSpy).toHaveBeenCalledWith(
        '  source:      cdkd-state-123456789012-ap-northeast-1 (resolved for --region ap-northeast-1)'
      );
    });

    it("keeps the old default's legacy bucket when BOTH exist and it holds state", async () => {
      // The bucket every bare command read before #2100, and the one
      // `resolveStateBucketWithDefault` still reads: migrating the other one
      // would leave the real state behind.
      profileRegion.value = 'ap-northeast-1';
      headPlan(['cdkd-state-123456789012-ap-northeast-1', 'cdkd-state-123456789012-us-east-1']);
      await runMigrate(['migrate', '--yes', '--dry-run']);
      expect(infoSpy).toHaveBeenCalledWith(
        '  source:      cdkd-state-123456789012-us-east-1 (resolved for --region us-east-1)'
      );
    });

    it("keeps the old default's legacy bucket when its state listing FAILS", async () => {
      profileRegion.value = 'ap-northeast-1';
      headPlan(
        ['cdkd-state-123456789012-ap-northeast-1', 'cdkd-state-123456789012-us-east-1'],
        ['cdkd-state-123456789012-ap-northeast-1'],
        ['cdkd-state-123456789012-us-east-1']
      );
      // The dry run's own full listing of the chosen source would fail too, so
      // only the plan line is asserted.
      await runMigrate(['migrate', '--yes', '--dry-run']).catch(() => undefined);
      expect(infoSpy).toHaveBeenCalledWith(
        '  source:      cdkd-state-123456789012-us-east-1 (resolved for --region us-east-1)'
      );
    });

    it("keeps a cleanly-answering profile-region legacy bucket over a 403 old-default name", async () => {
      // `resolveStateBucketWithDefault`'s tie-break: a bucket that denies us
      // could only fail closed. Its listing is denied too, as for a real one.
      profileRegion.value = 'ap-northeast-1';
      headPlan(
        ['cdkd-state-123456789012-ap-northeast-1'],
        ['cdkd-state-123456789012-ap-northeast-1'],
        ['cdkd-state-123456789012-us-east-1'],
        ['cdkd-state-123456789012-us-east-1']
      );
      await runMigrate(['migrate', '--yes', '--dry-run']);
      expect(infoSpy).toHaveBeenCalledWith(
        '  source:      cdkd-state-123456789012-ap-northeast-1 (resolved for --region ap-northeast-1)'
      );
    });

    it('asks the old-default bucket for ANY object, not only `cdkd/` (a custom --state-prefix)', async () => {
      profileRegion.value = 'ap-northeast-1';
      headPlan(['cdkd-state-123456789012-ap-northeast-1', 'cdkd-state-123456789012-us-east-1']);
      await runMigrate(['migrate', '--yes', '--dry-run']);
      const probeList = s3SendImpl.mock.calls
        .map(([cmd]) => cmd as { constructor: { name: string }; input?: Record<string, unknown> })
        .find(
          (cmd) =>
            cmd.constructor.name === 'ListObjectsV2Command' &&
            cmd.input?.['Bucket'] === 'cdkd-state-123456789012-us-east-1' &&
            cmd.input?.['MaxKeys'] === 1
        );
      expect(probeList).toBeDefined();
      expect(probeList!.input).not.toHaveProperty('Prefix');
    });

    it('copies an AWS_DEFAULT_REGION answer into AWS_REGION, and migrates that region\'s legacy bucket (review L1)', async () => {
      const saved = { region: process.env['AWS_REGION'], def: process.env['AWS_DEFAULT_REGION'] };
      delete process.env['AWS_REGION'];
      process.env['AWS_DEFAULT_REGION'] = 'eu-west-1';
      try {
        headPlan(['cdkd-state-123456789012-eu-west-1']);
        await runMigrate(['migrate', '--yes', '--dry-run']);
        expect(process.env['AWS_REGION']).toBe('eu-west-1');
        expect(infoSpy).toHaveBeenCalledWith(
          '  source:      cdkd-state-123456789012-eu-west-1 (resolved for --region eu-west-1)'
        );
      } finally {
        if (saved.region === undefined) delete process.env['AWS_REGION'];
        else process.env['AWS_REGION'] = saved.region;
        if (saved.def === undefined) delete process.env['AWS_DEFAULT_REGION'];
        else process.env['AWS_DEFAULT_REGION'] = saved.def;
      }
    });

    it('an explicit --legacy-bucket gets no second candidate', async () => {
      profileRegion.value = 'ap-northeast-1';
      headPlan(['cdkd-state-123456789012-us-east-1']);
      await expect(
        runMigrate(['migrate', '--legacy-bucket', 'my-old-bucket', '--yes', '--dry-run'])
      ).rejects.toThrow();
      expect(String(errorSpy.mock.calls[0]?.[0] ?? '')).toMatch(
        /Source bucket 'my-old-bucket' does not exist/
      );
    });

    it('a NAMED region gets no second candidate', async () => {
      profileRegion.value = 'ap-northeast-1';
      headPlan(['cdkd-state-123456789012-us-east-1']);
      await expect(
        runMigrate(['migrate', '--region', 'eu-west-1', '--yes', '--dry-run'])
      ).rejects.toThrow();
      expect(String(errorSpy.mock.calls[0]?.[0] ?? '')).toMatch(
        /Source bucket 'cdkd-state-123456789012-eu-west-1' does not exist/
      );
    });
  });

  it('--dry-run stops before any mutation', async () => {
    planS3({
      HeadBucketCommand: [() => ({})], // source exists
      ListObjectsV2Command: [
        () => ({ Contents: [{ Key: 'cdkd/MyStack/us-east-1/state.json' }] }),
      ],
    });

    await runMigrate(['migrate', '--region', 'us-east-1', '--yes', '--dry-run']);

    // The plan only allows HeadBucket + one ListObjectsV2 (the lock check + source listing).
    // CopyObject / CreateBucket would have thrown "Unexpected S3 command".
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringMatching(/--dry-run: no changes will be made/)
    );
  });

  /**
   * Issue [#2538](https://github.com/go-to-k/cdkd/issues/2538). The case
   * above passes `--yes`, so it never reaches the prompt — which is how the
   * dry-run bail sitting BELOW the confirmation block survived. A preview
   * must not ask the user to confirm a copy it will never perform, and on a
   * non-TTY the prompt does not merely ask, it refuses with
   * `NON_INTERACTIVE_CONFIRM` and exits 1 — in CI, the one place a preview is
   * most useful.
   */
  describe('--dry-run without --yes', () => {
    it('never reaches the confirmation prompt', async () => {
      planS3({
        HeadBucketCommand: [() => ({})],
        ListObjectsV2Command: [
          () => ({ Contents: [{ Key: 'cdkd/MyStack/us-east-1/state.json' }] }),
        ],
      });
      // Scripted to answer 'y', so a reached prompt would proceed rather
      // than hang — the assertion below is what catches it either way.
      readlineQuestion.mockResolvedValue('y');

      await runMigrate(['migrate', '--region', 'us-east-1', '--dry-run']);

      expect(readlineQuestion).not.toHaveBeenCalled();
      expect(infoSpy).toHaveBeenCalledWith(
        expect.stringMatching(/--dry-run: no changes will be made/)
      );
      expect(infoSpy).not.toHaveBeenCalledWith('Migration cancelled.');
    });

    it('runs unattended on a non-TTY instead of refusing', async () => {
      // The CI shape: no `-y`, no terminal. Before the fix this exited 1 via
      // `confirmOrRefuse`, so a scheduled "is a legacy bucket still around?"
      // check could not use --dry-run at all.
      setStdinIsTty(undefined);
      planS3({
        HeadBucketCommand: [() => ({})],
        ListObjectsV2Command: [
          () => ({ Contents: [{ Key: 'cdkd/MyStack/us-east-1/state.json' }] }),
        ],
      });

      await runMigrate(['migrate', '--region', 'us-east-1', '--dry-run']);

      expect(infoSpy).toHaveBeenCalledWith(
        expect.stringMatching(/--dry-run: no changes will be made/)
      );
      // No refusal reached the error path, and stdin was never consulted.
      expect(errorSpy).not.toHaveBeenCalled();
      expect(readlineQuestion).not.toHaveBeenCalled();
    });

    it('discloses the source-bucket deletion under --remove-legacy', async () => {
      // `--remove-legacy` is named nowhere in the plan the command prints;
      // before the bail moved, the ONLY place it surfaced was the prompt
      // string. A preview of the single destructive flag that says nothing
      // about it is worse than the prompt it replaced.
      planS3({
        HeadBucketCommand: [() => ({})],
        ListObjectsV2Command: [
          () => ({ Contents: [{ Key: 'cdkd/MyStack/us-east-1/state.json' }] }),
        ],
        // --remove-legacy reads every version first: the source holds only cdkd's objects.
        ListObjectVersionsCommand: [
          () => ({ Versions: [{ Key: 'cdkd/MyStack/us-east-1/state.json', VersionId: 'v1' }] }),
        ],
      });

      await runMigrate(['migrate', '--region', 'us-east-1', '--dry-run', '--remove-legacy']);

      const printed = infoSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(printed).toMatch(/--remove-legacy:/);
      expect(printed).toMatch(/every object version and delete marker/);
      expect(readlineQuestion).not.toHaveBeenCalled();
    });

    it('says nothing about --remove-legacy when it was not passed', async () => {
      planS3({
        HeadBucketCommand: [() => ({})],
        ListObjectsV2Command: [
          () => ({ Contents: [{ Key: 'cdkd/MyStack/us-east-1/state.json' }] }),
        ],
      });

      await runMigrate(['migrate', '--region', 'us-east-1', '--dry-run']);

      expect(infoSpy.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(
        /--remove-legacy:/
      );
    });

    it('is not inert: an active lock still refuses before the bail', async () => {
      // The dry-run bail sits BELOW the lock check and the source-exists
      // check, so a preview still surfaces both. Pinning the boundary keeps a
      // later "make --dry-run do nothing at all" from silencing them.
      planS3({
        HeadBucketCommand: [() => ({})],
        ListObjectsV2Command: [
          () => ({ Contents: [{ Key: 'cdkd/MyStack/us-east-1/lock.json' }] }),
        ],
      });

      await expect(
        runMigrate(['migrate', '--region', 'us-east-1', '--dry-run'])
      ).rejects.toThrow();

      expect(String(errorSpy.mock.calls[0]?.[0] ?? '')).toMatch(/Refusing to migrate/);
      expect(infoSpy.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(
        /--dry-run: no changes/
      );
    });

    it('still prompts when --dry-run is absent', async () => {
      // The opposite polarity: moving the bail must not make the real run
      // skip its confirmation too.
      planS3({
        HeadBucketCommand: [() => ({})],
        ListObjectsV2Command: [
          () => ({ Contents: [{ Key: 'cdkd/MyStack/us-east-1/state.json' }] }),
        ],
      });
      readlineQuestion.mockResolvedValue('n');

      await runMigrate(['migrate', '--region', 'us-east-1']);

      expect(readlineQuestion).toHaveBeenCalledTimes(1);
      // go-to-k/cdkd#4239: 'from <a> to <b>', never a pasteable '->' redirect.
      expect(String(readlineQuestion.mock.calls[0]![0])).toMatch(
        /Copy 1 object\(s\) from cdkd-state-\S+ to cdkd-state-\S+ \(source bucket will be kept\)\?/
      );
      expect(infoSpy).toHaveBeenCalledWith('Migration cancelled.');
    });
  });

  it('cancels when user declines the prompt', async () => {
    planS3({
      HeadBucketCommand: [() => ({})],
      ListObjectsV2Command: [
        () => ({ Contents: [{ Key: 'cdkd/MyStack/us-east-1/state.json' }] }),
      ],
    });
    readlineQuestion.mockResolvedValue('n');

    await runMigrate(['migrate', '--region', 'us-east-1']);

    expect(readlineQuestion).toHaveBeenCalledTimes(1);
    expect(infoSpy).toHaveBeenCalledWith('Migration cancelled.');
  });

  /**
   * Issue [#2275](https://github.com/go-to-k/cdkd/issues/2275), the ROUTING
   * half. `tests/unit/cli/non-interactive-confirm-guards.test.ts` probes this
   * command's prompt HELPER directly (the `NON_INTERACTIVE_CONFIRM` code, the
   * refusal wording, the never-settling-question hang fence); what a
   * helper-level probe cannot see is whether the COMMAND's own call site
   * still reaches it, or has grown a second `readline.createInterface` of its
   * own. This case drives the real command path with no confirmation flag and
   * a non-TTY stdin, and asserts the refusal surfaces with nothing mutated.
   */
  it('REFUSES a non-interactive run, naming -y / --yes', async () => {
    setStdinIsTty(undefined);
    planS3({
      HeadBucketCommand: [() => ({})],
      ListObjectsV2Command: [
        () => ({ Contents: [{ Key: 'cdkd/MyStack/us-east-1/state.json' }] }),
      ],
    });

    await expect(runMigrate(['migrate', '--region', 'us-east-1'])).rejects.toThrow();

    const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
    expect(message).toContain('CdkdError');
    expect(message).toContain('The cdkd state migrate confirmation prompt cannot run');
    expect(message).toContain('-y / --yes');
    expect(readlineQuestion).not.toHaveBeenCalled();

    // NOTHING MUTATED — the assertion every other routing case carries and
    // this one lacked. `planS3` throws on an unplanned command, so the run
    // rejects EITHER way; without this the case would pass on a copy that
    // threw "Unexpected S3 command: CopyObjectCommand" just as happily as on
    // the refusal. Named WRITE verbs rather than a call count, so the case
    // survives the read side growing another probe.
    const sent = s3SendImpl.mock.calls.map((c) => c[0]?.constructor.name);
    for (const write of [
      'CopyObjectCommand',
      'CreateBucketCommand',
      'DeleteBucketCommand',
      'DeleteObjectsCommand',
      'PutBucketEncryptionCommand',
      'PutBucketPolicyCommand',
      'PutBucketVersioningCommand',
    ]) {
      expect(sent, `the refusal sent ${write}`).not.toContain(write);
    }
  });

  it('refuses when source and destination resolve to the same bucket', async () => {
    // Simulate user passing the same name explicitly.
    await runMigrate([
      'migrate',
      '--region',
      'us-east-1',
      '--yes',
      '--legacy-bucket',
      'same',
      '--new-bucket',
      'same',
    ]);

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringMatching(/Source and destination resolve to the same bucket/)
    );
  });

  it('happy path: copies all objects, keeps source by default', async () => {
    planS3({
      HeadBucketCommand: [
        () => ({}), // source probe (region-agnostic)
        () => {
          // destination probe — does not exist yet
          const e = new Error('NotFound') as Error & { name: string };
          e.name = 'NotFound';
          return e;
        },
      ],
      ListObjectsV2Command: [
        // 1st call: lock check on source (no locks)
        () => ({
          Contents: [
            { Key: 'cdkd/StackA/us-east-1/state.json' },
            { Key: 'cdkd/StackB/us-east-1/state.json' },
          ],
        }),
        // 2nd call: source listing for the copy loop
        () => ({
          Contents: [
            { Key: 'cdkd/StackA/us-east-1/state.json' },
            { Key: 'cdkd/StackB/us-east-1/state.json' },
          ],
        }),
        // 3rd call: post-copy verification on destination
        () => ({
          Contents: [
            { Key: 'cdkd/StackA/us-east-1/state.json' },
            { Key: 'cdkd/StackB/us-east-1/state.json' },
          ],
        }),
      ],
      CreateBucketCommand: [() => ({})],
      PutBucketVersioningCommand: [() => ({})],
      PutBucketEncryptionCommand: [() => ({})],
      PutBucketPolicyCommand: [() => ({})],
      CopyObjectCommand: [() => ({})],
    });

    await runMigrate(['migrate', '--region', 'us-east-1', '--yes']);

    expect(infoSpy).toHaveBeenCalledWith(expect.stringMatching(/Copied 2 object\(s\)/));
    expect(infoSpy).toHaveBeenCalledWith('✓ Object count verified at destination');
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringMatching(/^✓ Migration complete: from cdkd-state-\S+ to cdkd-state-\S+$/)
    );
    expect(infoSpy).toHaveBeenCalledWith(expect.stringMatching(/kept\. Pass --remove-legacy/));
    // Source bucket still there: no DeleteBucketCommand was planned for it.
  });

  describe("the new bucket's default encryption (go-to-k/cdkd#8828)", () => {
    const KEY = 'arn:aws:kms:us-east-1:123456789012:key/abcd';
    const encryptionPuts: unknown[] = [];
    const copyInputs = () =>
      s3SendImpl.mock.calls
        .map((c) => c[0] as { constructor: { name: string }; input: Record<string, unknown> })
        .filter((c) => c.constructor.name === 'CopyObjectCommand')
        .map((c) => c.input);

    function planWithSourceEncryption(read: () => unknown): void {
      encryptionPuts.length = 0;
      const listing = () => ({ Contents: [{ Key: 'cdkd/StackA/us-east-1/state.json' }] });
      planS3({
        HeadBucketCommand: [
          () => ({}),
          () => Object.assign(new Error('NotFound'), { name: 'NotFound' }),
        ],
        ListObjectsV2Command: [listing],
        // --remove-legacy's ownership read of the source.
        ListObjectVersionsCommand: [
          () => ({ Versions: [{ Key: 'cdkd/StackA/us-east-1/state.json', VersionId: 'v1' }] }),
        ],
        // The source, then the new bucket on S3's SSE-S3 default.
        GetBucketEncryptionCommand: [
          read,
          () => ({
            ServerSideEncryptionConfiguration: {
              Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }],
            },
          }),
        ],
        CreateBucketCommand: [() => ({})],
        // The ownership tag on the new bucket.
        GetBucketTaggingCommand: [() => ({})],
        PutBucketTaggingCommand: [() => ({})],
        PutBucketVersioningCommand: [() => ({})],
        PutBucketEncryptionCommand: [() => ({})],
        PutBucketPolicyCommand: [() => ({})],
        CopyObjectCommand: [() => ({})],
      });
      const planned = s3SendImpl.getMockImplementation()!;
      s3SendImpl.mockImplementation((cmd) => {
        if (cmd.constructor.name === 'PutBucketEncryptionCommand') encryptionPuts.push(cmd.input);
        return planned(cmd);
      });
    }

    it("carries the source bucket's KMS key to the new bucket", async () => {
      planWithSourceEncryption(() => ({
        ServerSideEncryptionConfiguration: {
          Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: KEY } }],
        },
      }));

      await runMigrate(['migrate', '--region', 'us-east-1', '--yes']);

      expect(encryptionPuts).toEqual([
        expect.objectContaining({
          ServerSideEncryptionConfiguration: {
            Rules: [
              {
                ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: KEY },
                BucketKeyEnabled: false, // the source omits it: off, carried as off,
              },
            ],
          },
        }),
      ]);
      expect(copyInputs()[0]).toMatchObject({
        ServerSideEncryption: 'aws:kms',
        SSEKMSKeyId: KEY,
        BucketKeyEnabled: false,
      });
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("leaves the new bucket on S3's SSE-S3 default for an SSE-S3 source", async () => {
      planWithSourceEncryption(() => ({
        ServerSideEncryptionConfiguration: {
          Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }],
        },
      }));

      await runMigrate(['migrate', '--region', 'us-east-1', '--yes']);

      expect(encryptionPuts).toEqual([]);
      expect(warnSpy).not.toHaveBeenCalled();
      expect(copyInputs()[0]).not.toHaveProperty('ServerSideEncryption');
    });

    it('keeps a DSSE-KMS default a concurrent creator set on the new bucket (us-east-1 200)', async () => {
      encryptionPuts.length = 0;
      const listing = () => ({ Contents: [{ Key: 'cdkd/StackA/us-east-1/state.json' }] });
      const dsse = () => ({
        ServerSideEncryptionConfiguration: {
          Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms:dsse', KMSMasterKeyID: KEY } }],
        },
      });
      const sseKms = () => ({
        ServerSideEncryptionConfiguration: {
          Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: KEY } }],
        },
      });
      planS3({
        HeadBucketCommand: [() => ({}), () => Object.assign(new Error('NotFound'), { name: 'NotFound' })],
        ListObjectsV2Command: [listing],
        // Source SSE-KMS, then the just-created bucket already DSSE-KMS.
        GetBucketEncryptionCommand: [sseKms, dsse],
        CreateBucketCommand: [() => ({})],
        PutBucketVersioningCommand: [() => ({})],
        PutBucketPolicyCommand: [() => ({})],
        CopyObjectCommand: [() => ({})],
      });

      await runMigrate(['migrate', '--region', 'us-east-1', '--yes']);
      const sent = s3SendImpl.mock.calls.map((c) => c[0].constructor.name);
      expect(sent).not.toContain('PutBucketEncryptionCommand');
      expect(copyInputs()[0]).toMatchObject({ ServerSideEncryption: 'aws:kms:dsse', SSEKMSKeyId: KEY });
    });

    it.each([
      [
        'protects less (SSE-KMS for a DSSE-KMS source)',
        () => ({
          ServerSideEncryptionConfiguration: {
            Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: KEY } }],
          },
        }),
        /set up concurrently, uses SSE-KMS instead of DSSE-KMS/,
      ],
      [
        'cannot be read',
        () => Object.assign(new Error('denied'), { name: 'AccessDenied' }),
        /Created .* but could not read its default encryption \(AccessDenied\)/,
      ],
    ])('refuses to copy when the bucket it just created %s', async (_label, created, message) => {
      encryptionPuts.length = 0;
      const listing = () => ({ Contents: [{ Key: 'cdkd/StackA/us-east-1/state.json' }] });
      planS3({
        HeadBucketCommand: [() => ({}), () => Object.assign(new Error('NotFound'), { name: 'NotFound' })],
        ListObjectsV2Command: [listing],
        GetBucketEncryptionCommand: [
          () => ({
            ServerSideEncryptionConfiguration: {
              Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms:dsse', KMSMasterKeyID: KEY } }],
            },
          }),
          created,
        ],
        CreateBucketCommand: [() => ({})],
        PutBucketVersioningCommand: [() => ({})],
        PutBucketEncryptionCommand: [() => ({})],
        PutBucketPolicyCommand: [() => ({})],
        CopyObjectCommand: [() => ({})],
      });

      await expect(runMigrate(['migrate', '--region', 'us-east-1', '--yes'])).rejects.toThrow(
        'process.exit-mock'
      );
      expect(String(errorSpy.mock.calls[0]?.[0] ?? '')).toMatch(message);
      const sent = s3SendImpl.mock.calls.map((c) => c[0].constructor.name);
      expect(sent).not.toContain('CopyObjectCommand');
      expect(sent).not.toContain('PutBucketEncryptionCommand');
      // Hardened before the refusal, so a re-run reuses a bucket that is
      // already versioned and account-only.
      expect(sent).toContain('PutBucketVersioningCommand');
      expect(sent).toContain('PutBucketPolicyCommand');
    });

    it('refuses before creating or copying anything when the source cannot be read', async () => {
      planWithSourceEncryption(() => Object.assign(new Error('denied'), { name: 'AccessDenied' }));

      await expect(
        runMigrate(['migrate', '--region', 'us-east-1', '--yes', '--remove-legacy'])
      ).rejects.toThrow('process.exit-mock');
      expect(String(errorSpy.mock.calls[0]?.[0] ?? '')).toMatch(
        /AccessDenied.*s3:GetEncryptionConfiguration/s
      );

      const sent = s3SendImpl.mock.calls.map((c) => c[0].constructor.name);
      expect(sent).not.toContain('CreateBucketCommand');
      expect(sent).not.toContain('CopyObjectCommand');
      expect(sent).not.toContain('DeleteBucketCommand');
      expect(encryptionPuts).toEqual([]);
    });

    it('carries DSSE-KMS without a Bucket Key, and an SSE-KMS Bucket Key that was off', async () => {
      planWithSourceEncryption(() => ({
        ServerSideEncryptionConfiguration: {
          Rules: [
            {
              ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms:dsse', KMSMasterKeyID: KEY },
              BucketKeyEnabled: true,
            },
          ],
        },
      }));
      await runMigrate(['migrate', '--region', 'us-east-1', '--yes']);
      expect(JSON.stringify(encryptionPuts[0])).toContain('"SSEAlgorithm":"aws:kms:dsse"');
      expect(JSON.stringify(encryptionPuts[0])).not.toContain('BucketKeyEnabled');

      planWithSourceEncryption(() => ({
        ServerSideEncryptionConfiguration: {
          Rules: [
            {
              ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: KEY },
              BucketKeyEnabled: false,
            },
          ],
        },
      }));
      await runMigrate(['migrate', '--region', 'us-east-1', '--yes']);
      expect(JSON.stringify(encryptionPuts[0])).toContain('"BucketKeyEnabled":false');
    });

    describe('an existing destination', () => {
      const kmsRule = {
        ServerSideEncryptionConfiguration: {
          Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: KEY } }],
        },
      };
      const sseS3Rule = {
        ServerSideEncryptionConfiguration: {
          Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }],
        },
      };

      /** Source answers its encryption first, the destination second. */
      function planExisting(destination: () => unknown): void {
        const listing = () => ({ Contents: [{ Key: 'cdkd/StackA/us-east-1/state.json' }] });
        planS3({
          HeadBucketCommand: [() => ({})],
          ListObjectsV2Command: [listing],
          GetBucketEncryptionCommand: [() => kmsRule, destination],
          CopyObjectCommand: [() => ({})],
        });
      }

      it.each([
        ['does not use a KMS key', () => sseS3Rule, /does not use a KMS key/],
        [
          'names the aws/s3 alias',
          () => ({
            ServerSideEncryptionConfiguration: {
              Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: 'alias/aws/s3' } }],
            },
          }),
          /AWS managed aws\/s3 key/,
        ],
        [
          'uses the AWS managed key',
          () => ({
            ServerSideEncryptionConfiguration: {
              Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms' } }],
            },
          }),
          /AWS managed aws\/s3 key instead of a customer managed one/,
        ],
        ['cannot be read', () => Object.assign(new Error('denied'), { name: 'AccessDenied' }), /could not be read \(AccessDenied\)/],
      ])('refuses a KMS source when the destination %s, before copying', async (_label, destination, message) => {
        planExisting(destination);

        await expect(runMigrate(['migrate', '--region', 'us-east-1', '--yes'])).rejects.toThrow(
          'process.exit-mock'
        );
        expect(String(errorSpy.mock.calls[0]?.[0] ?? '')).toMatch(message);
        expect(s3SendImpl.mock.calls.map((c) => c[0].constructor.name)).not.toContain('CopyObjectCommand');
      });

      it('copies into a destination that uses a KMS key, without reconfiguring it', async () => {
        planExisting(() => kmsRule);

        await runMigrate(['migrate', '--region', 'us-east-1', '--yes']);
        const sent = s3SendImpl.mock.calls.map((c) => c[0].constructor.name);
        expect(sent).toContain('CopyObjectCommand');
        expect(sent).not.toContain('PutBucketEncryptionCommand');
        // The two reads went to the source and to the destination bucket.
        const reads = s3SendImpl.mock.calls
          .map((c) => c[0])
          .filter((c) => c.constructor.name === 'GetBucketEncryptionCommand')
          .map((c) => (c as { input: { Bucket?: string } }).input.Bucket);
        expect(reads).toHaveLength(2);
        expect(reads[0]).not.toBe(reads[1]);
        // Each copy pins the checked KMS default rather than trusting it to stay.
        expect(copyInputs()[0]).toMatchObject({ ServerSideEncryption: 'aws:kms', SSEKMSKeyId: KEY });
      });

      it('prints no key note when the destination names the same key by its bare id', async () => {
        planExisting(() => ({
          ServerSideEncryptionConfiguration: {
            Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: 'abcd' } }],
          },
        }));

        await runMigrate(['migrate', '--region', 'us-east-1', '--yes']);
        expect(infoSpy).not.toHaveBeenCalledWith(expect.stringMatching(/the copies take the destination's key/));
      });

      it('pins the destination key, and says so, when it differs from the source key', async () => {
        const otherKey = KEY.replace('abcd', 'ef01');
        planExisting(() => ({
          ServerSideEncryptionConfiguration: {
            Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: otherKey } }],
          },
        }));

        await runMigrate(['migrate', '--region', 'us-east-1', '--yes']);
        expect(copyInputs()[0]).toMatchObject({ SSEKMSKeyId: otherKey, BucketKeyEnabled: false });
        expect(infoSpy).toHaveBeenCalledWith(expect.stringMatching(/the copies take the destination's key/));
      });

      it('copies an aws/s3 source into an aws/s3 destination', async () => {
        const awsManaged = () => ({
          ServerSideEncryptionConfiguration: {
            Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms' } }],
          },
        });
        const listing = () => ({ Contents: [{ Key: 'cdkd/StackA/us-east-1/state.json' }] });
        planS3({
          HeadBucketCommand: [() => ({})],
          ListObjectsV2Command: [listing],
          GetBucketEncryptionCommand: [awsManaged, awsManaged],
          CopyObjectCommand: [() => ({})],
        });

        await runMigrate(['migrate', '--region', 'us-east-1', '--yes']);
        expect(errorSpy).not.toHaveBeenCalled();
        expect(copyInputs()[0]).toMatchObject({ ServerSideEncryption: 'aws:kms' });
        expect(copyInputs()[0]).not.toHaveProperty('SSEKMSKeyId');
      });

      it('refuses a DSSE-KMS source into an SSE-KMS destination', async () => {
        const listing = () => ({ Contents: [{ Key: 'cdkd/StackA/us-east-1/state.json' }] });
        planS3({
          HeadBucketCommand: [() => ({})],
          ListObjectsV2Command: [listing],
          GetBucketEncryptionCommand: [
            () => ({
              ServerSideEncryptionConfiguration: {
                Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms:dsse', KMSMasterKeyID: KEY } }],
              },
            }),
            () => kmsRule,
          ],
          CopyObjectCommand: [() => ({})],
        });

        await expect(runMigrate(['migrate', '--region', 'us-east-1', '--yes'])).rejects.toThrow(
          'process.exit-mock'
        );
        expect(String(errorSpy.mock.calls[0]?.[0] ?? '')).toMatch(/SSE-KMS instead of DSSE-KMS/);
        expect(s3SendImpl.mock.calls.map((c) => c[0].constructor.name)).not.toContain('CopyObjectCommand');
      });
    });
  });

  it("carries the stack registry marker with the records (go-to-k/cdkd#4705)", async () => {
    const keys = ['cdkd/StackA/us-east-1/state.json', '_cdkd-registry/us-east-1/StackA.json'];
    const listing = () => ({ Contents: keys.map((Key) => ({ Key })) });
    planS3({
      HeadBucketCommand: [
        () => ({}),
        () => Object.assign(new Error('NotFound'), { name: 'NotFound' }),
      ],
      ListObjectsV2Command: [listing, listing, listing],
      CreateBucketCommand: [() => ({})],
      PutBucketVersioningCommand: [() => ({})],
      PutBucketEncryptionCommand: [() => ({})],
      PutBucketPolicyCommand: [() => ({})],
      CopyObjectCommand: [() => ({}), () => ({})],
    });

    await runMigrate(['migrate', '--region', 'us-east-1', '--yes']);

    const copied = s3SendImpl.mock.calls
      .map(([cmd]) => cmd as { constructor: { name: string }; input: { Key?: string } })
      .filter((cmd) => cmd.constructor.name === 'CopyObjectCommand')
      .map((cmd) => cmd.input.Key);
    expect(copied).toEqual(keys);
  });

  it('--remove-legacy empties source (versions + delete-markers) and deletes it', async () => {
    planS3({
      HeadBucketCommand: [
        () => ({}), // source probe
        () => {
          // dest probe — does not exist
          const e = new Error('NotFound') as Error & { name: string };
          e.name = 'NotFound';
          return e;
        },
      ],
      ListObjectsV2Command: [
        () => ({ Contents: [{ Key: 'cdkd/X/us-east-1/state.json' }] }), // lock check
        () => ({ Contents: [{ Key: 'cdkd/X/us-east-1/state.json' }] }), // source listing
        () => ({ Contents: [{ Key: 'cdkd/X/us-east-1/state.json' }] }), // post-copy verify
      ],
      CreateBucketCommand: [() => ({})],
      PutBucketVersioningCommand: [() => ({})],
      PutBucketEncryptionCommand: [() => ({})],
      PutBucketPolicyCommand: [() => ({})],
      CopyObjectCommand: [() => ({})],
      ListObjectVersionsCommand: [
        () => ({
          Versions: [{ Key: 'cdkd/X/us-east-1/state.json', VersionId: 'v1' }],
          DeleteMarkers: [{ Key: 'cdkd/X/us-east-1/old.json', VersionId: 'dm1' }],
        }),
      ],
      DeleteObjectsCommand: [() => ({})],
      DeleteBucketCommand: [() => ({})],
    });

    await runMigrate(['migrate', '--region', 'us-east-1', '--yes', '--remove-legacy']);

    expect(infoSpy).toHaveBeenCalledWith(expect.stringMatching(/Deleted source bucket/));
  });

  it('--remove-legacy refuses a source holding objects cdkd did not write, before copying anything', async () => {
    planS3({
      HeadBucketCommand: [() => ({})],
      ListObjectsV2Command: [() => ({ Contents: [{ Key: 'cdkd/X/us-east-1/state.json' }] })],
      ListObjectVersionsCommand: [
        () => ({
          Versions: [
            { Key: 'cdkd/X/us-east-1/state.json', VersionId: 'v1' },
            { Key: 'exports/2024.csv', VersionId: 'v0' },
          ],
        }),
      ],
    });

    await expect(
      runMigrate(['migrate', '--region', 'us-east-1', '--yes', '--remove-legacy'])
    ).rejects.toThrow('process.exit-mock');
    expect(String(errorSpy.mock.calls[0]?.[0] ?? '')).toMatch(
      /exports\/2024\.csv[\s\S]*Run without --remove-legacy/
    );
    const sent = s3SendImpl.mock.calls.map((c) => c[0].constructor.name);
    expect(sent).not.toContain('CreateBucketCommand');
    expect(sent).not.toContain('CopyObjectCommand');
    expect(sent).not.toContain('DeleteObjectsCommand');
    expect(sent).not.toContain('DeleteBucketCommand');
  });

  /** The happy --remove-legacy plan, with the version listings given (pre-check, then emptying). */
  function planRemoveLegacy(listings: Array<() => unknown>): void {
    planS3({
      HeadBucketCommand: [
        () => ({}),
        () => Object.assign(new Error('NotFound'), { name: 'NotFound' }),
      ],
      ListObjectsV2Command: [() => ({ Contents: [{ Key: 'cdkd/X/us-east-1/state.json' }] })],
      CreateBucketCommand: [() => ({})],
      GetBucketTaggingCommand: [() => ({})],
      PutBucketTaggingCommand: [() => ({})],
      PutBucketVersioningCommand: [() => ({})],
      PutBucketEncryptionCommand: [() => ({})],
      PutBucketPolicyCommand: [() => ({})],
      CopyObjectCommand: [() => ({})],
      ListObjectVersionsCommand: listings,
      DeleteObjectsCommand: [() => ({})],
      DeleteBucketCommand: [() => ({})],
    });
  }

  it('--remove-legacy: --state-prefix proves a legacy-only prefix; refused (naming the flag) without it', async () => {
    const legacyOnly = () => ({
      Versions: [{ Key: 'team/App/state.json', VersionId: 'v0', IsLatest: false }],
    });
    planRemoveLegacy([legacyOnly]);
    await expect(
      runMigrate(['migrate', '--region', 'us-east-1', '--yes', '--remove-legacy'])
    ).rejects.toThrow('process.exit-mock');
    expect(String(errorSpy.mock.calls[0]?.[0] ?? '')).toContain('re-run with --state-prefix team');
    expect(s3SendImpl.mock.calls.map((c) => c[0].constructor.name)).not.toContain(
      'DeleteBucketCommand'
    );

    s3SendImpl.mockClear();
    planRemoveLegacy([legacyOnly]);
    await runMigrate([
      'migrate',
      '--region',
      'us-east-1',
      '--yes',
      '--remove-legacy',
      '--state-prefix',
      'team',
    ]);
    expect(s3SendImpl.mock.calls.map((c) => c[0].constructor.name)).toContain('DeleteBucketCommand');
  });

  it('--remove-legacy stops emptying at a page holding an object that appeared after the check', async () => {
    planRemoveLegacy([
      () => ({ Versions: [{ Key: 'cdkd/X/us-east-1/state.json', VersionId: 'v1' }] }),
      () => ({
        Versions: [{ Key: 'late/upload.bin', VersionId: 'v2' }],
        DeleteMarkers: [{ Key: 'cdkd/X/us-east-1/old.json', VersionId: 'dm1' }],
      }),
    ]);

    await expect(
      runMigrate(['migrate', '--region', 'us-east-1', '--yes', '--remove-legacy'])
    ).rejects.toThrow('process.exit-mock');
    expect(String(errorSpy.mock.calls[0]?.[0] ?? '')).toMatch(/late\/upload\.bin/);
    const sent = s3SendImpl.mock.calls.map((c) => c[0].constructor.name);
    expect(sent).not.toContain('DeleteObjectsCommand');
    expect(sent).not.toContain('DeleteBucketCommand');
  });

  it('--remove-legacy: a foreign-named delete marker, with no foreign version, does not stop the emptying', async () => {
    planRemoveLegacy([
      () => ({
        Versions: [{ Key: 'cdkd/X/us-east-1/state.json', VersionId: 'v1' }],
        DeleteMarkers: [{ Key: 'exports/gone.csv', VersionId: 'dm1' }],
      }),
    ]);
    await runMigrate(['migrate', '--region', 'us-east-1', '--yes', '--remove-legacy']);
    const sent = s3SendImpl.mock.calls.map((c) => c[0].constructor.name);
    expect(sent).toContain('DeleteBucketCommand');
  });

  it('tags the destination bucket it creates', async () => {
    planRemoveLegacy([() => ({ Versions: [{ Key: 'cdkd/X/us-east-1/state.json', VersionId: 'v1' }] })]);
    await runMigrate(['migrate', '--region', 'us-east-1', '--yes']);
    const tagging = s3SendImpl.mock.calls
      .map((c) => c[0] as { constructor: { name: string }; input: Record<string, unknown> })
      .find((c) => c.constructor.name === 'PutBucketTaggingCommand');
    expect(tagging?.input).toMatchObject({
      Bucket: expect.stringMatching(/^cdkd-state-/),
      Tagging: { TagSet: [{ Key: 'cdkd:state-bucket', Value: 'true' }] },
    });
  });

  it('--remove-legacy --include-foreign-objects deletes a source holding foreign objects', async () => {
    planRemoveLegacy([
      () => ({
        Versions: [
          { Key: 'cdkd/X/us-east-1/state.json', VersionId: 'v1' },
          { Key: 'exports/2024.csv', VersionId: 'v0' },
        ],
      }),
    ]);
    await runMigrate([
      'migrate',
      '--region',
      'us-east-1',
      '--yes',
      '--remove-legacy',
      '--include-foreign-objects',
    ]);
    const sent = s3SendImpl.mock.calls.map((c) => c[0].constructor.name);
    expect(sent).toContain('DeleteBucketCommand');
    expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(
      /--include-foreign-objects: deleting 1 version/
    );
  });

  it('--include-foreign-objects without --remove-legacy is refused before any AWS call', async () => {
    planS3({});
    await expect(
      runMigrate(['migrate', '--region', 'us-east-1', '--yes', '--include-foreign-objects'])
    ).rejects.toThrow('process.exit-mock');
    expect(String(errorSpy.mock.calls[0]?.[0] ?? '')).toMatch(/requires --remove-legacy/);
    expect(s3SendImpl).not.toHaveBeenCalled();
  });

  it('without --remove-legacy the source is never read for ownership', async () => {
    planS3({
      HeadBucketCommand: [() => ({})],
      ListObjectsV2Command: [() => ({ Contents: [{ Key: 'exports/2024.csv' }] })],
    });
    await runMigrate(['migrate', '--region', 'us-east-1', '--dry-run']);
    const sent = s3SendImpl.mock.calls.map((c) => c[0].constructor.name);
    expect(sent).not.toContain('ListObjectVersionsCommand');
  });

  it('reuses existing destination bucket when it already exists', async () => {
    planS3({
      HeadBucketCommand: [
        () => ({}), // source exists
        () => ({}), // destination ALREADY exists
      ],
      ListObjectsV2Command: [
        () => ({ Contents: [{ Key: 'cdkd/X/us-east-1/state.json' }] }), // lock check
        () => ({ Contents: [{ Key: 'cdkd/X/us-east-1/state.json' }] }), // source listing
        () => ({
          Contents: [
            { Key: 'cdkd/Y/us-east-1/state.json' }, // pre-existing in destination
            { Key: 'cdkd/X/us-east-1/state.json' }, // newly copied
          ],
        }),
      ],
      CopyObjectCommand: [() => ({})],
    });

    await runMigrate(['migrate', '--region', 'us-east-1', '--yes']);

    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringMatching(/Destination bucket .* already exists; reusing it\./)
    );
  });

  it('verification fails when destination has fewer objects than source', async () => {
    planS3({
      HeadBucketCommand: [
        () => ({}), // source
        () => {
          const e = new Error('NotFound') as Error & { name: string };
          e.name = 'NotFound';
          return e;
        },
      ],
      ListObjectsV2Command: [
        () => ({
          Contents: [
            { Key: 'cdkd/A/us-east-1/state.json' },
            { Key: 'cdkd/B/us-east-1/state.json' },
          ],
        }),
        () => ({
          Contents: [
            { Key: 'cdkd/A/us-east-1/state.json' },
            { Key: 'cdkd/B/us-east-1/state.json' },
          ],
        }),
        () => ({ Contents: [{ Key: 'cdkd/A/us-east-1/state.json' }] }), // only 1 of 2 copied
      ],
      CreateBucketCommand: [() => ({})],
      PutBucketVersioningCommand: [() => ({})],
      PutBucketEncryptionCommand: [() => ({})],
      PutBucketPolicyCommand: [() => ({})],
      CopyObjectCommand: [() => ({}), () => ({})],
    });

    await expect(runMigrate(['migrate', '--region', 'us-east-1', '--yes'])).rejects.toThrow();
    const msg = String(errorSpy.mock.calls[0]?.[0] ?? '');
    expect(msg).toMatch(/Migration verification failed/);
  });

  // Issue #1794: the destination bucket is hardened with the same
  // DenyExternalAccess policy `cdkd bootstrap` applies, and it carried the same
  // hardcoded `arn:aws:s3:::` — so outside the commercial partition the
  // migrated state bucket ended up with a deny that matched nothing.
  it.each([
    ['us-east-1', 'aws'],
    ['cn-north-1', 'aws-cn'],
  ])(
    'derives the destination-bucket policy ARN partition from --region %s',
    async (region, partition) => {
      mockResolveBucketRegion.mockResolvedValue(region);
      planS3({
        HeadBucketCommand: [
          () => ({}), // source probe
          () => {
            // destination probe — does not exist yet, so it is created + hardened
            const e = new Error('NotFound') as Error & { name: string };
            e.name = 'NotFound';
            return e;
          },
        ],
        ListObjectsV2Command: [
          () => ({ Contents: [{ Key: `cdkd/X/${region}/state.json` }] }), // lock check
          () => ({ Contents: [{ Key: `cdkd/X/${region}/state.json` }] }), // source listing
          () => ({ Contents: [{ Key: `cdkd/X/${region}/state.json` }] }), // post-copy verify
        ],
        CreateBucketCommand: [() => ({})],
        PutBucketVersioningCommand: [() => ({})],
        PutBucketEncryptionCommand: [() => ({})],
        PutBucketPolicyCommand: [() => ({})],
        CopyObjectCommand: [() => ({})],
      });

      await runMigrate(['migrate', '--region', region, '--yes']);

      const policyCall = s3SendImpl.mock.calls.find(
        (c) => c[0].constructor.name === 'PutBucketPolicyCommand'
      )![0] as { input: { Policy: string } };
      const bucket = 'cdkd-state-123456789012';

      expect(JSON.parse(policyCall.input.Policy).Statement[0].Resource).toEqual([
        `arn:${partition}:s3:::${bucket}`,
        `arn:${partition}:s3:::${bucket}/*`,
      ]);
    }
  );

  // Issue [#2322](https://github.com/go-to-k/cdkd/issues/2322).
  //
  // `src/cli/commands/state-migrate.ts:311` casts with
  // `as BucketLocationConstraint` exactly as the S3 provider and the two other
  // sibling sites do, and NOTHING in this suite asserted the value that cast
  // produces -- every existing row stubs `CreateBucketCommand` and looks only
  // at what came after it. So a future "soundness fix" filtering the region to
  // enum members would omit `CreateBucketConfiguration` here with the whole
  // file still green, and on a REGIONAL endpoint an omitted constraint answers
  // `IllegalLocationConstraintException`: the migrate fails outright. (It does
  // NOT quietly create the bucket in us-east-1 -- that default is a property of
  // the GLOBAL `s3.amazonaws.com` endpoint, which this path never uses.)
  // The region must be one the enum OMITS, or the row does not discriminate at
  // all. It is not spelled here: this row pinned `ca-west-1` until the SDK enum
  // grew and took it, leaving the row silently inert (issue #2862).
  // `ENUM_ABSENT_REGION` carries the choice, and the guard that fails when it
  // stops being absent lives in `tests/unit/provisioning/`
  // `s3-bucket-provider-location-constraint-case.test.ts` -- see that module's
  // doc comment for why it cannot live here.
  it('sends the destination LocationConstraint for a region ABSENT from the SDK enum (issue #2322)', async () => {
    const region = ENUM_ABSENT_REGION;
    mockResolveBucketRegion.mockResolvedValue(region);
    planS3({
      HeadBucketCommand: [
        () => ({}), // source probe
        () => {
          // destination probe -- does not exist yet, so it is created
          const e = new Error('NotFound') as Error & { name: string };
          e.name = 'NotFound';
          return e;
        },
      ],
      ListObjectsV2Command: [
        () => ({ Contents: [{ Key: `cdkd/X/${region}/state.json` }] }), // lock check
        () => ({ Contents: [{ Key: `cdkd/X/${region}/state.json` }] }), // source listing
        () => ({ Contents: [{ Key: `cdkd/X/${region}/state.json` }] }), // post-copy verify
      ],
      CreateBucketCommand: [() => ({})],
      PutBucketVersioningCommand: [() => ({})],
      PutBucketEncryptionCommand: [() => ({})],
      PutBucketPolicyCommand: [() => ({})],
      CopyObjectCommand: [() => ({})],
    });

    await runMigrate(['migrate', '--region', region, '--yes']);

    const createCall = s3SendImpl.mock.calls.find(
      (c) => c[0].constructor.name === 'CreateBucketCommand'
    )![0] as { input: { CreateBucketConfiguration?: { LocationConstraint: string } } };
    expect(createCall.input.CreateBucketConfiguration).toEqual({
      LocationConstraint: region,
    });
  });

  // The negative control for the row above: us-east-1 is the one region where
  // S3 REQUIRES the field to be omitted, so a fix that always sends it must red
  // here. Without this pair, "always send the constraint" would pass.
  it('sends NO destination CreateBucketConfiguration for us-east-1', async () => {
    const region = 'us-east-1';
    mockResolveBucketRegion.mockResolvedValue(region);
    planS3({
      HeadBucketCommand: [
        () => ({}),
        () => {
          const e = new Error('NotFound') as Error & { name: string };
          e.name = 'NotFound';
          return e;
        },
      ],
      ListObjectsV2Command: [
        () => ({ Contents: [{ Key: `cdkd/X/${region}/state.json` }] }),
        () => ({ Contents: [{ Key: `cdkd/X/${region}/state.json` }] }),
        () => ({ Contents: [{ Key: `cdkd/X/${region}/state.json` }] }),
      ],
      CreateBucketCommand: [() => ({})],
      PutBucketVersioningCommand: [() => ({})],
      PutBucketEncryptionCommand: [() => ({})],
      PutBucketPolicyCommand: [() => ({})],
      CopyObjectCommand: [() => ({})],
    });

    await runMigrate(['migrate', '--region', region, '--yes']);

    const createCall = s3SendImpl.mock.calls.find(
      (c) => c[0].constructor.name === 'CreateBucketCommand'
    )![0] as { input: Record<string, unknown> };
    expect(createCall.input).not.toHaveProperty('CreateBucketConfiguration');
  });
});
