import readline from 'node:readline/promises';
import { getLogger } from '../../utils/logger.js';
import { plainIdentOr, safeMsg } from '../../utils/display-safe.js';
import type { RecreateTarget } from '../../deployment/recreate-targets.js';
import { askQuestion, serializePrompt } from './confirm-prompt.js';
import {
  isStatefulRecreateTargetForReplace,
  renderStatefulReason,
} from '../../provisioning/stateful-types.js';
import {
  shownType,
  type RecreateTargetReplacedReader,
} from '../../deployment/recreate-target-readers.js';
import {
  renderDownstreamConsumers,
  type DownstreamConsumer,
} from './recreate-downstream-consumers.js';

export async function promptRecreateConfirm(input: {
  stackName: string;
  targets: ReadonlyArray<RecreateTarget>;
  yes: boolean;
  /**
   * Under `--force-stateful-recreation` the live emptiness probe is skipped, so a null
   * `statefulReason` does not mean the resource is empty.
   */
  forceStatefulRecreation: boolean;
  downstreamConsumers?: ReadonlyArray<DownstreamConsumer>;
  replacedReaders?: ReadonlyArray<RecreateTargetReplacedReader>;
}): Promise<boolean> {
  if (input.targets.length === 0) return true;

  const logger = getLogger();
  const toCcCount = input.targets.filter((t) => t.direction === 'to-cc-api').length;
  const toSdkCount = input.targets.filter((t) => t.direction === 'to-sdk').length;
  logger.warn('');
  if (toCcCount > 0 && toSdkCount > 0) {
    logger.warn(
      `recreate-via-cc-api / recreate-via-sdk-provider will destroy + recreate ` +
        `${input.targets.length} resource(s) on stack ${input.stackName} ` +
        `(${toCcCount} → Cloud Control, ${toSdkCount} → SDK Provider):`
    );
  } else if (toCcCount > 0) {
    logger.warn(
      `--recreate-via-cc-api will destroy + recreate ${toCcCount} ` +
        `resource(s) via Cloud Control API on stack ${input.stackName}:`
    );
  } else {
    logger.warn(
      `--recreate-via-sdk-provider will destroy + recreate ${toSdkCount} ` +
        `resource(s) via SDK Provider on stack ${input.stackName}:`
    );
  }
  for (const t of input.targets) {
    // Only promote a null reason, never clear a positive one. The bag-free call relies on a type's
    // statefulness never depending on properties.
    const rederivedReason =
      t.statefulReason === null && input.forceStatefulRecreation
        ? isStatefulRecreateTargetForReplace(t.resourceType, undefined, undefined)
        : null;
    const rederived = rederivedReason !== null;
    const reason = t.statefulReason ?? rederivedReason;
    const stateful = reason !== null;
    const dataLossPrefix = stateful ? '**DATA LOSS** ' : '';
    const directionTag = t.direction === 'to-cc-api' ? ' [SDK → CC]' : ' [CC → SDK]';
    // A failed probe is neither empty nor proven DATA LOSS: show it as unresolved. A measured
    // verdict wins over this flag.
    const unresolved = !stateful && t.probeUnresolved === true;
    const stateNote = stateful
      ? ` — stateful (${
          rederived && reason !== 'possible'
            ? 'emptiness not established — --force-stateful-recreation skips the probe'
            : renderStatefulReason(reason)
        }); --force-stateful-recreation acknowledged`
      : unresolved
        ? ' — emptiness NOT established: the live probe failed, so cdkd does not know whether this resource holds data'
        : '';
    // `resourceType` comes from writable state: print only plain identifiers so nothing pasteable
    // runs or forges a row in this data-loss prompt.
    const shownType = plainIdentOr(
      t.resourceType,
      'a resource type that is not a plain identifier'
    );
    logger.warn(`  - ${dataLossPrefix}${t.logicalId} (${shownType})${directionTag}${stateNote}`);
    if (reason === 'possible') {
      logger.warn(
        safeMsg`    DATA: recreating ${t.logicalId} may lose data (no automatic data migration)`
      );
    } else if (stateful) {
      logger.warn(
        `    DATA: all data in ${t.logicalId} will be lost (no automatic data migration)`
      );
    } else if (unresolved) {
      logger.warn(
        `    UNKNOWN: if ${t.logicalId} holds data, the destroy + recreate loses it (no automatic data migration)`
      );
    }
  }
  const replacedReaders = input.replacedReaders ?? [];
  if (replacedReaders.length > 0) {
    logger.warn(
      '  Replaced if the id changes (same-stack resources reading a recreated resource ' +
        'through a create-only property):'
    );
    for (const r of replacedReaders) {
      const stateful = r.statefulReason !== null;
      const row = safeMsg`${r.logicalId} (${shownType(r.resourceType)}) reads ${r.reads} via ${r.properties.join(', ')}`;
      logger.warn(
        stateful
          ? safeMsg`  - **DATA LOSS** ${row} — stateful (${renderStatefulReason(r.statefulReason)}); ${
              input.forceStatefulRecreation
                ? '--force-stateful-recreation acknowledged'
                : 'needs --force-stateful-recreation: the deploy refuses it before changing anything'
            }`
          : safeMsg`  - ${row}`
      );
      if (r.statefulReason === 'possible') {
        logger.warn(
          safeMsg`    DATA: replacing ${r.logicalId} may lose data (no automatic data migration)`
        );
      } else if (stateful) {
        logger.warn(
          safeMsg`    DATA: all data in ${r.logicalId} will be lost if it is replaced (no automatic data migration)`
        );
      }
    }
  }
  if (input.downstreamConsumers && input.downstreamConsumers.length > 0) {
    const rendered = renderDownstreamConsumers(input.stackName, input.downstreamConsumers);
    if (rendered) logger.warn(rendered);
  }
  logger.warn(
    '  A recreated resource whose physical id AWS assigns comes back under a new one: ' +
      'same-stack resources reading it are updated to it, and those reading it through a ' +
      'create-only property (listed above) are replaced. ' +
      "Downstream consumers of any recreated resource's outputs (Fn::GetStackOutput / " +
      'Fn::ImportValue) see the new physical id once they are deployed after this stack.'
  );

  if (input.yes) return true;

  if (process.stdin.isTTY !== true) {
    throw new Error(
      '--recreate-via-cc-api confirm prompt cannot run in a non-interactive ' +
        'environment. Pass --yes / -y to confirm the destroy + recreate cycle, ' +
        'or run the deploy from a real terminal.'
    );
  }

  return serializePrompt(async () => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    try {
      const answer = await askQuestion(rl, '\nContinue? (y/N): ');
      const trimmed = answer.trim().toLowerCase();
      if (trimmed === 'y' || trimmed === 'yes') return true;
      logger.info('Deploy cancelled — no resources modified.');
      return false;
    } finally {
      rl.close();
    }
  });
}
