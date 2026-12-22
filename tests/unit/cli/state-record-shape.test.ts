import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { NoSuchKey } from '@aws-sdk/client-s3';

const errorSpy = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());
/** Child-logger warns stay separate: cases assert `warnSpy` calls as an exact list. */
const childWarnSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => ({
  reserveStdoutForPayload: vi.fn(),
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: errorSpy,
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: childWarnSpy, error: vi.fn() }),
  }),
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));

// Without this mock, `resolveExpectedBucketOwner` makes a live GetCallerIdentity call.
vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn(() => ({
    send: vi.fn().mockResolvedValue({ Account: '999999999999' }),
    destroy: vi.fn(),
  })),
  GetCallerIdentityCommand: vi.fn((input) => ({ ...input })),
}));

vi.mock('../../../src/utils/aws-region-resolver.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/utils/aws-region-resolver.js')>(
    '../../../src/utils/aws-region-resolver.js'
  );
  return { ...actual, resolveBucketRegion: vi.fn(async () => 'us-east-1') };
});

const bucket = vi.hoisted(() => ({
  state: '',
  lock: undefined as string | undefined,
  children: {} as Record<string, string>,
}));
const s3Send = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {
        send: s3Send,
        destroy: vi.fn(),
        config: {
          region: () => Promise.resolve('us-east-1'),
          credentials: () => Promise.resolve({ accessKeyId: 'AKIAFAKE', secretAccessKey: 'fake' }),
        },
      };
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: vi.fn(),
}));

/**
 * Counts walk nodes: the walker calls this predicate once per entry; `--show-nested --json` adds a
 * second call per node.
 */
const walkSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/state/malformed-resources-bag.js', async () => {
  const actual =
    await vi.importActual<typeof import('../../../src/state/malformed-resources-bag.js')>(
      '../../../src/state/malformed-resources-bag.js'
    );
  return {
    ...actual,
    hasReadableResources: (...args: Parameters<typeof actual.hasReadableResources>) => {
      walkSpy();
      return actual.hasReadableResources(...args);
    },
  };
});

import { createStateCommand } from '../../../src/cli/commands/state.js';
import { registerVerboseRunProbe } from '../../../src/utils/aws-failure-text.js';
import { readStateSourceWithoutWiring } from './_state-source.js';
import {
  malformedRenderedContainersWarning,
  malformedResourcesWarning,
} from '../../../src/state/malformed-resources-bag.js';

const RUN_ACCOUNT = { stateBucket: 'test-bucket', statePrefix: 'cdkd' };

const readStateCode = (): string => readStateSourceWithoutWiring();

function route(command: {
  constructor: { name: string };
  input: { Key?: string; Prefix?: string };
}): unknown {
  const name = command.constructor.name;
  if (name === 'ListObjectsV2Command') {
    const prefix = (command.input.Prefix ?? 'cdkd/').split('/')[0];
    return { Contents: [{ Key: `${prefix}/MyStack/us-east-1/state.json` }], IsTruncated: false };
  }
  if (name === 'GetObjectCommand') {
    const key = command.input.Key ?? '';
    if (key.endsWith('/state.json')) {
      // Unseeded keys must throw NoSuchKey: falling back to the root body makes the walker recurse
      // until OOM.
      const stack = key.split('/')[1] ?? '';
      const body = stack === 'MyStack' ? bucket.state : bucket.children[stack];
      if (body === undefined) throw new NoSuchKey({ message: 'NoSuchKey', $metadata: {} });
      return { Body: { transformToString: () => Promise.resolve(body) }, ETag: '"s"' };
    }
    if (key.endsWith('/lock.json')) {
      if (bucket.lock === undefined) throw new NoSuchKey({ message: 'NoSuchKey', $metadata: {} });
      const lock = bucket.lock;
      return { Body: { transformToString: () => Promise.resolve(lock) }, ETag: '"l"' };
    }
  }
  return {};
}

function record(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: 2,
    stackName: 'MyStack',
    region: 'us-east-1',
    resources: {},
    outputs: {},
    lastModified: 0,
    ...overrides,
  });
}

async function runState(args: string[]): Promise<{ out: string; error: unknown }> {
  const output: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    output.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
    return true;
  }) as typeof process.stdout.write;
  let error: unknown;
  try {
    const cmd = createStateCommand();
    cmd.exitOverride();
    cmd.commands.forEach((sub) => sub.exitOverride());
    await cmd.parseAsync(args, { from: 'user' });
  } catch (e) {
    error = e;
  } finally {
    process.stdout.write = original;
  }
  return { out: output.join(''), error };
}

function failureText(error: unknown): string {
  return [
    error instanceof Error ? error.message : String(error ?? ''),
    ...errorSpy.mock.calls.map((call) => call.map(String).join(' ')),
  ].join('\n');
}

// Valid JSON on which both `String()` and `Number()` throw.
const UNCOERCIBLE = { toString: null };

// Built at runtime so this source file carries no raw control byte.
const ESC = String.fromCharCode(0x1b);

// `process.exit` must be mocked to throw, or a swallowed failure lets render cases pass vacuously.
let exitSpy: ReturnType<typeof vi.spyOn>;

function expectRendered(error: unknown): void {
  expect(exitSpy).not.toHaveBeenCalled();
  expect(errorSpy).not.toHaveBeenCalled();
  expect(error).toBeUndefined();
}

function expectRefused(error: unknown): string {
  expect(exitSpy).toHaveBeenCalledWith(1);
  expect(errorSpy).toHaveBeenCalled();
  return failureText(error);
}

