import { recheckOnlyReplacements } from '../analyzer/recheck-only-replacements.js';
import { formatAllowedChanges, type AllowedChange } from '../analyzer/allow-change.js';
import {
  findDestructiveChanges,
  orphanedLogicalIds,
  pendingOldCopyDeletes,
  type DestructiveChange,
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

const REPLACEMENT_IMPACTS: ReadonlySet<string> = new Set(['WILL_REPLACE', 'MAY_REPLACE']);

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

/** Must match the types `ChangeAllowance.filter` gives no rule. */
const isNestedType = (type: string | undefined): boolean =>
  type === NESTED_STACK_TYPE || type === 'AWS::Serverless::Application';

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
  for (const change of remaining) listed.delete(change.logicalId);
  return planned.filter(({ logicalId, propertyChanges }) => {
    const paths = listed.get(logicalId);
    if (!paths) return true;
    if (paths.has(undefined)) return false;
    return !propertyChanges?.length || propertyChanges.some((pc) => !paths.has(pc.path));
  });
}

/** Possible replacements nobody was asked about before the deploy, by logical id. */
export type UnaskedReplacements = Map<
  string,
  {
    /** The other such resources it reads. */
    reads: ReadonlySet<string>;
    /** Properties whose replacement `--allow-change` approves. */
    allowedPaths: ReadonlySet<string>;
  }
>;

