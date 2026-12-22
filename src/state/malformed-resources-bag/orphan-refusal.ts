import { isPasteableIdent } from '../../utils/display-safe.js';
import {
  cdkdRemedy,
  isInertUnquoted,
  pasteableCommand,
  proseQuoted,
  SHELL_ACTIVE_WHY,
} from '../../utils/pasteable-command.js';
import { sanitizeRecoveryValue, shellQuote } from '../lock-contention-message.js';
import type { LockRecoveryContext } from '../lock-contention-message.js';
import { JSON_LISTING_HOLE_VALUE, accountArgs, withheldAccountClause } from './account-args.js';
import {
  dropRecordCommand,
  orphanIdentityVerdict,
  orphanIdentityArgs,
  rendersExactly,
  inspectCommand,
  inspectClause,
} from './inspect-command.js';

/** `cdkd state show` refuses a region-less legacy record, so that case names the S3 object instead. */
export function inspectTail(
  prose: string,
  stackName: string | undefined,
  region: string | undefined,
  recovery?: LockRecoveryContext,
  legacyLead?: string
): string {
  if (stackName === undefined || region !== undefined) {
    return `${prose} ${inspectClause(stackName, region, recovery)}Inspect it with: ${inspectCommand(stackName, region, recovery)}`;
  }
  const legacy = orphanInspectClause(stackName, undefined, recovery, legacyLead);
  return [`${prose} ${legacy.sentence ?? ''}`.trimEnd(), ...(legacy.locations ?? [])].join('\n');
}

export const SURVIVOR_THIRD_WAY_OUT =
  `A third works only while the CDK app STILL DECLARES the ` +
  `named resource — this refusal covers just the records that would SURVIVE the save, so ` +
  `'cdkd orphan <its construct path>' removes it and repairs the rest; construct paths come ` +
  `from the synthesized template, so a resource the app no longer declares has none and must ` +
  `take one of the first two.`;

export function orphanRefusal(
  stackName: string | undefined,
  region: string | undefined,
  recovery: LockRecoveryContext | undefined,
  lead: string,
  thirdWayOut: string,
  dropCaveat = ''
): string {
  const inspect = orphanInspectClause(stackName, region, recovery);
  const listCommand = withheldIdentityListCommand(stackName, region, recovery);
  // Commands go last, unquoted by prose, one per line: a wrapping quote around shellQuote'd values
  // can execute them.
  const commands = [
    `Drop the record: ${dropRecordCommand(stackName, region, recovery)}`,
    ...(listCommand === undefined ? [] : [`Find the exact name: ${listCommand}`]),
    ...(inspect.command === undefined ? [] : [`Inspect the record: ${inspect.command}`]),
  ];
  const prose =
    `${lead} No state was written. Two ways out need no CDK app: ` +
    `repair the record by hand, or drop it whole with the 'Drop the record' command below, ` +
    `which leaves the live AWS resources standing${dropCaveat}` +
    `${withheldIdentityClause(stackName, region)}${withheldRecoveryClause(recovery)}. ` +
    thirdWayOut +
    (inspect.sentence === undefined ? '' : ` ${inspect.sentence}`);
  return [prose, ...commands, ...(inspect.locations ?? [])].join('\n');
}

function withheldIdentityClause(stackName: string | undefined, region: string | undefined): string {
  const verdict = withheldVerdict(stackName, region);
  if (stackName === undefined || verdict === undefined) return '';
  // Keyed on the raw '-', not the verdict reason, which may report altered or too-long first.
  if (stackName.startsWith('-')) {
    return (
      ` — but the stack name above begins with a '-', which 'cdkd state orphan' could parse ` +
      `as an option, so that second way is not available for this record: repair it by hand, ` +
      `and do NOT fill the 'Drop the record' command's stack hole with that name` +
      (verdict.region === undefined
        ? ''
        : `; its region is a hole too, to be taken from the 'Find the exact name' command ` +
          `below, replacing its quoted hole, quotes included, with ${JSON_LISTING_HOLE_VALUE}`)
    );
  }
  const reasons = [verdict.stack, verdict.region];
  if (!reasons.includes('altered') && reasons.includes('too-long')) {
    return (
      ` — the stack name or region above is too long to name in a command, so take them from ` +
      `the 'Find the exact name' command below — replace each quoted hole, quotes included, ` +
      `with ${JSON_LISTING_HOLE_VALUE} — rather than from this message`
    );
  }
  if (verdict.stack === undefined && verdict.region === 'option-shaped') {
    return (
      ` — the region above begins with a '-', which cdkd refuses to print as an argument, so ` +
      `take the stack name and region from the 'Find the exact name' command below — replace ` +
      `each quoted hole, quotes included, with ${JSON_LISTING_HOLE_VALUE} — rather than from ` +
      `this message`
    );
  }
  if (!reasons.includes('altered') && reasons.includes('shell-active')) {
    return (
      ` — the stack name or region above ${SHELL_ACTIVE_WHY}, so take them from the ` +
      `'Find the exact name' command below — replace each quoted hole, quotes included, with ` +
      `the shell-quoted value — rather than from this message`
    );
  }
  return (
    ` — the stack name or region above did not render exactly, so take them from the ` +
    `'Find the exact name' command below — replace each quoted hole, quotes included, with ` +
    `${JSON_LISTING_HOLE_VALUE} — rather than from this message`
  );
}

