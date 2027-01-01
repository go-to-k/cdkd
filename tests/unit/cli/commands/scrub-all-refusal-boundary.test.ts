import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { StackState } from '../../../../src/types/state.js';
import type { CloudFormationTemplate } from '../../../../src/types/resource.js';

const commandLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
}));
vi.mock('../../../../src/utils/logger.js', () => ({
  getLogger: () => ({ ...commandLogger, child: () => commandLogger }),
}));

const synthStacks = vi.hoisted(() => [] as unknown[]);
const commandStateBackend = vi.hoisted(() => ({
  prefix: 'cdkd',
  getState: vi.fn(),
  saveState: vi.fn(async (..._args: unknown[]) => 'etag-2'),
  purgeNoncurrentVersions: vi.fn(async (_keys: string[]): Promise<void> => undefined),
  listStacks: vi.fn(async (): Promise<unknown[]> => []),
}));
/** The real `expandMacrosForStacks` rewrites templates IN PLACE; `apply` mimics that. */
const macroExpansion = vi.hoisted(() => ({
  apply: undefined as ((stacks: unknown[]) => void) | undefined,
}));
vi.mock('../../../../src/synthesis/synthesizer.js', () => ({
  Synthesizer: vi.fn(() => ({
    synthesize: vi.fn().mockImplementation(() => Promise.resolve({ stacks: synthStacks })),
    expandMacrosForStacks: vi.fn().mockImplementation((stacks: unknown[]) => {
      macroExpansion.apply?.(stacks);
      return Promise.resolve(undefined);
    }),
  })),
  synthesisStatusMessage: () => 'synthesizing',
}));
vi.mock('../../../../src/cli/config-loader.js', () => ({
  resolveApp: () => 'node app.js',
  resolveStateBucketWithDefault: () => Promise.resolve('cdkd-state-bucket'),
}));
vi.mock('../../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ s3: {} })),
  setAwsClients: vi.fn(),
}));
vi.mock('../../../../src/utils/role-arn.js', () => ({ applyRoleArnIfSet: vi.fn() }));
vi.mock('../../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => commandStateBackend),
}));
vi.mock('../../../../src/state/export-index-store.js', () => ({
  ExportIndexStore: vi.fn(() => ({
    readPersistedEntries: vi.fn().mockResolvedValue(undefined),
    patchEntry: vi.fn().mockResolvedValue(true),
  })),
}));
vi.mock('../../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
    listRetiringExports: vi.fn(async () => undefined),
    releaseLock: vi.fn().mockResolvedValue(undefined),
  })),
}));

const SECRET_PLAINTEXT = 'second-stack-plaintext-value';
const NAME_EXPR = '{{resolve:secretsmanager:app/db:SecretString:password}}';
/**
 * Carries `spareMarker` inside the value itself: resolve is per top-level property, so a sibling
 * marker exempts nothing.
 */
const CLEAN_EXPR = '{{resolve:secretsmanager:clean-marker/db:SecretString:password}}';

/**
 * Throw the SUBCLASS on single-key bags only: the base class refuses the stack, and the main
 * whole-bag resolve must succeed.
 */
const declineCrossStackRead = vi.hoisted(() => ({ on: false }));
const abandonScan = vi.hoisted(() => ({ on: false, spareMarker: undefined as string | undefined }));
/** The doubled resolver must record the output read, or the producer classifier is unreachable. */
const recordProducerRead = vi.hoisted(() => ({ on: false }));
const keptPlaceholder = vi.hoisted(() => ({ unit: undefined as 'placeholder' | 'key' | undefined }));

