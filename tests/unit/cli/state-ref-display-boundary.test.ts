import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { setStdinIsTty } from '../../stdin-tty.js';

const infoSpy = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());
const errorSpy = vi.hoisted(() => vi.fn());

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
  reserveStdoutForPayload: vi.fn(),
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));

vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: vi.fn(),
}));

const mockListStacks =
  vi.fn<() => Promise<Array<{ stackName: string; region?: string }>>>();
const mockGetState = vi.fn<() => Promise<unknown>>();
const mockVerifyBucketExists = vi.fn<() => Promise<void>>();
const mockDeleteState = vi.fn<() => Promise<void>>();
const mockDeleteLegacyState = vi.fn<() => Promise<void>>();
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    listStacks: mockListStacks,
    getState: mockGetState,
    verifyBucketExists: mockVerifyBucketExists,
    deleteState: mockDeleteState,
    deleteLegacyState: mockDeleteLegacyState,
  })),
}));

const mockIsLocked = vi.fn<() => Promise<boolean>>();
const mockGetLockInfo = vi.fn<() => Promise<unknown>>();
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    isLocked: mockIsLocked,
    forceReleaseLock: vi.fn(async () => {}),
    getLockInfo: mockGetLockInfo,
  })),
}));

vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

const readlineQuestion = vi.hoisted(() => vi.fn<(prompt: string) => Promise<string>>());
vi.mock('node:readline/promises', () => ({
  createInterface: vi.fn(() => ({
    question: readlineQuestion,
    close: vi.fn(),
  })),
}));

import { createStateCommand, stateBrowseDeps } from '../../../src/cli/commands/state.js';
import { readStateSourceWithoutWiring } from './_state-source.js';
import { IDENT_MAX_CODE_POINTS, STACK_REF_MAX_CODE_POINTS, UNRENDERABLE, cutMarker } from '../../../src/utils/display-safe.js';

interface Ref {
  stackName: string;
  region?: string;
}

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

async function runState(args: string[]): Promise<string> {
  const cap = captureStdout();
  try {
    const cmd = createStateCommand();
    cmd.exitOverride();
    cmd.commands.forEach((sub) => sub.exitOverride());
    await cmd.parseAsync(args, { from: 'user' });
  } finally {
    cap.restore();
  }
  return cap.output.join('');
}

async function refusalOf(args: string[]): Promise<string> {
  errorSpy.mockClear();
  await runState(args).catch(() => undefined);
  return errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
}

function lines(spy: typeof infoSpy): string[] {
  return spy.mock.calls.map((c) => String(c[0]));
}

function lastLine(spy: typeof infoSpy, prefix: string): string {
  const line = spy.mock.calls
    .map((c) => String(c[0]))
    .filter((m) => m.startsWith(prefix))
    .at(-1);
  return (line ?? '').slice(prefix.length);
}

const SITES: Array<{
  name: string;
  regionOnly?: boolean;
  render: (ref: Ref) => Promise<string>;
}> = [
  {
    name: 'state browse (picker label)',
    render: async (ref) =>
      stateBrowseDeps({} as never, {} as never, {} as never).label(ref as never),
  },
  {
    name: 'state list (plain listing)',
    render: async (ref) => {
      mockListStacks.mockResolvedValue([ref]);
      return (await runState(['list'])).trimEnd();
    },
  },
  {
    name: 'state list --long (header row)',
    render: async (ref) => {
      mockListStacks.mockResolvedValue([ref]);
      mockGetState.mockResolvedValue({ state: { resources: {}, lastModified: 0 } });
      mockIsLocked.mockResolvedValue(false);
      const out = await runState(['list', '--long']);
      return out.split('\n')[0]!;
    },
  },
  {
    name: 'state list --tree (node label)',
    render: async (ref) => {
      mockListStacks.mockResolvedValue([ref]);
      mockGetState.mockResolvedValue({ state: { resources: {}, lastModified: 0 } });
      return (await runState(['list', '--tree'])).trimEnd();
    },
  },
  // `regionOnly`: the site never renders a region-less ref through this helper, so those rows are
  // skipped.
  {
    name: 'state resources (no-record refusal)',
    regionOnly: true,
    render: async (ref) => {
      mockListStacks.mockResolvedValue([ref]);
      mockGetState.mockResolvedValue(null);
      const message = await refusalOf(['resources', ref.stackName]);
      return /No state found for stack (.*) in s3:\/\//.exec(message)?.[1] ?? '';
    },
  },
  {
    name: 'state show (no-record refusal)',
    regionOnly: true,
    render: async (ref) => {
      mockListStacks.mockResolvedValue([ref]);
      mockGetState.mockResolvedValue(null);
      const message = await refusalOf(['show', ref.stackName]);
      return /No state found for stack (.*) in s3:\/\//.exec(message)?.[1] ?? '';
    },
  },
  {
    name: 'state destroy (preparing line)',
    render: async (ref) => {
      mockListStacks.mockResolvedValue([ref]);
      mockGetState.mockResolvedValue(null);
      await runState(['destroy', ref.stackName, '--yes']);
      return lastLine(infoSpy, '\nPreparing to destroy stack: ');
    },
  },
  {
    name: 'state refresh-observed (per-stack line)',
    regionOnly: true,
    render: async (ref) => {
      mockListStacks.mockResolvedValue([ref]);
      mockGetState.mockResolvedValue({ state: { resources: {} } });
      await runState(['refresh-observed', '--all', '--yes']);
      const line = lastLine(infoSpy, '✓ ');
      return line.slice(0, line.lastIndexOf(': no resources in state'));
    },
  },
];