export async function requireDeploymentApproval(args: {
  options: Pick<
    DeployEngineOptions,
    'requireApproval' | 'approveDeployment' | 'allowChange' | 'replaceResources'
  >;
  stackName: string;
  changes: Iterable<ResourceChange>;
  outputsMayChange?: (recreateTargets: ReadonlySet<string>) => Promise<boolean>;
  reportAllowed?: (message: string) => void;
  records: Readonly<Record<string, ResourceState>>;
  orphans?: StackState['orphans'];
  supersededResources?: StackState['supersededResources'];
  keptForConsumers?: OldCopiesKeptForConsumers;
  template: CloudFormationTemplate;
  recreateTargetIds?: Iterable<string> | undefined;
  secretMask?: (() => (text: string) => string) | undefined;
  /**
   * Called with the replacements left out of the question, and the ids it or a rule approves as
   * replaced: any other replacement must be asked about if it comes.
   */
  leaveForLater?: (unasked: UnaskedReplacements, listed: ReadonlySet<string>) => void;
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

  const moving = [...args.changes].filter((c) => c.changeType !== 'NO_CHANGE');
  const planned = moving.filter((c) => !isNoEchoPromotionOnly(c));
  const recreateTargets = new Set(args.recreateTargetIds ?? []);
  const replaceTargets = new Set([
    ...recreateTargets,
    ...(replaceResourceIdsFor(args.options.replaceResources, args.stackName) ?? []),
  ]);
  const allowChange = args.options.allowChange;
  const filterAllowed = (candidates: ResourceChange[]) =>
    allowChange?.appliesTo(level)
      ? allowChange.filter({
          stackName: args.stackName,
          check: level,
          changes: candidates,
          records: args.records,
          template: args.template,
          recreateTargets: replaceTargets,
        })
      : undefined;
  const filtered = filterAllowed(planned);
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
  if (level !== 'broadening' && args.leaveForLater !== undefined) {
    const rechecks = recheckOnlyReplacements({
      changes: moving,
      records: args.records,
      template: args.template,
      targets: replaceTargets,
    });
    const asked = new Set(destructiveChanges.map((c) => c.logicalId));
    const onlyRechecksListed =
      level === 'destructive' &&
      asked.size > 0 &&
      destructiveChanges.every((c) => c.impact === 'MAY_REPLACE' && rechecks.has(c.logicalId));
    const ceilings = (c: ResourceChange | undefined): string[] =>
      (c?.propertyChanges ?? []).filter((pc) => pc.requiresReplacement).map((pc) => pc.path);
    const open = new Map(
      (filterAllowed(moving)?.changes ?? moving).map((c) => [c.logicalId, new Set(ceilings(c))])
    );
    const unasked: UnaskedReplacements = new Map();
    for (const change of moving) {
      const id = change.logicalId;
      const reads = rechecks.get(id);
      const openPaths = open.get(id);
      if (reads === undefined || !openPaths?.size) continue;
      if (asked.has(id) && !onlyRechecksListed) continue;
      unasked.set(id, {
        reads,
        allowedPaths: new Set(ceilings(change).filter((path) => !openPaths.has(path))),
      });
    }
    const replacedIds = (found: readonly DestructiveChange[]): string[] =>
      found
        .filter((c) => c.oldCopy !== true && REPLACEMENT_IMPACTS.has(c.impact))
        .map((c) => c.logicalId);
    const listed = new Set(replacedIds(destructiveChanges));
    const wholeRule = new Set(
      (filtered?.allowed ?? []).filter((a) => a.property === undefined).map((a) => a.logicalId)
    );
    // A property rule leaves an uncertain replacement open: another property may cause it instead.
    const approvedByRule = replacedIds(
      findDestructiveChanges(
        args.stackName,
        planned,
        args.records,
        args.template,
        recreateTargets
      ).filter((c) => c.impact === 'WILL_REPLACE' || wholeRule.has(c.logicalId))
    ).filter((id) => !listed.has(id) && !rechecks.has(id));
    args.leaveForLater(
      unasked,
      new Set([...(onlyRechecksListed ? [] : listed), ...approvedByRule])
    );
    if (onlyRechecksListed) {
      if (allowedChanges !== undefined) args.reportAllowed?.(allowedChanges);
      return false;
    }
  }
  const onlyNestedUpdates = changes.every(
    (c) =>
      c.changeType === 'UPDATE' &&
      c.resourceType === NESTED_STACK_TYPE &&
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

  const counted =
    filtered && changes.length < planned.length
      ? unlistedChanges(planned, changes, filtered.allowed)
      : changes;
  const count = (type: ResourceChange['changeType']): number =>
    counted.filter((c) => c.changeType === type).length;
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
  const nestedIds = new Set(
    changes
      .filter(
        (c) =>
          isNestedType(c.resourceType) ||
          (Object.hasOwn(args.records, c.logicalId) &&
            isNestedType(args.records[c.logicalId]?.resourceType))
      )
      .map((c) => c.logicalId)
  );
  const allowChangeCanHelp =
    level === 'broadening' ||
    (!outputsMayChange &&
      (level === 'destructive'
        ? destructiveChanges.filter((c) => c.oldCopy !== true)
        : changes
      ).some((c) => !nestedIds.has(c.logicalId)));
  if (enclosingDeadlineExpired()) throw approvalAfterTimeout(args.stackName);
  let approved: boolean;
  try {
    approved = await whileEnclosingDeadlinesPaused(() =>
      approve({
        stackName: args.stackName,
        level,
        ...(allowChangeCanHelp && { allowChangeCanHelp: true }),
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
    throw error instanceof Error ? markNonRetryable(error) : error;
  }
  if (!approved) {
    throw markNonRetryable(
      new DeploymentNotApprovedError(
        safeMsg`Deployment of stack ${args.stackName} was not approved (--require-approval=${level}). Nothing was changed.`
      )
    );
  }
  return approve.autoApproves !== true;
}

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

function withoutAllowedReplacements(
  level: 'any-change' | 'destructive',
  replaced: ResourceChange[],
  args: Pick<
    Parameters<typeof approveLateReplacement>[0],
    'options' | 'stackName' | 'records' | 'template'
  >
): { open: ResourceChange[]; allowed: AllowedChange[] } {
  const { allowChange } = args.options;
  if (!allowChange?.appliesTo(level)) return { open: replaced, allowed: [] };
  const { changes, allowed } = allowChange.filter({
    stackName: args.stackName,
    check: level,
    changes: replaced,
    records: args.records,
    template: args.template,
    recreateTargets: new Set(replaced.map((c) => c.logicalId)),
    late: true,
  });
  const open = new Set(changes.map((c) => c.logicalId));
  return { open: replaced.filter((c) => open.has(c.logicalId)), allowed };
}

export async function approveLateReplacement(args: {
  options: Pick<DeployEngineOptions, 'requireApproval' | 'approveDeployment' | 'allowChange'>;
  stackName: string;
  change: ResourceChange;
  alsoReplaced?: () => Promise<readonly ResourceChange[]>;
  records: Readonly<Record<string, ResourceState>>;
  template?: CloudFormationTemplate | undefined;
  onAsked?: () => void;
  reportAllowed?: (message: string) => void;
  /** Called with the ids the question names. */
  noteOpen?: (logicalIds: string[]) => void;
}): Promise<boolean> {
  const level = args.options.requireApproval ?? 'never';
  const approve = args.options.approveDeployment;
  if (level === 'never' || level === 'broadening' || approve === undefined) return true;
  if (enclosingDeadlineExpired()) return false;
  try {
    const replaced = [args.change, ...((await args.alsoReplaced?.()) ?? [])];
    const { open, allowed } = withoutAllowedReplacements(level, replaced, args);
    if (allowed.length > 0) {
      args.reportAllowed?.(formatAllowedChanges(allowed, `--require-approval=${level}`));
    }
    if (open.length === 0) return true;
    args.noteOpen?.(open.map((c) => c.logicalId));
    const approved = await whileEnclosingDeadlinesPaused(() =>
      approve({
        stackName: args.stackName,
        level,
        counts: { create: 0, update: open.length, delete: 0 },
        destructiveChanges: findDestructiveChanges(
          args.stackName,
          open,
          args.records,
          args.template,
          new Set(open.filter((c) => !c.propertyChanges?.length).map((c) => c.logicalId))
        ),
      })
    );
    if (approve.autoApproves !== true) args.onAsked?.();
    return approved;
  } catch {
    return false;
  }
}

/** Asks about permissions that broaden by a value the plan could not know; names no value. */
export async function approveLateGrants(args: {
  options: Pick<DeployEngineOptions, 'approveDeployment' | 'allowChange'>;
  stackName: string;
  change: ResourceChange;
  records: Readonly<Record<string, ResourceState>>;
  template?: CloudFormationTemplate | undefined;
  onAsked?: () => void;
  reportAllowed?: (message: string) => void;
}): Promise<boolean> {
  const level = 'broadening';
  const { approveDeployment: approve, allowChange } = args.options;
  if (approve === undefined) return true;
  if (enclosingDeadlineExpired()) return false;
  try {
    let open: ResourceChange | undefined = args.change;
    if (allowChange?.appliesTo(level)) {
      const { changes, allowed } = allowChange.filter({
        stackName: args.stackName,
        check: level,
        changes: [args.change],
        records: args.records,
        template: args.template,
      });
      if (allowed.length > 0) {
        args.reportAllowed?.(formatAllowedChanges(allowed, `--require-approval=${level}`));
      }
      open = changes[0];
    }
    if (!open?.propertyChanges?.length) return true;
    const rows = open.propertyChanges.map(
      (pc) => safeMsg`  ${args.change.logicalId} (${args.change.resourceType}): ${pc.path}`
    );
    const approved = await whileEnclosingDeadlinesPaused(() =>
      approve({
        stackName: args.stackName,
        level,
        allowChangeCanHelp: true,
        counts: { create: 0, update: 1, delete: 0 },
        destructiveChanges: [],
        securityChanges: [
          'These permissions read a value this deploy changed, and grant more than the plan showed:',
          ...rows,
        ].join('\n'),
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

export async function requireOldCopiesApproval(args: {
  options: Pick<DeployEngineOptions, 'requireApproval' | 'approveDeployment'>;
  stackName: string;
  state: Pick<StackState, 'supersededResources' | 'resources'>;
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

export function isNoEchoPromotionOnly(change: ResourceChange): boolean {
  return (
    change.changeType === 'UPDATE' &&
    (change.attributeChanges?.length ?? 0) === 0 &&
    (change.propertyChanges?.length ?? 0) > 0 &&
    change.propertyChanges!.every((pc) => pc.noEchoPromoted === true)
  );
}
