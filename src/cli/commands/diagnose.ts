import { Command } from 'commander';
import {
  createDiagnosisSourceReader,
  selectRunToDiagnose,
  type RecordedFailure,
} from './diagnose/recorded-failures.js';
import { resolveEventsRegion } from './events.js';
import { soleAppStack, type SoleAppStackOptions } from './sole-app-stack.js';
import {
  appOptions,
  commonOptions,
  contextOptions,
  parseStackRegion,
  regionOption,
  stateOptions,
} from '../options.js';
import { resolveStateBucketWithDefault } from '../config-loader.js';
import {
  exportInferredRegionForSdk,
  foldRegionOption,
  legacyStateBucketFallbackRegion,
  resolveEffectiveRegion,
} from '../region-options.js';
import { investigateCloudTrail } from '../../deployment/diagnosis/cloudtrail.js';
import type { DiagnosisSection } from '../../deployment/diagnosis/context.js';
import {
  investigateFailures,
  renderSections,
  withinDiagnosisBudget,
} from '../../deployment/diagnosis/run.js';
import { S3StateBackend } from '../../state/s3-state-backend.js';
import { DeploymentEventsReader } from '../../state/deployment-events-store.js';
import { AwsClients, setAwsClients } from '../../utils/aws-clients.js';
import { bold, cyan, gray, green, red } from '../../utils/colors.js';
import {
  UNRENDERABLE,
  asIsMessage,
  displayIdent,
  displaySafe,
  displayStackName,
  safeMsg,
  stringifyJsonPayload,
} from '../../utils/display-safe.js';
import { CdkdError, withErrorHandling } from '../../utils/error-handler.js';
import { getLogger, reserveStdoutForPayload } from '../../utils/logger.js';
import { applyRoleArnIfSet } from '../../utils/role-arn.js';

const RESOURCE_LOOKUP_BUDGET_MS = 60_000;
const CLOUDTRAIL_BUDGET_MS = 60_000;

interface DiagnoseCommandOptions extends SoleAppStackOptions {
  roleArn?: string;
  stateBucket?: string;
  statePrefix?: string;
  verbose?: boolean;
  json?: boolean;
  run?: string;
  stackRegion?: string;
}

interface StackDiagnosis {
  stackName: string;
  region: string;
  runId?: string;
  command?: string;
  result: 'no-failure' | 'failed';
  failures: {
    stackName: string;
    logicalId: string;
    resourceType: string;
    error: string;
    sections: DiagnosisSection[];
  }[];
  sections: DiagnosisSection[];
}

const shown = (value: unknown): string => displaySafe(value) || UNRENDERABLE;

export async function diagnoseCommand(
  stackNames: string[],
  options: DiagnoseCommandOptions
): Promise<void> {
  const logger = getLogger();
  if (options.verbose) logger.setLevel('debug');
  if (options.json === true) reserveStdoutForPayload();
  if (options.run !== undefined && stackNames.length > 1) {
    throw new CdkdError(
      "'--run' names one run of one stack. Pass a single stack with it.",
      'DIAGNOSE_BAD_FLAGS'
    );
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
    const backend = new S3StateBackend(
      awsClients.s3,
      { bucket, prefix: options.statePrefix ?? 'cdkd' },
      { region, ...(options.profile && { profile: options.profile }) }
    );
    await backend.verifyBucketExists();
    const reader = new DeploymentEventsReader(backend);

    const targets: { stackName: string; region?: string | undefined }[] =
      stackNames.length > 0
        ? [...new Set(stackNames)].map((stackName) => ({ stackName }))
        : [await soleAppStack(options)];
    const results: StackDiagnosis[] = [];
    for (const { stackName, region: appRegion } of targets) {
      const stackRegion = await resolveEventsRegion(
        reader,
        stackName,
        options.stackRegion,
        appRegion
      );
      const result = await diagnoseStack(backend, reader, stackName, stackRegion, options.run);
      results.push(result);
      if (options.json !== true) printDiagnosis(result);
    }
    if (options.json === true) process.stdout.write(`${stringifyJsonPayload(results)}\n`);
  } finally {
    awsClients.destroy();
  }
}