vi.mock('../../../../src/deployment/intrinsic-function-resolver.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const { CrossAccountSecretRefusalError } = await import(
    '../../../../src/utils/error-handler.js'
  );
  return {
  ...actual,
  IntrinsicFunctionResolver: vi.fn(() => ({
    resolveParameters: vi.fn().mockResolvedValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
    resolve: vi
      .fn()
      .mockImplementation((
        value: unknown,
        ctx: {
          abandonedResolutions?: unknown[];
          recordedSecretValues?: Map<string, string>;
          recordedOutputReads?: Array<{
            sourceStack: string;
            sourceRegion: string;
            outputName: string;
          }>;
        }
      ) => {
        const node = value as Record<string, unknown>;
        if (
          declineCrossStackRead.on &&
          node &&
          typeof node === 'object' &&
          Object.keys(node).length === 1 &&
          'Fn::GetStackOutput' in node
        ) {
          return Promise.reject(
            new CrossAccountSecretRefusalError(
              'Fn::GetStackOutput: cross-account reference to a redacted dynamic reference'
            )
          );
        }
        if (
          abandonScan.on &&
          !(
            abandonScan.spareMarker !== undefined &&
            JSON.stringify(value ?? null).includes(abandonScan.spareMarker)
          ) &&
          JSON.stringify(value ?? null).includes('{{resolve:')
        ) {
          return Promise.reject(
            Object.assign(new Error('Parameter /deleted not found.'), {
              name: 'ParameterNotFound',
            })
          );
        }
        if (
          recordProducerRead.on &&
          node &&
          typeof node === "object" &&
          Object.keys(node).length === 1 &&
          "Fn::GetStackOutput" in node
        ) {
          ctx.recordedOutputReads?.push({
            sourceStack: "Producer",
            sourceRegion: "us-east-1",
            outputName: "Db",
          });
          return Promise.resolve("resolved-cross-stack-value");
        }
        if (keptPlaceholder.unit !== undefined && JSON.stringify(value ?? null).includes('{{resolve:')) {
          ctx.abandonedResolutions?.push({
            unit: keptPlaceholder.unit,
            subject: '${Typo}',
            message: 'Fn::Sub kept the placeholder ${Typo} (Ref Typo not found) inside a reference',
            error: new Error('Ref Typo not found'),
            carriedDynamicReference: true,
            carriedFetchableReference: false,
          });
        }
        const walk = (v: unknown): unknown => {
          if (v === CLEAN_EXPR) {
            ctx.recordedSecretValues?.set(SECRET_PLAINTEXT, CLEAN_EXPR);
            return SECRET_PLAINTEXT;
          }
          if (v === NAME_EXPR) {
            ctx.recordedSecretValues?.set(SECRET_PLAINTEXT, NAME_EXPR);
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
  };
});

import { scrubCommand, createScrubCommand, type ScrubOptions } from '../../../../src/cli/commands/scrub.js';

function commandOptions(overrides: Partial<ScrubOptions> = {}): ScrubOptions {
  return { output: 'cdk.out', statePrefix: 'cdkd', verbose: false, all: true, ...overrides };
}

function makeStackInfo(stackName: string): {
  stackName: string;
  artifactId: string;
  dependencyIds: string[];
  template: CloudFormationTemplate;
} {
  return {
    stackName,
    artifactId: stackName,
    dependencyIds: [],
    template: {
      Resources: {
        Db: {
          Type: 'AWS::RDS::DBInstance',
          Properties: { MasterUserPassword: NAME_EXPR, MasterUsername: 'admin' },
        },
      },
    },
  };
}

function makeState(stackName: string, crossRegionRead: boolean): StackState {
  return {
    version: 8,
    region: 'us-east-1',
    stackName,
    resources: {
      Db: {
        physicalId: 'db-1',
        resourceType: 'AWS::RDS::DBInstance',
        properties: { MasterUserPassword: SECRET_PLAINTEXT, MasterUsername: 'admin' },
      },
    },
    outputs: {},
    ...(crossRegionRead && {
      imports: [
        { sourceStack: 'Producer', sourceRegion: 'eu-west-1', exportName: 'Producer:Db' },
      ],
    }),
    lastModified: 0,
  };
}

describe('cdkd scrub --all orders targets AFTER macro expansion (issue #2133 review)', () => {
  afterEach(() => {
    macroExpansion.apply = undefined;
  });

  it('a macro-introduced Fn::ImportValue still puts its producer FIRST', async () => {
    vi.clearAllMocks();
    synthStacks.length = 0;
    // Input order must stay consumer-first, or an unsorted run is indistinguishable.
    synthStacks.push(makeStackInfo('Consumer'), makeStackInfo('Producer'));
    commandStateBackend.getState.mockImplementation((stackName: string) =>
      Promise.resolve({ state: makeState(stackName, false), etag: 'etag-1' })
    );
    commandStateBackend.saveState.mockResolvedValue('etag-2');
    macroExpansion.apply = (stacks): void => {
      const stacksTyped = stacks as Array<{
        stackName: string;
        template: CloudFormationTemplate;
      }>;
      const consumer = stacksTyped.find((s) => s.stackName === 'Consumer')!;
      (
        consumer.template.Resources!['Db']!.Properties as Record<string, unknown>
      )['DBSubnetGroupName'] = { 'Fn::ImportValue': 'Producer:Db' };
      const producer = stacksTyped.find((s) => s.stackName === 'Producer')!;
      producer.template.Outputs = { Db: { Value: 'v', Export: { Name: 'Producer:Db' } } };
    };

    await scrubCommand([], commandOptions()).catch(() => undefined);

    const visited = commandStateBackend.getState.mock.calls.map((c) => String(c[0]));
    expect(visited).toContain('Consumer');
    expect(visited[0]).toBe('Producer');
  });
});

describe('cdkd scrub --all: one stack refusing does not abandon the others (issue #2109)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    synthStacks.length = 0;
    synthStacks.push(makeStackInfo('Refuses'), makeStackInfo('Scrubbable'));
    commandStateBackend.getState.mockImplementation((stackName: string) =>
      Promise.resolve({ state: makeState(stackName, stackName === 'Refuses'), etag: 'etag-1' })
    );
    commandStateBackend.saveState.mockResolvedValue('etag-2');
  });

  it('scrubs the LATER stack and still exits non-zero, naming the refused one', async () => {
    const err = await scrubCommand([], commandOptions()).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as { code?: string }).code).toBe('SCRUB_STACKS_FAILED');
    expect((err as { exitCode?: number }).exitCode).toBe(2);
    expect((err as Error).message).toContain('Refuses');
    expect((err as Error).message).not.toContain('carries no region of its own');
    const errored = commandLogger.error.mock.calls.map((c) => String(c[0])).join('\n');
    expect(errored).toContain('Scrub of Refuses failed:');
    expect(errored).toContain('carries no region of its own');
    expect(errored.match(/carries no region of its own/g)).toHaveLength(1);

    const saved = commandStateBackend.saveState.mock.calls.map((c) => c[0] as string);
    expect(saved).toEqual(['Scrubbable']);
    const savedState = commandStateBackend.saveState.mock.calls[0]![2] as StackState;
    expect(savedState.resources['Db']!.properties['MasterUserPassword']).toBe(NAME_EXPR);
    expect(saved).not.toContain('Refuses');
  });

  it('never reports a clean run over a stack it could not examine', async () => {
    commandStateBackend.getState.mockImplementation((stackName: string) => {
      const state = makeState(stackName, stackName === 'Refuses');
      state.resources['Db']!.properties['MasterUserPassword'] = NAME_EXPR;
      return Promise.resolve({ state, etag: 'etag-1' });
    });

    const err = await scrubCommand([], commandOptions()).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_STACKS_FAILED');
    const summary = commandLogger.info.mock.calls.map((c) => String(c[0])).join('\n');
    expect(summary).not.toContain('in any target stack state');
    expect(summary).toContain('could NOT be scrubbed');
    expect(summary).toContain(
      'No plaintext secrets found in the 1 stack(s) this run could examine (scrub checks only values the template names through a {{resolve:...}} reference). 1 stack(s) could NOT be scrubbed'
    );
  });

  it('--purge-history: the could-NOT-be-scrubbed line carries the history note (go-to-k/cdkd#2624)', async () => {
    commandStateBackend.getState.mockImplementation((stackName: string) => {
      const state = makeState(stackName, stackName === 'Refuses');
      state.resources['Db']!.properties['MasterUserPassword'] = NAME_EXPR;
      return Promise.resolve({ state, etag: 'etag-1' });
    });

    const err = await scrubCommand([], commandOptions({ purgeHistory: true })).catch(
      (e: unknown) => e
    );

    expect((err as { code?: string }).code).toBe('SCRUB_STACKS_FAILED');
    const summary = commandLogger.info.mock.calls.map((c) => String(c[0])).join('\n');
    expect(summary).toContain('could NOT be scrubbed');
    expect(summary).toContain(
      '--purge-history: on a VERSIONED state bucket, the earlier state.json versions of 1 examined record(s)'
    );
    expect(
      commandStateBackend.purgeNoncurrentVersions.mock.calls.map((c) => (c[0] as string[])[0])
    ).toEqual(['cdkd/Scrubbable/us-east-1/state.json']);
  });

  it('reports a failed stack WITH its cause chain, not just the wrapper message', async () => {
    commandStateBackend.getState.mockImplementation((stackName: string) => {
      if (stackName === 'Refuses') {
        return Promise.reject(
          new Error('failed to read state', {
            cause: new Error('AccessDenied: s3:GetObject on cdkd-state-bucket'),
          })
        );
      }
      return Promise.resolve({ state: makeState(stackName, false), etag: 'etag-1' });
    });

    const err = await scrubCommand([], commandOptions()).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_STACKS_FAILED');
    const errored = commandLogger.error.mock.calls.map((c) => String(c[0])).join('\n');
    expect(errored).toContain('failed to read state');
    expect(errored).toContain('Caused by: AccessDenied: s3:GetObject on cdkd-state-bucket');
    expect(commandStateBackend.saveState.mock.calls.map((c) => c[0] as string)).toEqual([
      'Scrubbable',
    ]);
  });

  it('--dry-run --fail: the REFUSAL outranks the finding, so the exit is 2 and not 1', async () => {
    const err = await scrubCommand([], commandOptions({ dryRun: true, fail: true })).catch(
      (e: unknown) => e
    );

    expect((err as { code?: string }).code).toBe('SCRUB_STACKS_FAILED');
    expect((err as { code?: string }).code).not.toBe('SCRUB_NEEDED');
    expect((err as { exitCode?: number }).exitCode).toBe(2);
    expect(commandStateBackend.saveState).not.toHaveBeenCalled();
    const summary = commandLogger.info.mock.calls.map((c) => String(c[0])).join('\n');
    expect(summary).toContain('would be scrubbed');
  });
});

