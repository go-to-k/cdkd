import { withFailedTagCaptureUnread } from '../../../provisioning/unread-keys.js';
import { declaredKeysHeldByTemplate } from '../../../provisioning/uncaptured-keys.js';
import { resentRemovalPlanLine, resentRemovalsOf } from './revert-resend-removal.js';
import { confirmOrRefuse } from '../confirm-prompt.js';
import { accountArgs, withheldAccountClause } from '../../../state/malformed-resources-bag.js';
import type { LockRecoveryContext } from '../../../state/lock-contention-message.js';
import { isPasteableIdent } from '../../../utils/display-safe.js';
import { cdkdRemedy, pasteableCommand, proseQuoted } from '../../../utils/pasteable-command.js';
import { refusedBaselineRemedy } from '../refused-baseline-remedy.js';
import { maskSecretsInText } from '../../../deployment/secret-redaction.js';
import { type StackDriftReport, matchOutcome, type DriftedOutcome } from './outcome.js';
import { acceptRefusalReason } from './redaction.js';
import { withheldAcceptRefusal } from './withheld-members.js';
import { unrecordedChangedKeys } from '../../../provisioning/sibling-owned-members/unrecorded-members.js';
import { siblingOwnedRevertDesired } from '../../../provisioning/sibling-owned-members.js';
import { buildReadCurrentStateContext } from '../../../deployment/read-current-state-context.js';
import {
  findRevertPreservedTagKeys,
  findRevertUnbaselinedAwsKeys,
  isTagListKey,
} from './revert-merge.js';
import { deepEqualUnordered } from './revert-payload.js';
import { writeOnlyLookupFailedReason } from './revert-write-only.js';
import { createOnlyRevertRefusal } from './revert-create-only.js';
import { type UnsetKeyRevert, unsetKeyRevertRefusal } from './revert-unset-keys.js';
import { wholeComparedPaths } from '../../../analyzer/drift-aws-spellings.js';
import {
  isUndeclaredGrantScalarKey,
  removedGrantMembers,
  undeclaredGrantDriftKeys,
} from '../../../analyzer/drift-undeclared-grants.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ownValue } from '../../../utils/own-keys.js';
import {
  reportResource,
  reportPath,
  displayDriftPath,
  reportPlanChangeLine,
  reportPlanRemovalLine,
  reportPlanValue,
  displayDriftValue,
  reportHeading,
} from './report.js';
import { writeStderr, writeStdout } from '../../../utils/terminal-write.js';

const GRANT_REMOVAL_VERB: Readonly<Record<string, string>> = {
  ManagedPolicyArns: 'detaches managed policy',
  Policies: 'deletes inline policy',
  Groups: 'removes the user from group',
  PermissionsBoundary: 'deletes permissions boundary',
};

function restoredInlinePolicies(awsValue: unknown, stateValue: unknown): string[] {
  if (!Array.isArray(awsValue) || !Array.isArray(stateValue)) return [];
  const nameOf = (m: unknown): string | undefined => {
    if (typeof m !== 'object' || m === null || Array.isArray(m)) return undefined;
    const name = (m as Record<string, unknown>)['PolicyName'];
    return typeof name === 'string' ? name : undefined;
  };
  const recorded = new Map<string, unknown>();
  for (const m of stateValue) {
    const name = nameOf(m);
    if (name !== undefined && !recorded.has(name)) recorded.set(name, m);
  }
  const out: string[] = [];
  for (const m of awsValue) {
    const name = nameOf(m);
    if (name !== undefined && recorded.has(name) && !deepEqualUnordered(recorded.get(name), m)) {
      out.push(name);
    }
  }
  return out;
}

