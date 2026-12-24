import { Command, Option } from 'commander';
import { cliArgParser } from '../arg-parser.js';
import {
  pasteableCommand,
  plainOrDescribed,
  withheldTargetClause,
} from '../../utils/pasteable-command.js';
import { soleAppStack, type SoleAppStackOptions } from './sole-app-stack.js';
import {
  appOptions,
  commonOptions,
  contextOptions,
  regionOption,
  parseDuration,
  stateOptions,
  parseStackRegion,
} from '../options.js';
import { getLogger, reserveStdoutForPayload } from '../../utils/logger.js';
import { bold, cyan, gray, green, red, yellow } from '../../utils/colors.js';
import { confirmOrRefuse } from './confirm-prompt.js';
import { CdkdError, withErrorHandling } from '../../utils/error-handler.js';
import { S3StateBackend } from '../../state/s3-state-backend.js';
import { setAwsClients, AwsClients } from '../../utils/aws-clients.js';
import { resolveStateBucketWithDefault } from '../config-loader.js';
import {
  DeploymentEventsReader,
  DEPLOYMENT_EVENTS_MAX_INDEX_RUNS,
} from '../../state/deployment-events-store.js';
import type { DeploymentEvent, DeploymentRunSummary } from '../../types/deployment-events.js';
import {
  exportInferredRegionForSdk,
  foldRegionOption,
  legacyStateBucketFallbackRegion,
  resolveEffectiveRegion,
} from '../region-options.js';
import { applyRoleArnIfSet } from '../../utils/role-arn.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import {
  displayIdent,
  displaySafe,
  displayStackName,
  isPasteableIdent,
  safeMsg,
  stringifyJsonPayload,
} from '../../utils/display-safe.js';
import { UNRENDERABLE } from '../../state/lock-contention-message.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';

/**
 * Stored event fields are untrusted terminal text: sanitize the value, not the colorized token.
 * `safeId` does not quote for sentences.
 */
const safeId = (value: unknown): string => displaySafe(value, { asciiOnly: true });

/**
 * One bounded token only: spaces or padding could wrap into a forged labelled row above the real
 * footer.
 */
const RUN_LIST_TOKEN = /^[!-~]{1,64}$/;
const runListToken = (value: unknown, fallback: string): string => {
  const rendered = safeId(value);
  return RUN_LIST_TOKEN.test(rendered) ? rendered : fallback;
};

const safeText = (value: unknown): string => displaySafe(value);

const safeCount = (value: unknown): string => (typeof value === 'number' ? String(value) : '?');

const EARLIER_VERSIONS_PURGED_NOTE =
  ' Earlier versions of the deleted keys were purged as well, unless a warning above says otherwise.';

const ALL_EARLIER_VERSIONS_PURGED_NOTE =
  " Every earlier version under the stack's deployments/ prefix was purged as well, " +
  'unless a warning above says otherwise.';

function residueSweepNote(
  swept: { deletedBodies: number; complete: boolean } | undefined,
  safeRegion: string
): string {
  if (swept !== undefined && swept.deletedBodies > 0) return ALL_EARLIER_VERSIONS_PURGED_NOTE;
  if (swept !== undefined && !swept.complete) {
    return ' Earlier versions under its deployments/ prefix could not be purged; see the warning above.';
  }
  return ` No earlier versions were found under its deployments/ prefix in ${safeRegion} either.`;
}

interface EventsCommandOptions extends SoleAppStackOptions {
  roleArn?: string;
  stateBucket?: string;
  statePrefix?: string;
  verbose?: boolean;
  json?: boolean;
  run?: string;
  stackRegion?: string;
}

