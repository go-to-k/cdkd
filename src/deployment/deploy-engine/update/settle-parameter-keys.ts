import type { DeployEngine } from '../../deploy-engine.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../../../types/state.js';
import { readsChangedProperties } from '../../../provisioning/changed-properties-consumers.js';
import { awsEndpointOverrideActive } from '../../../utils/aws-client-defaults.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  type FreshNoEchoCeilingVerdict,
  type FreshNoEchoReadback,
  liveHoldsFreshLeaves,
} from '../../deploy-value-equality.js';
import { valueAtCoordinate } from '../../secret-redaction.js';
import { earlierSentOf } from '../earlier-run.js';
import {
  heldRotationNote,
  heldTextCreateOnlyWarning,
  type HeldKeyVerdict,
} from '../held-noecho.js';
import { recreateDirectionFor } from '../routing.js';
import type { compareWithRecord } from './compare-record.js';
import { createOnlyReadFailed, createOnlyUnconfirmed } from './create-only-messages.js';
import { readersReplacedWith } from './create-only-moves.js';
import type { lateReplacementApproval } from './late-approval.js';
import { macWriteOnlyKeys } from './noecho-macs.js';
import type { ResolvedUpdateInputs } from './resolve-inputs.js';
import { differsOnlyByRotation } from './rotated-only.js';

type Compared = Awaited<ReturnType<typeof compareWithRecord>>;
type HoldsReferenceText = (
  live: Record<string, unknown>,
  key: string,
  leaves: Parameters<typeof liveHoldsFreshLeaves>[3]
) => Promise<boolean>;

interface ParameterKeysInput
  extends
    Pick<
      Compared,
      | 'pendingParameterLeaves'
      | 'otherFreshAt'
      | 'recordMatchesDesired'
      | 'readOnce'
      | 'movedAsWritten'
      | 'warnWitnessReplacement'
      | 'provenChangedAt'
    >,
    Pick<
      ResolvedUpdateInputs,
      | 'resourceType'
      | 'currentResource'
      | 'desiredProps'
      | 'noEchoSources'
      | 'context'
      | 'typeChanged'
    > {
  stackName: string;
  logicalId: string;
  change: ResourceChange;
  stateResources: Record<string, ResourceState>;
  parameterCreateOnlyPaths: ReadonlySet<string>;
  resolved: ResolvedUpdateInputs;
  late: ReturnType<typeof lateReplacementApproval>;
  lostWithParent: unknown;
  heldKeys: ReadonlyMap<string, HeldKeyVerdict>;
  liveHoldsReferenceText: HoldsReferenceText;
  createOnlyInputs: Parameters<typeof readersReplacedWith>[0];
  staleCoordinates: readonly (readonly (string | number)[])[];
  /** Filled with the keys left with what AWS holds. */
  keptKeys: Set<string>;
  unread: object | undefined;
}

interface SettledParameterKeys {
  parameterSettledPaths: Set<string>;
  parameterHeldKeys: Set<string>;
  parameterUnreadablePaths: string[];
  readBackOther: Set<string>;
  parameterUnreportedPaths: Set<string>;
}

/** Whether AWS holds what an earlier cdkd sent for today's template: a reference as text. */
export function referenceTextReader(
  engine: DeployEngine,
  input: Pick<ParameterKeysInput, 'stateResources' | 'stackName' | 'desiredProps' | 'resolved'>
): HoldsReferenceText {
  const earlierText = new Map<string, Promise<unknown>>();
  const { stateResources, stackName, desiredProps, resolved } = input;
  return async (live, key, leaves) => {
    if (engine.earlier === undefined) return false;
    if (!earlierText.has(key)) {
      earlierText.set(
        key,
        earlierSentOf(engine.earlier, stateResources, stackName, desiredProps[key]).catch(
          () => undefined
        )
      );
    }
    const sent = await earlierText.get(key);
    return (
      sent !== undefined &&
      liveHoldsFreshLeaves(
        live,
        resolved,
        key,
        leaves.map((leaf) => ({ ...leaf, plaintext: valueAtCoordinate(sent, leaf.path) }))
      )
    );
  };
}