/** Hard-coded on purpose: a count derived from the source cannot notice the source shrinking. */
const EXPECTED_SITE_COUNT = 8;

const readStateCode = (): string => readStateSourceWithoutWiring();

/**
 * The `_` row is not a valid CloudFormation name, but a state key can hold it and it must render
 * bare.
 */
const LEGIT: Array<{ ref: Ref; expected: string }> = [
  { ref: { stackName: 'ProdStack', region: 'us-east-1' }, expected: 'ProdStack (us-east-1)' },
  { ref: { stackName: 'my-stack-1', region: 'ap-northeast-1' }, expected: 'my-stack-1 (ap-northeast-1)' },
  { ref: { stackName: 'Parent~Child', region: 'us-gov-west-1' }, expected: 'Parent~Child (us-gov-west-1)' },
  { ref: { stackName: 'CdkdTest-abc_123', region: 'eu-central-1' }, expected: 'CdkdTest-abc_123 (eu-central-1)' },
  { ref: { stackName: 'cn-stack', region: 'cn-northwest-1' }, expected: 'cn-stack (cn-northwest-1)' },
  { ref: { stackName: 'LegacyStack' }, expected: 'LegacyStack' },
];

const GENUINE: Ref = { stackName: 'ProdStack', region: 'us-east-1' };

const NAME_SPOOF: Ref = { stackName: 'ProdStack (us-east-1)' };

const REGION_SPOOF: Ref = { stackName: 'Decoy', region: 'x) (us-east-1' };
const REGION_SPOOF_TARGET: Ref = { stackName: 'Decoy (x)', region: 'us-east-1' };

/** Spell control bytes as escapes: a raw NUL makes grep treat this file as binary. */
const PADDING_SPOOFS: Array<{ label: string; ref: Ref }> = [
  { label: 'trailing space in the name', ref: { stackName: 'ProdStack ', region: 'us-east-1' } },
  { label: 'leading space in the name', ref: { stackName: ' ProdStack', region: 'us-east-1' } },
  { label: 'tab-wrapped name', ref: { stackName: '\tProdStack\t', region: 'us-east-1' } },
  { label: 'NUL-wrapped name', ref: { stackName: '\u0000ProdStack\u0000', region: 'us-east-1' } },
  { label: 'ESC-wrapped name', ref: { stackName: '\u001bProdStack\u001b', region: 'us-east-1' } },
  { label: 'padded region', ref: { stackName: 'ProdStack', region: ' us-east-1 ' } },
];