describe('cdkd scrub: an ABANDONED scan reaches the verdict (go-to-k/cdkd#3160)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    abandonScan.on = true;
    synthStacks.length = 0;
    synthStacks.push(makeStackInfo('CrossAccount'));
    commandStateBackend.getState.mockImplementation((stackName: string) => {
      const state = makeState(stackName, false);
      state.resources['Db']!.properties['MasterUserPassword'] = NAME_EXPR;
      return Promise.resolve({ state, etag: 'etag-1' });
    });
    commandStateBackend.saveState.mockResolvedValue('etag-2');
  });

  afterEach(() => {
    abandonScan.on = false;
    abandonScan.spareMarker = undefined;
  });

  it('is not a refusal, is reported, and --fail exits 1 over it', async () => {
    const err = await scrubCommand([], commandOptions({ fail: true })).catch((e: unknown) => e);

    expect(commandLogger.error.mock.calls.map((c) => String(c[0])).join('\n')).toBe('');

    const warned = commandLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('ABANDONED');
    expect(warned, 'the operator got a count with no record identity').toContain("resource Db");

    const summary = commandLogger.info.mock.calls.map((c) => String(c[0])).join('\n');
    expect(summary).not.toContain('No plaintext secrets found in any target stack state');
    expect(summary).not.toContain('No plaintext secrets found in CrossAccount');
    expect(summary, 'the summary note is missing, so the count is invisible there').toContain(
      'ABANDONED'
    );

    expect((err as { code?: string }).code).toBe('SCRUB_NEEDED');
  });

  it('carries the note on the --dry-run summary too, which IS the CI gate output', async () => {
    const err = await scrubCommand([], commandOptions({ dryRun: true, fail: true })).catch(
      (e: unknown) => e
    );

    const summary = commandLogger.info.mock.calls.map((c) => String(c[0])).join('\n');
    expect(summary, 'the dry-run plan does not mention the abandoned scan').toContain('ABANDONED');
    expect(summary).not.toContain('No plaintext secrets found in any target stack state');
    expect((err as { code?: string }).code).toBe('SCRUB_NEEDED');

    expect(commandStateBackend.saveState).not.toHaveBeenCalled();
  });

  it('carries the note on the DIRTY summary arms too (a run that scrubbed something)', async () => {
    synthStacks.length = 0;
    const clean = makeStackInfo('CleanStack') as { stackName: string; template: CloudFormationTemplate };
    (clean.template.Resources!['Db']!.Properties as Record<string, unknown>)[
      'MasterUserPassword'
    ] = CLEAN_EXPR;
    synthStacks.push(clean, makeStackInfo('CrossAccount'));
    abandonScan.spareMarker = 'clean-marker';

    commandStateBackend.getState.mockImplementation((stackName: string) => {
      const state = makeState(stackName, false);
      if (stackName !== 'CleanStack') state.resources['Db']!.properties['MasterUserPassword'] = NAME_EXPR;
      return Promise.resolve({ state, etag: 'etag-1' });
    });

    await scrubCommand([], commandOptions({ dryRun: true, fail: true })).catch(() => undefined);
    const plan = commandLogger.info.mock.calls.map((c) => String(c[0])).join('\n');
    expect(plan, 'the dry-run plan for a DIRTY run drops the note').toContain('ABANDONED');
    expect(plan).toContain('would be scrubbed');
  });

  it('NEGATIVE CONTROL: the same stack without the abandoned scan exits clean', async () => {
    abandonScan.on = false;

    const err = await scrubCommand([], commandOptions({ fail: true })).catch((e: unknown) => e);

    expect(err).toBeUndefined();
    expect(commandLogger.info.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'No plaintext secrets found in any target stack state'
    );
  });
});