function printRemovedGrantMembers(
  o: DriftedOutcome,
  properties: Record<string, unknown> | undefined,
  out: HumanTextSink
): void {
  const keys = undeclaredGrantDriftKeys(o.resourceType, properties);
  if (keys.length === 0) return;
  let printed = 0;
  let restored = 0;
  for (const change of o.changes) {
    if (!keys.includes(change.path)) continue;
    if (
      !isUndeclaredGrantScalarKey(change.path) &&
      change.awsValue !== undefined &&
      !Array.isArray(change.awsValue)
    ) {
      out.write(
        safeMsg`    - removes each ${change.path} member no record holds (the live list is withheld)\n`
      );
      printed++;
      continue;
    }
    for (const { key, member } of removedGrantMembers(
      change.path,
      change.awsValue,
      change.stateValue
    )) {
      out.write(
        safeMsg`    - ${GRANT_REMOVAL_VERB[key] ?? key} ${reportPlanValue(displayDriftValue(o, member))}\n`
      );
      printed++;
    }
    if (change.path === 'Policies') {
      for (const name of restoredInlinePolicies(change.awsValue, change.stateValue)) {
        out.write(
          safeMsg`    ~ restores inline policy ${reportPlanValue(displayDriftValue(o, name))} to its recorded document\n`
        );
        restored++;
      }
    }
  }
  if (restored > 0) {
    out.write(
      `      A recorded inline policy document is pinned: one adopted with --accept stays as it ` +
        `was then, so after the stack that owns it changes it, accept again rather than revert.\n`
    );
  }
  if (printed > 0) {
    out.write(
      `      The template does not declare ${printed === 1 ? 'this' : 'these'}, so the revert ` +
        `removes ${printed === 1 ? 'it' : 'each one'}. If ${printed === 1 ? 'it was' : 'they were'} ` +
        `granted on purpose (by another stack or tool), run ` +
        `${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))} for this stack instead: it records ` +
        `everything AWS holds on every drifted resource of the stack, so drift stops reporting ` +
        `${printed === 1 ? 'it' : 'them'} and a later revert keeps ${printed === 1 ? 'it' : 'them'}. ` +
        `To keep only some, revert, grant those again, then accept.\n`
    );
  }
}

/** Under --json, stdout carries only the payload, so plans and prompts go to stderr. */
export interface HumanTextSink {
  write(chunk: string): void;
  readonly stream: NodeJS.WritableStream;
}

export function humanTextSink(json: boolean | undefined): HumanTextSink {
  return json
    ? {
        write: (chunk: string): void => {
          writeStderr(chunk);
        },
        stream: process.stderr,
      }
    : {
        write: (chunk: string): void => {
          writeStdout(chunk);
        },
        stream: process.stdout,
      };
}

export function printAcceptPlan(reports: StackDriftReport[], out: HumanTextSink): void {
  for (const report of reports) {
    const drifted = report.outcomes.flatMap((o) =>
      matchOutcome<DriftedOutcome[]>(o, {
        drifted: (d) => [d],
        clean: () => [],
        notCompared: () => [],
        unsupported: () => [],
        skipped: () => [],
        deleted: () => [],
      })
    );
    if (drifted.length === 0) continue;
    const lines: string[] = [];
    let plannedWrites = 0;
    for (const o of drifted) {
      // Must mirror `runAccept`'s refusals, or --dry-run promises a write that never happens.
      if (report.state.resources[o.logicalId]?.observedBaselineRefused === true) {
        lines.push(
          `  ~ ${reportResource(o)}\n` +
            `    SKIPPED — a 'cdkd import' run refused this resource's observed-properties ` +
            `baseline; accepting would write a baseline positioned against properties it already ` +
            `found untrustworthy. ` +
            (refusedBaselineRemedy(report.state.resources[o.logicalId]) ??
              `Deploy a change to this resource first.`) +
            `\n`
        );
        continue;
      }
      lines.push(`  ~ ${reportResource(o)}\n`);
      for (const change of o.changes) {
        const refusal =
          withheldAcceptRefusal(change, o.withheld) ?? acceptRefusalReason(change, o.maskedPaths);
        if (refusal !== undefined) {
          lines.push(`    ${reportPath(displayDriftPath(o, change.path))}: SKIPPED — ${refusal}\n`);
          continue;
        }
        plannedWrites++;
        lines.push(
          reportPlanChangeLine(
            displayDriftPath(o, change.path),
            displayDriftValue(o, change.stateValue),
            displayDriftValue(o, change.awsValue)
          )
        );
      }
    }
    // Do not say "nothing will be written": the real run still rewrites state.json.
    out.write(
      plannedWrites === 0
        ? `\nPlan (--accept): no accepted values will be written to cdkd state for ` +
            `${reportHeading(report)} — every drifted change below is refused ` +
            `(the run still writes the positioned re-redaction):\n`
        : `\nPlan (--accept): update cdkd state for ${reportHeading(report)}:\n`
    );
    for (const line of lines) out.write(line);
  }
}

/**
 * An identifier with a space or ':' can forge an output label; name a target only if both are
 * pasteable.
 */
function mayNameTarget(stackName: string, region: string): boolean {
  return isPasteableIdent(stackName) && isPasteableIdent(region);
}