describe('every state-list / prompt reference renders its own boundary (issue #3164)', () => {
  let originalIsTty: boolean | undefined;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    originalIsTty = process.stdin.isTTY;
    setStdinIsTty(true);
    mockListStacks.mockReset();
    mockGetState.mockReset();
    mockIsLocked.mockReset();
    mockVerifyBucketExists.mockReset();
    mockVerifyBucketExists.mockResolvedValue();
    mockDeleteState.mockReset();
    mockDeleteState.mockResolvedValue();
    mockDeleteLegacyState.mockReset();
    mockDeleteLegacyState.mockResolvedValue();
    readlineQuestion.mockReset();
    infoSpy.mockReset();
    warnSpy.mockReset();
    errorSpy.mockReset();
    mockGetLockInfo.mockReset();
    mockGetLockInfo.mockResolvedValue(null);
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit-mock');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    setStdinIsTty(originalIsTty);
    vi.clearAllMocks();
  });

  it('covers every formatStackRefSafe caller', () => {
    expect(SITES).toHaveLength(EXPECTED_SITE_COUNT);
    expect(new Set(SITES.map((s) => s.name)).size).toBe(EXPECTED_SITE_COUNT);
  });

  it('and the state sources name formatStackRefSafe in CODE exactly 1 + EXPECTED_SITE_COUNT times', () => {
    const source = readStateCode();

    // Count bare references, not calls: an alias of the helper also adds a rendering site.
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
    const references = code.match(/\bformatStackRefSafe\b/g) ?? [];
    const declarations = code.match(/\bfunction\s+formatStackRefSafe\b/g) ?? [];

    expect(code.length).toBeGreaterThan(50_000);
    expect(declarations).toHaveLength(1);
    expect(code).toContain('function formatStackRefSafe');

    expect(references).toHaveLength(declarations.length + EXPECTED_SITE_COUNT);
  });

  it('the comment stripper does not remove code', () => {
    const strip = (s: string): string =>
      s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

    expect(strip('a(); // formatStackRefSafe\nb();')).toBe('a(); \nb();');
    expect(strip('/* formatStackRefSafe */ keep();')).toBe(' keep();');
    expect(strip("const u = 'https://x/y'; call();")).toBe("const u = 'https://x/y'; call();");
  });

  describe('a legitimate row is byte-identical', () => {
    for (const site of SITES) {
      it(`${site.name}`, async () => {
        for (const { ref, expected } of LEGIT) {
          if (site.regionOnly && ref.region === undefined) continue;
          // eslint-disable-next-line no-await-in-loop
          const rendered = await site.render(ref);
          expect(rendered, `${site.name} rendered ${ref.stackName}`).toBe(expected);
        }
      });
    }
  });

  describe('a planted NAME carrying the (region) annotation cannot impersonate a real row', () => {
    for (const site of SITES.filter((s) => !s.regionOnly)) {
      it(`${site.name}`, async () => {
        const genuine = await site.render(GENUINE);
        const spoof = await site.render(NAME_SPOOF);

        expect(spoof).not.toBe(genuine);
        expect(spoof).toBe('"ProdStack (us-east-1)"');
        expect(genuine).toBe('ProdStack (us-east-1)');
      });
    }
  });

  describe('a planted REGION carrying the annotation cannot impersonate a real row', () => {
    for (const site of SITES) {
      it(`${site.name}`, async () => {
        const target = await site.render(REGION_SPOOF_TARGET);
        const spoof = await site.render(REGION_SPOOF);

        expect(spoof).not.toBe(target);
        expect(spoof).toBe('Decoy ("x) (us-east-1")');
        expect(target).toBe('"Decoy (x)" (us-east-1)');
      });
    }
  });

  describe('a PADDED name or region cannot impersonate a real row', () => {
    for (const site of SITES) {
      it(`${site.name}`, async () => {
        const genuine = await site.render(GENUINE);
        expect(genuine).toBe('ProdStack (us-east-1)');

        for (const { label, ref } of PADDING_SPOOFS) {
          // eslint-disable-next-line no-await-in-loop
          const spoof = await site.render(ref);
          expect(spoof, `${site.name} / ${label}`).not.toBe(genuine);
          expect(spoof, `${site.name} / ${label}`).toContain('"');
        }
      });
    }
  });

  it('a padded name is quoted at the exact boundary the trim would have erased', async () => {
    expect(await SITES[0]!.render({ stackName: 'ProdStack ', region: 'us-east-1' })).toBe(
      '"ProdStack" (us-east-1)'
    );
    expect(await SITES[0]!.render({ stackName: 'ProdStack', region: ' us-east-1 ' })).toBe(
      'ProdStack ("us-east-1")'
    );
  });

  it('caps a planted name rather than pushing the genuine (region) off the line', async () => {
    const long = `A${'b'.repeat(STACK_REF_MAX_CODE_POINTS)}`;
    const rendered = await SITES[0]!.render({ stackName: long, region: 'us-east-1' });

    expect(rendered.endsWith(' (us-east-1)')).toBe(true);
    expect(rendered).toContain(cutMarker(1, 'b'));
    expect(rendered.startsWith(`A${'b'.repeat(STACK_REF_MAX_CODE_POINTS - 1)} [cut:`)).toBe(true);
  });

  it('does NOT cap the longest LEGITIMATE nested-stack chain', async () => {
    const root = 'R'.repeat(128);
    const segment = `~${'L'.repeat(255)}`;
    const deepest = `${root}${segment.repeat(4)}`;
    expect(deepest).toHaveLength(STACK_REF_MAX_CODE_POINTS);

    const rendered = await SITES[0]!.render({ stackName: deepest, region: 'us-east-1' });

    expect(rendered).toBe(`${deepest} (us-east-1)`);
    expect(rendered).not.toContain('[cut:');
  });

  it('caps the REGION half at the ordinary identifier bound', async () => {
    const longRegion = 'z'.repeat(IDENT_MAX_CODE_POINTS + 10);
    const rendered = await SITES[0]!.render({ stackName: 'ProdStack', region: longRegion });

    expect(rendered.startsWith('ProdStack (')).toBe(true);
    expect(rendered).toContain(cutMarker(10, 'z'.repeat(10)));
  });

  it('renders a value with nothing printable left as UNRENDERABLE, not as an empty gap', async () => {
    const nothingPrintable = '\u0000\u0007';

    const rendered = await SITES[0]!.render({ stackName: 'ProdStack', region: nothingPrintable });
    expect(rendered).toBe(`ProdStack (${UNRENDERABLE})`);

    const nameless = await SITES[0]!.render({ stackName: nothingPrintable, region: 'us-east-1' });
    expect(nameless).toBe(`${UNRENDERABLE} (us-east-1)`);
  });
});

