/**
 * `DeployEngine.deploy()`-level coverage of the skipped-DELETE branch (issue
 * https://github.com/go-to-k/cdkd/issues/1862) — the residual of the (#1762)
 * review that its sibling file structurally cannot reach.
 *
 * `deploy-engine-delete-skipped.test.ts` drives `provisionResource` DIRECTLY,
 * so it can only assert that method's RETURN value (`{ deleteSkipped }`) — the
 * INPUT to the two consumers this file covers:
 *
 *  1. **The journal suppression.** The DELETE executor's `if (deleteOutcome)
 *     return;` keeps a skipped delete out of `completedOperations`, and its
 *     stated hazard is concrete: journaling a delete that never happened makes
 *     `cdkd rollback` re-CREATE a resource that is still alive — a name
 *     collision at best, a second live copy at worst. Only the segment written
 *     on a failed deploy shows whether the op was suppressed, and only
 *     `deploy()` writes one.
 *  2. **The `DeployResult.deleteSkipped` field.** The counter every existing
 *     case asserts is the `counts` bag the engine MUTATES; the field is a
 *     separate spread on the success return path (`actualCounts.deleteSkipped`),
 *     so a regression that stopped threading it would leave those assertions
 *     green.
 *
 * The failing deploy here fails at OUTPUT RESOLUTION rather than at a resource
 * op, which is what makes the journal assertion deterministic: every DELETE has
 * already run, so a missing op is a suppression and never a race.
 *
 * Both cases carry a control that is NOT skipped (`Kept`), so neither can pass
 * vacuously — "no DELETE op for the skipped resource" is only meaningful next
 * to a DELETE op that IS journaled, and `deleteSkipped: 1` only next to
 * `deleted: 1`.
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import type { CloudFormationTemplate, ResourceDeleteResult } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import { getLogger } from '../../../src/utils/logger.js';
import { buildProgram } from '../../../src/cli/program.js';
import {
  setPasteableRunFlags,
  setPasteableVerbFlags,
} from '../../../src/utils/pasteable-run-context.js';
import { PASTE_PAYLOADS, filesTouchedBy, spansThatRun, withPasteDir } from '../utils/paste-harness.js';

// No real AWS client: the create-only DescribeType prefetch reads the
// process-global client factory (see _inert-cloudformation-client.ts).
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

vi.mock('../../../src/utils/logger.js', () => {
  const l = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  };
  return { getLogger: () => l };
});

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((props: unknown) => Promise.resolve(props)),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));

/** A provider skip carries a REQUIRED reason — the line always names a cause. */
const SKIP: ResourceDeleteResult = {
  outcome: 'skipped',
  reason: 'malformed physicalId in state — no delete issued',
};

// A COMPOSITE-physicalId type (the delete arms that report a skip today) that
// is NOT in `STATEFUL_TYPES`, matching the sibling file's choice.
const TYPE = 'AWS::AppSync::Resolver';

const STACK = 'delete-skipped-journal-test';

/** The resource whose provider reports the skip. */
const SKIPPED = 'SkippedDelete';
/** The control: an ordinary DELETE that succeeds in the SAME deploy. */
const KEPT = 'Kept';
/** A CREATE, so the journal segment is non-empty even with both deletes gone. */
const CREATED = 'Created';

type JournalMocks = {
  appendRollbackJournalSegment: ReturnType<typeof vi.fn>;
  deleteRollbackJournal: ReturnType<typeof vi.fn>;
  loadRollbackJournal: ReturnType<typeof vi.fn>;
  purgeRollbackJournalVersions: ReturnType<typeof vi.fn>;
  rollbackJournalReadAbsent: ReturnType<typeof vi.fn>;
  warmConnections: ReturnType<typeof vi.fn>;
  popRollbackJournalSegment: ReturnType<typeof vi.fn>;
};

