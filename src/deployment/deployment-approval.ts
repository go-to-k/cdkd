import { formatAllowedChanges, type AllowedChange } from '../analyzer/allow-change.js';
import {
  findDestructiveChanges,
  orphanedLogicalIds,
  pendingOldCopyDeletes,
  type OldCopiesKeptForConsumers,
} from '../analyzer/destructive-changes.js';
import {
  findRefactorHints,
  hintSidesOf,
  rollbackOrphanIds,
  withMovedTo,
} from '../analyzer/refactor-hints.js';
import {
  diffSecurity,
  PERMISSIONS_NO_LONGER_CANCEL,
  permissionsCancelInPlan,
  type SecurityDiff,
} from '../analyzer/security-diff.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../types/state.js';
import { safeMsg } from '../utils/display-safe.js';
import { CdkdError, DeploymentNotApprovedError } from '../utils/error-handler.js';
import type { DeployEngineOptions } from './deploy-engine/options.js';
import { enclosingDeadlineExpired, whileEnclosingDeadlinesPaused } from './resource-deadline.js';
import { replaceResourceIdsFor } from './replace-resource-targets.js';
import { markNonRetryable } from './retryable-errors.js';

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

/** A property selector can match more than the check reports. For example,
 * broadening lists a role's managed policies but omits its description. */
function unlistedChanges(
  planned: ResourceChange[],
  remaining: ResourceChange[],
  allowed: AllowedChange[]
): ResourceChange[] {
  const listed = new Map<string, Set<string | undefined>>();
  for (const { logicalId, property } of allowed) {
    const paths = listed.get(logicalId);
    if (paths) paths.add(property);
    else listed.set(logicalId, new Set([property]));
  }
  // A resource with any outstanding change always counts, including an
  // attribute-only change after all property updates were pre-approved.
  for (const change of remaining) listed.delete(change.logicalId);
  return planned.filter(({ logicalId, propertyChanges }) => {
    const paths = listed.get(logicalId);
    if (!paths) return true;
    if (paths.has(undefined)) return false;
    return !propertyChanges?.length || propertyChanges.some((pc) => !paths.has(pc.path));
  });
}

/**
 * `--require-approval` (AWS CDK CLI parity, aws/aws-cdk-cli#2021): ask the
 * operator about the diff this deploy is about to execute, and throw unless
 * they approve. Called after the `--dry-run` return and before any provider
 * call, so a declined deploy changes nothing.
 *
 * - `destructive` asks when a change replaces, deletes or orphans a resource
 *   (`findDestructiveChanges`). A `--recreate-via-*` target counts as a
 *   replacement: the engine destroys and re-creates it whatever its properties
 *   say.
 * - `broadening` asks when a change broadens IAM permissions or security-group
 *   rules, as the AWS CDK CLI decides it (`diffSecurity`; go-to-k/cdkd#4601).
 *   The security diff is computed only at this level. Each nested child asks
 *   for its own changes, as under `destructive`.
 * - `any-change` asks for any change, except when every change is an UPDATE of
 *   a nested-stack row: each child engine asks for its own changes when the
 *   row is reached, so asking here too would ask twice for one change. A
 *   parent handles CREATE, DELETE and resource attributes such as
 *   DeletionPolicy. The child plan never sees those attributes.
 *
 * A nested child asks from inside its parent row's provider call; until it has,
 * the parent starts none of the rows that row does not wait on
 * (`execute/nested-approval-hold.ts`, go-to-k/cdkd#7312), so a declined child
 * leaves them untouched. The row's
 * deadline (and every one enclosing it) is paused while the question is open.
 * One that already expired before the question (the child's own load and diff
 * outlived it) refuses without asking: the parent has failed, so a "yes"
 * could only provision a child nothing will track.
 *
 * Resolves `true` when it asked someone (and was approved), `false` when it
 * did not ask, or the approver answers without asking (`--yes`;
 * go-to-k/cdkd#4705: only a prompt that waited makes the generated-name
 * lookups re-read).
 */