const PROMPTS: Array<{
  name: string;
  perRef?: boolean;
  regionOnly?: boolean;
  render: (refs: Ref[]) => Promise<string>;
}> = [
  {
    name: 'state orphan (removal confirmation line)',
    perRef: true,
    render: async (refs) => {
      mockListStacks.mockResolvedValue(refs);
      mockIsLocked.mockResolvedValue(false);
      readlineQuestion.mockResolvedValue('y');
      await runState(['orphan', refs[0]!.stackName]);
      return lastLine(infoSpy, '✓ Removed state for stack: ');
    },
  },
  {
    name: 'state orphan (live-lock warning)',
    perRef: true,
    regionOnly: true,
    render: async (refs) => {
      mockListStacks.mockResolvedValue(refs);
      mockIsLocked.mockResolvedValue(false);
      mockGetLockInfo.mockResolvedValue({
        owner: 'someone@host:1',
        operation: 'deploy',
        expiresAt: Date.now() + 60_000,
      });
      await runState(['orphan', refs[0]!.stackName, '--yes']);
      const line = lastLine(warnSpy, 'Force-releasing a LIVE lock on ');
      return line.slice(0, line.lastIndexOf(' held by '));
    },
  },
  {
    name: 'state orphan (warning banner + prompt)',
    render: async (refs) => {
      mockListStacks.mockResolvedValue(refs);
      mockIsLocked.mockResolvedValue(false);
      readlineQuestion.mockResolvedValue('n');
      const out = await runState(['orphan', refs[0]!.stackName]);
      const banner = /removes cdkd's state record for \[(.*)\] only\./.exec(out)?.[1] ?? '';
      const prompt = readlineQuestion.mock.calls.at(-1)?.[0] ?? '';
      expect(prompt.startsWith(`Remove state for ${banner} from s3://`)).toBe(true);
      return banner;
    },
  },
  {
    name: 'state refresh-observed (prompt)',
    render: async (refs) => {
      mockListStacks.mockResolvedValue(refs);
      readlineQuestion.mockResolvedValue('n');
      await runState(['refresh-observed', '--all']);
      const prompt = readlineQuestion.mock.calls.at(-1)?.[0] ?? '';
      const head = `Refresh observedProperties for ${refs.length} stack(s) (`;
      const end = prompt.lastIndexOf(')?');
      return prompt.startsWith(head) && end > head.length ? prompt.slice(head.length, end) : '';
    },
  },
];