async function diagnoseStack(
  backend: S3StateBackend,
  reader: DeploymentEventsReader,
  stackName: string,
  region: string,
  runId: string | undefined
): Promise<StackDiagnosis> {
  const run = await selectRunToDiagnose(reader, stackName, region, runId);
  if (run === undefined) {
    return { stackName, region, result: 'no-failure', failures: [], sections: [] };
  }
  const source = createDiagnosisSourceReader(backend, region);
  const recorded: RecordedFailure[] = await source.failuresOf(stackName, run.events);
  const base = {
    stackName,
    region,
    runId: run.runId,
    ...(run.command !== undefined && { command: run.command }),
  };
  if (recorded.length === 0) {
    return { ...base, result: run.failed ? 'failed' : 'no-failure', failures: [], sections: [] };
  }

  // Nothing here resolves the template's secrets, so there are no values to mask.
  const mask = (text: string): string => text;
  const targets = recorded.flatMap((r) => (r.toDiagnose === undefined ? [] : [r.toDiagnose]));
  const sections: DiagnosisSection[] = [];
  const { diagnosed, end, omitted } =
    targets.length === 0
      ? { diagnosed: [], end: 'finished' as const, omitted: 0 }
      : await investigateFailures(targets, {
          region,
          mask,
          budgetMs: RESOURCE_LOOKUP_BUDGET_MS,
        });
  if (omitted > 0) {
    sections.push({
      source: 'Resources',
      lines: [`${omitted} more failed resource(s) were not looked up.`],
    });
  }
  if (end === 'timed-out') {
    sections.push({ source: 'Resources', lines: ['The lookup hit its time limit.'] });
  }

  const times = recorded.map((r) => r.failedAt).filter((at) => at > 0);
  if (end !== 'interrupted' && times.length > 0) {
    const principals = await source.principalsOf(stackName, run.events);
    const found: DiagnosisSection[] = [];
    const trailEnd = await withinDiagnosisBudget(
      { region, mask, budgetMs: CLOUDTRAIL_BUDGET_MS },
      (ctx) =>
        investigateCloudTrail(
          ctx,
          principals,
          {
            firstFailure: Math.min(...times),
            lastFailure: Math.max(...times),
            failed: recorded
              .flatMap(({ error, toDiagnose }) =>
                toDiagnose?.target.kind === 'custom-resource'
                  ? [error, toDiagnose.target.functionArn]
                  : [error]
              )
              .join('\n'),
          },
          (section) => found.push(section)
        )
    );
    sections.push(...found);
    if (trailEnd === 'timed-out') {
      sections.push({ source: 'CloudTrail', lines: ['The lookup hit its time limit.'] });
    }
  }

  return {
    ...base,
    result: 'failed',
    failures: recorded.map((r) => ({
      stackName: r.stackName,
      logicalId: r.logicalId,
      resourceType: r.resourceType,
      error: r.error,
      sections: diagnosed.find((d) => d.failure === r.toDiagnose)?.sections ?? [],
    })),
    sections,
  };
}

function printDiagnosis(diagnosis: StackDiagnosis): void {
  const logger = getLogger();
  const where = asIsMessage(
    `${cyan(displayStackName(diagnosis.stackName))} ${gray(`(${displayIdent(diagnosis.region)})`)}`
  );
  if (diagnosis.result === 'no-failure') {
    logger.info(
      safeMsg`${asIsMessage(green('✓'))} ${where}: ${diagnosis.runId === undefined ? 'the latest run' : 'this run'} has no failure to diagnose.`
    );
    return;
  }
  logger.info(
    safeMsg`${asIsMessage(red('✗'))} ${where}: ${shown(diagnosis.command ?? 'run')} ${asIsMessage(gray(shown(diagnosis.runId)))}`
  );
  if (diagnosis.failures.length === 0) {
    logger.info('  The run did not succeed, but it recorded no failed resource.');
  }
  for (const failure of diagnosis.failures) {
    const inStack =
      failure.stackName === diagnosis.stackName ? '' : ` in ${shown(failure.stackName)}`;
    logger.info(
      safeMsg`\n  ${asIsMessage(bold(shown(failure.logicalId)))} (${shown(failure.resourceType)})${inStack}\n` +
        safeMsg`    ${asIsMessage(red(shown(failure.error)))}`
    );
    for (const line of renderSections(failure.sections, '    ')) logger.info(line);
  }
  if (diagnosis.sections.length > 0) logger.info('');
  for (const line of renderSections(diagnosis.sections, '  ')) logger.info(line);
}

export function createDiagnoseCommand(): Command {
  const cmd = new Command('diagnose')
    .description(
      'Experimental. Find out why the last run of a stack failed: ECS task and container logs, ' +
        "custom resource handler logs, and failed calls by the stack's roles in CloudTrail"
    )
    .argument(
      '[stacks...]',
      'Stack names (physical CloudFormation names; auto-detected for single-stack apps)'
    )
    .option('--run <runId>', 'Diagnose this run instead of the last failed one')
    .option(
      '--stack-region <region>',
      'Disambiguate a stack with event history in multiple regions',
      parseStackRegion
    )
    .option('--json', 'Output as JSON', false)
    .action(withErrorHandling(diagnoseCommand));
  [...commonOptions, ...appOptions, ...stateOptions, ...contextOptions].forEach((opt) =>
    cmd.addOption(opt)
  );
  cmd.addOption(regionOption);
  return cmd;
}