/** Settles the keys a `NoEcho` parameter feeds, by what AWS answers. */
export async function settleParameterKeys(
  engine: DeployEngine,
  input: ParameterKeysInput
): Promise<SettledParameterKeys> {
  const {
    stackName,
    logicalId,
    change,
    resourceType,
    currentResource,
    stateResources,
    desiredProps,
    pendingParameterLeaves,
    parameterCreateOnlyPaths,
    otherFreshAt,
    recordMatchesDesired,
    readOnce,
    resolved,
    noEchoSources,
    context,
    late,
    lostWithParent,
    movedAsWritten,
    warnWitnessReplacement,
    heldKeys,
    liveHoldsReferenceText,
    provenChangedAt,
    createOnlyInputs,
    staleCoordinates,
    keptKeys,
    unread,
  } = input;
  const parameterSettledPaths = new Set<string>();
  const parameterHeldKeys = new Set<string>();
  const parameterUnreadablePaths: string[] = [];
  const readBackOther = new Set<string>();
  // Only unreported keys may be settled by MACs: replays never send unreadable ones, so AWS cannot
  // diverge from a MAC.
  const parameterUnreportedPaths = new Set<string>();
  const settled = {
    parameterSettledPaths,
    parameterHeldKeys,
    parameterUnreadablePaths,
    readBackOther,
    parameterUnreportedPaths,
  };
  if (pendingParameterLeaves.size === 0 || input.typeChanged) return settled;
  // Only opted-in types make this extra readback; others re-send (performance first).
  const consumerReadsBack =
    readsChangedProperties(resourceType, awsEndpointOverrideActive()) &&
    currentResource.provisionedBy !== 'cc-api' &&
    [...pendingParameterLeaves.keys()].some(
      (key) => !parameterCreateOnlyPaths.has(key) && otherFreshAt(key).length === 0
    );
  const mustRead = parameterCreateOnlyPaths.size > 0 || recordMatchesDesired || consumerReadsBack;
  const read = mustRead ? await readOnce() : undefined;
  const verdictAt = (key: string): FreshNoEchoCeilingVerdict => {
    if (read === undefined) return 'not-readable';
    if ('failure' in read) return read.failure;
    if (!Object.prototype.hasOwnProperty.call(read.live, key)) return 'not-readable';
    return liveHoldsFreshLeaves(read.live, resolved, key, pendingParameterLeaves.get(key) ?? [])
      ? 'held'
      : 'differs';
  };
  const rotatedOnly = async (key: string): Promise<boolean> =>
    read !== undefined &&
    !('failure' in read) &&
    (await differsOnlyByRotation(engine, {
      logicalId,
      stackName,
      key,
      record: currentResource,
      resources: stateResources,
      live: read.live,
      leaves: pendingParameterLeaves.get(key) ?? [],
      noEcho: noEchoSources,
      template: context.template,
      expression: desiredProps[key],
    }));
  const rotatedKeys: string[] = [];
  const lowered: PropertyChange[] = [];
  late.replacedAnyway =
    recreateDirectionFor(engine.options, stackName, logicalId) !== undefined ||
    lostWithParent !== undefined ||
    (change.propertyChanges ?? []).some(
      (other) =>
        other.requiresReplacement &&
        (!parameterCreateOnlyPaths.has(other.path) || movedAsWritten(other.path))
    );
  for (const pc of change.propertyChanges ?? []) {
    if (!parameterCreateOnlyPaths.has(pc.path)) {
      lowered.push(pc);
      continue;
    }
    const moved = movedAsWritten(pc.path);
    if (moved) {
      if (pc.requiresReplacement) warnWitnessReplacement(pc.path);
      lowered.push(pc);
      continue;
    }
    let verdict = verdictAt(pc.path);
    const held = heldKeys.get(pc.path);
    if (
      verdict === 'differs' &&
      held === undefined &&
      read !== undefined &&
      !('failure' in read) &&
      (await liveHoldsReferenceText(read.live, pc.path, pendingParameterLeaves.get(pc.path) ?? []))
    ) {
      verdict = 'held';
    }
    if (held !== undefined && held !== 'changed' && verdict !== 'held') {
      if (held === 'sent') {
        if (verdict === 'differs') rotatedKeys.push(pc.path);
      } else if (held === 'text' || verdict === 'differs') {
        engine.logger.warn(heldTextCreateOnlyWarning(logicalId, pc.path, held === 'text'));
      }
      if (held === 'sent' || held === 'text' || verdict === 'differs') {
        parameterSettledPaths.add(pc.path);
        lowered.push({ ...pc, requiresReplacement: false });
        continue;
      }
    }
    if (verdict === 'read-failed') {
      const denied = read !== undefined && 'failure' in read ? read.denied : undefined;
      throw createOnlyReadFailed(logicalId, pc.path, denied);
    }
    if (verdict === 'held') {
      parameterHeldKeys.add(pc.path);
      engine.logger.debug(
        safeMsg`${logicalId}.${pc.path} carries a NoEcho parameter value AWS already holds: not replaced.`
      );
    } else if (
      verdict === 'differs' &&
      provenChangedAt(pc.path, read) &&
      !(await rotatedOnly(pc.path)) &&
      (await late.approve(pc, () => readersReplacedWith(createOnlyInputs, change, [pc])))
    ) {
      // Log the id, path and cause only, never the value.
      engine.logger.warn(
        safeMsg`${logicalId}.${pc.path} is a create-only property fed by a NoEcho parameter, and AWS, which reports it exactly, holds a different value: ${logicalId} is replaced.`
      );
      lowered.push({ ...pc, requiresReplacement: true });
      if (!late.replacedAnyway) engine.replacementRun.replacedFromInPlaceRow.add(logicalId);
      continue;
    } else {
      // Never replace on a readback's word alone: a provider may normalize what it echoes.
      const staleOnly = staleCoordinates.some((coordinate) => coordinate[0] === pc.path);
      if (
        verdict === 'differs' &&
        provenChangedAt(pc.path, read) &&
        !(await rotatedOnly(pc.path))
      ) {
        late.declined.add(pc.path);
      }
      const why = verdict === 'differs' ? late.differsWhy(pc.path) : verdict;
      engine.logger.warn(createOnlyUnconfirmed(logicalId, pc.path, why, staleOnly));
      keptKeys.add(pc.path);
    }
    parameterSettledPaths.add(pc.path);
    lowered.push({ ...pc, requiresReplacement: false });
  }
  if (change.propertyChanges !== undefined) change.propertyChanges = lowered;
  if (read !== undefined) {
    for (const key of pendingParameterLeaves.keys()) {
      if (parameterCreateOnlyPaths.has(key)) continue;
      if (otherFreshAt(key).length > 0) continue;
      const verdict = verdictAt(key);
      const held = heldKeys.get(key);
      if (verdict === 'held') {
        parameterSettledPaths.add(key);
        parameterHeldKeys.add(key);
      } else if (verdict === 'differs' && held === undefined && (await rotatedOnly(key))) {
        rotatedKeys.push(key);
        parameterSettledPaths.add(key);
      } else if (held === 'sent') {
        if (verdict === 'differs') rotatedKeys.push(key);
        parameterSettledPaths.add(key);
      } else if (verdict === 'differs') {
        readBackOther.add(key);
      } else if (verdict === 'not-readable') {
        if (held === 'no-mac') engine.noEchoRun.unprovenHeldKeys.add(`${logicalId}.${key}`);
        parameterUnreadablePaths.push(key);
        parameterUnreportedPaths.add(key);
      }
    }
    if (rotatedKeys.length > 0 && unread === undefined) {
      engine.logger.info(heldRotationNote(logicalId, rotatedKeys.sort()));
    }
  } else if (
    engine.noEchoRun.noEchoMacs?.settled() !== undefined &&
    currentResource.noEchoValueMacs !== undefined
  ) {
    const writeOnly = await macWriteOnlyKeys(resourceType, engine.noEchoRun.macWriteOnlyLookups);
    for (const key of pendingParameterLeaves.keys()) {
      if (parameterCreateOnlyPaths.has(key) || otherFreshAt(key).length > 0) continue;
      if (writeOnly?.has(key) === true) parameterUnreportedPaths.add(key);
    }
  }
  return settled;
}

/** What AWS shows of the create-only property `key`; `holds` compares it with what is planned. */
export async function ceilingVerdict(
  read: FreshNoEchoReadback,
  key: string,
  holds: (live: Record<string, unknown>) => Promise<boolean>
): Promise<FreshNoEchoCeilingVerdict> {
  if ('failure' in read) return read.failure;
  if (!Object.hasOwn(read.live, key)) return 'not-readable';
  return (await holds(read.live)) ? 'held' : 'differs';
}
