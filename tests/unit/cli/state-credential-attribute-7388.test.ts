import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { LockInfo, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#7388: `cdkd state show` / `state resources` print a credential
// attribute (an IAM access key's `SecretAccessKey`) as `****last4` in every
// mode, with every copy of it (a secret's `SecretString`, a nested child's
// parameter, the child's own key); the record keeps it whole.

vi.mock('../../../src/utils/logger.js', () => ({
  reserveStdoutForPayload: vi.fn(),
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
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

const KEY = 'test-only-parent-secret-access-key-9876';
const CHILD_KEY = 'test-only-child-secret-access-key-3333';

function stateOf(attribute: string): StackState {
  return {
    version: 16,
    stackName: 'S',
    region: 'us-east-1',
    resources: {
      K: {
        physicalId: 'key-id-7388',
        resourceType: 'AWS::IAM::AccessKey',
        properties: { UserName: 'u' },
        attributes: { Id: 'key-id-7388', [attribute]: KEY },
        dependencies: [],
      },
      Secret: {
        physicalId: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:s-AbC',
        resourceType: 'AWS::SecretsManager::Secret',
        properties: { SecretString: KEY },
        attributes: {},
        dependencies: ['K'],
      },
      Child: {
        physicalId: 'cdkd-local::stack::S~Child',
        resourceType: 'AWS::CloudFormation::Stack',
        properties: { Parameters: { Key: KEY } },
        attributes: {},
        dependencies: [],
      },
    },
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
}

function childOf(attribute: string): StackState {
  return {
    version: 16,
    stackName: 'S~Child',
    region: 'us-east-1',
    resources: {
      Param: {
        physicalId: 'child-param',
        resourceType: 'AWS::SSM::Parameter',
        properties: { Value: KEY },
        attributes: {},
        dependencies: [],
      },
      ChildK: {
        physicalId: 'child-key-id',
        resourceType: 'AWS::IAM::AccessKey',
        properties: { UserName: 'c' },
        attributes: { [attribute]: CHILD_KEY },
        dependencies: [],
      },
    },
    outputs: {},
    lastModified: 0,
  } as StackState;
}

function serve(attribute: string): StackState {
  const state = stateOf(attribute);
  mockGetState.mockImplementation(async (name: string) =>
    name === 'S' ? { state } : { state: childOf(attribute) }
  );
  return state;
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
  ['state resources', () => run(['resources', 'S'])],
  ['state resources --long', () => run(['resources', 'S', '--long'])],
  ['state resources --json', () => run(['resources', 'S', '--json'])],
];

describe('cdkd state never prints a credential attribute (go-to-k/cdkd#7388)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    mockGetState.mockReset();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit-mock');
    }) as never);
  });
  afterEach(() => {
    exitSpy.mockRestore();
  });

  it.each(MODES)('%s: masks the key and its copies', async (label, runMode) => {
    const state = serve('SecretAccessKey');
    const out = await runMode();
    expect(out).not.toContain(KEY);
    expect(out).not.toContain(CHILD_KEY);
    // Premise: the attribute rendered, masked (`state resources` without
    // --long / --json prints no attributes).
    if (label !== 'state resources') expect(out).toContain('****9876');
    if (label.includes('--show-nested')) {
      expect(out).toContain('child-param');
      expect(out).toContain('****3333');
    }
    expect(state.resources['K']!.attributes).toEqual({ Id: 'key-id-7388', SecretAccessKey: KEY });
  });

  it.each(MODES)('negative control, an ordinary attribute name: %s', async (label, runMode) => {
    serve('Description');
    const out = await runMode();
    if (label !== 'state resources') expect(out).toContain(KEY);
    expect(out).not.toContain('****');
  });
});
