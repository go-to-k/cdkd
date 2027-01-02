import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState } from '../../../../src/types/state.js';
import type { CloudFormationTemplate } from '../../../../src/types/resource.js';

vi.mock('../../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

const EXPR_PREV = '{{resolve:secretsmanager:app/db:SecretString:password:AWSPREVIOUS}}';
// Edited into the template but not yet deployed.
const EXPR_CURR = '{{resolve:secretsmanager:app/db:SecretString:password:AWSCURRENT}}';
const PLAINTEXT = 'super-secret-plaintext-value';

vi.mock('../../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    resolveParameters: vi.fn().mockResolvedValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
    resolve: vi
      .fn()
      .mockImplementation((value: unknown, ctx: { recordedSecretValues?: Map<string, string> }) => {
        const walk = (v: unknown): unknown => {
          if (v === EXPR_CURR) {
            ctx.recordedSecretValues?.set(PLAINTEXT, EXPR_CURR);
            return PLAINTEXT;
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

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;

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
      Resources: {
        Clean: {
          Type: 'AWS::Lambda::Function',
          Properties: { Environment: { Variables: { SECRET: EXPR_CURR } } },
        },
        Leaky: {
          Type: 'AWS::Lambda::Function',
          Properties: {
            Environment: { Variables: { SECRET: EXPR_CURR } },
            // List elements carry no identity field, so only positional descent could walk them.
            Args: [EXPR_CURR, 'literal'],
          },
        },
      },
      Outputs: {
        Exposed: { Value: EXPR_CURR },
        // The template side must be an intrinsic (CloudFormation forbids a literal array);
        // `state.outputs` can hold an array.
        ExposedList: { Value: { 'Fn::GetAtt': ['Leaky', 'Things'] } },
      },
    },
  };
}

function envOf(state: StackState, logicalId: string): Record<string, unknown> {
  const props = state.resources[logicalId]!.properties;
  return (props['Environment'] as Record<string, unknown>)['Variables'] as Record<string, unknown>;
}

describe('cdkd scrub - generation skew between state and template (issue #1917)', () => {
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

  function makeState(): StackState {
    return {
      version: 8,
      region: 'us-east-1',
      stackName: 'MyStack',
      resources: {
        Clean: {
          physicalId: 'clean-fn',
          resourceType: 'AWS::Lambda::Function',
          properties: { Environment: { Variables: { SECRET: EXPR_PREV } } },
        },
        Leaky: {
          physicalId: 'leaky-fn',
          resourceType: 'AWS::Lambda::Function',
          properties: {
            Environment: { Variables: { SECRET: PLAINTEXT } },
            // The order is deliberately reversed relative to the template.
            Args: ['literal', PLAINTEXT],
          },
          observedProperties: { Environment: { Variables: { SECRET: EXPR_PREV } } },
        },
      },
      outputs: { Exposed: EXPR_PREV, ExposedList: ['literal', PLAINTEXT] },
      lastModified: 0,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    stateBackend = {
      getState: vi.fn().mockResolvedValue({ state: makeState(), etag: 'etag-1' }),
      saveState: vi.fn().mockResolvedValue('etag-2'),
      purgeNoncurrentVersions: vi.fn().mockResolvedValue(undefined),
    };
    lockManager = {
      acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
      listRetiringExports: vi.fn(async () => undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    };
  });

  it('leaves an undeployed-template skew alone while still scrubbing the real leak', async () => {
    await scrubStack(makeStackInfo() as never, 'us-east-1', stateBackend as never, lockManager as never, {
      dryRun: false,
      logger,
    });

    const saved = stateBackend.saveState.mock.calls.at(-1)![2] as StackState;

    expect(envOf(saved, 'Clean')['SECRET']).toBe(EXPR_PREV);
    expect(saved.outputs['Exposed']).toBe(EXPR_PREV);
    expect(envOf(saved, 'Leaky')['SECRET']).toBe(EXPR_CURR);
    expect(JSON.stringify(saved)).not.toContain(PLAINTEXT);
  });

  it('does not walk a list-valued property POSITIONALLY against the template', async () => {
    await scrubStack(makeStackInfo() as never, 'us-east-1', stateBackend as never, lockManager as never, {
      dryRun: false,
      logger,
    });

    const saved = stateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(saved.resources['Leaky']!.properties['Args']).toEqual(['literal', EXPR_CURR]);
  });

  it('redacts a list-valued OUTPUT element-wise', async () => {
    await scrubStack(makeStackInfo() as never, 'us-east-1', stateBackend as never, lockManager as never, {
      dryRun: false,
      logger,
    });

    const saved = stateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(saved.outputs['ExposedList']).toEqual(['literal', EXPR_CURR]);
    expect(JSON.stringify(saved.outputs)).not.toContain(PLAINTEXT);
  });

  it('leaves an observed BASELINE expression alone when the template has moved on', async () => {
    await scrubStack(makeStackInfo() as never, 'us-east-1', stateBackend as never, lockManager as never, {
      dryRun: false,
      logger,
    });

    const saved = stateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    const observed = saved.resources['Leaky']!.observedProperties!;
    const vars = (observed['Environment'] as Record<string, unknown>)['Variables'] as Record<
      string,
      unknown
    >;
    expect(vars['SECRET']).toBe(EXPR_PREV);
  });

  it('still cleans a legacy PLAINTEXT observed baseline', async () => {
    const state = makeState();
    state.resources['Leaky']!.observedProperties = {
      Environment: { Variables: { SECRET: PLAINTEXT } },
    };
    stateBackend.getState.mockResolvedValue({ state, etag: 'etag-1' });

    await scrubStack(makeStackInfo() as never, 'us-east-1', stateBackend as never, lockManager as never, {
      dryRun: false,
      logger,
    });

    const saved = stateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    const observed = saved.resources['Leaky']!.observedProperties!;
    const vars = (observed['Environment'] as Record<string, unknown>)['Variables'] as Record<
      string,
      unknown
    >;
    expect(vars['SECRET']).toBe(EXPR_CURR);
    expect(JSON.stringify(saved)).not.toContain(PLAINTEXT);
  });

  it('reports no change when the ONLY difference is the undeployed skew', async () => {
    const state = makeState();
    // Clean every other field too, so the generation skew is the only difference.
    (
      (state.resources['Leaky']!.properties['Environment'] as Record<string, unknown>)[
        'Variables'
      ] as Record<string, unknown>
    )['SECRET'] = EXPR_PREV;
    state.resources['Leaky']!.properties['Args'] = ['literal', EXPR_CURR];
    state.resources['Leaky']!.observedProperties = {
      Environment: { Variables: { SECRET: EXPR_PREV } },
    };
    state.outputs['ExposedList'] = ['literal', EXPR_CURR];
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
});