export async function eventsCommand(
  stackArg: string | undefined,
  options: EventsCommandOptions
): Promise<void> {
  const logger = getLogger();
  if (options.verbose) {
    logger.setLevel('debug');
  }

  const asJson = options.json === true;
  // Reserve stdout before anything can print, or `--verbose` logs corrupt the JSON payload.
  if (asJson) {
    reserveStdoutForPayload();
  }

  foldRegionOption(options);
  await applyRoleArnIfSet({ roleArn: options.roleArn, region: options.region });

  const awsClients = new AwsClients({
    ...(options.region && { region: options.region }),
    ...(options.profile && { profile: options.profile }),
  });
  setAwsClients(awsClients);

  try {
    const effectiveRegion = await resolveEffectiveRegion(options);
    exportInferredRegionForSdk(effectiveRegion);
    const region = effectiveRegion.region;
    const bucket = await resolveStateBucketWithDefault(
      options.stateBucket,
      region,
      legacyStateBucketFallbackRegion(effectiveRegion)
    );
    const prefix = options.statePrefix ?? 'cdkd';
    const stateBackend = new S3StateBackend(
      awsClients.s3,
      { bucket, prefix },
      {
        region,
        ...(options.profile && { profile: options.profile }),
      }
    );
    await stateBackend.verifyBucketExists();

    const reader = new DeploymentEventsReader(stateBackend);

    const target: { stackName: string; region?: string | undefined } =
      stackArg === undefined ? await soleAppStack(options) : { stackName: stackArg };
    const { stackName } = target;
    const targetRegion = await resolveEventsRegion(
      reader,
      stackName,
      options.stackRegion,
      target.region
    );

    if (options.run) {
      const events = await reader.readRunEvents(stackName, targetRegion, options.run);
      if (events === null) {
        throw new CdkdError(
          `No deployment-event stream found for run ${displayIdent(options.run)} ` +
            `of stack ${displayStackName(stackName)} ` +
            `in region ${displayIdent(targetRegion)}.`,
          'EVENTS_RUN_NOT_FOUND'
        );
      }
      // Escape, don't sanitize, JSON output; plain `JSON.stringify` leaves DEL, C1 and bidi
      // characters raw.
      if (asJson) {
        process.stdout.write(`${stringifyJsonPayload(events.map(withDisplayedPhysicalId))}\n`);
        return;
      }
      printRunEvents(stackName, targetRegion, options.run, events);
      return;
    }

    const runs = await reader.listRuns(stackName, targetRegion);
    if (asJson) {
      process.stdout.write(`${stringifyJsonPayload({ stackName, region: targetRegion, runs })}\n`);
      return;
    }
    printRunList(stackName, targetRegion, runs);
  } finally {
    awsClients.destroy();
  }
}

export async function resolveEventsRegion(
  reader: DeploymentEventsReader,
  stackName: string,
  explicitRegion?: string,
  appRegion?: string
): Promise<string> {
  if (explicitRegion) return canonicalizeRegion(explicitRegion);
  const regions = await reader.listRegions(stackName);
  if (regions.length === 0) {
    throw new CdkdError(
      // A message line showing an untrusted value must carry no pasteable command.
      `No deployment-event history found for stack ${displayStackName(stackName)}. ` +
        `Events are recorded by cdkd's deploy and destroy commands; ` +
        `a stack deployed by an older cdkd version has none.\n` +
        `If its history was deleted earlier, the prune subcommand with --all and ` +
        `--stack-region still purges the earlier versions left on a versioned state bucket, ` +
        `unless a warning says otherwise.`,
      'EVENTS_NOT_FOUND'
    );
  }
  if (regions.length > 1 && appRegion !== undefined && regions.includes(appRegion)) {
    return appRegion;
  }
  if (regions.length > 1) {
    // Name stack and regions only if pasteable: quoted `$(...)` still runs when pasted beside the
    // remedy.
    const named = regions.filter((r) => isPasteableIdent(r));
    const unnamed = regions.length - named.length;
    const listed = [
      ...named,
      ...(unnamed === 0
        ? []
        : [
            unnamed === 1
              ? 'a region that is not a plain identifier'
              : `${unnamed} regions that are not plain identifiers`,
          ]),
    ];
    const stackNamed = isPasteableIdent(stackName);
    const listingHint =
      stackNamed && unnamed === 0
        ? ''
        : ` 'aws s3 ls s3://<state-bucket>/<prefix>/ --recursive' lists the deployment-event ` +
          `keys as stored, region included.`;
    throw new CdkdError(
      `${stackNamed ? `Stack ${stackName}` : 'A stack whose name is not a plain identifier'} ` +
        `has deployment-event history in multiple regions: ${listed.join(', ')}. ` +
        `Re-run with '--stack-region <region>' to disambiguate.` +
        listingHint,
      'EVENTS_REGION_AMBIGUOUS'
    );
  }
  return regions[0]!;
}

interface EventsPruneCommandOptions {
  roleArn?: string;
  stateBucket?: string;
  statePrefix?: string;
  region?: string;
  profile?: string;
  verbose?: boolean;
  stackRegion?: string;
  keep?: number;
  olderThan?: string;
  all?: boolean;
  yes?: boolean;
}