export async function requireDeploymentApproval(args: {
  options: Pick<
    DeployEngineOptions,
    'requireApproval' | 'approveDeployment' | 'allowChange' | 'replaceResources'
  >;
  stackName: string;
  changes: Iterable<ResourceChange>;
  /** Only needed when allowing the resource changes would skip an any-change prompt. */
  outputsMayChange?: (recreateTargets: ReadonlySet<string>) => Promise<boolean>;
  /** The CLI prompt renders the list itself unless there is no question. */
  reportAllowed?: (message: string) => void;
  records: Readonly<Record<string, ResourceState>>;
  /** The record's rollback-orphan entries: their ids get no refactor hint (go-to-k/cdkd#5203). */
  orphans?: StackState['orphans'];
  /**
   * go-to-k/cdkd#7235: the record's old copies an earlier deploy left, which
   * this deploy deletes, so `destructive` and `any-change` ask about them.
   */
  supersededResources?: StackState['supersededResources'];
  /**
   * go-to-k/cdkd#8666: the old copies the deploy keeps for a stack outside
   * it that still uses them (`oldCopiesKeptForConsumers`): not asked about.
   */
  keptForConsumers?: OldCopiesKeptForConsumers;
  template: CloudFormationTemplate;
  recreateTargetIds?: Iterable<string> | undefined;
  /** Hides secrets in the security table and the list of allowed changes. */
  secretMask?: (() => (text: string) => string) | undefined;
  /**
   * The `broadening` table as shown, given how it is computed and the changes
   * asked about: go-to-k/cdkd#7050 withholds one printing a value read from a
   * sub-floor-marked parameter. Its verdict is kept.
   */
  securityShown?:
    | ((
        compute: () => Promise<SecurityDiff>,
        changes: ResourceChange[]
      ) => () => Promise<SecurityDiff>)
    | undefined;
}): Promise<boolean> {
  const level = args.options.requireApproval ?? 'never';
  const approve = args.options.approveDeployment;
  if (level === 'never' || approve === undefined) return false;

  // go-to-k/cdkd#4043: a reader promoted ONLY because a `NoEcho` parameter's
  // value may have moved is no template change (the engine compares it with
  // AWS and skips it when unchanged), so it is not asked about.
  const planned = [...args.changes].filter(
    (c) => c.changeType !== 'NO_CHANGE' && !isNoEchoPromotionOnly(c)
  );
  // Only the approval sees this projection. The plan guard, the executing DAG,
  // old-copy cleanup and replacements discovered at apply time keep their own checks.
  const recreateTargets = new Set(args.recreateTargetIds ?? []);
  const filtered = args.options.allowChange?.appliesTo(level)
    ? args.options.allowChange.filter({
        stackName: args.stackName,
        check: level,
        changes: planned,
        records: args.records,
        template: args.template,
        recreateTargets: new Set([
          ...recreateTargets,
          ...(replaceResourceIdsFor(args.options.replaceResources, args.stackName) ?? []),
        ]),
      })
    : undefined;
  const changes = filtered?.changes ?? planned;
  let allowedChanges: string | undefined;
  if (filtered?.allowed.length) {
    const report = formatAllowedChanges(filtered.allowed, `--require-approval=${level}`);
    allowedChanges = args.secretMask ? args.secretMask()(report) : report;
  }
  const oldCopies = pendingOldCopyDeletes(
    args.stackName,
    { supersededResources: args.supersededResources, resources: args.records },
    args.keptForConsumers
  );
  const destructiveChanges = [
    ...findDestructiveChanges(
      args.stackName,
      changes,
      args.records,
      args.template,
      recreateTargets
    ),
    ...oldCopies,
  ];
  const onlyNestedUpdates = changes.every(
    (c) =>
      c.changeType === 'UPDATE' &&
      c.resourceType === NESTED_STACK_TYPE &&
      // go-to-k/cdkd#8589: a row whose recorded type differs replaces another resource.
      Object.hasOwn(args.records, c.logicalId) &&
      args.records[c.logicalId]?.resourceType === NESTED_STACK_TYPE &&
      !c.attributeChanges?.length
  );
  const outputsMayChange =
    level === 'any-change' &&
    allowedChanges !== undefined &&
    onlyNestedUpdates &&
    oldCopies.length === 0 &&
    ((await args.outputsMayChange?.(recreateTargets)) ?? args.template.Outputs !== undefined);
  // A diff that cannot be computed fails the deploy before anything changes
  // (a gate that cannot decide must not pass), and no retry computes it again.
  const compute = (): Promise<SecurityDiff> =>
    diffSecurity({
      stackName: args.stackName,
      changes,
      fullPlan: planned,
      records: args.records,
      template: args.template,
      secretMask: args.secretMask,
    });
  const security =
    level === 'broadening'
      ? await (args.securityShown?.(compute, changes) ?? compute)().catch((error: unknown) => {
          throw error instanceof Error ? markNonRetryable(error) : error;
        })
      : undefined;
  const ask =
    level === 'destructive'
      ? destructiveChanges.length > 0
      : level === 'broadening'
        ? security?.broadening === true
        : !onlyNestedUpdates || oldCopies.length > 0 || outputsMayChange;
  if (allowedChanges !== undefined && (!ask || approve.autoApproves)) {
    args.reportAllowed?.(allowedChanges);
  }
  if (!ask) return false;

  // go-to-k/cdkd#5203: a removal `cdkd refactor` would keep as a rename in
  // this stack names where it reappears. Only this stack's rows are in hand
  // here, so a move to ANOTHER stack is shown by `cdkd diff`, not this prompt;
  // and `cdkd refactor` plans top-level stacks only, so a nested child
  // (`Parent~Child`) gets none.
  const shownChanges =
    !args.stackName.includes('~') && destructiveChanges.some((c) => c.impact === 'WILL_DESTROY')
      ? withMovedTo(
          destructiveChanges,
          findRefactorHints([
            {
              id: 'self',
              stackName: args.stackName,
              env: '',
              ...hintSidesOf(planned, args.template, rollbackOrphanIds(args.orphans), args.records),
            },
          ]).get('self')
        )
      : destructiveChanges;

  // A selector can match a row irrelevant to this check. Only omit a
  // resource from the totals if the allowed list accounts for it in full.
  const counted =
    filtered && changes.length < planned.length
      ? unlistedChanges(planned, changes, filtered.allowed)
      : changes;
  const count = (type: ResourceChange['changeType']): number =>
    counted.filter((c) => c.changeType === type).length;
  // go-to-k/cdkd#7005: a removal the recorded `DeletionPolicy` keeps is
  // orphaned, not deleted.
  const orphan = orphanedLogicalIds(
    counted.length === changes.length
      ? destructiveChanges
      : findDestructiveChanges(
          args.stackName,
          counted,
          args.records,
          args.template,
          recreateTargets
        )
  ).size;
  const explainBroadening =
    security?.broadening &&
    filtered &&
    !approve.autoApproves &&
    permissionsCancelInPlan(planned, args.records);
  // Already timed out: a "yes" could not take effect, so do not ask.
  if (enclosingDeadlineExpired()) throw approvalAfterTimeout(args.stackName);
  let approved: boolean;
  try {
    approved = await whileEnclosingDeadlinesPaused(() =>
      approve({
        stackName: args.stackName,
        level,
        counts: {
          create: count('CREATE'),
          update: count('UPDATE'),
          delete: count('DELETE') - orphan,
          ...(orphan > 0 && { orphan }),
        },
        destructiveChanges: shownChanges,
        ...(allowedChanges !== undefined && { allowedChanges }),
        ...(outputsMayChange && { outputsMayChange: true }),
        ...(security !== undefined && {
          securityChanges: explainBroadening
            ? `${PERMISSIONS_NO_LONGER_CANCEL}\n${security.rendered}`
            : security.rendered,
        }),
      })
    );
  } catch (error) {
    // A refusal to ask (no terminal) is no more transient than a "no".
    throw error instanceof Error ? markNonRetryable(error) : error;
  }
  // Non-retryable: the operator's answer is not a transient failure, and the
  // messages carry a template-chosen stack name.
  if (!approved) {
    throw markNonRetryable(
      new DeploymentNotApprovedError(
        safeMsg`Deployment of stack ${args.stackName} was not approved (--require-approval=${level}). Nothing was changed.`
      )
    );
  }
  // Review H-3: `--yes` answered without asking; nothing waited.
  return approve.autoApproves !== true;
}