export function revertCommandLine(stackName: string, region: string): string | undefined {
  if (!mayNameTarget(stackName, region)) return undefined;
  const built = pasteableCommand('cdkd drift', [
    { value: stackName, hole: 'stack' },
    { flag: '--stack-region', value: region, hole: 'region' },
  ]);
  return `${built.command} --revert`;
}

export function printRevertPlan(
  reports: StackDriftReport[],
  out: HumanTextSink,
  recovery?: LockRecoveryContext,
  writeOnlyResend?: ReadonlyMap<DriftedOutcome, readonly string[]>,
  writeOnlyUnknown?: ReadonlySet<DriftedOutcome>,
  createOnlyDrift?: ReadonlyMap<DriftedOutcome, readonly string[]>,
  unsetKeys?: ReadonlyMap<DriftedOutcome, UnsetKeyRevert>,
  siblingRefusals?: ReadonlyMap<DriftedOutcome, string>,
  writeOnlyFilled?: ReadonlySet<DriftedOutcome>,
  maskedRefusals?: ReadonlyMap<DriftedOutcome, string>,
  deletedRefRefusals?: ReadonlyMap<DriftedOutcome, string>
): void {
  for (const report of reports) {
    const drifted = report.outcomes.flatMap((o) =>
      matchOutcome<DriftedOutcome[]>(o, {
        drifted: (d) => [d],
        clean: () => [],
        notCompared: () => [],
        unsupported: () => [],
        skipped: () => [],
        deleted: () => [],
      })
    );
    if (drifted.length === 0) continue;
    out.write(
      `\nPlan (--revert): push cdkd state values back into AWS for ${reportHeading(report)}:\n`
    );
    for (const o of drifted) {
      if (report.state.resources[o.logicalId]?.observedBaselineRefused === true) {
        out.write(
          `  ! ${reportResource(o)}: NOT reverted — a 'cdkd import' run refused ` +
            `this resource's observed-properties baseline, so the only baseline available is ` +
            `the one that refusal already found untrustworthy. ` +
            (refusedBaselineRemedy(report.state.resources[o.logicalId]) ??
              `Deploy a change to this resource first.`) +
            `\n`
        );
        continue;
      }
      const maskedRefusal = maskedRefusals?.get(o);
      if (maskedRefusal) {
        out.write(safeMsg`  ⊘ ${reportResource(o)}: NOT reverted — ` + maskedRefusal + '\n');
        continue;
      }
      const deletedRefRefusal = deletedRefRefusals?.get(o);
      if (deletedRefRefusal) {
        out.write(safeMsg`  ⊘ ${reportResource(o)}: NOT reverted — ${deletedRefRefusal}` + '\n');
        continue;
      }
      const siblingRefusal = siblingRefusals?.get(o);
      if (siblingRefusal) {
        out.write(safeMsg`  ⊘ ${reportResource(o)}: NOT reverted — ${siblingRefusal}` + '\n');
        continue;
      }
      if (writeOnlyUnknown?.has(o) === true) {
        out.write(`  ! ${reportResource(o)}: ${writeOnlyLookupFailedReason(o.resourceType)}\n`);
        continue;
      }
      const createOnly = createOnlyDrift?.get(o) ?? [];
      if (createOnly.length > 0) {
        const refusal = createOnlyRevertRefusal(o.resourceType, o.logicalId, createOnly);
        out.write(`  ⊘ ${reportResource(o)}: NOT reverted — ${refusal.suggestion ?? ''}\n`);
        continue;
      }
      const unsetRefused = unsetKeys?.get(o)?.refused ?? [];
      if (unsetRefused.length > 0) {
        out.write(
          `  ⊘ ${reportResource(o)}: NOT reverted — ` +
            safeMsg`${unsetKeyRevertRefusal(unsetRefused, unsetKeys?.get(o)?.irreversible)}` +
            `\n`
        );
        continue;
      }
      const word = o.changes.length === 1 ? 'property path' : 'property paths';
      out.write(
        `  → provider.update on ${reportResource(o)}: revert ${o.changes.length} ${word}\n`
      );
      const removedAgain = resentRemovalsOf(o);
      for (const change of o.changes) {
        const path = displayDriftPath(o, change.path);
        const live = displayDriftValue(o, change.awsValue);
        out.write(
          removedAgain.includes(change.path.split('.', 1)[0] ?? '')
            ? reportPlanRemovalLine(path, live)
            : reportPlanChangeLine(path, live, displayDriftValue(o, change.stateValue))
        );
      }
      if (removedAgain.length > 0)
        out.write(
          safeMsg`${maskSecretsInText(resentRemovalPlanLine(removedAgain), o.secrets)}` + '\n'
        );
      printRemovedGrantMembers(o, report.state.resources[o.logicalId]?.properties, out);
      const resent = writeOnlyResend?.get(o) ?? [];
      if (resent.length > 0) {
        out.write(
          (writeOnlyFilled?.has(o) === true
            ? `    + fills in the template's write-only fields of `
            : `    + also sends the template's write-only fields of `) +
            `${maskSecretsInText(resent.join(', '), o.secrets)} (AWS never returns them on a read)\n`
        );
      }
      const stateResource = report.state.resources[o.logicalId];
      if (stateResource?.observedProperties) {
        const { observedProperties, properties, physicalId } = stateResource;
        const siblings = report.crossStackWriters?.siblings;
        const desired = siblingOwnedRevertDesired(
          o.resourceType,
          physicalId,
          observedProperties,
          o.awsProperties,
          properties,
          buildReadCurrentStateContext(report.state, o.logicalId, siblings)
        );
        for (const key of unrecordedChangedKeys(
          o.resourceType,
          desired,
          o.awsProperties,
          properties
        )) {
          out.write(
            safeMsg`    + sends as declared the ${key} members the template declares and the drift snapshot does not hold\n`
          );
        }
      }
      const templateKeys = new Set(
        stateResource === undefined
          ? []
          : declaredKeysHeldByTemplate(
              withFailedTagCaptureUnread(stateResource, o.awsProperties),
              o.awsProperties
            ).filter((key) => o.providerKeys?.includes(key) !== true)
      );
      if (stateResource) {
        const tagBaseline: Record<string, unknown> = {
          ...(stateResource.observedProperties ?? stateResource.properties ?? {}),
        };
        for (const key of templateKeys) tagBaseline[key] = stateResource.properties?.[key];
        for (const key of Object.keys(unsetKeys?.get(o)?.resetByValue ?? {})) {
          if (!isTagListKey(key) || Object.hasOwn(tagBaseline, key)) continue;
          tagBaseline[key] = Array.isArray(ownValue(o.awsProperties, key)) ? [] : {};
        }
        const preserved = findRevertPreservedTagKeys(o.changes, tagBaseline, o.awsProperties);
        const cannotMaskKeys = o.secretsIncomplete;
        if (cannotMaskKeys && preserved.length > 0) {
          out.write(
            `    ! ${preserved.length} AWS-authored tag(s) will be preserved, but cdkd could not ` +
              `resolve this resource's dynamic reference(s), so their names are withheld — they ` +
              `come from the live readback and cannot be checked for secrets without them.\n`
          );
        } else if (preserved.length > 0) {
          const tagWord = preserved.length === 1 ? 'tag' : 'tags';
          out.write(
            `    ! reverting this tag list KEEPS ${preserved.length} AWS-authored ` +
              `${tagWord} the baseline does not carry:\n`
          );
          for (const path of preserved) {
            // Mask only at print time: `awsProperties` is unredacted, and callers need these lists
            // as real keys.
            out.write(
              `        ${reportPath(displayDriftPath(o, maskSecretsInText(path, o.secrets)))}\n`
            );
          }
          const othersRevert =
            stateResource.observedProperties === undefined
              ? ''
              : `Every other tag reverts normally. `;
          out.write(
            `      ${othersRevert}A service may require these ` +
              `(ECS needs AmazonECSManaged for managed scaling); 'aws:'-prefixed keys are ` +
              `AWS-reserved and cannot be removed by hand.\n`
          );
        }
      }
      if (stateResource && templateKeys.size > 0) {
        const kept = findRevertUnbaselinedAwsKeys(
          o.changes.filter((change) => templateKeys.has(change.path.split('.', 1)[0]!)),
          stateResource.properties ?? {},
          o.awsProperties,
          wholeComparedPaths(o.resourceType, stateResource.properties ?? {}),
          false
        );
        if (kept.length > 0) {
          out.write(
            `    ! the drift snapshot does not hold ${kept.length === 1 ? 'a member' : `${kept.length} members`} ` +
              `AWS has beside the declared ones, so the revert leaves ${kept.length === 1 ? 'it' : 'them'} untouched` +
              (o.secretsIncomplete
                ? ` (names withheld: this resource's dynamic references did not resolve)\n`
                : `:\n`)
          );
          for (const path of o.secretsIncomplete ? [] : kept) {
            out.write(
              `        ${reportPath(displayDriftPath(o, maskSecretsInText(path, o.secrets)))}\n`
            );
          }
        }
      }
      if (stateResource && stateResource.observedProperties === undefined) {
        const unbaselined = findRevertUnbaselinedAwsKeys(
          o.changes,
          stateResource.properties ?? {},
          o.awsProperties,
          wholeComparedPaths(o.resourceType, stateResource.properties ?? {})
        );
        if (o.secretsIncomplete && unbaselined.length > 0) {
          out.write(
            `    ! ${unbaselined.length} AWS-authored value(s) will be left untouched, but cdkd ` +
              `could not resolve this resource's dynamic reference(s), so their paths are ` +
              `withheld — they come from the live readback and cannot be checked for secrets ` +
              `without them.\n`
          );
        } else if (unbaselined.length > 0) {
          const word = unbaselined.length === 1 ? 'value' : 'values';
          out.write(
            `    ! this resource has no observed-capture baseline, so the revert ` +
              `pushes the raw TEMPLATE and LEAVES ${unbaselined.length} AWS-authored ${word} ` +
              `untouched:\n`
          );
          for (const path of unbaselined) {
            out.write(
              `        ${reportPath(displayDriftPath(o, maskSecretsInText(path, o.secrets)))}\n`
            );
          }
          const refresh = mayNameTarget(report.stackName, report.region)
            ? pasteableCommand('cdkd state refresh-observed', [
                { value: report.stackName, hole: 'stack' },
                { flag: '--stack-region', value: report.region, hole: 'region' },
                ...accountArgs(recovery),
              ])
            : undefined;
          const refreshAccountNote =
            refresh === undefined
              ? ''
              : withheldAccountClause(recovery, 'the command below prints').trimEnd();
          out.write(
            `      The template does not declare these, so cdkd cannot tell an AWS-authored ` +
              `value from an out-of-band change and will not reset either. ` +
              (refresh === undefined
                ? `Re-deploy if you want them reverted too; this record's identity cannot be ` +
                  `named safely in a command, so none is offered.\n`
                : `Populate observedProperties with the command below, or re-deploy, if you ` +
                  `want them reverted too.${refreshAccountNote === '' ? '' : ` ${refreshAccountNote}`}\n`)
          );
          if (refresh !== undefined) {
            out.write(`      Populate with: ${refresh.command}\n`);
          }
        }
      }
    }
  }
}

