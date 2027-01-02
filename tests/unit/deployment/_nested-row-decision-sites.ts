/**
 * Every site in `src/` that decides on a nested stack's row, or feeds or reads that decision.
 * `nested-row-decision-sites-population.test.ts` finds the sites in the source and fails on one
 * missing here; `nested-row-decision-sites-9517.test.ts` drives each verdict site's command.
 */

/** Each way a child can hold work its row in the parent does not show. */
export const SIGNALS = [
  'outsideRead',
  'ssmKey',
  'ssmName',
  'sentText',
  'unsentProperty',
  'unfinished',
  'stackTags',
  'childRecord',
  'sameRowRun',
] as const;
export type Signal = (typeof SIGNALS)[number];

/** The commands `nested-row-decision-sites-9517.test.ts` drives, one table column each. */
export const DRIVERS = [
  'deploy',
  'diff',
  'diff --recursive',
  'automatic rollback',
  'cdkd rollback',
] as const;
export type Driver = (typeof DRIVERS)[number];

/** `uses`: a token of the site's files that applies the signal, or `n/a: <why>`. */
export interface VerdictSite {
  role: 'verdict';
  files: string[];
  decides: string;
  drivers: Driver[];
  uses: Record<Signal, string>;
}
export interface OtherSite {
  /** `flag-gate`: runs or skips a promoted row by its flags, so it must read both of them. */
  role: 'signal' | 'flag-gate' | 'record-writer' | 'consumer' | 'no-row-equality';
  files: string[];
  /** A token of the files that the role rests on. */
  anchor: string;
  why: string;
}
export type Site = VerdictSite | OtherSite;

const BY_RUN = 'n/a: the op is the run the deploy made, whatever input made it';