/**
 * go-to-k/cdkd#4705: hand a plan that may destroy something to
 * `options.onDestructivePlan`, BEFORE the approval prompt (a user is never asked
 * and then refused) and any provider call. The triggers, exactly:
 *
 * - a change `findDestructiveChanges` classifies `WILL_DESTROY`,
 *   `WILL_REPLACE` (a `--recreate-via-*` target included) or `MAY_REPLACE` (a
 *   replacement the deploy only learns about once a value resolves, so it may
 *   delete the resource);
 * - a nested-stack row being CREATED or UPDATED (a replacement included): the
 *   child's own plan is only known once its row runs, after the parent has
 *   started changing things, and children never run the hook. A created
 *   child's creates can be handed resources the stack's twin under another
 *   prefix records, which the child's automatic rollback would then delete
 *   (review R6-2). One being DELETED is already a `WILL_DESTROY` above, or,
 *   retained, a `WILL_ORPHAN` that leaves the child and its resources in
 *   place.
 *
 * A retained removal (`WILL_ORPHAN`) deletes nothing and does not trigger it.
 * Nothing is computed when no hook is set.
 */
export async function checkDestructivePlan(args: {
  options: Pick<DeployEngineOptions, 'onDestructivePlan'>;
  stackName: string;
  changes: Iterable<ResourceChange>;
  records: Readonly<Record<string, ResourceState>>;
  template: CloudFormationTemplate;
  recreateTargetIds?: Iterable<string> | undefined;
}): Promise<void> {
  const hook = args.options.onDestructivePlan;
  if (hook === undefined) return;
  const changes = [...args.changes].filter(
    (c) => c.changeType !== 'NO_CHANGE' && !isNoEchoPromotionOnly(c)
  );
  const destroying = findDestructiveChanges(
    args.stackName,
    changes,
    args.records,
    args.template,
    new Set(args.recreateTargetIds ?? [])
  ).filter((c) => c.impact !== 'WILL_ORPHAN');
  const nestedRowChanges = changes.some(
    (c) =>
      c.resourceType === NESTED_STACK_TYPE &&
      (c.changeType === 'CREATE' || c.changeType === 'UPDATE')
  );
  if (destroying.length === 0 && !nestedRowChanges) return;
  await hook(args.stackName, destroying);
}

