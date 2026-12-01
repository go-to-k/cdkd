import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { LockInfo, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#7409: `cdkd state show` / `state resources` print a credential
// another record names as `****last4`: one a consumer imported from a
// producer (`imports` / `outputReads`), and one a nested row's output carries
// where no deploy since #7409 judged the row (the child's state says so).

const warnLines = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => ({
  reserveStdoutForPayload: vi.fn(),
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: (line: string) => warnLines.push(line),
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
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
const mockGetState =
  vi.fn<(stackName: string, region: string) => Promise<{ state: StackState } | null>>();
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => [{ stackName: 'S', region: 'us-east-1' }]),
    verifyBucketExists: vi.fn(async () => undefined),
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    getLockInfo: vi.fn(async (): Promise<LockInfo | null> => null),
    isLocked: vi.fn(),
  })),
}));

import { createStateCommand } from '../../../src/cli/commands/state.js';


const PROD_KEY = 'test-only-producer-secret-access-key-7409a';
const CHILD_KEY = 'test-only-nested-child-secret-key-7409bbbb';

const record = (resources: StackState['resources'], extra: Partial<StackState> = {}): StackState =>
  ({ version: 16, stackName: 'S', region: 'us-east-1', resources, outputs: {}, lastModified: 0, ...extra }) as StackState;

const keyHolder = (stackName: string, secret: string): StackState =>
  ({
    ...record({
      K: {
        physicalId: `key-id-${stackName}`,
        resourceType: 'AWS::IAM::AccessKey',
        properties: { UserName: 'u' },
        attributes: { SecretAccessKey: secret },
        dependencies: [],
      },
    }),
    stackName,
  }) as StackState;

const param = (value: string) => ({
  physicalId: '/demo/7409',
  resourceType: 'AWS::SSM::Parameter',
  properties: { Type: 'String', Value: value },
  attributes: {},
  dependencies: [],
});

/** A consumer `S` that imported the producer's key. */
const consumer = (): StackState =>
  record(
    { P: param(PROD_KEY) },
    { imports: [{ sourceStack: 'Prod', sourceRegion: 'us-east-1', exportName: 'ProdKey' }] } as Partial<StackState>
  );

/** A parent `S` whose nested row passes the child's key up through an output. */
const parent = (secretNamedAttributes?: string[]): StackState =>
  record({
    Child: {
      physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/S/Child',
      resourceType: 'AWS::CloudFormation::Stack',
      properties: {},
      attributes: { 'Outputs.Key': CHILD_KEY },
      ...(secretNamedAttributes !== undefined && { secretNamedAttributes }),
      dependencies: [],
    },
    P: param(CHILD_KEY),
  });

function serve(records: Record<string, StackState | Error>): void {
  mockGetState.mockImplementation(async (name: string) => {
    const got = records[name];
    if (got instanceof Error) throw got;
    return got ? { state: got } : null;
  });
}

async function run(args: string[]): Promise<string> {
  const output: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    output.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
    return true;
  }) as typeof process.stdout.write;
  try {
    const cmd = createStateCommand();
    cmd.exitOverride();
    cmd.commands.forEach((sub) => sub.exitOverride());
    await cmd.parseAsync(args, { from: 'user' });
  } finally {
    process.stdout.write = original;
  }
  return output.join('');
}

// Literal argv at every call, so the commander-arity convention check reads them.
const MODES: Array<[string, () => Promise<string>]> = [
  ['state show', () => run(['show', 'S'])],
  ['state show --json', () => run(['show', 'S', '--json'])],
  ['state show --show-nested', () => run(['show', 'S', '--show-nested'])],
  ['state show --show-nested --json', () => run(['show', 'S', '--show-nested', '--json'])],
  ['state resources --long', () => run(['resources', 'S', '--long'])],
  ['state resources --json', () => run(['resources', 'S', '--json'])],
];

describe("cdkd state masks a credential another record names (go-to-k/cdkd#7409)", () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    mockGetState.mockReset();
    warnLines.length = 0;
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit-mock');
    }) as never);
  });
  afterEach(() => {
    exitSpy.mockRestore();
  });

  it.each(MODES)("%s: a consumer's copy of a producer's key", async (label, runMode) => {
    serve({ S: consumer(), Prod: keyHolder('Prod', PROD_KEY) });
    const out = await runMode();
    expect(out).not.toContain(PROD_KEY);
    // Premise: the parameter's value rendered, masked (`state resources`
    // prints attributes only, which hold none here).
    if (label.startsWith('state show')) expect(out).toContain(`****${PROD_KEY.slice(-4)}`);
    expect(mockGetState).toHaveBeenCalledWith('Prod', 'us-east-1', expect.anything());
  });

  it.each(MODES.filter(([label]) => label.startsWith('state show')))(
    '%s: a producer that cannot be read prints as recorded and is warned about once',
    async (_label, runMode) => {
      serve({ S: consumer(), Prod: new Error('AccessDenied') });
      const out = await runMode();
      expect(out).toContain(PROD_KEY);
      expect(warnLines.filter((l) => l.includes('producer') && l.includes('Prod'))).toHaveLength(1);
    }
  );

  it('state show: a producer with no state record is skipped without a warning', async () => {
    serve({ S: consumer() });
    const out = await run(['show', 'S']);
    expect(out).toContain(PROD_KEY);
    expect(warnLines).toEqual([]);
  });

  it('state show: adds only producer segments the record holds (a short one only whole)', async () => {
    const SHORT = 'da2-s7409';
    const producer = keyHolder('Prod', PROD_KEY);
    producer.resources['Api'] = {
      physicalId: 'not-an-appsync-id',
      resourceType: 'AWS::AppSync::ApiKey',
      properties: {},
      attributes: { ApiKey: SHORT },
      dependencies: [],
    };
    const c = consumer();
    // Holds the short key's text inside a longer value, not the key itself.
    c.resources['Note'] = param(`note-${SHORT}-end`);
    serve({ S: c, Prod: producer });
    const out = await run(['show', 'S']);
    expect(out).not.toContain(PROD_KEY);
    expect(out).toContain(`note-${SHORT}-end`);
  });

  it.each(MODES)("%s: a nested row no deploy judged, judged from the child", async (label, runMode) => {
    serve({ S: parent(), 'S~Child': keyHolder('S~Child', CHILD_KEY) });
    const out = await runMode();
    expect(out).not.toContain(CHILD_KEY);
    if (label !== 'state resources --long' && label !== 'state resources --json') {
      expect(out).toContain(`****${CHILD_KEY.slice(-4)}`);
    }
  });

  it('state show: a row a deploy since #7409 judged reads no child', async () => {
    serve({ S: parent([]), 'S~Child': keyHolder('S~Child', CHILD_KEY) });
    const out = await run(['show', 'S']);
    // Judged empty, so the parameter's copy prints as recorded: the record
    // says the output carries no credential.
    expect(out).toContain(CHILD_KEY);
    expect(mockGetState).not.toHaveBeenCalledWith('S~Child', expect.anything(), expect.anything());
  });
});