describe('cdkd scrub reports a read it DECLINED BY DESIGN (issue #2133 review)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    declineCrossStackRead.on = true;
    synthStacks.length = 0;
    const stack = makeStackInfo('CrossAccount') as {
      stackName: string;
      template: CloudFormationTemplate;
    };
    (
      stack.template.Resources!['Db']!.Properties as Record<string, unknown>
    )['DBSubnetGroupName'] = {
      'Fn::GetStackOutput': {
        StackName: 'Producer',
        OutputName: 'DbSecret',
        RoleArn: 'arn:aws:iam::999999999999:role/Reader',
      },
    };
    synthStacks.push(stack);
    commandStateBackend.getState.mockImplementation((stackName: string) => {
      const state = makeState(stackName, false);
      state.resources['Db']!.properties['MasterUserPassword'] = NAME_EXPR;
      return Promise.resolve({ state, etag: 'etag-1' });
    });
    commandStateBackend.saveState.mockResolvedValue('etag-2');
  });

  afterEach(() => {
    declineCrossStackRead.on = false;
  });

  it('does not report the stack clean, and --fail exits non-zero over it', async () => {
    const err = await scrubCommand([], commandOptions({ fail: true })).catch((e: unknown) => e);

    const errored = commandLogger.error.mock.calls.map((c) => String(c[0])).join('\n');
    expect(errored).toBe('');
    const warned = commandLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('could NOT be verified');
    const summary = commandLogger.info.mock.calls.map((c) => String(c[0])).join('\n');
    expect(summary).not.toContain('No plaintext secrets found in any target stack state');
    expect(summary).not.toContain('No plaintext secrets found in CrossAccount');
    expect(summary).toContain('cross-stack read that could NOT be verified');
    expect(summary).toContain('see the warnings above');
    expect(warned, 'the per-read warning stopped naming the by-design reason').toContain(
      'declines this read by design'
    );
    expect((err as { code?: string }).code).toBe('SCRUB_NEEDED');
  });

  it('NEGATIVE CONTROL: without the declined read the same stack exits clean', async () => {
    declineCrossStackRead.on = false;

    const err = await scrubCommand([], commandOptions({ fail: true })).catch((e: unknown) => e);

    expect(err).toBeUndefined();
    const summary = commandLogger.info.mock.calls.map((c) => String(c[0])).join('\n');
    expect(summary).toContain('No plaintext secrets found in any target stack state');
    expect(summary).toContain(
      'No plaintext secrets found in any target stack state (scrub checks only values the template names through a {{resolve:...}} reference). Nothing to scrub.'
    );
  });
});