/**
 * The LATE question for a replacement the deploy decided after
 * {@link requireDeploymentApproval} asked about the diff (go-to-k/cdkd#4656):
 * a create-only `NoEcho` value whose readback proved it changed, which a diff
 * that cannot read AWS showed as no replacement. `change` is the resource's
 * change as a replacement. `true` when nothing asks (`never`, no approver);
 * otherwise only an approval is `true`: a "no", a refusal to ask (no
 * terminal) and a deadline already past are `false`, never a throw, since the
 * caller keeps the resource instead. The enclosing deadlines pause while the
 * question is open, as for the up-front prompt. `onAsked` runs once the
 * question was answered (go-to-k/cdkd#4705: the generated-name lookups made
 * before it are read again at their creates).
 *
 * `broadening` does not ask: a replacement changes no permission, and that
 * level asks only about a permission change (go-to-k/cdkd#4601).
 */
export async function approveLateReplacement(args: {
  options: Pick<DeployEngineOptions, 'requireApproval' | 'approveDeployment'>;
  stackName: string;
  change: ResourceChange;
  /**
   * go-to-k/cdkd#8609: the readers this replacement then replaces in turn,
   * named in the same question (one answer covers them all). A thunk, run
   * only when the question is actually asked: its preview may read schemas.
   */
  alsoReplaced?: () => Promise<readonly ResourceChange[]>;
  records: Readonly<Record<string, ResourceState>>;
  template?: CloudFormationTemplate | undefined;
  onAsked?: () => void;
}): Promise<boolean> {
  const level = args.options.requireApproval ?? 'never';
  const approve = args.options.approveDeployment;
  if (level === 'never' || level === 'broadening' || approve === undefined) return true;
  if (enclosingDeadlineExpired()) return false;
  try {
    const alsoReplaced = (await args.alsoReplaced?.()) ?? [];
    const approved = await whileEnclosingDeadlinesPaused(() =>
      approve({
        stackName: args.stackName,
        level,
        counts: { create: 0, update: 1 + alsoReplaced.length, delete: 0 },
        destructiveChanges: findDestructiveChanges(
          args.stackName,
          [args.change, ...alsoReplaced],
          args.records,
          args.template
        ),
      })
    );
    if (approve.autoApproves !== true) args.onAsked?.();
    return approved;
  } catch {
    return false;
  }
}

