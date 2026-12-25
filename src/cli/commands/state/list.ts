import { Command, Option } from 'commander';
import { commonOptions, regionOption, stateOptions } from '../../options.js';
import { getLogger, reserveStdoutForPayload } from '../../../utils/logger.js';
import { withErrorHandling } from '../../../utils/error-handler.js';
import { S3StateBackend, type StackStateRef } from '../../../state/s3-state-backend.js';
import { displayIdent, safeMsg, stringifyJsonPayload } from '../../../utils/display-safe.js';
import {
  buildStackTree,
  renderStackTreeAscii,
  stackTreeToJson,
  type StackTreeEntry,
  type StackTreeNode,
} from '../state-list-tree.js';
import type { StackState } from '../../../types/state.js';
import {
  type StackDetail,
  lockReadFailedReason,
  LEGACY_LOCK_READ_FAILED_REASON,
  type StateReadErrorKind,
  stateReadReasons,
  resourceCountOrNull,
  readOrFailure,
  isoTimestampOrNull,
  formatStackRefSafe,
} from './refs.js';
import { setupStateBackend, sortRefs } from './setup.js';
import { writeStdout } from '../../../utils/terminal-write.js';

async function stateListCommand(options: {
  long: boolean;
  json: boolean;
  tree: boolean;
  stateBucket?: string;
  statePrefix: string;
  region?: string;
  profile?: string;
  roleArn?: string;
  verbose: boolean;
}): Promise<void> {
  const logger = getLogger();
  if (options.verbose) logger.setLevel('debug');

  // Reserve stdout in every mode, not only `--json`: default output is a record set read by `while
  // read`.
  reserveStdoutForPayload();

  const setup = await setupStateBackend(options);
  try {
    const refs = sortRefs(await setup.stateBackend.listStacks());

    if (options.tree) {
      await renderTreeMode(refs, setup.stateBackend, options.json);
      return;
    }

    // Sanitise: keys are unvalidated, and a newline would forge a second reference for a `while
    // read` script.
    if (!options.long && !options.json) {
      for (const ref of refs) {
        writeStdout(`${formatStackRefSafe(ref)}\n`);
      }
      return;
    }

    if (options.json && !options.long) {
      const payload = refs.map((r) => ({ stackName: r.stackName, region: r.region ?? null }));
      process.stdout.write(`${stringifyJsonPayload(payload)}\n`);
      return;
    }

    const details: StackDetail[] = await Promise.all(
      refs.map(async (ref): Promise<StackDetail> => {
        const lookupRegion = ref.region ?? '';
        const [stateRead, lockRead] = await Promise.all([
          readOrFailure(() =>
            lookupRegion
              ? setup.stateBackend.getState(ref.stackName, lookupRegion, { readOnly: true })
              : Promise.resolve(null)
          ),
          readOrFailure(() => setup.lockManager.isLocked(ref.stackName, ref.region)),
        ]);
        const state = stateRead.ok ? stateRead.value?.state : undefined;
        const resourceCount = !stateRead.ok
          ? null
          : state
            ? resourceCountOrNull(state.resources)
            : 0;
        const stateReadErrorKind: StateReadErrorKind | null = !stateRead.ok
          ? 'read-failed'
          : resourceCount === null
            ? 'resources-malformed'
            : null;
        return {
          stackName: ref.stackName,
          region: ref.region ?? null,
          resourceCount,
          lastModified: state ? isoTimestampOrNull(state.lastModified) : null,
          locked: lockRead.ok ? lockRead.value : null,
          stateReadError:
            stateReadErrorKind === null ? null : stateReadReasons()[stateReadErrorKind],
          stateReadErrorKind,
          lockReadError: lockRead.ok
            ? null
            : ref.region
              ? lockReadFailedReason()
              : LEGACY_LOCK_READ_FAILED_REASON,
        };
      })
    );

    const degraded = details.filter((d) => d.stateReadError !== null || d.lockReadError !== null);
    if (degraded.length > 0) {
      logger.warn(
        safeMsg`${degraded.length} of ${details.length} stack(s) could not be fully read or counted; ` +
          `their rows say why.`
      );
    }

    if (options.json) {
      process.stdout.write(`${stringifyJsonPayload(details)}\n`);
      return;
    }

    const lines: string[] = [];
    for (const detail of details) {
      lines.push(
        formatStackRefSafe({
          stackName: detail.stackName,
          ...(detail.region ? { region: detail.region } : {}),
        })
      );
      lines.push(`  Region: ${detail.region === null ? '(legacy)' : displayIdent(detail.region)}`);
      lines.push(
        `  Resources: ${
          detail.stateReadError !== null
            ? `unknown (${detail.stateReadError})`
            : String(detail.resourceCount)
        }`
      );
      lines.push(`  Last Modified: ${detail.lastModified ?? 'unknown'}`);
      lines.push(
        `  Lock: ${
          detail.lockReadError !== null
            ? `unknown (${detail.lockReadError})`
            : detail.locked
              ? 'locked'
              : 'unlocked'
        }`
      );
      lines.push('');
    }
    if (lines.length > 0) {
      if (lines[lines.length - 1] === '') {
        lines.pop();
      }
      writeStdout(`${lines.join('\n')}\n`);
    }
  } finally {
    setup.dispose();
  }
}