describe('cdkd scrub: the summary states what was purged, bounded by the purge warnings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    declineCrossStackRead.on = false;
    synthStacks.length = 0;
    synthStacks.push(makeStackInfo('Scrubbable'));
    commandStateBackend.getState.mockImplementation((stackName: string) =>
      Promise.resolve({ state: makeState(stackName, false), etag: 'etag-1' })
    );
    commandStateBackend.saveState.mockResolvedValue('etag-2');
  });

  it('a run that DID rewrite state purges that key and says so, bounded by the warnings', async () => {
    await expect(scrubCommand([], commandOptions())).resolves.toBeUndefined();
    expect(commandStateBackend.saveState).toHaveBeenCalledTimes(1);
    expect(commandStateBackend.purgeNoncurrentVersions).toHaveBeenCalledWith(
      ['cdkd/Scrubbable/us-east-1/state.json'],
      { objectDescription: expect.stringContaining("the stack's earlier state.json versions") }
    );
    expect(commandStateBackend.saveState.mock.invocationCallOrder[0]).toBeLessThan(
      commandStateBackend.purgeNoncurrentVersions.mock.invocationCallOrder[0]!
    );

    const summary = commandLogger.info.mock.calls.map((c) => String(c[0])).join('\n');
    expect(summary).toContain('Done: scrubbed 1 stack(s).');
    expect(summary).toContain('The rewritten state.json no longer holds the plaintext');
    expect(summary).toContain('earlier versions');
    expect(summary).toContain('were purged, unless a warning above says otherwise');
    expect(summary).not.toContain('scrub does not purge it');
    expect(summary).not.toContain('The plaintext is no longer stored there');
    expect(summary).toContain('ROTATE it in Secrets Manager');
  });

  it('counts two records of a stackName two regions share as two stacks (go-to-k/cdkd#5176)', async () => {
    synthStacks.length = 0;
    synthStacks.push(
      { ...makeStackInfo('Scrubbable'), displayName: 'UsEast/Api', region: 'us-east-1' },
      { ...makeStackInfo('Scrubbable'), displayName: 'UsWest/Api', region: 'us-west-2' }
    );
    await expect(scrubCommand([], commandOptions({ all: true }))).resolves.toBeUndefined();
    expect(commandStateBackend.saveState.mock.calls.map((c) => [c[0], c[1]])).toEqual([
      ['Scrubbable', 'us-east-1'],
      ['Scrubbable', 'us-west-2'],
    ]);
    const summary = commandLogger.info.mock.calls.map((c) => String(c[0])).join('\n');
    expect(summary).toContain('Done: scrubbed 2 stack(s).');
  });

  it('--purge-history on a CLEAN run purges every examined record and says so', async () => {
    commandStateBackend.getState.mockImplementation((stackName: string) => {
      const state = makeState(stackName, false);
      state.resources['Db']!.properties['MasterUserPassword'] = NAME_EXPR;
      return Promise.resolve({ state, etag: 'etag-1' });
    });

    await expect(
      scrubCommand([], commandOptions({ purgeHistory: true }))
    ).resolves.toBeUndefined();

    expect(commandStateBackend.saveState).not.toHaveBeenCalled();
    expect(commandStateBackend.purgeNoncurrentVersions).toHaveBeenCalledWith(
      ['cdkd/Scrubbable/us-east-1/state.json'],
      { objectDescription: expect.stringContaining("the stack's earlier state.json versions") }
    );
    const summary = commandLogger.info.mock.calls.map((c) => String(c[0])).join('\n');
    expect(summary).toContain('No plaintext secrets found in any target stack state');
    expect(summary).toContain(
      '--purge-history: on a VERSIONED state bucket, the earlier state.json versions of 1 examined record(s) scrub did not rewrite were purged too, unless a warning above says otherwise.'
    );
  });

  it('--purge-history cannot be combined with --dry-run (rejected before any AWS call)', async () => {
    const cmd = createScrubCommand();
    cmd.exitOverride();
    cmd.configureOutput({ writeErr: () => undefined, writeOut: () => undefined });

    await expect(
      cmd.parseAsync(['--all', '--dry-run', '--purge-history'], { from: 'user' })
    ).rejects.toMatchObject({ code: 'commander.conflictingOption' });
    expect(commandStateBackend.getState).not.toHaveBeenCalled();
    expect(commandStateBackend.purgeNoncurrentVersions).not.toHaveBeenCalled();
  });

  it('THE OTHER POLARITY: a CLEAN run purges nothing and claims no purge', async () => {
    commandStateBackend.getState.mockImplementation((stackName: string) => {
      const state = makeState(stackName, false);
      state.resources['Db']!.properties['MasterUserPassword'] = NAME_EXPR;
      return Promise.resolve({ state, etag: 'etag-1' });
    });

    await expect(scrubCommand([], commandOptions())).resolves.toBeUndefined();
    expect(commandStateBackend.saveState).not.toHaveBeenCalled();

    const summary = commandLogger.info.mock.calls.map((c) => String(c[0])).join('\n');
    expect(summary).toContain('No plaintext secrets found in any target stack state');
    expect(summary).not.toContain('Done: scrubbed');
    expect(summary).not.toContain('were purged');
    expect(commandStateBackend.purgeNoncurrentVersions).not.toHaveBeenCalled();
  });
});

