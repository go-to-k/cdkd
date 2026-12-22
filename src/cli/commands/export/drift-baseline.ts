import {
  cdkdRemedy,
  pasteableCommand,
  type CommandArg,
  type PasteableCommand,
  SHELL_ACTIVE_WHY,
  proseQuoted,
} from '../../../utils/pasteable-command.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  hasReadableResources,
  isReadableResourceEntry,
  malformedResourcesWarning,
  displayLogicalId,
  JSON_LISTING_HOLE_VALUE,
  SHORT_NAME_MAX_CODE_POINTS,
  accountArgs,
  withheldAccountClause,
} from '../../../state/malformed-resources-bag.js';
import { getLogger } from '../../../utils/logger.js';
import { refusedBaselineRemedy } from '../refused-baseline-remedy.js';
import { resourcesNamingDeclaredParameter } from '../../../analyzer/parameter-dependence.js';
import { type LockRecoveryContext } from '../../../state/lock-contention-message.js';
import {
  hasUnverifiableParameterRefusal,
  type ResourceState,
  type StackState,
} from '../../../types/state.js';

const NAMED_BASELINE_IDS = 10;

function refreshWithheldReason(built: PasteableCommand): string {
  const first = built.withheld[0];
  const what = first?.hole === 'region' ? "this stack's region" : "this stack's name";
  const reason = first?.reason;
  switch (reason) {
    case 'option-shaped':
      return first?.hole === 'region'
        ? `${what} starts with '-', which no AWS region does, so cdkd does not put it in a ` +
            `command that rewrites a record.`
        : `${what} starts with '-', which cdkd refuses rather than risk the CLI reading it as ` +
            `an option however it is quoted ('--all' would rewrite every record in the region ` +
            `rather than this one).`;
    case 'not-plain':
      return (
        `${what} is not a plain identifier (a letter or digit, then letters, digits, '~', ` +
        `'_', '.' or '-'), the only shape named in a command here, since a name outside it ` +
        `can run as shell or read as a line of this message once the terminal wraps.`
      );
    case 'shell-active':
      return `${what} ${SHELL_ACTIVE_WHY}.`;
    case 'pattern-shaped':
      return `${what} carries a '*' or '/', which cdkd refuses as a pattern character.`;
    case 'altered':
    case 'empty':
    case 'too-long':
    case undefined:
      return (
        `${what} as cdkd loaded it cannot be rendered exactly, and a near-match could ` +
        `rewrite a different stack's baseline.`
      );
    default: {
      const _exhaustive: never = reason;
      throw new Error(`refreshWithheldReason: unhandled WithholdReason ${String(_exhaustive)}`);
    }
  }
}