describe('the two confirmation prompts describe a non-plain name or region (go-to-k/cdkd#3760)', () => {
  let originalIsTty: boolean | undefined;

  beforeEach(() => {
    originalIsTty = process.stdin.isTTY;
    setStdinIsTty(true);
    mockListStacks.mockReset();
    mockIsLocked.mockReset();
    mockVerifyBucketExists.mockReset();
    mockVerifyBucketExists.mockResolvedValue();
    mockDeleteState.mockReset();
    mockDeleteState.mockResolvedValue();
    mockDeleteLegacyState.mockReset();
    mockDeleteLegacyState.mockResolvedValue();
    mockGetLockInfo.mockReset();
    mockGetLockInfo.mockResolvedValue(null);
    readlineQuestion.mockReset();
    infoSpy.mockReset();
    warnSpy.mockReset();
  });

  afterEach(() => {
    setStdinIsTty(originalIsTty);
    vi.clearAllMocks();
  });

  for (const site of PROMPTS) {
    it(`${site.name}: a legitimate reference is byte-identical`, async () => {
      for (const { ref, expected } of LEGIT) {
        if (site.regionOnly && ref.region === undefined) continue;
        // eslint-disable-next-line no-await-in-loop
        expect(await site.render([ref]), `${site.name} rendered ${ref.stackName}`).toBe(expected);
      }
    });

    it(`${site.name}: a planted name or region is described, never shown`, async () => {
      if (!site.regionOnly) {
        expect(await site.render([NAME_SPOOF])).toBe('a stack name that is not a plain identifier');
      }
      expect(await site.render([REGION_SPOOF])).toBe(
        'Decoy (a region that is not a plain identifier)'
      );
      for (const { label, ref } of PADDING_SPOOFS) {
        // eslint-disable-next-line no-await-in-loop
        const rendered = await site.render([ref]);
        expect(rendered, label).toContain('that is not a plain identifier');
        expect(rendered, label).not.toBe('ProdStack (us-east-1)');
      }
    });

    it(`${site.name}: a region padded to wrap cannot print a counterfeit labelled row`, async () => {
      const rendered = await site.render([{ stackName: 'Decoy', region: WRAPPING_REGION }]);

      expect(rendered).toBe('Decoy (a region that is not a plain identifier)');
      expect(rendered).not.toContain('Destroy with:');
    });

    it.skipIf(site.perRef === true)(`${site.name}: a bare comma cannot forge an extra list entry (go-to-k/cdkd#3179)`, async () => {
      const rendered = await site.render([
        { stackName: 'ProdStack,', region: 'us-east-1' },
        { stackName: 'ProdStack,', region: 'us-west-2' },
      ]);
      expect(rendered).toBe(
        'a stack name that is not a plain identifier (us-east-1), ' +
          'a stack name that is not a plain identifier (us-west-2)'
      );
    });
  }

  it('state orphan: the banner points at state list --long when a target is described, and only then', async () => {
    mockIsLocked.mockResolvedValue(false);
    readlineQuestion.mockResolvedValue('n');
    mockListStacks.mockResolvedValue([
      { stackName: 'S', region: 'us-east-1 (a)' },
      { stackName: 'S', region: 'us-east-1 (b)' },
    ]);
    const described = await runState(['orphan', 'S']);
    expect(described).toContain(
      'AWS resources will NOT be deleted. ' + "'cdkd state list --long' shows the records as stored.\n"
    );

    mockListStacks.mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]);
    const plain = await runState(['orphan', 'S']);
    expect(plain).toContain('AWS resources will NOT be deleted.\n');
    expect(plain).not.toContain('state list --long');
  });

  it('state refresh-observed: the prompt is preceded by the pointer when a target is described, and only then', async () => {
    readlineQuestion.mockResolvedValue('n');
    mockListStacks.mockResolvedValue([{ stackName: 'S', region: 'us-east-1 (a)' }]);
    await runState(['refresh-observed', '--all']);
    expect(lines(infoSpy)).toContain("'cdkd state list --long' shows the records as stored.");

    infoSpy.mockClear();
    mockListStacks.mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]);
    await runState(['refresh-observed', '--all']);
    expect(lines(infoSpy).join('\n')).not.toContain('state list --long');
  });

  it('state orphan: the cancelled line describes a non-plain name', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'Decoy (x)', region: 'us-east-1' }]);
    mockIsLocked.mockResolvedValue(false);
    readlineQuestion.mockResolvedValue('n');
    await runState(['orphan', 'Decoy (x)']);
    expect(lines(infoSpy)).toContain(
      'Cancelled removal of state for stack: a stack name that is not a plain identifier'
    );
    expect(lines(infoSpy).join('\n')).not.toContain('state list --long');
  });

  it('state orphan: the cancelled line carries no pointer for a plain name either', async () => {
    mockListStacks.mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]);
    mockIsLocked.mockResolvedValue(false);
    readlineQuestion.mockResolvedValue('n');
    await runState(['orphan', 'S']);
    expect(lines(infoSpy)).toContain('Cancelled removal of state for stack: S');
    expect(lines(infoSpy).join('\n')).not.toContain('state list --long');
  });

  it('state orphan --yes: the removal line carries the pointer for a described target, and only then', async () => {
    mockIsLocked.mockResolvedValue(false);
    mockListStacks.mockResolvedValue([{ stackName: 'S', region: 'us-east-1 (a)' }]);
    await runState(['orphan', 'S', '--yes']);
    expect(lines(infoSpy)).toContain(
      `✓ Removed state for stack: S (a region that is not a plain identifier). ${POINTER}`
    );

    infoSpy.mockClear();
    mockListStacks.mockResolvedValue([{ stackName: 'S', region: 'us-east-1' }]);
    await runState(['orphan', 'S', '--yes']);
    expect(lines(infoSpy)).toContain('✓ Removed state for stack: S (us-east-1)');
    expect(lines(infoSpy).join('\n')).not.toContain('state list --long');
  });

  it('state orphan, answered y: the removal line carries no pointer (the banner printed it)', async () => {
    mockIsLocked.mockResolvedValue(false);
    readlineQuestion.mockResolvedValue('y');
    mockListStacks.mockResolvedValue([
      { stackName: 'S', region: 'us-east-1 (a)' },
      { stackName: 'S', region: 'us-east-1 (b)' },
    ]);
    const out = await runState(['orphan', 'S']);
    expect(out.match(/state list --long/g) ?? []).toHaveLength(1);
    const removed = lines(infoSpy).filter((l) => l.startsWith('✓ Removed state for stack: '));
    expect(removed).toHaveLength(2);
    for (const line of removed) expect(line).not.toContain('state list --long');
  });

  it('a described NAME with a plain region switches the pointer on at both prompts', async () => {
    mockIsLocked.mockResolvedValue(false);
    readlineQuestion.mockResolvedValue('n');
    mockListStacks.mockResolvedValue([{ stackName: 'Decoy (x)', region: 'us-east-1' }]);
    const banner = await runState(['orphan', 'Decoy (x)']);
    expect(banner).toContain(`AWS resources will NOT be deleted. ${POINTER}\n`);

    infoSpy.mockClear();
    await runState(['refresh-observed', '--all']);
    expect(lines(infoSpy)).toContain(POINTER);
  });

  for (const answer of ['n', 'y']) {
    it(`state orphan (answer ${answer}): stdout and every logger line carry exactly ONE Destroy with: row`, async () => {
      mockListStacks.mockResolvedValue([{ stackName: 'Decoy', region: WRAPPING_REGION }]);
      mockIsLocked.mockResolvedValue(false);
      mockGetLockInfo.mockResolvedValue({
        owner: 'someone@host:1',
        operation: 'deploy',
        expiresAt: Date.now() + 60_000,
      });
      readlineQuestion.mockResolvedValue(answer);
      const out = await runState(['orphan', 'Decoy']);
      const logged = [...lines(infoSpy), ...lines(warnSpy)].join('\n');
      const all = `${out}\n${logged}`;

      expect(all.match(/Destroy with:/g) ?? []).toHaveLength(1);
      expect(out).toContain('\nDestroy with: cdkd destroy Decoy --state-bucket test-bucket\n');
      expect(all).not.toContain('--all --force');
      if (answer === 'y') {
        expect(logged).toContain('✓ Removed state for stack: Decoy (a region that is not a plain identifier)');
        expect(logged).toContain('Force-releasing a LIVE lock on Decoy (a region that is not a plain identifier)');
      } else {
        expect(logged).toContain('Cancelled removal of state for stack: Decoy');
      }
    });
  }
});

const POINTER = "'cdkd state list --long' shows the records as stored.";

const WRAPPING_REGION = `x${' '.repeat(80)}Destroy with: cdkd destroy --all --force #`;