describe('DeployEngine.deploy() — skipped DELETE (issue #1862)', () => {
  let journal: JournalMocks;
  let saveState: ReturnType<typeof vi.fn>;
  let deleteCalls: string[];

  beforeEach(() => {
    vi.clearAllMocks();
    deleteCalls = [];
  });

  function deleteChange(logicalId: string, resourceType: string = TYPE): ResourceChange {
    return {
      logicalId,
      changeType: 'DELETE',
      resourceType,
      propertyChanges: [],
    } as unknown as ResourceChange;
  }

  function createChange(logicalId: string): ResourceChange {
    return {
      logicalId,
      changeType: 'CREATE',
      resourceType: TYPE,
      desiredProperties: {},
      propertyChanges: [],
    } as unknown as ResourceChange;
  }

  function stateRecord(logicalId: string, resourceType: string = TYPE): ResourceState {
    return {
      physicalId: `phys-${logicalId}`,
      resourceType,
      properties: {},
      attributes: {},
      dependencies: [],
    };
  }

  /**
   * One CREATE plus two DELETEs — one whose provider reports a skip, one that
   * deletes normally. Both delete records are in the pre-deploy state, so the
   * DELETE executor dispatches both.
   */
  function buildEngine(
    stackName: string = STACK,
    region: string = 'us-east-1',
    skipped: { logicalId: string; type: string; reason?: string } = { logicalId: SKIPPED, type: TYPE }
  ) {
    const provider = {
      create: vi.fn().mockImplementation((logicalId: string) =>
        Promise.resolve({ physicalId: `phys-${logicalId}`, attributes: {} })
      ),
      update: vi.fn().mockResolvedValue({ physicalId: 'phys-x', wasReplaced: false }),
      delete: vi.fn().mockImplementation((logicalId: string) => {
        deleteCalls.push(logicalId);
        return Promise.resolve(
          logicalId === skipped.logicalId
            ? skipped.reason === undefined
              ? SKIP
              : { outcome: 'skipped', reason: skipped.reason }
            : undefined
        );
      }),
    };

    const currentState: StackState = {
      version: 8,
      stackName,
      region,
      resources: {
        [skipped.logicalId]: stateRecord(skipped.logicalId, skipped.type),
        [KEPT]: stateRecord(KEPT),
      },
      outputs: {},
      lastModified: Date.now(),
    };

    journal = {
      appendRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
      deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      popRollbackJournalSegment: vi.fn().mockResolvedValue(0),
    };
    saveState = vi.fn().mockResolvedValue('etag-1');

    const changes = new Map<string, ResourceChange>([
      [CREATED, createChange(CREATED)],
      [skipped.logicalId, deleteChange(skipped.logicalId, skipped.type)],
      [KEPT, deleteChange(KEPT)],
    ]);

    const mockStateBackend = {
      getState: vi.fn().mockResolvedValue({ state: currentState, etag: 'e0' }),
      saveState,
      ...journal,
    };
    const mockLockManager = {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      listRetiringExports: vi.fn().mockResolvedValue(undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    };
    const mockDagBuilder = {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([[CREATED]]),
      getDirectDependencies: vi.fn().mockReturnValue([]),
    };
    const mockDiffCalculator = {
      calculateDiff: vi.fn().mockResolvedValue(changes),
      hasChanges: vi.fn().mockReturnValue(true),
      filterByType: vi
        .fn()
        .mockImplementation((all: Map<string, ResourceChange>, type: string) =>
          [...all.values()].filter((c) => c.changeType === type)
        ),
    };
    const mockProviderRegistry = {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      getCloudControlProvider: vi.fn(),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    };

    return new DeployEngine(
      mockStateBackend as never,
      mockLockManager as never,
      mockDagBuilder as never,
      mockDiffCalculator as never,
      mockProviderRegistry as never,
      { concurrency: 4, noRollback: false, roleArn: 'arn:aws:iam::1:role/r' },
      region
    );
  }

  const template: CloudFormationTemplate = {
    Resources: { [CREATED]: { Type: TYPE, Properties: {} } },
  };

  /**
   * Make output resolution throw (only reachable under `--strict-getatt`).
   * Every resource op has already completed at that point, so the journal
   * segment records exactly what the provisioning phases decided to journal —
   * which is the property under test, with no dependence on op ordering.
   */
  function failAtOutputResolution(engine: DeployEngine): CloudFormationTemplate {
    (engine as unknown as { options: { strictGetAtt: boolean } }).options.strictGetAtt = true;
    const outputSentinel = { 'Fn::GetAtt': ['Missing', 'Arn'] };
    const resolver = (engine as unknown as { resolver: { resolve: ReturnType<typeof vi.fn> } })
      .resolver;
    resolver.resolve.mockImplementation((value: unknown) =>
      value === outputSentinel
        ? Promise.reject(new Error('unresolvable output'))
        : Promise.resolve(value)
    );
    return {
      Resources: template.Resources,
      Outputs: { Bad: { Value: outputSentinel } },
    };
  }

  it('keeps a skipped DELETE out of the rollback journal while journaling a real one', async () => {
    // go-to-k/cdkd#7209: the removals are deleted only after the deploy
    // succeeded, so the journal that carries their DELETEs is a nested
    // child's success segment (its parent's failure reverts the child from it).
    const engine = buildEngine();
    (engine as unknown as { options: Record<string, unknown> }).options['parentStackInfo'] = {
      parentStack: 'Parent',
      parentLogicalId: 'Child',
      parentRegion: 'us-east-1',
    };

    await engine.deploy(STACK, template);

    // Both deletes were attempted — the suppression below is about what was
    // RECORDED, not about a delete that never ran.
    expect(deleteCalls.sort()).toEqual([KEPT, SKIPPED]);

    expect(journal.appendRollbackJournalSegment).toHaveBeenCalledOnce();
    const segment = journal.appendRollbackJournalSegment.mock.calls[0]![2];
    expect(segment.reason).toBe('nested-pending-parent');

    const ops = segment.operations as Array<{ logicalId: string; changeType: string }>;
    // The control proves DELETEs reach the journal at all, so the absence
    // asserted next is a suppression rather than a silent whole-phase gap.
    expect(ops.find((o) => o.logicalId === KEPT)).toMatchObject({ changeType: 'DELETE' });
    expect(ops.find((o) => o.logicalId === CREATED)).toMatchObject({ changeType: 'CREATE' });
    // The op that never happened. Journaling it would make `cdkd rollback`
    // re-CREATE a resource that is still alive.
    expect(ops.find((o) => o.logicalId === SKIPPED)).toBeUndefined();
    expect(ops).toHaveLength(2);
  });

  it('a deploy whose outputs fail deletes no removal, and journals none (go-to-k/cdkd#7209)', async () => {
    const engine = buildEngine();
    const templateWithOutput = failAtOutputResolution(engine);

    await expect(engine.deploy(STACK, templateWithOutput)).rejects.toThrow(
      /unresolvable output|Missing/
    );

    expect(deleteCalls).toEqual([]);
    const segment = journal.appendRollbackJournalSegment.mock.calls[0]![2];
    const ops = segment.operations as Array<{ logicalId: string; changeType: string }>;
    expect(ops.map((o) => o.changeType)).toEqual(['CREATE']);
  });

  it('reports the skip on DeployResult.deleteSkipped instead of DeployResult.deleted', async () => {
    const engine = buildEngine();

    const result = await engine.deploy(STACK, template);

    expect(result.deleteSkipped).toBe(1);
    // The control: the skip is not merely uncounted, it is counted ELSEWHERE.
    // A regression that folded it into `deleted` would still satisfy a lone
    // `deleteSkipped >= 0`.
    expect(result.deleted).toBe(1);
    expect(result.created).toBe(1);
  });

  /** The skip warning a deploy printed, found by its trailing drop line. */
  function skipWarning(label: string): string {
    const message = vi
      .mocked(getLogger().warn)
      .mock.calls.map((c) => String(c[0]))
      .find((m) => m.includes('Drop the record with:'));
    expect(message, label).toBeDefined();
    return message!;
  }

  it('drops only the skipped record: the command carries --resource, never the whole-stack form (go-to-k/cdkd#4602)', async () => {
    vi.mocked(getLogger().warn).mockClear();
    await buildEngine().deploy(STACK, template);
    const message = skipWarning('plain');
    expect(message.split('\n').slice(-2)).toEqual([
      `Inspect it with: cdkd state show ${STACK} --stack-region us-east-1`,
      `Drop the record with: cdkd state orphan ${STACK} --stack-region us-east-1 --resource ${SKIPPED}`,
    ]);
    // The whole-stack form drops every live record of this deployed stack: no
    // line may END at the region, with no `--resource` after it.
    expect(message).not.toMatch(/cdkd state orphan [^\n]*--stack-region us-east-1$/m);
    expect(message).toContain("Keep '--resource' on the drop");
  });

  it('keeps --resource ahead of the run flags a deploy was given (go-to-k/cdkd#4602)', async () => {
    // A real run appends its explicit `--state-bucket` after the command's own
    // arguments; a check keyed on the line ENDING at `--stack-region <r>`
    // cannot see the whole-stack form there, so assert the words themselves.
    setPasteableVerbFlags(
      new Map([
        ['cdkd state show', new Set(['--state-bucket'])],
        ['cdkd state orphan', new Set(['--state-bucket'])],
      ])
    );
    setPasteableRunFlags({ stateBucket: 'my-bucket' });
    try {
      vi.mocked(getLogger().warn).mockClear();
      await buildEngine().deploy(STACK, template);
      expect(skipWarning('run flags').split('\n').at(-1)).toBe(
        `Drop the record with: cdkd state orphan ${STACK} --stack-region us-east-1 ` +
          `--resource ${SKIPPED} --state-bucket my-bucket`
      );
    } finally {
      setPasteableRunFlags({});
      setPasteableVerbFlags(undefined);
    }
  });

  it("names the nested stack's CHILD record, without --resource, on a nested-stack skip (go-to-k/cdkd#4602)", async () => {
    // `cdkd state orphan <parent> --resource <id>` refuses a nested-stack row
    // while the child's record exists, and the record to repair is the
    // child's, which this delete removes whole.
    vi.mocked(getLogger().warn).mockClear();
    await buildEngine(STACK, 'us-east-1', {
      logicalId: SKIPPED,
      type: 'AWS::CloudFormation::Stack',
    }).deploy(STACK, template);
    const message = skipWarning('nested');
    const child = `'${STACK}~${SKIPPED}'`;
    expect(message.split('\n').slice(-2)).toEqual([
      `Inspect it with: cdkd state show ${child} --stack-region us-east-1`,
      `Drop the record with: cdkd state orphan ${child} --stack-region us-east-1`,
    ]);
    expect(message).not.toContain('--resource');
    expect(message).not.toContain(`cdkd state orphan ${STACK} `);
    expect(message).toContain('The commands name the child stack record');
    expect(message).toContain('first delete by hand');
  });

  it('says to re-run the deploy, not to clear the child by hand, when the nested child destroy was interrupted (go-to-k/cdkd#4602)', async () => {
    // The reason `NestedStackProvider.delete` returns for an interrupted child.
    const child = `${STACK}~${SKIPPED}`;
    for (const [reason, interrupted] of [
      [`nested stack ${child} was interrupted`, true],
      [`nested stack ${child} skipped 1 resource(s) and was interrupted`, true],
      [`nested stack ${child} skipped 1 resource(s)`, false],
    ] as const) {
      vi.mocked(getLogger().warn).mockClear();
      await buildEngine(STACK, 'us-east-1', {
        logicalId: SKIPPED,
        type: 'AWS::CloudFormation::Stack',
        reason,
      }).deploy(STACK, template);
      const message = skipWarning(reason);
      expect(message.includes('first delete by hand'), reason).toBe(!interrupted);
      expect(message.includes("re-run 'cdkd deploy' to resume it"), reason).toBe(interrupted);
      // Either arm names the grandchild records a child drop leaves behind.
      expect(message, reason).toContain('--show-nested lists every level');
      expect(message.split('\n').at(-1), reason).toBe(
        `Drop the record with: cdkd state orphan '${child}' --stack-region us-east-1`
      );
    }
  });

  it("go-to-k/cdkd#6262: the interrupted child's resume deploy carries the run's --aws-emulator", async () => {
    buildProgram();
    const child = `${STACK}~${SKIPPED}`;
    const run = async (): Promise<string> => {
      vi.mocked(getLogger().warn).mockClear();
      const reason = `nested stack ${child} was interrupted`;
      await buildEngine(STACK, 'us-east-1', {
        logicalId: SKIPPED,
        type: 'AWS::CloudFormation::Stack',
        reason,
      }).deploy(STACK, template);
      return skipWarning(reason);
    };
    try {
      setPasteableRunFlags({});
      const plain = await run();
      setPasteableRunFlags({ awsEmulator: 'https://127.0.0.1:4599' });
      const emulated = await run();
      expect(plain).toContain("re-run 'cdkd deploy' to resume it");
      expect(emulated).toContain(
        "re-run 'cdkd deploy --aws-emulator=https://127.0.0.1:4599' to resume it"
      );
    } finally {
      setPasteableRunFlags({});
      setPasteableVerbFlags(undefined);
    }
  });

  it("names a withheld nested record as '<child-stack>', never the parent's '<stack>' hole (go-to-k/cdkd#4602)", async () => {
    // A hole spelled `<stack>` invites the deployed parent's name -- the
    // whole-stack drop this issue removes.
    vi.mocked(getLogger().warn).mockClear();
    const id = 'Child$(touch x)';
    await buildEngine(STACK, 'us-east-1', {
      logicalId: id,
      type: 'AWS::CloudFormation::Stack',
    }).deploy(STACK, template);
    const message = skipWarning('withheld child');
    expect(message.split('\n').slice(-2)).toEqual([
      "Inspect it with: cdkd state show '<child-stack>' --stack-region us-east-1",
      "Drop the record with: cdkd state orphan '<child-stack>' --stack-region us-east-1",
    ]);
    expect(message).not.toContain("'<stack>'");
  });

  it('holds the stack name to the plain-identifier gate its sibling remedies use (go-to-k/cdkd#4602)', async () => {
    // `a@b` is shell-inert, so only `plainIdent` withholds it -- as
    // `destroy-runner.ts` and `state orphan --resource` do for the same line.
    vi.mocked(getLogger().warn).mockClear();
    await buildEngine('a@b').deploy('a@b', template);
    expect(skipWarning('a@b').split('\n').at(-1)).toBe(
      `Drop the record with: cdkd state orphan '<stack>' --stack-region us-east-1 --resource ${SKIPPED}`
    );
  });

  it('names no shell-active stack, region or logical id in its two commands, and no pasted span runs (go-to-k/cdkd#4205, #4602)', async () => {
    // The skip warning's `CHILD's` (in `for a nested stack it is the CHILD's
    // own state`) is its one unpaired apostrophe (`'cdkd deploy'` is a paired
    // literal), on the line above the `Inspect it with:` / `Drop the record
    // with:` lines, so a shell-quoted payload ran once a selection from
    // `CHILD's` through a command line was pasted as one block. Neither the
    // harness's sentence / clause starts nor its OPERATOR_FLIP reaches that
    // selection: `CHILD's` sits mid-sentence after the `(` that opens
    // `(for a nested stack ...)`, whose `)` stops every span starting before
    // it, and line 1 holds three `'`, so the flip leaves the command's parity
    // EVEN. So the selection is pasted here by hand, for every payload: it is
    // what reds a shell-quoted stack spliced back into the two commands.
    const warn = vi.mocked(getLogger().warn);
    const messages: Array<[string, string]> = [];
    const NESTED = 'AWS::CloudFormation::Stack';
    for (const { label, value } of PASTE_PAYLOADS) {
      // A withheld value holes only itself: the gate judges each one. The
      // nested rows name the CHILD `<stack>~<id>`, so a payload in either
      // half holes the whole stack argument.
      for (const [what, stack, region, id, type, inspect, drop] of [
        ['stack', value, 'us-east-1', SKIPPED, TYPE,
          "cdkd state show '<stack>' --stack-region us-east-1",
          `cdkd state orphan '<stack>' --stack-region us-east-1 --resource ${SKIPPED}`],
        ['region', STACK, value, SKIPPED, TYPE,
          `cdkd state show ${STACK} --stack-region '<region>'`,
          `cdkd state orphan ${STACK} --stack-region '<region>' --resource ${SKIPPED}`],
        ['logical id', STACK, 'us-east-1', value, TYPE,
          `cdkd state show ${STACK} --stack-region us-east-1`,
          `cdkd state orphan ${STACK} --stack-region us-east-1 --resource '<logicalId>'`],
        ['nested stack', value, 'us-east-1', SKIPPED, NESTED,
          "cdkd state show '<child-stack>' --stack-region us-east-1",
          "cdkd state orphan '<child-stack>' --stack-region us-east-1"],
        ['nested logical id', STACK, 'us-east-1', value, NESTED,
          "cdkd state show '<child-stack>' --stack-region us-east-1",
          "cdkd state orphan '<child-stack>' --stack-region us-east-1"],
      ] as const) {
        warn.mockClear();
        await buildEngine(stack, region, { logicalId: id, type }).deploy(stack, template);
        const message = skipWarning(`${label} ${what}`);
        expect(message.split('\n').slice(-2), `${label} ${what}`).toEqual([
          `Inspect it with: ${inspect}`,
          `Drop the record with: ${drop}`,
        ]);
        messages.push([`${label} ${what}`, message]);
      }
    }
    withPasteDir((dir) => {
      for (const [label, message] of messages) {
        expect(spansThatRun(message, dir), label).toEqual([]);
        const at = message.indexOf("CHILD's");
        expect(at, label).toBeGreaterThan(-1);
        expect(filesTouchedBy(message.slice(at), dir), `${label} from CHILD's`).toEqual([]);
      }
    });
  }, 240_000);

  it('keeps the skipped resource in the persisted state and drops the deleted one', async () => {
    const engine = buildEngine();

    await engine.deploy(STACK, template);

    const lastSave = saveState.mock.calls.at(-1)!;
    const persisted = lastSave[2] as StackState;
    // Dropping the record is the data-loss half of the branch: the user would
    // have neither the AWS resource gone nor a cdkd record pointing at it.
    expect(persisted.resources[SKIPPED]).toMatchObject({ physicalId: `phys-${SKIPPED}` });
    expect(persisted.resources[KEPT]).toBeUndefined();
  });
});