describe('cdkd scrub exit codes for an unreadable outputs bag (go-to-k/cdkd#3192)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    synthStacks.length = 0;
    declineCrossStackRead.on = false;
    abandonScan.on = false;
    abandonScan.spareMarker = undefined;
    recordProducerRead.on = false;
    commandStateBackend.saveState.mockResolvedValue('etag-2');
  });
  afterEach(() => {
    recordProducerRead.on = false;
  });

  function arrangeDamagedProducer(producerOutputs: unknown): void {
    const consumer = makeStackInfo('Consumer');
    (
      consumer.template.Resources!['Db']!.Properties as Record<string, unknown>
    )['DBSubnetGroupName'] = { 'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'Db' } };
    // The producer must be in appStacks but not a scrub target, or its own damaged record sets the
    // exit code.
    const producer = makeStackInfo("Producer");
    producer.template.Outputs = { Db: { Value: NAME_EXPR, Export: { Name: "Producer:Db" } } };
    synthStacks.push(consumer, producer);
    recordProducerRead.on = true;
    commandStateBackend.getState.mockImplementation((stackName: string) => {
      if (stackName === 'Producer') {
        const state = makeState('Producer', false);
        state.outputs = producerOutputs as Record<string, unknown>;
        return Promise.resolve({ state, etag: 'p-1' });
      }
      return Promise.resolve({ state: makeState(stackName, false), etag: 'etag-1' });
    });
  }

  for (const [label, bag] of [
    ['a string', 'abcdef'],
    ['a list', ['plaintext-element']],
  ] as const) {
    it(`exits 2 for a ${label} producer bag, with AND without --fail`, async () => {
      for (const fail of [false, true]) {
        vi.clearAllMocks();
        synthStacks.length = 0;
        commandStateBackend.saveState.mockResolvedValue('etag-2');
        arrangeDamagedProducer(bag);

        const err = await scrubCommand(
          ['Consumer'],
          commandOptions({ all: false, fail })
        ).catch((e: unknown) => e);

        const where = `--fail=${fail}`;
        expect(err, `${where}: exited 0 over an unclassifiable producer`).toBeInstanceOf(Error);
        expect((err as { exitCode?: number }).exitCode, where).toBe(2);
        expect((err as { code?: string }).code, where).toBe('SCRUB_PRODUCER_RECORD_UNREADABLE');
        expect((err as { name?: string }).name, where).not.toBe('ScrubNeededError');
        const summary = commandLogger.info.mock.calls.map((c) => String(c[0])).join('\n');
        expect(summary, where).not.toContain(
          'No plaintext secrets found in any target stack state'
        );
      }
    });
  }

  it('exits 2 under --dry-run too, which is the arm the CI gate uses', async () => {
    arrangeDamagedProducer('abcdef');

    const err = await scrubCommand(['Consumer'], commandOptions({ all: false, dryRun: true })).catch(
      (e: unknown) => e
    );

    expect(err, 'a --dry-run exited 0 over an unclassifiable producer').toBeInstanceOf(Error);
    expect((err as { exitCode?: number }).exitCode).toBe(2);
    expect((err as { code?: string }).code).toBe('SCRUB_PRODUCER_RECORD_UNREADABLE');
    expect(commandStateBackend.saveState).not.toHaveBeenCalled();
  });

  it('FLOOR: a HEALTHY producer bag exits 0 on the same fixture', async () => {
    // The healthy bag must hold the EXPRESSION: a stored plaintext is refused as an unscrubbed
    // producer.
    arrangeDamagedProducer({ Db: NAME_EXPR });

    await expect(
      scrubCommand(["Consumer"], commandOptions({ all: false }))
    ).resolves.toBeUndefined();
  });

  it('--dry-run over an unreadable outputs bag exits 2 and prints no clean claim', async () => {
    synthStacks.push(makeStackInfo('Broken'));
    commandStateBackend.getState.mockImplementation((stackName: string) => {
      const state = makeState(stackName, false);
      state.outputs = 'abcdef' as unknown as Record<string, unknown>;
      return Promise.resolve({ state, etag: 'etag-1' });
    });

    const err = await scrubCommand([], commandOptions({ dryRun: true })).catch((e: unknown) => e);

    expect(err, 'a --dry-run over an unread outputs bag exited 0').toBeInstanceOf(Error);
    expect((err as { exitCode?: number }).exitCode).toBe(2);
    expect((err as Error).message).toContain(`'outputs'`);
    expect(commandStateBackend.saveState).not.toHaveBeenCalled();
    const summary = commandLogger.info.mock.calls.map((c) => String(c[0])).join('\n');
    expect(summary).not.toContain('No plaintext secrets found in any target stack state');
  });

  it('a REAL run over an unreadable outputs bag refuses and writes nothing', async () => {
    synthStacks.push(makeStackInfo('Broken'));
    commandStateBackend.getState.mockImplementation((stackName: string) => {
      const state = makeState(stackName, false);
      state.outputs = 'abcdef' as unknown as Record<string, unknown>;
      return Promise.resolve({ state, etag: 'etag-1' });
    });

    const err = await scrubCommand([], commandOptions()).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as { exitCode?: number }).exitCode).toBe(2);
    expect(commandStateBackend.saveState).not.toHaveBeenCalled();
  });

  it('a CONDITION-SUPPRESSED position over a damaged producer records NOTHING', async () => {
    const consumer = makeStackInfo('Consumer');
    consumer.template.Conditions = { Never: { 'Fn::Equals': ['a', 'b'] } };
    consumer.template.Outputs = {
      Suppressed: {
        Condition: 'Never',
        Value: { 'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'Db' } },
      },
    };
    const producer = makeStackInfo('Producer');
    producer.template.Outputs = { Db: { Value: NAME_EXPR, Export: { Name: 'Producer:Db' } } };
    synthStacks.push(consumer, producer);
    recordProducerRead.on = true;
    commandStateBackend.getState.mockImplementation((stackName: string) => {
      if (stackName === 'Producer') {
        const state = makeState('Producer', false);
        state.outputs = 'abcdef' as unknown as Record<string, unknown>;
        return Promise.resolve({ state, etag: 'p-1' });
      }
      // `Suppressed` must stay absent from stored outputs: a present key means the output is not
      // suppressed.
      return Promise.resolve({ state: makeState(stackName, false), etag: 'etag-1' });
    });

    await expect(
      scrubCommand(['Consumer'], commandOptions({ all: false }))
    ).resolves.toBeUndefined();
  });

  it('warns ONCE per damaged producer, however many references reach it', async () => {
    const consumer = makeStackInfo('Consumer');
    const props = consumer.template.Resources!['Db']!.Properties as Record<string, unknown>;
    for (const slot of ['DBSubnetGroupName', 'AvailabilityZone', 'CharacterSetName']) {
      props[slot] = { 'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'Db' } };
    }
    const producer = makeStackInfo('Producer');
    producer.template.Outputs = { Db: { Value: NAME_EXPR, Export: { Name: 'Producer:Db' } } };
    synthStacks.push(consumer, producer);
    recordProducerRead.on = true;
    commandStateBackend.getState.mockImplementation((stackName: string) => {
      if (stackName === 'Producer') {
        const state = makeState('Producer', false);
        state.outputs = 'abcdef' as unknown as Record<string, unknown>;
        return Promise.resolve({ state, etag: 'p-1' });
      }
      return Promise.resolve({ state: makeState(stackName, false), etag: 'etag-1' });
    });

    await scrubCommand(['Consumer'], commandOptions({ all: false })).catch(() => undefined);

    const lines = commandLogger.warn.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.includes(`has no ` + `readable 'outputs' map`));
    expect(lines, `expected ONE line per damaged producer, got ${lines.length}`).toHaveLength(1);
  });

  it('FLOOR: a healthy outputs bag exits 0 under --dry-run', async () => {
    synthStacks.push(makeStackInfo('Healthy'));
    commandStateBackend.getState.mockImplementation((stackName: string) =>
      Promise.resolve({ state: makeState(stackName, false), etag: 'etag-1' })
    );

    await expect(scrubCommand([], commandOptions({ dryRun: true }))).resolves.toBeUndefined();
    expect(commandStateBackend.saveState).not.toHaveBeenCalled();
  });
});