function approvalAfterTimeout(stackName: string): Error {
  return markNonRetryable(
    new CdkdError(
      safeMsg`Deployment of stack ${stackName} was not started: its parent's nested-stack row already timed out (--resource-timeout). Nothing was changed.`,
      'DEPLOY_APPROVAL_AFTER_TIMEOUT'
    )
  );
}

/**
 * go-to-k/cdkd#7235: `--require-approval=destructive` / `any-change` for a
 * deploy with no resource change that still deletes the old copies an earlier
 * deploy left (`supersededResources`). Asked before the no-change path
 * retries their deletes; `broadening` never asks, as nothing is granted.
 * Resolves `true` once approved, so that path asks nothing more: under
 * `any-change`, `outputsChange` names the Outputs change in the same question.
 */
export async function requireOldCopiesApproval(args: {
  options: Pick<DeployEngineOptions, 'requireApproval' | 'approveDeployment'>;
  stackName: string;
  state: Pick<StackState, 'supersededResources' | 'resources'>;
  /** go-to-k/cdkd#8666: as {@link requireDeploymentApproval}'s. */
  keptForConsumers?: OldCopiesKeptForConsumers;
  outputsChange?: boolean;
}): Promise<boolean> {
  const level = args.options.requireApproval;
  const approve = args.options.approveDeployment;
  if ((level !== 'destructive' && level !== 'any-change') || approve === undefined) return false;
  const oldCopies = pendingOldCopyDeletes(args.stackName, args.state, args.keptForConsumers);
  if (oldCopies.length === 0) return false;
  if (enclosingDeadlineExpired()) throw approvalAfterTimeout(args.stackName);
  let approved: boolean;
  try {
    approved = await whileEnclosingDeadlinesPaused(() =>
      approve({
        stackName: args.stackName,
        level,
        counts: { create: 0, update: 0, delete: 0 },
        destructiveChanges: oldCopies,
        ...(level === 'any-change' &&
          args.outputsChange === true && { outputsOnly: true as const }),
      })
    );
  } catch (error) {
    throw error instanceof Error ? markNonRetryable(error) : error;
  }
  if (!approved) {
    throw markNonRetryable(
      new DeploymentNotApprovedError(
        safeMsg`Deployment of stack ${args.stackName} was not approved (--require-approval=${level}). Nothing was changed.`
      )
    );
  }
  return true;
}

/**
 * `--require-approval=any-change` for a deploy with no resource change whose
 * Outputs (or export set) still change — the AWS CDK CLI asks for any change,
 * and a changed `Export` reaches every stack importing it. Asked before the
 * no-change path persists the outputs. `destructive` never asks here: no
 * resource is touched.
 */
export async function requireOutputsOnlyApproval(args: {
  options: Pick<DeployEngineOptions, 'requireApproval' | 'approveDeployment'>;
  stackName: string;
}): Promise<void> {
  const approve = args.options.approveDeployment;
  if (args.options.requireApproval !== 'any-change' || approve === undefined) return;
  if (enclosingDeadlineExpired()) throw approvalAfterTimeout(args.stackName);
  let approved: boolean;
  try {
    approved = await whileEnclosingDeadlinesPaused(() =>
      approve({
        stackName: args.stackName,
        level: 'any-change',
        counts: { create: 0, update: 0, delete: 0 },
        destructiveChanges: [],
        outputsOnly: true,
      })
    );
  } catch (error) {
    throw error instanceof Error ? markNonRetryable(error) : error;
  }
  if (!approved) {
    throw markNonRetryable(
      new DeploymentNotApprovedError(
        safeMsg`Deployment of stack ${args.stackName} was not approved (--require-approval=any-change). Nothing was changed.`
      )
    );
  }
}

/**
 * An UPDATE whose every property change is a `NoEcho` promotion and that
 * carries no attribute change (go-to-k/cdkd#4043).
 */
export function isNoEchoPromotionOnly(change: ResourceChange): boolean {
  return (
    change.changeType === 'UPDATE' &&
    (change.attributeChanges?.length ?? 0) === 0 &&
    (change.propertyChanges?.length ?? 0) > 0 &&
    change.propertyChanges!.every((pc) => pc.noEchoPromoted === true)
  );
}