export const SITES: Site[] = [
  {
    role: 'verdict',
    files: [
      'src/deployment/deploy-engine/deploy-flow.ts',
      'src/deployment/deploy-engine/deploy-flow/diff.ts',
      'src/deployment/deploy-engine/deploy-flow/outside-reads.ts',
    ],
    decides: 'deploy: run the child, or skip a NO_CHANGE row',
    drivers: ['deploy'],
    uses: {
      outsideRead: 'unionOfRows(outsideReadChildRuns, unfinishedChildren)',
      ssmKey: 'unionOfRows(forcedNestedChildRuns, ssmKeyChildRuns)',
      ssmName: 'nestedCheck?.forcedRows',
      sentText: 'sentTextRows',
      unsentProperty: '...unsentProperties.forcedRows',
      unfinished: 'unionOfRows(outsideReadChildRuns, unfinishedChildren)',
      stackTags: 'settleStackTagChildRuns({',
      childRecord: 'unfinishedNestedChildren({',
      sameRowRun: 'n/a: a rollback input',
    },
  },
  {
    role: 'verdict',
    files: [
      'src/cli/commands/diff-recursive/build-tree.ts',
      'src/cli/commands/diff-recursive/nested-reads-preview.ts',
      'src/cli/commands/diff-recursive/compute-stack-diff.ts',
    ],
    decides: 'cdkd diff (with or without --recursive): show the row as changed',
    drivers: ['diff', 'diff --recursive'],
    uses: {
      outsideRead: 'outsideReadChildRuns: outsideReads.forcedRows',
      ssmKey: 'ssmKeyChildRunsFor({',
      ssmName: 'nestedSsmCheck?.forcedRows',
      sentText: 'sentTextRows',
      unsentProperty: '...unsentProperties.forcedRows',
      unfinished: 'unionOfRows(options.forcedNestedChildRuns, options.unfinishedChildren)',
      stackTags: 'settleStackTagChildRuns({',
      childRecord: 'unfinishedNestedChildrenInBackend({',
      sameRowRun: 'n/a: a rollback input',
    },
  },
  {
    role: 'verdict',
    files: ['src/deployment/rollback-executor/plan/classify.ts'],
    decides: 'both rollbacks: revert a completed nested-row update, or skip it as already done',
    drivers: ['automatic rollback', 'cdkd rollback'],
    uses: {
      outsideRead: BY_RUN,
      ssmKey: BY_RUN,
      ssmName: BY_RUN,
      sentText: BY_RUN,
      unsentProperty: BY_RUN,
      unfinished: BY_RUN,
      stackTags: BY_RUN,
      childRecord: 'withoutChildRecordMark(op.resourceType, current.properties)',
      sameRowRun: '!childMovedUnderSameRow(op, op.previousState)',
    },
  },
  {
    role: 'signal',
    files: ['src/analyzer/diff-calculator/calculate-diff.ts'],
    anchor: 'for (const logicalId of forcedNestedChildRuns ?? [])',
    why: 'turns a forced NO_CHANGE row into an UPDATE for both verdict sites',
  },
  {
    role: 'signal',
    files: ['src/deployment/nested-ssm-name-check.ts'],
    anchor: 'export async function checkNestedSsmNames(',
    why: 'rows whose child an earlier cdkd sent an SSM parameter name instead of its value',
  },
  {
    role: 'signal',
    files: ['src/deployment/nested-unsent-references.ts'],
    anchor: 'export async function nestedRowsHoldingSentText(',
    why: "rows whose child's record holds reference text an earlier cdkd sent",
  },
  {
    role: 'signal',
    files: ['src/deployment/nested-unsent-properties.ts'],
    anchor: 'export function mayBeUnsentProperty(',
    why: 'which properties of a child --prefer-sdk-route may have left unsent',
  },
  {
    role: 'flag-gate',
    files: ['src/deployment/deploy-engine/update/provision-update.ts'],
    anchor: 'const mayTakeNoChangeSkip =',
    why: 'the deploy skips a row unchanged apart from its flags',
  },
  {
    role: 'flag-gate',
    files: ['src/deployment/padded-comparison.ts'],
    anchor: 'export function withoutPaddedRows(',
    why: 'the deploy turns a row left with no change back into NO_CHANGE',
  },
  {
    role: 'flag-gate',
    files: ['src/analyzer/diff-calculator/unmeasured-moves.ts'],
    anchor: 'export function withoutUnmeasuredMoves(',
    why: 'the export guard keeps a row that runs for its flags alone as an UPDATE',
  },
  {
    role: 'flag-gate',
    files: ['src/cli/commands/diff-recursive/node-refusals.ts'],
    anchor: 'export function childRowRunsEngine(',
    why: "cdkd diff previews a child's refusals only where the deploy runs its engine",
  },
  {
    role: 'signal',
    files: ['src/deployment/nested-outside-reads.ts'],
    anchor: "changeType !== 'NO_CHANGE'",
    why: "the child's own diff says whether a value it reads moved",
  },
  {
    role: 'signal',
    files: ['src/deployment/deploy-engine/reverted-nested-runs.ts'],
    anchor: 'export async function nestedStacksToLeave(',
    why: 'an unfinished child that only a rollback left so, where the deploy would refuse its run',
  },
  {
    role: 'signal',
    files: ['src/deployment/masked-read-runs.ts'],
    anchor: 'export async function runStacksForMaskedReads(',
    why: 'a run of the child gives again an output state holds masked, for a planned reader',
  },
  {
    role: 'consumer',
    files: ['src/deployment/deploy-engine/output-digests.ts'],
    anchor: 'const sentNothing =',
    why: 'asks whether the run changed a resource of its own, below nested rows too',
  },
  {
    role: 'consumer',
    files: ['src/deployment/deploy-engine/update/unmoved-outputs.ts'],
    anchor: 'export function readsOnlyUnmovedOutputs(',
    why: 'a reader of a child whose run changed no resource is not sent the same value again',
  },
  {
    role: 'consumer',
    files: ['src/deployment/deploy-engine/update/held-nested-outputs.ts'],
    anchor: 'export async function settleHeldNestedOutputs(',
    why: 'a reader whose child outputs AWS already holds is not sent them again',
  },
  {
    role: 'consumer',
    files: ['src/cli/commands/diff-recursive/moved-outputs.ts'],
    anchor: 'const suppliedByDeploy =',
    why: 'asks whether the deploy gives the value an output of the child is made of',
  },
  {
    role: 'signal',
    files: ['src/deployment/nested-ssm-key-rows.ts'],
    anchor: 'export function ssmKeyChildRunsFor(',
    why: 'rows passing an SSM-typed key, and the outside-read mark for diff',
  },
  {
    role: 'signal',
    files: ['src/deployment/unfinished-nested-children.ts'],
    anchor: 'isMarkedChildRow(row)',
    why: "an unfinished child journal, and a row marked for its child's record",
  },
  {
    role: 'signal',
    files: ['src/deployment/nested-stack-tags.ts'],
    anchor: 'export async function settleStackTagChildRuns(',
    why: 'rows whose expected child stack tags differ from the recorded ones',
  },
  {
    role: 'signal',
    files: ['src/state/nested-child-record.ts'],
    anchor: 'export function isMarkedChildRow(',
    why: "the mark a command leaves on a row after changing its child's record",
  },
  {
    role: 'record-writer',
    files: ['src/cli/commands/nested-child-record-mark.ts'],
    anchor: 'withChildRecordChanged(',
    why: 'marks every ancestor row of a child another command changed',
  },
  {
    role: 'record-writer',
    files: ['src/cli/commands/drift/revert.ts'],
    anchor: 'markNestedRowsForNextDeploy(',
    why: 'drift --revert changes a child record',
  },
  {
    role: 'record-writer',
    files: ['src/cli/commands/state/orphan.ts'],
    anchor: 'markNestedRowsForNextDeploy(',
    why: 'state orphan --resource changes a child record',
  },
  {
    role: 'record-writer',
    files: ['src/deployment/deploy-engine/execute/unsettled-child.ts'],
    anchor: 'recordHoldsUnsentWork(',
    why: 'a deploy whose child run left work marks the row',
  },
  {
    role: 'record-writer',
    files: ['src/provisioning/providers/nested-stack/create-update.ts'],
    anchor: 'recordHoldsUnsentWork(',
    why: 'a revert from the child journal that left work marks the row',
  },
  {
    role: 'record-writer',
    files: ['src/provisioning/providers/nested-stack/outputs.ts'],
    anchor: 'recordHoldsUnsentWork(',
    why: 'the child run reports whether its record still holds work',
  },
  {
    role: 'record-writer',
    files: ['src/deployment/rollback-executor/replay-retry.ts'],
    anchor: 'withChildRecordChanged(',
    why: "a rollback restoring a row keeps a command's mark, and marks one whose child kept work",
  },
  {
    role: 'record-writer',
    files: ['src/deployment/rollback-executor/replay-revert.ts'],
    anchor: 'keepingCommandMark(current, restoreBase)',
    why: "an in-place revert of a row keeps a command's mark on it",
  },
  {
    role: 'consumer',
    files: ['src/deployment/rollback-executor/types.ts'],
    anchor: "| 'skip-failed-noop'",
    why: 'declares the rollback verdicts',
  },
  ...(
    [
      [
        'src/deployment/nested-child-failed-ops.ts',
        "op.resourceType === NESTED_STACK_ROW_TYPE && op.changeType === 'UPDATE'",
      ],
      [
        'src/deployment/prior-attempt-scope.ts',
        "unsupersededFailedOps(journal, logicalId, 'AWS::CloudFormation::Stack')",
      ],
      ['src/deployment/rollback-executor/replay-lost-resolvers.ts', 'resourceType === NESTED_STACK)'],
      [
        'src/deployment/rollback-executor/revert-write-marks.ts',
        "if (op.changeType !== 'UPDATE' || op.resourceType === NESTED_STACK_TYPE) continue;",
      ],
      [
        'src/deployment/rollback-executor/revision-readers.ts',
        "if (op.changeType !== 'UPDATE' || op.previousState === undefined) return [];",
      ],
    ] as const
  ).map(
    ([file, anchor]): OtherSite => ({
      role: 'consumer',
      files: [file],
      anchor,
      why: 'reads the ops a deploy journaled, each one a verdict the deploy already took',
    })
  ),
  ...(
    [
      ['src/analyzer/allow-change.ts', "if (change.changeType === 'NO_CHANGE') continue;"],
      ['src/analyzer/read-provenance-promotion.ts', "changeType !== 'NO_CHANGE'"],
      ['src/analyzer/recheck-only-replacements.ts', "change.changeType !== 'NO_CHANGE'"],
      ['src/analyzer/refactor-pairing.ts', "change.changeType !== 'NO_CHANGE'"],
      ['src/cli/commands/diff-recursive/passed-secret-display.ts', "change.changeType === 'NO_CHANGE'"],
      ['src/cli/commands/diff-recursive/trust.ts', "'NO_CHANGE'"],
      ['src/deployment/create-only-credential-reads.ts', "change.changeType === 'NO_CHANGE'"],
      ['src/deployment/deploy-engine/deploy-flow/plan-checks.ts', "'NO_CHANGE'"],
      ['src/deployment/deploy-engine/nested-output-plan.ts', "change.changeType === 'NO_CHANGE'"],
      ['src/deployment/deployment-approval.ts', "c.changeType !== 'NO_CHANGE'"],
      ['src/deployment/replace-resource-targets.ts', "change?.changeType === 'NO_CHANGE'"],
      ['src/analyzer/cross-stack-preview.ts', "if (change.changeType !== 'UPDATE') continue;"],
      ['src/analyzer/moved-grants.ts', "if (change?.changeType !== 'UPDATE' || record === undefined)"],
      ['src/cli/commands/diff-recursive/allow-change.ts', "change.changeType === 'UPDATE' &&"],
      ['src/cli/commands/diff-recursive/refusals.ts', "if (change.changeType !== 'UPDATE') continue;"],
      [
        'src/deployment/deploy-engine/execute/nested-approval-hold.ts',
        "(change.changeType === 'CREATE' || change.changeType === 'UPDATE')",
      ],
      [
        'src/deployment/deploy-engine/execute/force-quit-flush.ts',
        "change.resourceType === 'AWS::CloudFormation::Stack' &&",
      ],
      [
        'src/deployment/deploy-engine/provision.ts',
        "if (change.changeType === 'CREATE' || change.changeType === 'UPDATE') {",
      ],
      [
        'src/deployment/retryable-errors/fresh-principal-provenance.ts',
        "(change.changeType !== 'CREATE' && change.changeType !== 'UPDATE') ||",
      ],
      ['src/cli/commands/diff-recursive/json.ts', 'change.nestedChildHeal === true'],
      ['src/cli/commands/diff-recursive/render.ts', 'change.nestedStackTagsChanged === true'],
      ['src/types/state/changes.ts', 'nestedStackTagsChanged?: true;'],
    ] as const
  ).map(
    ([file, anchor]): OtherSite => ({
      role: 'consumer',
      files: [file],
      anchor,
      why: "reads a verdict site's changes after its signals are applied",
    })
  ),
  {
    role: 'no-row-equality',
    files: ['src/deployment/rollback-executor/masked-values-left.ts'],
    anchor: 'if (record.resourceType === NESTED_STACK_ROW_TYPE) continue;',
    why: 'names masked values a rollback may leave; a nested row is passed over, never judged',
  },
  {
    role: 'no-row-equality',
    files: ['src/deployment/rollback-executor/plan/failed-ops.ts'],
    anchor: "op.resourceType === 'AWS::CloudFormation::Stack' && appliedNothing(op)",
    why: "--revert-failed skips a failed row update by the child's journal, never by the row",
  },
  {
    role: 'no-row-equality',
    files: ['src/cli/commands/drift/detect.ts'],
    anchor: 'nestedChildRecord(nestedChildStackName(stackName, logicalId), region)',
    why: "drift reads each child's own record; a row is never compared",
  },
  {
    role: 'no-row-equality',
    files: ['src/cli/commands/destroy-runner/delete-resource.ts'],
    anchor: 'resource.resourceType === NESTED_STACK_TYPE',
    why: 'destroy deletes every recorded child whatever its row reads',
  },
];