describe('cdkd scrub: an unreadable orphans container reaches the VERDICT (go-to-k/cdkd#3379)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    synthStacks.length = 0;
    synthStacks.push(makeStackInfo('Damaged'));
    commandStateBackend.getState.mockImplementation((stackName: string) => {
      const state = makeState(stackName, false);
      (state as { orphans?: unknown }).orphans = 'abc';
      return Promise.resolve({ state, etag: 'etag-1' });
    });
    commandStateBackend.saveState.mockResolvedValue('etag-2');
  });

  it('--dry-run --fail exits 2 naming the container, not 1 through the silent finding', async () => {
    const err = await scrubCommand([], commandOptions({ dryRun: true, fail: true })).catch(
      (e: unknown) => e
    );

    expect((err as { code?: string }).code).toBe('STATE_RESOURCES_MALFORMED');
    expect((err as { code?: string }).code).not.toBe('SCRUB_NEEDED');
    expect((err as { exitCode?: number }).exitCode).toBe(2);
    expect(String((err as { message?: string }).message)).toContain("'orphans'");
    expect(String((err as { message?: string }).message)).toContain('Damaged');
    expect(commandStateBackend.saveState).not.toHaveBeenCalled();
  });

  it('a REAL run refuses the stack rather than auditing it', async () => {
    const err = await scrubCommand([], commandOptions({})).catch((e: unknown) => e);
    expect((err as { code?: string }).code).toBe('SCRUB_STACKS_FAILED');
    const errored = commandLogger.error.mock.calls.map((c) => String(c[0])).join('\n');
    expect(errored).toContain("'orphans'");
    expect(commandStateBackend.saveState).not.toHaveBeenCalled();
  });

  it('a ROW no reader can use reaches the same verdict as the container (go-to-k/cdkd#3500)', async () => {
    commandStateBackend.getState.mockImplementation((stackName: string) => {
      const state = makeState(stackName, false);
      (state as { orphans?: unknown }).orphans = [
        {
          logicalId: 'Keep',
          orphanedAt: 1,
          state: { physicalId: 'live-keep', resourceType: 'AWS::SQS::Queue', properties: {} },
        },
        5,
      ];
      return Promise.resolve({ state, etag: 'etag-1' });
    });
    const err = await scrubCommand([], commandOptions({ dryRun: true, fail: true })).catch(
      (e: unknown) => e
    );

    expect((err as { code?: string }).code).toBe('STATE_RESOURCES_MALFORMED');
    expect((err as { code?: string }).code).not.toBe('SCRUB_NEEDED');
    expect((err as { exitCode?: number }).exitCode).toBe(2);
    const message = String((err as { message?: string }).message);
    expect(message).toContain('an INCOMPLETE orphan list');
    expect(message, 'the sentence no longer covers the ROW shape').toContain(
      'a record inside it that no reader can use'
    );
    expect(message, 'the sentence no longer says which diagnosis to look for').toContain(
      'Whichever it was, the warning above names it per stack'
    );
    expect(message).toContain('Damaged');
    expect(commandStateBackend.saveState).not.toHaveBeenCalled();
  });

  it('FLOOR: a readable and an ABSENT container reach the ordinary verdict', async () => {
    for (const container of [[], undefined]) {
      vi.clearAllMocks();
      commandStateBackend.getState.mockImplementation((stackName: string) => {
        const state = makeState(stackName, false);
        if (container !== undefined) (state as { orphans?: unknown }).orphans = container;
        return Promise.resolve({ state, etag: 'etag-1' });
      });
      commandStateBackend.saveState.mockResolvedValue('etag-2');
      const err = await scrubCommand([], commandOptions({})).catch((e: unknown) => e);
      expect(err, `container ${JSON.stringify(container)} was refused`).toBeUndefined();
      expect(commandStateBackend.saveState).toHaveBeenCalled();
    }
  });
});