export async function eventsPruneCommand(
  stackName: string,
  options: EventsPruneCommandOptions
): Promise<void> {
  const logger = getLogger();
  if (options.verbose) {
    logger.setLevel('debug');
  }
  foldRegionOption(options);

  if (options.all === true && (options.keep !== undefined || options.olderThan !== undefined)) {
    throw new CdkdError(
      "'--all' purges every run and cannot be combined with '--keep' / '--older-than'.",
      'EVENTS_PRUNE_BAD_FLAGS'
    );
  }
  const olderThanMs =
    options.olderThan !== undefined ? parseDuration(options.olderThan) : undefined;

  await applyRoleArnIfSet({ roleArn: options.roleArn, region: options.region });
  const awsClients = new AwsClients({
    ...(options.region && { region: options.region }),
    ...(options.profile && { profile: options.profile }),
  });
  setAwsClients(awsClients);

  try {
    const effectiveRegion = await resolveEffectiveRegion(options);
    exportInferredRegionForSdk(effectiveRegion);
    const region = effectiveRegion.region;
    const bucket = await resolveStateBucketWithDefault(
      options.stateBucket,
      region,
      legacyStateBucketFallbackRegion(effectiveRegion)
    );
    const prefix = options.statePrefix ?? 'cdkd';
    const stateBackend = new S3StateBackend(
      awsClients.s3,
      { bucket, prefix },
      {
        region,
        ...(options.profile && { profile: options.profile }),
      }
    );
    await stateBackend.verifyBucketExists();

    const reader = new DeploymentEventsReader(stateBackend);
    const targetRegion = await resolveEventsRegion(reader, stackName, options.stackRegion);
    const safeStack = displayStackName(stackName);
    const safeRegion = displayIdent(targetRegion);

    const runs = await reader.listRuns(stackName, targetRegion);
    const totalRuns = runs.length;
    const scope = options.all
      ? `ALL ${totalRuns} run(s)`
      : options.keep !== undefined && olderThanMs !== undefined
        ? `runs beyond the newest ${options.keep} AND older than ${safeId(options.olderThan)}`
        : options.keep !== undefined
          ? `runs beyond the newest ${options.keep}`
          : olderThanMs !== undefined
            ? `runs older than ${safeId(options.olderThan)}`
            : `runs beyond the newest ${DEPLOYMENT_EVENTS_MAX_INDEX_RUNS}`;

    if (options.yes !== true) {
      const ok = await confirmPrompt(
        `Prune deployment-event history for ${cyan(safeStack)} ${gray(`(${safeRegion})`)}: ${scope}?`
      );
      if (!ok) {
        logger.info(gray('Aborted; nothing was deleted.'));
        return;
      }
    }

    const result = await reader.pruneRuns(stackName, targetRegion, {
      ...(options.all === true && { all: true }),
      ...(options.keep !== undefined && { keep: options.keep }),
      ...(olderThanMs !== undefined && { olderThanMs }),
    });

    const purgedNote =
      options.all === true ? ALL_EARLIER_VERSIONS_PURGED_NOTE : EARLIER_VERSIONS_PURGED_NOTE;
    if (result.deletedRunIds.length === 0) {
      logger.info(
        gray(
          result.indexDeleted
            ? `Removed the empty deployment-event index for ${safeStack} (${safeRegion}); no run streams to delete.` +
                purgedNote
            : `No runs matched the prune criteria for ${safeStack} (${safeRegion}).` +
                (options.all === true ? residueSweepNote(result.earlierVersions, safeRegion) : '')
        )
      );
      return;
    }
    logger.info(
      `${green('Pruned')} ${result.deletedRunIds.length} deployment-event run(s) for ` +
        `${cyan(safeStack)} ${gray(`(${safeRegion})`)}; ` +
        `${result.remainingRunIds.length} retained` +
        (result.indexDeleted ? gray(' (index removed)') : '') +
        '.' +
        gray(purgedNote)
    );
  } finally {
    awsClients.destroy();
  }
}

export async function confirmPrompt(prompt: string): Promise<boolean> {
  return confirmOrRefuse(prompt, {
    refusal:
      'The cdkd events prune confirmation prompt cannot run in a non-interactive ' +
      'environment. Pass -y / --yes to confirm the prune, or run the command from a ' +
      'real terminal. Nothing has been deleted.',
  });
}

export function withDisplayedPhysicalId(event: DeploymentEvent): DeploymentEvent {
  if (typeof event.physicalId !== 'string') return event;
  const shown = displayPhysicalId(event.resourceType, event.physicalId);
  return shown === event.physicalId ? event : { ...event, physicalId: shown };
}

