import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState } from '../../../../src/types/state.js';
import type { CloudFormationTemplate } from '../../../../src/types/resource.js';

vi.mock('../../../../src/utils/logger.js', () => {
  const fake = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: (): unknown => fake,
  };
  return { getLogger: () => fake };
});

const SECRET_PLAINTEXT = 'super-secret-plaintext-value';
const SECRET_EXPR = '{{resolve:secretsmanager:my-secret:SecretString:password::}}';
/** Must not be a recorded plaintext, so that only a positional descent could rewrite it. */
const STALE_LIST_ELEMENT = 'arn:aws:sqs:us-east-1:111122223333:previous-generation-queue';

// Keep the spread: `scrub.ts` also imports pure helpers from this module, which a class-only mock
// leaves undefined.
vi.mock('../../../../src/deployment/intrinsic-function-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/deployment/intrinsic-function-resolver.js')>()),
  IntrinsicFunctionResolver: vi.fn(() => ({
    resolveParameters: vi.fn().mockResolvedValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
    resolve: vi
      .fn()
      .mockImplementation((value: unknown, ctx: { recordedSecretValues?: Map<string, string> }) => {
        const walk = (v: unknown): unknown => {
          if (v === SECRET_EXPR) {
            ctx.recordedSecretValues?.set(SECRET_PLAINTEXT, SECRET_EXPR);
            return SECRET_PLAINTEXT;
          }
          if (Array.isArray(v)) return v.map(walk);
          if (v && typeof v === 'object') {
            const out: Record<string, unknown> = {};
            for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = walk(val);
            return out;
          }
          return v;
        };
        return Promise.resolve(walk(value));
      }),
  })),
}));

import { scrubStack } from '../../../../src/cli/commands/scrub.js';

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as never;

function makeStackInfo(): {
  stackName: string;
  displayName: string;
  artifactId: string;
  template: CloudFormationTemplate;
  dependencyNames: string[];
  dependencyIds: string[];
} {
  return {
    stackName: 'MyStack',
    displayName: 'MyStack',
    artifactId: 'MyStack',
    dependencyNames: [], dependencyIds: [],
    template: {
      Resources: {},
      Outputs: {
        // A scalar secret output keeps `outputSecrets` non-empty, so the positioned pass runs.
        LeakedOut: { Value: SECRET_EXPR },
        ListOut: { Value: ['public-first', SECRET_EXPR] },
      },
    },
  };
}

function makePreviousGenerationState(): StackState {
  return {
    version: 8,
    region: 'us-east-1',
    stackName: 'MyStack',
    resources: {},
    outputs: {
      LeakedOut: SECRET_PLAINTEXT,
      ListOut: ['public-first', STALE_LIST_ELEMENT],
    },
    lastModified: 0,
  };
}

describe('cdkd scrub outputs: no positional array descent across generations (issue #2099)', () => {
  let stateBackend: {
    getState: ReturnType<typeof vi.fn>;
    saveState: ReturnType<typeof vi.fn>;
    purgeNoncurrentVersions: ReturnType<typeof vi.fn>;
  };
  let lockManager: {
    acquireLockWithRetry: ReturnType<typeof vi.fn>;
    listRetiringExports: ReturnType<typeof vi.fn>;
    releaseLock: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    stateBackend = {
      getState: vi
        .fn()
        .mockResolvedValue({ state: makePreviousGenerationState(), etag: 'etag-1' }),
      saveState: vi.fn().mockResolvedValue('etag-2'),
      purgeNoncurrentVersions: vi.fn().mockResolvedValue(undefined),
    };
    lockManager = {
      acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
      listRetiringExports: vi.fn(async () => undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    };
  });

  it('a previous-generation list-valued output does NOT take the source leaf positionally', async () => {
    const res = await scrubStack(
      makeStackInfo() as never,
      'us-east-1',
      stateBackend as never,
      lockManager as never,
      { dryRun: false, logger }
    );

    expect(res.recordsChanged).toBe(1);
    const saved = stateBackend.saveState.mock.calls[0]![2] as StackState;
    expect(saved.outputs['LeakedOut']).toBe(SECRET_EXPR);

    expect(saved.outputs['ListOut']).toEqual(['public-first', STALE_LIST_ELEMENT]);
  });

  it('the list output is left byte-identical when nothing else in the stack changes', async () => {
    const state = makePreviousGenerationState();
    state.outputs['LeakedOut'] = SECRET_EXPR;
    stateBackend.getState.mockResolvedValue({ state, etag: 'etag-1' });

    const res = await scrubStack(
      makeStackInfo() as never,
      'us-east-1',
      stateBackend as never,
      lockManager as never,
      { dryRun: false, logger }
    );

    expect(res.recordsChanged).toBe(0);
    expect(stateBackend.saveState).not.toHaveBeenCalled();
  });

  it('a whole-value plaintext match in a list element is still repaired by the VALUE scan', async () => {
    const state = makePreviousGenerationState();
    state.outputs['ListOut'] = ['public-first', SECRET_PLAINTEXT];
    stateBackend.getState.mockResolvedValue({ state, etag: 'etag-1' });

    await scrubStack(
      makeStackInfo() as never,
      'us-east-1',
      stateBackend as never,
      lockManager as never,
      { dryRun: false, logger }
    );

    const saved = stateBackend.saveState.mock.calls[0]![2] as StackState;
    expect(saved.outputs['ListOut']).toEqual(['public-first', SECRET_EXPR]);
  });
});