async function renderTreeMode(
  refs: readonly StackStateRef[],
  stateBackend: S3StateBackend,
  asJson: boolean
): Promise<void> {
  const entries: StackTreeEntry[] = await Promise.all(
    refs.map(async (ref): Promise<StackTreeEntry> => {
      if (!ref.region) {
        return { stackName: ref.stackName };
      }
      let state: StackState | undefined;
      try {
        const result = await stateBackend.getState(ref.stackName, ref.region, { readOnly: true });
        state = result?.state;
      } catch {
        return { stackName: ref.stackName, region: ref.region };
      }
      // Copy only string parent fields (a throw empties the tree); keep or drop the link whole.
      // Absent parentRegion is valid.
      const linkIsValid =
        typeof state?.parentStack === 'string' &&
        (state.parentRegion === undefined || typeof state.parentRegion === 'string');
      return {
        stackName: ref.stackName,
        region: ref.region,
        ...(linkIsValid && { parentStack: state!.parentStack }),
        ...(linkIsValid &&
          typeof state?.parentLogicalId === 'string' && {
            parentLogicalId: state.parentLogicalId,
          }),
        ...(linkIsValid &&
          typeof state?.parentRegion === 'string' && { parentRegion: state.parentRegion }),
      };
    })
  );

  const roots = buildStackTree(entries);

  if (asJson) {
    process.stdout.write(`${stringifyJsonPayload(stackTreeToJson(roots))}\n`);
    return;
  }

  if (roots.length === 0) return;
  const rendered = renderStackTreeAscii(roots, (node: StackTreeNode) =>
    formatStackRefSafe({
      stackName: node.stackName,
      ...(node.region ? { region: node.region } : {}),
    })
  );
  writeStdout(`${rendered}\n`);
}

export function createStateListCommand(): Command {
  const treeOption = new Option(
    '--tree',
    'Render parent → child stack tree (loads each state record to read the v6 parent link)'
  )
    .default(false)
    .conflicts('long');

  const cmd = new Command('list')
    .alias('ls')
    .description('List stacks registered in the cdkd state bucket')
    .option('-l, --long', 'Show resource count, last-modified time, and lock status', false)
    .option('--json', 'Output as JSON', false)
    .addOption(treeOption)
    .action(withErrorHandling(stateListCommand));

  [...commonOptions, ...stateOptions].forEach((opt) => cmd.addOption(opt));

  cmd.addOption(regionOption);

  return cmd;
}