function withheldRecoveryClause(recovery?: LockRecoveryContext): string {
  const clause = withheldAccountClause(recovery, 'the command lines below print').trimEnd();
  if (clause === '') return '';
  return ` — ${clause.charAt(0).toLowerCase()}${clause.slice(1, -1)}`;
}

function withheldIdentityListCommand(
  stackName: string | undefined,
  region: string | undefined,
  recovery?: LockRecoveryContext
): string | undefined {
  const verdict = withheldVerdict(stackName, region);
  if (stackName === undefined || verdict === undefined) return undefined;
  if (stackName.startsWith('-') && verdict.region === undefined) return undefined;
  return pasteableCommand('cdkd state list', [{ literal: '--json' }, ...accountArgs(recovery)])
    .command;
}

function withheldVerdict(
  stackName: string | undefined,
  region: string | undefined
): ReturnType<typeof orphanIdentityVerdict> | undefined {
  if (stackName === undefined || stackName === '') return undefined;
  const known = region === '' ? undefined : region;
  const verdict = orphanIdentityVerdict(stackName, known);
  return verdict.stack !== undefined || verdict.region !== undefined ? verdict : undefined;
}

function orphanInspectCommand(
  stackName: string,
  region: string,
  recovery?: LockRecoveryContext
): string {
  return pasteableCommand('cdkd state show', [
    ...orphanIdentityArgs(stackName, region),
    { literal: '--json' },
    ...accountArgs(recovery),
  ]).command;
}

const LISTED_LEGACY_LEAD =
  `The record is listed with no region — a legacy 'state.json' whose body names none, or ` +
  `one the listing could not read — which 'cdkd state show' cannot read and a 'cdkd deploy' ` +
  `will not migrate while it is torn, so inspect the object directly`;

function orphanInspectClause(
  stackName: string | undefined,
  region: string | undefined,
  recovery?: LockRecoveryContext,
  legacyLead: string = LISTED_LEGACY_LEAD
): { command?: string; sentence?: string; locations?: string[] } {
  if (stackName === undefined || stackName === '') {
    return { command: inspectCommand(undefined, undefined, recovery) };
  }
  if (region !== undefined) {
    return { command: orphanInspectCommand(stackName, region, recovery) };
  }
  const lead = legacyLead;
  const exactOrUndefined = (v: string | undefined): string | undefined =>
    v !== undefined && sanitizeRecoveryValue(v).exact ? v : undefined;
  // `|| undefined` drops an empty bucket, but an empty prefix is a real key space and must be
  // kept.
  const exactBucket = exactOrUndefined(recovery?.stateBucket) || undefined;
  const bucket =
    exactBucket !== undefined && isPasteableIdent(exactBucket) ? exactBucket : undefined;
  // Keep shell-quoted values on trailing lines, never in prose: an apostrophe unbalances the
  // quotes and allows injection.
  const locations = bucket === undefined ? [] : [`State bucket: ${shellQuote(bucket)}`];
  const where =
    bucket === undefined
      ? `, in the state bucket ('cdkd state info' names it)`
      : `, in the bucket on the 'State bucket' line below`;
  if (!rendersExactly(stackName)) {
    return {
      sentence:
        `${lead}: it is the legacy 'state.json' under this stack name, which did not render ` +
        `exactly${where}.`,
      locations,
    };
  }
  const exactPrefix = exactOrUndefined(recovery?.statePrefix);
  const prefix =
    exactPrefix === undefined ||
    (exactPrefix !== '' && !exactPrefix.split('/').every((seg) => isPasteableIdent(seg)))
      ? undefined
      : exactPrefix;
  const stackShown = isInertUnquoted(stackName);
  const key = shellQuote(
    `${prefix ?? '<prefix>'}/${stackShown ? stackName : '<stack>'}/state.json`
  );
  const stackFill = stackShown
    ? ''
    : ` The stack name ${SHELL_ACTIVE_WHY}, so the key shows the hole '<stack>' in its place; ` +
      `take the name from ${proseQuoted(cdkdRemedy('cdkd state list', '--json'))} and put it there, inside the outer quotes.`;
  const fill =
    recovery?.statePrefix === undefined
      ? ` Its prefix is 'cdkd' unless '--state-prefix' was given.`
      : prefix === undefined
        ? // Keep `<prefix>` quoted in prose: pasted bare, it is two shell redirections.
          ` The prefix you passed is not shown here, because it did not render exactly or ` +
          `one of its '/'-separated parts is not a plain identifier, so the key shows the hole ` +
          `'<prefix>' where it belongs; put your own value there, inside the outer quotes.`
        : '';
  return {
    sentence: `${lead}: the 'Object key' line below names it${where}.${fill}${stackFill}`,
    locations: [`Object key: ${key}`, ...locations],
  };
}