function printRunList(stackName: string, region: string, runs: DeploymentRunSummary[]): void {
  const logger = getLogger();
  logger.info(
    `${bold('Deployment runs for')} ${cyan(plainOrDescribed(stackName, 'stack name'))} ` +
      gray(`(${plainOrDescribed(region, 'region')})`)
  );
  if (runs.length === 0) {
    logger.info(gray('  (no runs recorded)'));
    return;
  }
  for (const run of runs) {
    const result = runListToken(run.result, UNRENDERABLE);
    const resultColored =
      result === 'SUCCEEDED'
        ? green(result)
        : result === 'UNKNOWN' || result === UNRENDERABLE
          ? gray(result)
          : red(result);
    logger.info(
      `  ${cyan(runListToken(run.runId, UNRENDERABLE))}  ${runListToken(run.command, UNRENDERABLE)}  ` +
        `${resultColored}  ` +
        `${gray(runListToken(run.startedAt, '?'))} -> ${gray(runListToken(run.finishedAt, '?'))}  ` +
        `${gray(`cdkd ${runListToken(run.cdkdVersion, UNRENDERABLE)}`)}  ` +
        `${gray(`${safeCount(run.eventCount)} events`)}`
    );
  }
  // Pass the RAW stackName: the gate compares sanitized to raw, so a pre-sanitized value always
  // passes.
  const readRun = pasteableCommand('cdkd events', [
    { value: stackName, hole: 'stack', opts: { plainIdent: true } },
    { flag: '--run', hole: 'runId' },
  ]);
  const clause = withheldTargetClause(readRun, 'stack', 'cdkd events', "This stack's name");
  logger.info(
    gray(
      (clause === '' ? '' : `\n${clause.trimStart()}`) +
        `\nRead one run's events with: ${readRun.command}`
    )
  );
}

export function printRunEvents(
  stackName: string,
  region: string,
  runId: string,
  events: DeploymentEvent[]
): void {
  const logger = getLogger();
  logger.info(
    `${bold('Events for run')} ${cyan(safeId(runId) || UNRENDERABLE)} ` +
      `${gray(`(${safeId(stackName) || UNRENDERABLE}, ${safeId(region) || UNRENDERABLE})`)}`
  );
  if (events.length === 0) {
    logger.info(gray('  (no events)'));
    return;
  }
  for (const e of events) {
    const parts: string[] = [
      gray(safeId(e.timestamp) || UNRENDERABLE),
      colorizeEventType(e.eventType),
    ];
    if (e.logicalId) {
      const logicalId = safeId(e.logicalId) || UNRENDERABLE;
      const resourceType = e.resourceType ? ` (${safeId(e.resourceType) || UNRENDERABLE})` : '';
      parts.push(`${logicalId}${resourceType}`);
    }
    if (e.operation) parts.push(gray(safeId(e.operation) || UNRENDERABLE));
    if (e.guard) parts.push(gray(`guard=${safeId(e.guard) || UNRENDERABLE}`));
    if (e.provisionedBy) parts.push(gray(`[${safeId(e.provisionedBy) || UNRENDERABLE}]`));
    if (e.command) parts.push(gray(safeId(e.command) || UNRENDERABLE));
    if (e.region) parts.push(gray(safeId(e.region) || UNRENDERABLE));
    if (e.cdkdVersion) parts.push(gray(`cdkd ${safeId(e.cdkdVersion) || UNRENDERABLE}`));
    if (e.result) {
      const result = safeId(e.result) || UNRENDERABLE;
      parts.push(
        result === 'SUCCEEDED'
          ? green(result)
          : result === UNRENDERABLE
            ? gray(result)
            : red(result)
      );
    }
    if (typeof e.durationMs === 'number') parts.push(gray(`${e.durationMs}ms`));
    if (e.counts) {
      parts.push(
        gray(
          `+${safeCount(e.counts.created)}/~${safeCount(e.counts.updated)}/-${safeCount(e.counts.deleted)}` +
            (e.counts.failed ? ` !${safeCount(e.counts.failed)}` : '') +
            (e.counts.skipped ? ` ⚠${safeCount(e.counts.skipped)}` : '')
        )
      );
    }
    logger.info(`  ${parts.join('  ')}`);
    if (e.reason) {
      logger.info(`      ${yellow(safeText(e.reason) || UNRENDERABLE)}`);
    }
    if (e.error) {
      const code = e.error.awsErrorCode ? ` (${safeId(e.error.awsErrorCode) || UNRENDERABLE})` : '';
      const reqId = e.error.requestId
        ? gray(` requestId=${safeId(e.error.requestId) || UNRENDERABLE}`)
        : '';
      const name = safeText(e.error.name) || UNRENDERABLE;
      // Split lines only when `ownLines`: a provider's newline could forge a `To orphan it:` row.
      const [head, ...rest]: unknown[] =
        e.error.ownLines === true && typeof e.error.message === 'string'
          ? e.error.message.split('\n')
          : [e.error.message];
      const headShown = safeText(head);
      const laterShows = rest.some((line) => safeText(line) !== '');
      const message = !e.error.message
        ? ''
        : headShown !== ''
          ? `: ${headShown}`
          : laterShows
            ? ''
            : `: ${UNRENDERABLE}`;
      const nameLed = rest.length === 0 && headShown.startsWith(`${name}. `);
      const line = nameLed
        ? `${name}${e.error.awsErrorCode === e.error.name ? '' : code}${headShown.slice(name.length)}`
        : `${name}${code}${message}`;
      logger.info(`      ${red(line)}${reqId}`);
      for (const line of rest) {
        const shown = safeText(line);
        if (shown !== '') logger.info(red(safeMsg`          ${shown}`));
      }
    }
  }
}