export interface OrderedTask {
  id: string;
  run: () => Promise<void>;
}

/**
 * A task starts once every task it depends on has ended, whatever the outcome. A dependency that is
 * not a task is followed through. Tasks on one recorded cycle do not wait for each other. Once
 * `stopped` answers true no task starts; returns the ids that never did.
 */
export async function runInDependencyOrder(
  tasks: readonly OrderedTask[],
  dependenciesOf: (id: string) => readonly string[],
  concurrency: number,
  stopped: () => boolean = () => false
): Promise<string[]> {
  const pending = new Map(tasks.map((task) => [task.id, task]));
  const unfinished = new Set(pending.keys());
  const waitsFor = new Map(
    tasks.map(({ id }) => {
      const reached = new Set<string>();
      const queue = [...dependenciesOf(id)];
      for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
        if (next === id || reached.has(next)) continue;
        reached.add(next);
        queue.push(...dependenciesOf(next));
      }
      return [id, reached] as const;
    })
  );
  const running = new Set<Promise<void>>();
  const errors: unknown[] = [];
  const isReady = ({ id }: OrderedTask): boolean =>
    ![...waitsFor.get(id)!].some((other) => unfinished.has(other) && !waitsFor.get(other)!.has(id));
  while (pending.size > 0 && errors.length === 0 && !stopped()) {
    while (running.size < Math.max(1, concurrency)) {
      const task = [...pending.values()].find(isReady);
      if (task === undefined) break;
      pending.delete(task.id);
      const run = task
        .run()
        .catch((error: unknown) => {
          errors.push(error);
        })
        .finally(() => {
          unfinished.delete(task.id);
          running.delete(run);
        });
      running.add(run);
    }
    await Promise.race(running);
  }
  await Promise.all(running);
  if (errors.length > 0) throw errors[0];
  return [...pending.keys()];
}

export async function confirmPrompt(prompt: string, out: HumanTextSink): Promise<boolean> {
  return confirmOrRefuse(prompt, {
    output: out.stream,
    refusal:
      'The cdkd drift confirmation prompt cannot run in a non-interactive ' +
      'environment. Pass -y / --yes to confirm, or run the command from a real ' +
      'terminal.',
  });
}