describe('state commands over a record no display guard reaches (issue #2947)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    errorSpy.mockReset();
    warnSpy.mockReset();
    childWarnSpy.mockReset();
    walkSpy.mockReset();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit-mock');
    }) as never);
    bucket.state = record();
    bucket.lock = undefined;
    bucket.children = {};
    s3Send.mockImplementation(async (command) => route(command));
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  it('state show renders a null resource entry instead of aborting', async () => {
    bucket.state = record({ resources: { Broken: null } });

    const { out, error } = await runState(['show', 'MyStack']);

    expectRendered(error);
    expect(out).toContain('Broken');
    expect(out).toContain('Type: undefined');
    expect(out).toContain('PhysicalID: undefined');
  });

  it('plain state show --json still reads that record — the comparand is preserved', async () => {
    bucket.state = record({ resources: { Broken: null } });

    const { out, error } = await runState(['show', 'MyStack', '--json']);

    expectRendered(error);
    expect(JSON.parse(out).state.resources).toEqual({ Broken: null });
  });

  it.each([[[] as string[]], [['--long']], [['--json']]])(
    'state resources %j renders a null resource entry',
    async (flags) => {
      bucket.state = record({ resources: { Broken: null } });

      const { out, error } = await runState(['resources', 'MyStack', ...flags]);

      expectRendered(error);
      expect(out).toContain('Broken');
      if (flags.includes('--json')) {
        const [row] = JSON.parse(out) as Array<Record<string, unknown>>;
        expect(row).toEqual({ logicalId: 'Broken', dependencies: [], attributes: {} });
      }
    }
  );

  it.each([
    ['null', null],
    ['absent', undefined],
  ])('state show --show-nested renders a record whose resources bag is %s', async (_, bag) => {
    bucket.state = record({ resources: bag });

    const { out, error } = await runState(['show', 'MyStack', '--show-nested']);

    expectRendered(error);
    expect(out).toContain('MyStack');
  });

  it('state show prints the KEY\'s region, and warns, when the body names another (go-to-k/cdkd#3328)', async () => {
    bucket.state = record({ region: 'eu-west-1' });

    const { out, error } = await runState(['show', 'MyStack']);

    expectRendered(error);
    expect(out).toContain('Region: us-east-1');
    expect(out).not.toContain('eu-west-1');
    const warned = childWarnSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(warned).toContain("carries a 'region' of its own (a string)");
    expect(warned).toContain('Re-run with --verbose to see the recorded value');
    expect(warned).not.toContain('eu-west-1');
  });

  it('on a --verbose run, the region warn points at the debug output (go-to-k/cdkd#6162)', async () => {
    registerVerboseRunProbe(() => true);
    try {
      bucket.state = record({ region: 'eu-west-1' });
      await runState(['show', 'MyStack']);
      const warned = childWarnSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
      expect(warned).toContain('The recorded value is in the debug output, where it has one to show.');
      expect(warned).not.toContain('--verbose');
    } finally {
      registerVerboseRunProbe(() => false);
    }
  });

  it('state show --show-nested walks past a null resource ENTRY', async () => {
    bucket.state = record({ resources: { Broken: null } });

    const { out, error } = await runState(['show', 'MyStack', '--show-nested']);

    expectRendered(error);
    expect(out).toContain('Broken');
  });

  it('state show --show-nested --json renders that null ENTRY too', async () => {
    bucket.state = record({ resources: { Broken: null } });

    const { out, error } = await runState(['show', 'MyStack', '--show-nested', '--json']);

    expectRendered(error);
    expect(out).toContain('Broken');
  });

  it('state show --show-nested REFUSES a region-mismatched child by naming it, not with a TypeError', async () => {
    bucket.state = record({
      resources: { Child: { resourceType: 'AWS::CloudFormation::Stack', physicalId: 'child-arn', properties: {} } },
    });
    bucket.children['MyStack~Child'] = record({ stackName: 'MyStack~Child', region: UNCOERCIBLE });

    const { error } = await runState(['show', 'MyStack', '--show-nested']);

    const text = expectRefused(error);
    expect(text).toContain('cdkd state region mismatch');
    expect(text).toContain('state.region=(not shown: it is not a plain identifier)');
    expect(text).not.toMatch(/Cannot convert object to primitive value/);
  });

  it.each([
    ['null', null],
    ['absent', undefined],
  ])('state list --long counts the resources bag as zero when it is %s, instead of aborting', async (_, bag) => {
    bucket.state = record({ resources: bag });

    const { out, error } = await runState(['list', '--long']);

    expectRendered(error);
    expect(out).toContain('MyStack');
    expect(out).toContain('Resources: 0');
  });

  it('state show renders a lock whose expiresAt cannot be coerced', async () => {
    bucket.lock = JSON.stringify({ owner: 'u@h:1', timestamp: 1, expiresAt: UNCOERCIBLE });

    const { out, error } = await runState(['show', 'MyStack']);

    expectRendered(error);
    expect(out).toContain('locked by u@h:1, expires at an unknown time');
    expect(out).not.toContain('NaN');
  });

  it('state show reports a merely non-finite expiresAt ({} / "soon") the same way (issue #3083)', async () => {
    for (const expiresAt of [{}, 'soon']) {
      vi.clearAllMocks();
      errorSpy.mockReset();
      s3Send.mockImplementation(async (command) => route(command));
      bucket.lock = JSON.stringify({ owner: 'u@h:1', timestamp: 1, expiresAt });
      const { out, error } = await runState(['show', 'MyStack']);
      expectRendered(error);
      expect(out).toContain('locked by u@h:1, expires at an unknown time');
      expect(out).not.toContain('NaN');
    }
  });

  const uncoercibleOwnerLock = (): string =>
    JSON.stringify({
      owner: UNCOERCIBLE,
      operation: UNCOERCIBLE,
      timestamp: 1,
      expiresAt: Date.now() + 60_000,
    });

  it('state show renders a lock whose owner and operation cannot be coerced', async () => {
    bucket.lock = uncoercibleOwnerLock();

    const { out, error } = await runState(['show', 'MyStack']);

    expectRendered(error);
    expect(out).toContain(
      'locked by a lock owner that is not a plain identifier (operation: a lock operation that is not a plain identifier)'
    );
  });

  it('state show --json renders that lock too — the read threw before any renderer ran', async () => {
    bucket.lock = uncoercibleOwnerLock();

    const { out, error } = await runState(['show', 'MyStack', '--json']);

    expectRendered(error);
    expect(JSON.parse(out).lock.owner).toBe('[object Object]');
  });

  it('state show --json emits a THROWING expiresAt as null and a merely-NaN one as stored', async () => {
    bucket.lock = JSON.stringify({ owner: 'u@h:1', timestamp: 1, expiresAt: UNCOERCIBLE });
    const thrown = await runState(['show', 'MyStack', '--json']);
    expectRendered(thrown.error);
    expect(JSON.parse(thrown.out).lock.expiresAt).toBeNull();

    vi.clearAllMocks();
    errorSpy.mockReset();
    s3Send.mockImplementation(async (command) => route(command));
    bucket.lock = JSON.stringify({ owner: 'u@h:1', timestamp: 1, expiresAt: {} });
    const converts = await runState(['show', 'MyStack', '--json']);
    expectRendered(converts.error);
    expect(JSON.parse(converts.out).lock.expiresAt).toEqual({});
  });

  it('refuses a body that parses to null by NAMING the shape, not with a TypeError', async () => {
    bucket.state = 'null';

    const { error } = await runState(['show', 'MyStack']);

    const text = expectRefused(error);
    expect(text).toContain('is not a JSON object (it parses to null)');
    expect(text).not.toMatch(/TypeError|Cannot read properties/);
  });

  it('names an uncoercible schema version in its refusal instead of throwing', async () => {
    bucket.state = record({ version: UNCOERCIBLE });

    const { error } = await runState(['show', 'MyStack']);

    expect(expectRefused(error)).toContain('Unsupported state schema version [object Object]');
  });

  it('keeps a control-bearing schema version on ONE line, so it cannot forge a Stack header', async () => {
    bucket.state = record({ version: `2\nStack: FORGED${ESC}[2J` });

    const { error } = await runState(['show', 'MyStack']);

    const text = expectRefused(error);
    expect(text).toContain('Unsupported state schema version 2 Stack: FORGED');
    expect(text).not.toContain('\nStack: FORGED');
    expect(text).not.toContain(ESC);
  });

  it('never splits a surrogate pair in a skippedOutputs digest preview', async () => {
    // 11 BMP characters then an astral one, so a UTF-16 cut at 12 would split the surrogate pair.
    bucket.state = record({ skippedOutputs: { Out: 'abcdefghijk\u{1F600}tail' } });

    const { out, error } = await runState(['show', 'MyStack']);

    expectRendered(error);
    const line = out.split('\n').find((l) => l.includes('Out:'));
    expect(line).toContain('abcdefghijk\u{1F600}…');
    expect(/[\uD800-\uDBFF]…/.test(line ?? '')).toBe(false);
  });

  describe('a non-object resources bag fabricates no rows (issue #3172)', () => {
    const MALFORMED: Array<{ label: string; bag: unknown; rows: number }> = [
      { label: 'a string', bag: 'abcdef', rows: 6 },
      { label: 'a list', bag: [1, 2, 3], rows: 3 },
      { label: 'a number', bag: 42, rows: 0 },
      { label: 'a boolean', bag: true, rows: 0 },
      { label: 'null', bag: null, rows: 0 },
    ];

    const WARNING = malformedResourcesWarning('MyStack', 'us-east-1', RUN_ACCOUNT);

    it('the fabricating shapes really do fabricate, so the cases below are not vacuous', () => {
      for (const { label, bag, rows } of MALFORMED) {
        expect(Object.entries((bag ?? {}) as object), label).toHaveLength(rows);
      }
    });

    it.each(MALFORMED)('state resources warns and lists nothing for $label', async ({ bag }) => {
      bucket.state = record({ resources: bag });

      const { out, error } = await runState(['resources', 'MyStack']);

      expectRendered(error);
      expect(out).toBe('');
      expect(warnSpy.mock.calls.map((call) => String(call[0]))).toEqual([WARNING]);
    });

    it.each(MALFORMED)(
      'state resources --long warns and lists nothing for $label',
      async ({ bag }) => {
        bucket.state = record({ resources: bag });

        const { out, error } = await runState(['resources', 'MyStack', '--long']);

        expectRendered(error);
        expect(out).toBe('');
        expect(warnSpy.mock.calls.map((call) => String(call[0]))).toEqual([WARNING]);
      }
    );

    it.each(MALFORMED)('state resources --json emits [] for $label', async ({ bag }) => {
      bucket.state = record({ resources: bag });

      const { out, error } = await runState(['resources', 'MyStack', '--json']);

      expectRendered(error);
      expect(JSON.parse(out)).toEqual([]);
      expect(warnSpy.mock.calls.map((call) => String(call[0]))).toEqual([WARNING]);
    });

    it.each(MALFORMED)('state show renders zero resources for $label', async ({ bag }) => {
      bucket.state = record({ resources: bag });

      const { out, error } = await runState(['show', 'MyStack']);

      expectRendered(error);
      expect(out).toContain('Resources (0):');
      expect(out).not.toContain('Type:');
      expect(warnSpy.mock.calls.map((call) => String(call[0]))).toEqual([WARNING]);
    });

    it('state show --json still emits the stored bag — the evidence is preserved', async () => {
      bucket.state = record({ resources: 'abcdef' });

      const { out, error } = await runState(['show', 'MyStack', '--json']);

      expectRendered(error);
      expect(JSON.parse(out).state.resources).toBe('abcdef');
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('state show --show-nested warns per record and fabricates nothing for a CHILD', async () => {
      bucket.state = record({
        resources: {
          Child: {
            resourceType: 'AWS::CloudFormation::Stack',
            physicalId: 'child-arn',
            properties: {},
          },
        },
      });
      bucket.children['MyStack~Child'] = record({
        stackName: 'MyStack~Child',
        resources: 'abcdef',
      });

      const { out, error } = await runState(['show', 'MyStack', '--show-nested']);

      expectRendered(error);
      expect(out).toContain('Nested stack: MyStack~Child');
      const childBlock = out.slice(out.indexOf('Nested stack: MyStack~Child'));
      expect(childBlock).toContain('Resources (0):');
      expect(childBlock).not.toContain('Type:');
      expect(out).toContain('AWS::CloudFormation::Stack');
      expect(warnSpy.mock.calls.map((call) => String(call[0]))).toEqual([
        malformedResourcesWarning('MyStack~Child', 'us-east-1', RUN_ACCOUNT),
      ]);
    });

    it('state show --show-nested warns about a malformed ROOT and fabricates nothing', async () => {
      bucket.state = record({ resources: 'abcdef' });

      const { out, error } = await runState(['show', 'MyStack', '--show-nested']);

      expectRendered(error);
      expect(out).toContain('Resources (0):');
      expect(out).not.toContain('Type:');
      expect(warnSpy.mock.calls.map((call) => String(call[0]))).toEqual([WARNING]);
    });

    it('state show --show-nested --json preserves the bag too — the SECOND json branch', async () => {
      bucket.state = record({ resources: 'abcdef' });

      const { out, error } = await runState(['show', 'MyStack', '--show-nested', '--json']);

      expectRendered(error);
      expect(JSON.parse(out).state.resources).toBe('abcdef');
      expect(JSON.parse(out).children).toEqual([]);
      expect(warnSpy.mock.calls.map((call) => String(call[0]))).toEqual([WARNING]);
    });

    it.each([
      ['plain', [] as string[]],
      ['--show-nested', ['--show-nested']],
      ['--show-nested --json', ['--show-nested', '--json']],
    ])('a planted megabyte-scale bag costs no pair per character: %s', async (_label, flags) => {
      bucket.state = record({ resources: 'x'.repeat(100_000) });

      const { out, error } = await runState(['show', 'MyStack', ...flags]);

      expectRendered(error);
      if (flags.includes('--json')) {
        expect(JSON.parse(out).state.resources).toBe('x'.repeat(100_000));
        expect(JSON.parse(out).children).toEqual([]);
      } else {
        expect(out).toContain('Resources (0):');
        expect(out).not.toContain('Type:');
        expect(out.length).toBeLessThan(2_000);
      }
    });

    const parentOf = (childLogicalId: string): string =>
      record({
        resources: {
          [childLogicalId]: {
            resourceType: 'AWS::CloudFormation::Stack',
            physicalId: 'child-arn',
            properties: {},
          },
        },
      });

    const nodesWalked = (flags: string[]): number => {
      const calls = walkSpy.mock.calls.length;
      if (!flags.includes('--json')) return calls;
      expect(calls % 2, 'warn pass must visit each walked node exactly once').toBe(0);
      return calls / 2;
    };

    const requestedStateKeys = (): string[] =>
      s3Send.mock.calls
        .map((call) => (call[0] as { input?: { Key?: string } })?.input?.Key ?? '')
        .filter((key) => key.endsWith('/state.json'));

    it.each([
      ['plain', [] as string[]],
      ['--json', ['--json']],
    ])(
      'guards the walk at the ROOT and descends no further: --show-nested %s',
      async (_label, flags) => {
        bucket.state = record({ resources: 'abcdef' });

        const { error } = await runState(['show', 'MyStack', '--show-nested', ...flags]);

        expectRendered(error);
        expect(nodesWalked(flags)).toBe(1);
      }
    );

    it('guards the walk at a CHILD, not only at the root', async () => {
      // The child bag must be a list of stack objects: with a string, a guard that is called but
      // ignored still passes.
      bucket.state = parentOf('Child');
      bucket.children['MyStack~Child'] = record({
        stackName: 'MyStack~Child',
        resources: [
          { resourceType: 'AWS::CloudFormation::Stack', physicalId: 'g-arn', properties: {} },
        ],
      });

      const { out, error } = await runState(['show', 'MyStack', '--show-nested']);

      expectRendered(error);
      expect(nodesWalked([])).toBe(2);
      expect(requestedStateKeys()).toEqual([
        'cdkd/MyStack/us-east-1/state.json',
        'cdkd/MyStack~Child/us-east-1/state.json',
      ]);
      expect(out).toContain('Nested stack: MyStack~Child');
    });

    it.each([
      ['plain', [] as string[]],
      ['--show-nested', ['--show-nested']],
      ['--show-nested --json', ['--show-nested', '--json']],
    ])(
      'a GRANDCHILD bag that is a LIST of nested-stack objects no longer aborts the command: %s',
      async (_label, flags) => {
        bucket.state = parentOf('Child');
        bucket.children['MyStack~Child'] = parentOf('Grand');
        bucket.children['MyStack~Child~Grand'] = record({
          stackName: 'MyStack~Child~Grand',
          resources: [
            { resourceType: 'AWS::CloudFormation::Stack', physicalId: 'g-arn', properties: {} },
          ],
        });

        const { out, error } = await runState(['show', 'MyStack', ...flags]);

        expectRendered(error);
        if (flags.includes('--show-nested')) {
          expect(nodesWalked(flags)).toBe(3);
          expect(requestedStateKeys()).not.toContain(
            'cdkd/MyStack~Child~Grand~0/us-east-1/state.json'
          );
          expect(out).not.toContain('MyStack~Child~Grand~0');
        }
        if (flags.includes('--json')) {
          const grandchild = JSON.parse(out).children[0].children[0];
          expect(grandchild.state.resources).toEqual([
            { resourceType: 'AWS::CloudFormation::Stack', physicalId: 'g-arn', properties: {} },
          ]);
          expect(grandchild.children).toEqual([]);
          expect(warnSpy.mock.calls.map((call) => String(call[0]))).toEqual([
            malformedResourcesWarning('MyStack~Child~Grand', 'us-east-1', RUN_ACCOUNT),
          ]);
        }
      }
    );

    it('still walks to DEPTH 2 for healthy records — the guard is not a blanket skip', async () => {
      bucket.state = parentOf('Child');
      bucket.children['MyStack~Child'] = parentOf('Grand');
      bucket.children['MyStack~Child~Grand'] = record({ stackName: 'MyStack~Child~Grand' });

      const { out, error } = await runState(['show', 'MyStack', '--show-nested']);

      expectRendered(error);
      expect(walkSpy).toHaveBeenCalledTimes(3);
      expect(out).toContain('Nested stack: MyStack~Child');
      expect(out).toContain('Nested stack: MyStack~Child~Grand');
    });

    it.each([
      ['text', [] as string[]],
      ['--json', ['--json']],
    ])(
      'says NOTHING about a wholly healthy tree: --show-nested %s',
      async (_label, flags) => {
        bucket.state = parentOf('Child');
        bucket.children['MyStack~Child'] = parentOf('Grand');
        bucket.children['MyStack~Child~Grand'] = record({ stackName: 'MyStack~Child~Grand' });

        const { out, error } = await runState(['show', 'MyStack', '--show-nested', ...flags]);

        expectRendered(error);
        expect(warnSpy).not.toHaveBeenCalled();
        expect(nodesWalked(flags)).toBe(3);
        expect(out).toContain('MyStack~Child~Grand');
      }
    );

    it('a megabyte-scale CHILD bag costs no pair per element either', async () => {
      bucket.state = parentOf('Child');
      bucket.children['MyStack~Child'] = record({
        stackName: 'MyStack~Child',
        resources: 'x'.repeat(100_000),
      });

      const { out, error } = await runState(['show', 'MyStack', '--show-nested']);

      expectRendered(error);
      expect(walkSpy).toHaveBeenCalledTimes(2);
      const childBlock = out.slice(out.indexOf('Nested stack: MyStack~Child'));
      expect(childBlock).toContain('Resources (0):');
      expect(childBlock).not.toContain('Type:');
      expect(out.length).toBeLessThan(3_000);
    });

    it('a resources bag hand-edited from a MAP into a LIST of resource objects renders', async () => {
      const listOfResources = [
        { resourceType: 'AWS::CloudFormation::Stack', physicalId: 'arn:aws:...', properties: {} },
      ];

      for (const flags of [[], ['--show-nested'], ['--show-nested', '--json']]) {
        vi.clearAllMocks();
        warnSpy.mockReset();
        errorSpy.mockReset();
        s3Send.mockImplementation(async (command) => route(command));
        bucket.state = record({ resources: listOfResources });

        // eslint-disable-next-line no-await-in-loop
        const { out, error } = await runState(['show', 'MyStack', ...flags]);

        expectRendered(error);
        if (flags.includes('--json')) {
          expect(JSON.parse(out).state.resources).toEqual(listOfResources);
          expect(JSON.parse(out).children).toEqual([]);
          expect(warnSpy.mock.calls.map((call) => String(call[0]))).toEqual([WARNING]);
        } else {
          expect(out).toContain('Resources (0):');
          expect(out).not.toContain('MyStack~0');
          expect(warnSpy.mock.calls.map((call) => String(call[0]))).toEqual([WARNING]);
        }
      }
    });

    const ORDINARY: Array<{ label: string; bag: Record<string, unknown> }> = [
      { label: 'an empty object', bag: {} },
      {
        label: 'a healthy bag',
        bag: { R: { resourceType: 'AWS::S3::Bucket', physicalId: 'b', properties: {} } },
      },
    ];

    it.each(ORDINARY)('does not swallow the ordinary case: $label', async ({ bag }) => {
      bucket.state = record({ resources: bag });

      const show = await runState(['show', 'MyStack']);
      const resources = await runState(['resources', 'MyStack']);

      expectRendered(show.error);
      expectRendered(resources.error);
      expect(warnSpy).not.toHaveBeenCalled();
      const expectedRows = Object.keys(bag).length;
      expect(show.out).toContain(`Resources (${expectedRows}):`);
      if (expectedRows > 0) {
        expect(show.out).toContain('Type: AWS::S3::Bucket');
        expect(resources.out).toContain('AWS::S3::Bucket');
      } else {
        expect(resources.out).toBe('');
      }
    });

    it('a null and an absent bag still render exactly like an empty one', async () => {
      bucket.state = record({ resources: {} });
      const empty = await runState(['show', 'MyStack']);

      for (const bag of [null, undefined]) {
        vi.clearAllMocks();
        warnSpy.mockReset();
        errorSpy.mockReset();
        s3Send.mockImplementation(async (command) => route(command));
        bucket.state = record({ resources: bag });
        // eslint-disable-next-line no-await-in-loop
        const rendered = await runState(['show', 'MyStack']);
        expectRendered(rendered.error);
        expect(rendered.out).toBe(empty.out);
      }
    });

    it("the integ fixture's needle still matches the warning it greps for", () => {
      const fixture = readFileSync(
        fileURLToPath(
          new URL('../../../tests/integration/state-info-command/verify.sh', import.meta.url)
        ),
        'utf-8'
      );
      const needle = "no readable 'resources' map";

      expect(fixture).toContain(needle);
      expect(malformedResourcesWarning('MyStack', 'us-east-1')).toContain(needle);
      // Occurrences are absence, presence, count and payload checks; see which was lost before
      // changing the number.
      expect(fixture.split(needle)).toHaveLength(7 + 1);

      for (const errVar of ['NESTED_JSON_ERR', 'NESTED_JSON_ERR2']) {
        expect(
          fixture,
          `${errVar}: --show-nested --json must assert the cut subtree IS announced`
        ).toContain(`if ! grep -q "${needle}" "\${${errVar}}"`);
        expect(
          fixture,
          `${errVar}: asserting SILENCE here is the go-to-k/cdkd#3172 live-run failure`
        ).not.toContain(`if grep -q "${needle}" "\${${errVar}}"`);
      }
      expect(fixture).toContain(`if grep -q "${needle}" "\${MALFORMED_SHOW_JSON_ERR}"`);
    });

    it('the state sources name renderStateBlock in CODE exactly 1 + 3 times', () => {
      const source = readStateCode();
      const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

      const references = code.match(/\brenderStateBlock\b/g) ?? [];
      const declarations = code.match(/\bfunction\s+renderStateBlock\b/g) ?? [];
      const repairRefs = code.match(/\brepairRecordForTextRender\b/g) ?? [];
      const treeRepairRefs = code.match(/\brepairTreeForTextRender\b/g) ?? [];

      expect(code.length).toBeGreaterThan(50_000);
      expect(declarations).toHaveLength(1);
      expect(code).toContain('function repairRecordForTextRender');

      expect(references).toHaveLength(declarations.length + 3);
      expect(repairRefs).toHaveLength(3);
      expect(treeRepairRefs).toHaveLength(3);
    });
  });

  describe('a non-object VALUE container fabricates no rows either (issue #3187)', () => {
    const MALFORMED: Array<{ label: string; value: unknown; rows: number }> = [
      { label: 'a string', value: 'abcdef', rows: 6 },
      { label: 'a list', value: [1, 2, 3], rows: 3 },
      { label: 'a number', value: 42, rows: 0 },
      { label: 'a boolean', value: true, rows: 0 },
    ];

    /** Keys chosen so no row can read as an index. */
    const HEALTHY = { Alpha: 'one', Beta: 'two' };

    function resourceRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
      return {
        resourceType: 'AWS::S3::Bucket',
        physicalId: 'my-bucket',
        properties: {},
        ...overrides,
      };
    }

    function containerWarning(
      ...containers: Parameters<typeof malformedRenderedContainersWarning>[2]
    ): string {
      return malformedRenderedContainersWarning('MyStack', 'us-east-1', containers, RUN_ACCOUNT);
    }

    function warnings(): string[] {
      return warnSpy.mock.calls.map((call) => String(call[0]));
    }

    const SITES = [
      {
        name: 'outputs' as const,
        plant: (value: unknown) => ({ outputs: value }),
        blockHeader: '\nOutputs:\n',
        healthyRow: '  Alpha: one',
        populated: { outputs: HEALTHY },
      },
      {
        name: 'skippedOutputs' as const,
        plant: (value: unknown) => ({ skippedOutputs: value }),
        blockHeader: '\nSkipped outputs:\n',
        healthyRow: '  Alpha: one',
        populated: { skippedOutputs: HEALTHY },
      },
      {
        name: 'attributes' as const,
        plant: (value: unknown) => ({ resources: { R: resourceRow({ attributes: value }) } }),
        blockHeader: '\n  Attributes:\n',
        healthyRow: '    Alpha: one',
        populated: { resources: { R: resourceRow({ attributes: HEALTHY }) } },
      },
      {
        name: 'properties' as const,
        plant: (value: unknown) => ({ resources: { R: resourceRow({ properties: value }) } }),
        blockHeader: '\n  Properties:\n',
        healthyRow: '    Alpha: one',
        populated: { resources: { R: resourceRow({ properties: HEALTHY }) } },
      },
    ];

    const FABRICATED_ROW = /(^|\n)\s*0: /;

    /**
     * Compare with the emptied record, not a row regex: this catches fabricated rows in any
     * format, but only for containers a case plants a malformed value in.
     */
    async function expectRendersAsEmpty(
      args: string[],
      malformed: Record<string, unknown>,
      emptied: Record<string, unknown>,
      floor: string
    ): Promise<string> {
      bucket.state = record(emptied);
      const reference = await runState(args);
      expectRendered(reference.error);
      expect(reference.out).toContain(floor);
      expect(warnSpy).not.toHaveBeenCalled();

      vi.clearAllMocks();
      warnSpy.mockReset();
      errorSpy.mockReset();
      s3Send.mockImplementation(async (command) => route(command));

      bucket.state = record(malformed);
      const { out, error } = await runState(args);
      expectRendered(error);
      expect(out).toBe(reference.out);
      return out;
    }

    it('the fabricating shapes really do fabricate, so the cases below are not vacuous', () => {
      for (const { label, value, rows } of MALFORMED) {
        expect(Object.entries(value as object), label).toHaveLength(rows);
      }
      expect(FABRICATED_ROW.test('\n  0: a\n')).toBe(true);
      expect(FABRICATED_ROW.test('\n  Alpha: one\n')).toBe(false);
      expect(FABRICATED_ROW.test('\n    - 0 = a\n')).toBe(false);
    });

    for (const site of SITES) {
      describe(site.name, () => {
        it.each(MALFORMED)(`state show empties ${site.name} for $label`, async ({ value }) => {
          const out = await expectRendersAsEmpty(
            ['show', 'MyStack'],
            site.plant(value),
            site.plant({}),
            'Resources ('
          );
          expect(out).not.toMatch(FABRICATED_ROW);
          expect(out).not.toContain(site.blockHeader);
          expect(warnings()).toEqual([containerWarning(site.name)]);
        });

        it(`state show renders a POPULATED ${site.name} and says nothing`, async () => {
          bucket.state = record(site.populated);

          const { out, error } = await runState(['show', 'MyStack']);

          expectRendered(error);
          expect(out).toContain(site.blockHeader);
          expect(out).toContain(site.healthyRow);
          expect(warnSpy).not.toHaveBeenCalled();
        });

        it(`state show renders an empty, null and absent ${site.name} identically`, async () => {
          bucket.state = record(site.plant({}));
          const empty = await runState(['show', 'MyStack']);
          expectRendered(empty.error);
          expect(empty.out).toContain('Resources (');
          expect(warnSpy).not.toHaveBeenCalled();

          for (const value of [null, undefined]) {
            vi.clearAllMocks();
            warnSpy.mockReset();
            errorSpy.mockReset();
            s3Send.mockImplementation(async (command) => route(command));
            bucket.state = record(site.plant(value));
            // eslint-disable-next-line no-await-in-loop
            const rendered = await runState(['show', 'MyStack']);
            expectRendered(rendered.error);
            expect(rendered.out).toBe(empty.out);
            expect(warnSpy).not.toHaveBeenCalled();
          }
        });
      });
    }

    it('names every emptied container ONCE, in a fixed order', async () => {
      bucket.state = record({
        outputs: 'abcdef',
        skippedOutputs: [1, 2, 3],
        resources: { R: resourceRow({ attributes: 42, properties: true }) },
      });

      const { out, error } = await runState(['show', 'MyStack']);

      expectRendered(error);
      expect(out).not.toMatch(FABRICATED_ROW);
      expect(warnings()).toEqual([
        containerWarning('outputs', 'skippedOutputs', 'attributes', 'properties'),
      ]);
    });

    it('names a per-resource container once however many resources hold one', async () => {
      bucket.state = record({
        resources: {
          A: resourceRow({ properties: 'abcdef' }),
          B: resourceRow({ properties: [1, 2] }),
          C: resourceRow({ properties: 42 }),
        },
      });

      const { out, error } = await runState(['show', 'MyStack']);

      expectRendered(error);
      expect(out).not.toMatch(FABRICATED_ROW);
      expect(warnings()).toEqual([containerWarning('properties')]);
    });

    it('costs no line per character for a megabyte-scale outputs string', async () => {
      bucket.state = record({ outputs: 'x'.repeat(200_000) });

      const { out, error } = await runState(['show', 'MyStack']);

      expectRendered(error);
      expect(out.split('\n').length).toBeLessThan(100);
      expect(warnings()).toEqual([containerWarning('outputs')]);
    });

    it('state show --json still emits the stored container — the evidence is preserved', async () => {
      bucket.state = record({ outputs: 'abcdef' });

      const { out, error } = await runState(['show', 'MyStack', '--json']);

      expectRendered(error);
      expect(JSON.parse(out).state.outputs).toBe('abcdef');
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('state show --show-nested empties a CHILD container and names that child', async () => {
      bucket.state = record({
        resources: {
          Child: {
            resourceType: 'AWS::CloudFormation::Stack',
            physicalId: 'child-arn',
            properties: {},
          },
        },
      });
      bucket.children['MyStack~Child'] = record({
        stackName: 'MyStack~Child',
        outputs: 'abcdef',
      });

      const { out, error } = await runState(['show', 'MyStack', '--show-nested']);

      expectRendered(error);
      expect(out).toContain('Nested stack: MyStack~Child');
      expect(out).not.toMatch(FABRICATED_ROW);
      expect(warnings()).toEqual([
        malformedRenderedContainersWarning('MyStack~Child', 'us-east-1', ['outputs'], RUN_ACCOUNT),
      ]);
    });

    it('state show --show-nested warns per RECORD when root and child are both malformed', async () => {
      bucket.state = record({
        outputs: 'abcdef',
        resources: {
          Child: {
            resourceType: 'AWS::CloudFormation::Stack',
            physicalId: 'child-arn',
            properties: {},
          },
        },
      });
      bucket.children['MyStack~Child'] = record({
        stackName: 'MyStack~Child',
        resources: { R: resourceRow({ properties: [1, 2, 3] }) },
      });

      const { out, error } = await runState(['show', 'MyStack', '--show-nested']);

      expectRendered(error);
      expect(out).not.toMatch(FABRICATED_ROW);
      expect(out).toContain('Nested stack: MyStack~Child');
      expect(warnings()).toEqual([
        containerWarning('outputs'),
        malformedRenderedContainersWarning(
          'MyStack~Child',
          'us-east-1',
          ['properties'],
          RUN_ACCOUNT
        ),
      ]);
    });

    it('state show --show-nested --json neither repairs nor warns about a container', async () => {
      bucket.state = record({
        resources: {
          Child: {
            resourceType: 'AWS::CloudFormation::Stack',
            physicalId: 'child-arn',
            properties: {},
          },
        },
      });
      bucket.children['MyStack~Child'] = record({
        stackName: 'MyStack~Child',
        outputs: 'abcdef',
      });

      const { out, error } = await runState(['show', 'MyStack', '--show-nested', '--json']);

      expectRendered(error);
      expect(JSON.parse(out).children[0].state.outputs).toBe('abcdef');
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it.each(MALFORMED)('state resources --long empties attributes for $label', async ({ value }) => {
      const out = await expectRendersAsEmpty(
        ['resources', 'MyStack', '--long'],
        { resources: { R: resourceRow({ attributes: value }) } },
        { resources: { R: resourceRow({ attributes: {} }) } },
        'AWS::S3::Bucket'
      );
      expect(out).not.toMatch(FABRICATED_ROW);
      expect(out).toContain('Attributes: (none)');
      expect(warnings()).toEqual([containerWarning('attributes')]);
    });

    it('state resources --json emits an attributes MAP, not the stored value', async () => {
      bucket.state = record({ resources: { R: resourceRow({ attributes: 'abcdef' }) } });

      const { out, error } = await runState(['resources', 'MyStack', '--json']);

      expectRendered(error);
      expect(JSON.parse(out)).toEqual([
        {
          logicalId: 'R',
          resourceType: 'AWS::S3::Bucket',
          physicalId: 'my-bucket',
          dependencies: [],
          attributes: {},
        },
      ]);
      expect(warnings()).toEqual([containerWarning('attributes')]);
    });

    it('state resources says NOTHING about containers it does not render', async () => {
      const out = await expectRendersAsEmpty(
        ['resources', 'MyStack', '--long'],
        {
          outputs: 'abcdef',
          skippedOutputs: [1, 2, 3],
          resources: { R: resourceRow({ properties: 'abcdef', attributes: HEALTHY }) },
        },
        {
          outputs: {},
          skippedOutputs: {},
          resources: { R: resourceRow({ properties: {}, attributes: HEALTHY }) },
        },
        'AWS::S3::Bucket'
      );
      expect(out).not.toMatch(FABRICATED_ROW);
      expect(out).toContain('Alpha: one');
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it.each(MALFORMED)(
      'state resources PLAIN mode neither walks attributes nor warns for $label',
      async ({ value }) => {
        const out = await expectRendersAsEmpty(
          ['resources', 'MyStack'],
          { resources: { R: resourceRow({ attributes: value }) } },
          { resources: { R: resourceRow({ attributes: {} }) } },
          'AWS::S3::Bucket'
        );
        expect(out).toContain('AWS::S3::Bucket');
        expect(warnSpy).not.toHaveBeenCalled();
      }
    );

    it('the state sources walk exactly these record fields, at these counts', () => {
      const WALKED: ReadonlyArray<readonly [string, number, string]> = [
        ['outputs', 1, 'renderStateBlock; repaired by repairRecordForTextRender'],
        ['skippedOutputs', 2, 'sortedSkippedOutputs + rendersSkippedBlock; same repair'],
        ['attributes', 2, 'renderStateBlock + stateResourcesCommand --long; both repaired'],
        ['properties', 1, 'renderStateBlock; repaired by repairRecordForTextRender'],
        [
          'resources',
          4,
          'renderStateBlock, repaired by repairMalformedResourcesForReadOnly; ' +
            'repairRenderedContainers` own Object.values, guarded by isReadableBag; ' +
            'refreshObservedForStack, which REFUSES rather than repairing — a WRITER, so ' +
            'go-to-k/cdkd#3018 gave it refuseMalformedState plus ' +
            'refuseMalformedResourceEntries above both of its loops; and ' +
            "stateOrphanResources' Available-ids list, the other WRITER (go-to-k/cdkd#4602), " +
            'below its refuseMalformedState',
        ],
      ];

      const source = readStateCode();
      const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

      const WALK = /Object\.(?:entries|keys|values)\(\s*[A-Za-z_$][\w$]*\.([A-Za-z_$][\w$]*)/g;
      const found: Record<string, number> = {};
      for (const m of code.matchAll(WALK)) found[m[1]!] = (found[m[1]!] ?? 0) + 1;

      const repairRefs = code.match(/\brepairRenderedContainers\b/g) ?? [];
      const showSet = code.match(/\bSHOW_RENDERED_CONTAINERS\b/g) ?? [];
      const resourcesSet = code.match(/\bRESOURCES_RENDERED_CONTAINERS\b/g) ?? [];

      expect(code.length).toBeGreaterThan(50_000);
      expect(code).toContain('function repairRenderedContainers');
      expect([...'Object.entries(state.outputs ?? {})'.matchAll(WALK)].map((m) => m[1])).toEqual([
        'outputs',
      ]);
      expect([
        ...'Object.entries(resource.observedProperties ?? {})'.matchAll(WALK),
      ].map((m) => m[1])).toEqual(['observedProperties']);
      expect([
        ...'Object.values(resource.observedProperties ?? {})'.matchAll(WALK),
      ].map((m) => m[1])).toEqual(['observedProperties']);
      expect([...'Object.entries(buildBag())'.matchAll(WALK)]).toHaveLength(0);

      expect(found).toEqual(Object.fromEntries(WALKED.map(([name, n]) => [name, n])));

      expect(repairRefs).toHaveLength(3);
      expect(showSet).toHaveLength(2);
      expect(resourcesSet).toHaveLength(2);
    });
  });
});

describe("state.ts's read-only renders carry the account flags (go-to-k/cdkd#4159)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    errorSpy.mockReset();
    warnSpy.mockReset();
    childWarnSpy.mockReset();
    walkSpy.mockReset();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit-mock');
    }) as never);
    bucket.state = record();
    bucket.lock = undefined;
    bucket.children = {};
    s3Send.mockImplementation(async (command) => route(command));
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  const SHOW = (stack: string): string => `cdkd state show ${stack} --stack-region us-east-1 --json`;
  // A non-default prefix, because the default `cdkd` is never printed.
  const FLAGS = '--profile prod --state-bucket test-bucket --state-prefix team-a';
  const warned = (): string => warnSpy.mock.calls.map((call) => String(call[0])).join('\n');
  const row = (extra: Record<string, unknown> = {}) => ({
    resourceType: 'AWS::S3::Bucket',
    physicalId: 'my-bucket',
    properties: {},
    ...extra,
  });
  const nestedParent = () =>
    record({
      resources: {
        Child: { resourceType: 'AWS::CloudFormation::Stack', physicalId: 'c', properties: {} },
      },
    });

  const SITES: Array<[string, string[], () => string, (() => string) | undefined, string]> = [
    ['state resources: the bag', ['resources', 'MyStack'], () => record({ resources: 'abcdef' }), undefined, 'MyStack'],
    [
      'state resources --long: an attributes map (repairRenderedContainers)',
      ['resources', 'MyStack', '--long'],
      () => record({ resources: { R: row({ attributes: 42 }) } }),
      undefined,
      'MyStack',
    ],
    ['state show: the bag (repairRecordForTextRender)', ['show', 'MyStack'], () => record({ resources: 'abcdef' }), undefined, 'MyStack'],
    ['state show: the outputs bag', ['show', 'MyStack'], () => record({ outputs: 'abcdef' }), undefined, 'MyStack'],
    [
      'state show --show-nested: a child bag (repairTreeForTextRender)',
      ['show', 'MyStack', '--show-nested'],
      nestedParent,
      () => record({ stackName: 'MyStack~Child', resources: 'abcdef' }),
      "'MyStack~Child'",
    ],
    [
      'state show --show-nested --json: a root bag (warnUnreadableTreeNodes)',
      ['show', 'MyStack', '--show-nested', '--json'],
      () => record({ resources: 'abcdef' }),
      undefined,
      'MyStack',
    ],
  ];

  for (const [label, argv, root, child, stack] of SITES) {
    it(`${label}: the warning carries --profile, the resolved bucket and the prefix`, async () => {
      bucket.state = root();
      if (child) bucket.children['MyStack~Child'] = child();
      const { error } = await runState([...argv, '--profile', 'prod', '--state-prefix', 'team-a']);
      expectRendered(error);
      expect(warned()).toContain(`${SHOW(stack)} ${FLAGS}`);
    });

    it(`${label}: CONTROL — with no --profile only the resolved bucket rides`, async () => {
      bucket.state = root();
      if (child) bucket.children['MyStack~Child'] = child();
      const { error } = await runState(argv);
      expectRendered(error);
      expect(warned()).toContain(`${SHOW(stack)} --state-bucket test-bucket`);
      expect(warned()).not.toContain('--profile');
    });
  }

  it('state show --show-nested: the missing-child drop carries the account flags (go-to-k/cdkd#4648)', async () => {
    bucket.state = nestedParent();
    const { error } = await runState([
      'show', 'MyStack', '--show-nested', '--profile', 'prod', '--state-prefix', 'team-a',
    ]);
    const text = failureText(error);
    expect(text).toContain('cdkd state is missing nested-child');
    expect(text).toMatch(
      /^Drop it with: cdkd state orphan MyStack --stack-region us-east-1 --profile prod --state-bucket test-bucket --state-prefix team-a$/m
    );
  });
});