export function reportDriftBaselineGaps(
  state: StackState,
  logger: ReturnType<typeof getLogger>,
  /**
   * Build commands from the loaded S3 key, not the hand-editable record body: refresh-observed
   * writes.
   */
  loaded?: { stackName: string; region: string | undefined },
  /** Must be the app-synthesized template the next deploy reads, never a `--template` file. */
  template?: Record<string, unknown>,
  recovery?: LockRecoveryContext
): void {
  const stackName = loaded?.stackName ?? state.stackName;
  const rawRegion: unknown = loaded ? loaded.region : state.region;
  const region = typeof rawRegion === 'string' && rawRegion !== '' ? rawRegion : undefined;
  // Check the bag before the empty return: a string enumerates per character, and a number,
  // boolean or empty list enumerates as empty.
  if (!hasReadableResources(state)) {
    logger.warn(malformedResourcesWarning(stackName, region, recovery));
    return;
  }
  const entries = Object.entries(state.resources);
  if (entries.length === 0) return;

  // plainIdent blocks terminal-wrap forged lines; maxCodePoints caps the region where safeRegion
  // cuts its display.
  const refArgs: readonly CommandArg[] =
    region === undefined
      ? [{ value: stackName, hole: 'stack', opts: { plainIdent: true } }]
      : [
          { value: stackName, hole: 'stack', opts: { plainIdent: true } },
          {
            flag: '--stack-region',
            value: region,
            hole: 'region',
            opts: { plainIdent: true, maxCodePoints: SHORT_NAME_MAX_CODE_POINTS },
          },
        ];

  // refresh-observed writes: print it only if the gate names both values exactly; a leading `-`
  // parses as a flag despite quoting.
  const account = accountArgs(recovery);
  const accountNote = (where: string): string => withheldAccountClause(recovery, where);
  const refresh = pasteableCommand('cdkd state refresh-observed', refArgs);
  const refreshCommand =
    region !== undefined && refresh.exact
      ? pasteableCommand('cdkd state refresh-observed', [...refArgs, ...account]).command
      : undefined;
  const refreshNote =
    refreshCommand === undefined ? '' : accountNote('the command at the end of this line prints');
  const refreshWithheld =
    region === undefined
      ? `'cdkd state refresh-observed' for this stack once it is migrated: this record has ` +
        `no region, the legacy layout that command refuses, so migrate it first with any cdkd ` +
        `write, such as a deploy.`
      : `'cdkd state refresh-observed' for this stack. The command is not printed: ` +
        `${refreshWithheldReason(refresh)}`;

  // Warn on unreadable entries, never throw: this check is non-blocking, and nothing else reports
  // some of them.
  const readable = entries.filter((entry): entry is [string, ResourceState] =>
    isReadableResourceEntry(entry[1])
  );
  const unreadableCount = entries.length - readable.length;
  if (unreadableCount > 0) {
    const inspect = pasteableCommand('cdkd state show', refArgs);
    const inspectCommand = pasteableCommand('cdkd state show', [
      ...refArgs,
      { literal: '--json' },
      ...account,
    ]).command;
    const unreadable = entries
      .filter(([, r]) => !isReadableResourceEntry(r))
      .map(([logicalId]) => logicalId);
    logger.warn(
      `${unreadable.length} of ${entries.length} resource(s) in cdkd state have a record that is ` +
        `not readable as a resource — not an object, or carrying no resource type — so their ` +
        `drift baseline cannot be reported on. The state record is malformed or truncated. ` +
        // Test the raw `-`: the gate may report another reason first, and a quoted `--all` still
        // parses as an option.
        (inspect.exact
          ? ''
          : `A quoted '<...>' hole in the command after the list below stands for a value cdkd could not ` +
            (stackName.startsWith('-')
              ? `print safely. This stack name begins with '-', which the CLI could read as an ` +
                `option however it is quoted, so do not fill the stack hole with it: repair or ` +
                `remove the record by hand. `
              : `print safely; fill it from ${proseQuoted(cdkdRemedy('cdkd state list', '--json'))}` +
                (account.length > 0
                  ? ` run with the same account flags as the command after the list below`
                  : '') +
                `, replacing the hole, quotes included, with ${JSON_LISTING_HOLE_VALUE}. `)) +
        accountNote('the command after the list below prints') +
        `Inspect it with the command after the list below.`
    );
    for (const logicalId of unreadable.slice(0, NAMED_BASELINE_IDS)) {
      logger.warn(`  ${displayLogicalId(logicalId)}`);
    }
    if (unreadable.length > NAMED_BASELINE_IDS) {
      logger.warn(`  ... and ${unreadable.length - NAMED_BASELINE_IDS} more`);
    }
    logger.warn(safeMsg`Inspect it with: ${inspectCommand}`);
  }

  const missing = readable.filter(([, r]) => r.observedProperties === undefined);
  if (missing.length === 0) return;
  if (state.version !== undefined && state.version < 3) {
    logger.warn(
      `cdkd state schema is v${state.version} (pre-observedProperties). cdkd drift ` +
        `cannot reliably compare against AWS for this stack; the next 'cdk deploy' ` +
        `after migration may surface spurious changes if AWS has drifted from the ` +
        (unreadableCount > 0
          ? `template. Repair the ${unreadableCount} unreadable record(s) named above first — ` +
            `'cdkd state refresh-observed' refuses a record that holds one — then capture an ` +
            `AWS-current baseline before export.`
          : `template. ${refreshNote}Capture an AWS-current baseline before export — any redeploy does ` +
            (refreshCommand !== undefined
              ? `it, or run: ${refreshCommand}`
              : `it, or run ${refreshWithheld}`))
    );
    return;
  }
  const refused = missing.filter(([, r]) => r.observedBaselineRefused === true);
  const refreshable = missing.filter(([, r]) => r.observedBaselineRefused !== true);

  if (refreshable.length > 0) {
    logger.warn(
      `${refreshable.length} of ${entries.length} resource(s) in cdkd state lack an ` +
        `AWS-current baseline (observedProperties). cdkd drift may produce false positives ` +
        `for them; the next 'cdk deploy' after migration may surface unexpected changes. ` +
        (unreadableCount > 0
          ? `Repair the ${unreadableCount} unreadable record(s) named above first — ` +
            `'cdkd state refresh-observed' refuses a record that holds one. Then capture a ` +
            `baseline and run ${proseQuoted(cdkdRemedy('cdkd drift'))} to verify the stack matches AWS.`
          : refreshCommand !== undefined
            ? `${refreshNote}Capture a baseline before export, then run ${proseQuoted(cdkdRemedy('cdkd drift'))} to verify the stack ` +
              `matches AWS, with: ${refreshCommand}`
            : `Capture a baseline before export with ${refreshWithheld} Then run ` +
              `${proseQuoted(cdkdRemedy('cdkd drift'))} to verify the stack matches AWS.`)
    );
    for (const [logicalId] of refreshable.slice(0, NAMED_BASELINE_IDS)) {
      logger.warn(`  ${displayLogicalId(logicalId)}`);
    }
    if (refreshable.length > NAMED_BASELINE_IDS) {
      logger.warn(`  ... and ${refreshable.length - NAMED_BASELINE_IDS} more`);
    }
  }

  if (refused.length > 0) {
    const stickyRemedy = refusedBaselineRemedy({
      observedBaselineRefused: true,
      observedBaselineRefusalReason: 'unverifiable-parameter',
    });
    const hedgedRemedy = refusedBaselineRemedy({ observedBaselineRefused: true });
    const byClass: Array<[remedy: string | undefined, ids: string[]]> = [
      [undefined, []],
      [stickyRemedy, []],
      [hedgedRemedy, []],
    ];
    let namesParameter: ((logicalId: string) => boolean) | undefined;
    for (const [logicalId, record] of refused) {
      let slot: 0 | 1 | 2;
      if (refusedBaselineRemedy(record) === undefined) slot = 0;
      else if (hasUnverifiableParameterRefusal(record)) slot = 1;
      else if (template === undefined || !definesResource(template, logicalId)) slot = 2;
      else {
        namesParameter ??= resourcesNamingDeclaredParameter(
          template as unknown as Parameters<typeof resourcesNamingDeclaredParameter>[0]
        );
        slot = namesParameter(logicalId) ? 1 : 0;
      }
      byClass[slot]![1].push(logicalId);
    }
    const ordered = byClass.filter(([, ids]) => ids.length > 0);
    const deployRemedy = 'Deploy a change to each one to restore its baseline.';
    const head =
      `${refused.length} of ${entries.length} resource(s) had their baseline REFUSED by a ` +
      `\`cdkd import\` run, because their recorded properties can no longer position the ` +
      `secret redaction. \`cdkd state refresh-observed\` will decline them too — capturing ` +
      `a readback against those properties could persist a resolved secret into state.json ` +
      `in plaintext.`;
    const listIds = (ids: string[]): void => {
      for (const logicalId of ids.slice(0, NAMED_BASELINE_IDS)) {
        logger.warn(`  ${displayLogicalId(logicalId)}`);
      }
      if (ids.length > NAMED_BASELINE_IDS) {
        logger.warn(`  ... and ${ids.length - NAMED_BASELINE_IDS} more`);
      }
    };
    if (ordered.length === 1) {
      const [remedy, ids] = ordered[0]!;
      logger.warn(
        safeMsg`${head} ${remedy === undefined ? deployRemedy : `For each one: ${remedy}`}`
      );
      listIds(ids);
    } else {
      logger.warn(`${head} The remedy depends on why each one was refused.`);
      for (const [remedy, ids] of ordered) {
        logger.warn(
          remedy === undefined
            ? safeMsg`${ids.length} of them — deploy a change to each one to restore its baseline.`
            : safeMsg`${ids.length} of them — for each one: ${remedy}`
        );
        listIds(ids);
      }
    }
  }
}

function definesResource(template: Record<string, unknown>, logicalId: string): boolean {
  const resources = template['Resources'];
  // Unreadable `Resources` answers true: fail closed, as deploy does.
  if (resources === null || typeof resources !== 'object' || Array.isArray(resources)) return true;
  return Object.prototype.hasOwnProperty.call(resources, logicalId);
}