export function colorizeEventType(eventType: DeploymentEvent['eventType']): string {
  const token = safeId(eventType) || UNRENDERABLE;
  if (token.endsWith('FAILED')) return red(token);
  if (token.endsWith('SUCCEEDED') || token === 'RUN_FINISHED') return green(token);
  if (token === 'RESOURCE_SKIPPED') return yellow(token);
  if (token === 'RESOURCE_GUARD_INDETERMINATE') return yellow(token);
  if (token.startsWith('ROLLBACK')) return yellow(token);
  return cyan(token);
}

export function createEventsCommand(): Command {
  const cmd = new Command('events')
    .description("Read back structured deployment events (cdkd's DescribeStackEvents equivalent)")
    .argument(
      '[stack]',
      'Stack name (physical CloudFormation name; auto-detected for single-stack apps)'
    )
    .option('--run <runId>', "Read a single run's full event stream instead of the run listing")
    .option(
      '--stack-region <region>',
      'Disambiguate a stack with event history in multiple regions',
      parseStackRegion
    )
    .option('--json', 'Output as JSON', false)
    .option('--format <format>', "Output format ('json' is equivalent to --json)")
    .action(
      withErrorHandling(
        (stack: string | undefined, options: EventsCommandOptions & { format?: string }) => {
          const merged: EventsCommandOptions = {
            ...options,
            json: options.json === true || options.format === 'json',
          };
          return eventsCommand(stack, merged);
        }
      )
    );

  [...commonOptions, ...appOptions, ...stateOptions, ...contextOptions].forEach((opt) =>
    cmd.addOption(opt)
  );
  cmd.addOption(regionOption);

  cmd.addCommand(createEventsPruneCommand());

  return cmd;
}

/**
 * Don't redeclare parent options here: Commander would route them to the parent and leave the
 * child's at default.
 */
export function createEventsPruneCommand(): Command {
  const cmd = new Command('prune')
    .description(
      'Delete old per-run deployment-event streams. On a versioned state bucket the earlier ' +
        'versions of the deleted keys are purged too (with --all, every earlier version under ' +
        "the stack's deployments/ prefix), unless a warning says otherwise."
    )
    .argument('<stack>', 'Stack name (physical CloudFormation name)')
    .addOption(
      new Option('--keep <N>', 'Retain only the newest N runs').argParser(
        cliArgParser((v: string) => {
          const n = parseInt(v, 10);
          if (!Number.isInteger(n) || n < 0) {
            throw new Error(
              `Invalid --keep value ${v === '' ? '""' : displayIdent(v)}: expected a non-negative integer.`
            );
          }
          return n;
        })
      )
    )
    .option('--older-than <duration>', 'Delete runs older than this duration (e.g. 24h, 90m)')
    .option(
      '--all',
      "Delete every recorded run and the index, and purge every earlier version under the stack's " +
        'deployments/ prefix on a versioned state bucket',
      false
    )
    .action(
      withErrorHandling((stack: string, _options: unknown, command: Command) =>
        eventsPruneCommand(stack, command.optsWithGlobals() as EventsPruneCommandOptions)
      )
    );

  return cmd;
}
