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
  role: 'signal' | 'record-writer' | 'consumer' | 'no-row-equality';
  files: string[];
  /** A token of the files that the role rests on. */
  anchor: string;
  why: string;
}
export type Site = VerdictSite | OtherSite;

const BY_CHILD_JOURNAL = 'n/a: the op is the run the deploy made, whatever input made it';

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
      outsideRead: 'markOutsideReadChildRuns(changes, outsideReadChildRuns',
      ssmKey: 'markSsmKeyChildRuns(changes, ssmKeyChildRuns',
      ssmName: 'nestedCheck?.forcedRows',
      sentText: 'sentTextRows',
      unfinished: 'markUnfinishedChildRuns(changes, unfinishedChildren)',
      stackTags: 'settleStackTagChildRuns({',
      childRecord: 'unfinishedNestedChildren({',
      sameRowRun: 'n/a: a rollback input',
    },
  },
  {
    role: 'verdict',
    files: [
      'src/cli/commands/diff-recursive/build-tree.ts',
      'src/cli/commands/diff-recursive/compute-stack-diff.ts',
    ],
    decides: 'cdkd diff (with or without --recursive): show the row as changed',
    drivers: ['diff', 'diff --recursive'],
    uses: {
      outsideRead: 'outsideReadChildRuns: outsideReads.forcedRows',
      ssmKey: 'ssmKeyRuns.mark(changes)',
      ssmName: 'nestedSsmCheck?.forcedRows',
      sentText: 'sentTextRows',
      unfinished: 'markUnfinishedChildRuns(changes, options.unfinishedChildren)',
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
      outsideRead: BY_CHILD_JOURNAL,
      ssmKey: BY_CHILD_JOURNAL,
      ssmName: BY_CHILD_JOURNAL,
      sentText: BY_CHILD_JOURNAL,
      unfinished: BY_CHILD_JOURNAL,
      stackTags: BY_CHILD_JOURNAL,
      childRecord: 'withoutChildRecordMark(op.resourceType, current.properties)',
      sameRowRun: '!childMovedUnderSameRow(op, op.previousState)',
    },
  },
  {
    role: 'verdict',
    files: ['src/deployment/rollback-executor/plan/failed-ops.ts'],
    decides: '--revert-failed: skip a failed nested-row update that applied nothing below it',
    drivers: ['cdkd rollback'],
    uses: {
      outsideRead: BY_CHILD_JOURNAL,
      ssmKey: BY_CHILD_JOURNAL,
      ssmName: BY_CHILD_JOURNAL,
      sentText: BY_CHILD_JOURNAL,
      unfinished: BY_CHILD_JOURNAL,
      stackTags: BY_CHILD_JOURNAL,
      childRecord: BY_CHILD_JOURNAL,
      sameRowRun: "op.resourceType === 'AWS::CloudFormation::Stack' && appliedNothing(op)",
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
    files: ['src/deployment/nested-outside-reads.ts'],
    anchor: "changeType !== 'NO_CHANGE'",
    why: "the child's own diff says whether a value it reads moved",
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
      ['src/analyzer/allow-change.ts', "if (change.changeType === 'NO_CHANGE') continue;"],
      ['src/analyzer/read-provenance-promotion.ts', "changeType !== 'NO_CHANGE'"],
      ['src/analyzer/recheck-only-replacements.ts', "change.changeType !== 'NO_CHANGE'"],
      ['src/analyzer/refactor-pairing.ts', "change.changeType !== 'NO_CHANGE'"],
      ['src/cli/commands/diff-recursive/passed-secret-display.ts', "change.changeType === 'NO_CHANGE'"],
      ['src/cli/commands/diff-recursive/trust.ts', "'NO_CHANGE'"],
      ['src/deployment/create-only-credential-reads.ts', "change.changeType === 'NO_CHANGE'"],
      ['src/deployment/deploy-engine/deploy-flow/plan-checks.ts', "'NO_CHANGE'"],
      ['src/deployment/deployment-approval.ts', "c.changeType !== 'NO_CHANGE'"],
      ['src/deployment/replace-resource-targets.ts', "change?.changeType === 'NO_CHANGE'"],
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