describe('cdkd scrub: an unreadable resources ROW reaches the VERDICT (go-to-k/cdkd#3202)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    synthStacks.length = 0;
    synthStacks.push(makeStackInfo('Damaged'));
    commandStateBackend.getState.mockImplementation((stackName: string) => {
      const state = makeState(stackName, false);
      (state.resources as Record<string, unknown>)['Broken'] = null;
      return Promise.resolve({ state, etag: 'etag-1' });
    });
    commandStateBackend.saveState.mockResolvedValue('etag-2');
  });

  it('--dry-run --fail exits 2 through the audited-record refusal, naming the stack', async () => {
    const err = await scrubCommand([], commandOptions({ dryRun: true, fail: true })).catch(
      (e: unknown) => e
    );
    expect((err as { code?: string }).code).toBe('STATE_RESOURCES_MALFORMED');
    expect((err as { code?: string }).code).not.toBe('SCRUB_NEEDED');
    expect((err as { exitCode?: number }).exitCode).toBe(2);
    const message = String((err as { message?: string }).message);
    expect(message).toContain('an INCOMPLETE resource set');
    expect(message, 'the sentence no longer covers the ROW shape').toContain(
      'a row inside it that cannot be read as a resource'
    );
    expect(message).toContain('Damaged');
    expect(commandStateBackend.saveState).not.toHaveBeenCalled();
  });

  it('a REAL run refuses the stack rather than auditing it, with scrub`s own text', async () => {
    const err = await scrubCommand([], commandOptions({})).catch((e: unknown) => e);
    expect((err as { code?: string }).code).toBe('SCRUB_STACKS_FAILED');
    const errored = commandLogger.error.mock.calls.map((c) => String(c[0])).join('\n');
    expect(errored).toContain('Broken');
    expect(errored).toContain('cannot be read as resources');
    expect(errored).toContain("'cdkd scrub' REBUILDS and SAVES");
    expect(commandStateBackend.saveState).not.toHaveBeenCalled();
  });
});

describe('cdkd scrub: a reference a KEPT placeholder left unresolved reaches the verdict (issue #2166)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    synthStacks.length = 0;
    synthStacks.push(makeStackInfo('Kept'));
    commandStateBackend.getState.mockImplementation((stackName: string) => {
      const state = makeState(stackName, false);
      state.resources['Db']!.properties['MasterUserPassword'] = NAME_EXPR;
      return Promise.resolve({ state, etag: 'etag-1' });
    });
    commandStateBackend.saveState.mockResolvedValue('etag-2');
  });

  afterEach(() => {
    keptPlaceholder.unit = undefined;
  });

  it.each([
    ['a real run', { fail: true }],
    ['--dry-run, the CI gate', { dryRun: true, fail: true }],
  ])('%s: neither clean line prints, and --fail exits 1', async (_label, flags) => {
    keptPlaceholder.unit = 'placeholder';

    const err = await scrubCommand([], commandOptions(flags)).catch((e: unknown) => e);

    const summary = commandLogger.info.mock.calls.map((c) => String(c[0])).join('\n');
    expect(summary).not.toContain('No plaintext secrets found in any target stack state');
    expect(summary).not.toContain('No plaintext secrets found in Kept');
    expect(summary, 'the summary note is missing').toContain('ABANDONED');
    expect(commandLogger.error.mock.calls.map((c) => String(c[0])).join('\n')).toBe('');
    expect((err as { code?: string }).code).toBe('SCRUB_NEEDED');
  });

  it('NEGATIVE CONTROL: the same entry as a KEY unit only warns, and the run exits clean', async () => {
    keptPlaceholder.unit = 'key';

    const err = await scrubCommand([], commandOptions({ fail: true })).catch((e: unknown) => e);

    expect(err).toBeUndefined();
    expect(commandLogger.warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'cut short by a TEMPLATE problem'
    );
    expect(commandLogger.info.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'No plaintext secrets found in any target stack state'
    );
  });
});
