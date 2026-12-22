import { isReceiver } from '../../../deployment/deploy-engine/signal-receiver.js';
import { readFileSync } from 'node:fs';
import {
  cdkdRemedy,
  commandHole,
  pasteableCommand,
  type CommandArg,
  proseQuoted,
} from '../../../utils/pasteable-command.js';
import { DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { getLogger } from '../../../utils/logger.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { confirmOrRefuse } from '../confirm-prompt.js';
import { isAwsCliLiteral } from '../../../provisioning/replacement-protection-advice.js';
import { S3StateBackend } from '../../../state/s3-state-backend.js';
import { AwsClients } from '../../../utils/aws-clients.js';
import { parseCfnTemplateWithFormat, type TemplateFormat } from '../../yaml-cfn.js';
import { withPasteableAwsProfile } from '../../../utils/pasteable-aws-profile.js';
import { quotedOrNotShown, quotedRegion, safeDetail } from './render.js';
import { fsReadErrorCause } from './stack-tree.js';
import { crossStackRefLine, scanCrossStackReferences } from './template-overlay.js';
import { ExportInterruptedError } from './interrupt-put-back.js';

/**
 * The aws CLI itself interprets `file://`, `https://`, `@=` and a leading `-`, even when
 * shell-safe.
 */
export function awsStackNameArg(value: string): CommandArg {
  return isAwsCliLiteral(value)
    ? { flag: '--stack-name', value, hole: 'stack-name' }
    : { flag: '--stack-name', hole: 'stack-name' };
}

/** Keep the template placeholder quoted: a bare `<...>` is shell redirection when pasted. */
export function phase2RetryCommand(cfnStackName: string): string {
  return pasteableCommand(withPasteableAwsProfile('aws cloudformation create-change-set'), [
    awsStackNameArg(cfnStackName),
    { literal: '--change-set-name cdkd-phase2-retry --change-set-type UPDATE' },
    { literal: "--template-body 'file://<full-template.json>'" },
  ]).command;
}

function regionListMember(region: string | undefined): string {
  return region === undefined ? '(legacy)' : quotedRegion(region);
}

export async function pickStackRegion(
  stateBackend: S3StateBackend,
  stackName: string,
  synthRegion: string | undefined,
  flag: string | undefined
): Promise<string> {
  const refs = (await stateBackend.listStacks()).filter((r) => r.stackName === stackName);
  if (refs.length === 0) {
    if (flag) return flag;
    if (synthRegion) return synthRegion;
    throw new Error(
      `No state found for stack ${quotedOrNotShown(stackName)}. Run ${proseQuoted(cdkdRemedy('cdkd state list'))} to see available stacks.`
    );
  }
  if (flag) {
    const found = refs.find((r) => r.region === flag);
    if (!found) {
      // Regions come from S3 key segments (plantable) or user input: quote before printing.
      const seen = refs.map((r) => regionListMember(r.region)).join(', ');
      throw new Error(
        `No state found for stack ${quotedOrNotShown(stackName)} in region ` +
          `${quotedOrNotShown(flag)}. Available regions: ${seen}.`
      );
    }
    return flag;
  }
  if (synthRegion) {
    const found = refs.find((r) => r.region === synthRegion);
    if (found) return synthRegion;
    // A sole region-tagged record in another region belongs to another deployment, not the pinned
    // stack.
    if (refs.length === 1 && refs[0]!.region !== undefined) {
      throw new Error(
        `No state found for stack ${quotedOrNotShown(stackName)} in region ` +
          `${quotedOrNotShown(synthRegion)} (the app's env.region). Its name has state in ` +
          `${regionListMember(refs[0]!.region)}, another deployment; pass --stack-region to select it.`
      );
    }
  }
  if (refs.length === 1) {
    return refs[0]!.region ?? synthRegion ?? '';
  }
  const regions = refs.map((r) => regionListMember(r.region)).join(', ');
  throw new Error(
    `Stack ${quotedOrNotShown(stackName)} has state in multiple regions: ${regions}. ` +
      `Re-run with --stack-region ${commandHole('region')} to disambiguate.`
  );
}

export function parseTemplateFile(path: string): {
  template: Record<string, unknown>;
  format: TemplateFormat;
} {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf-8');
  } catch (err) {
    throw new Error(
      // Only the fs error code: its message repeats the raw path.
      `Failed to read template file ${quotedOrNotShown(path)}: ${fsReadErrorCause(err)}`
    );
  }
  try {
    const { template, format } = parseCfnTemplateWithFormat(raw);
    return { template, format };
  } catch (err) {
    throw new Error(
      `Template file ${quotedOrNotShown(path)} is not a valid CloudFormation template. ` +
        `cdkd export accepts JSON and YAML (YAML via a CFn-aware codec that ` +
        `preserves !Ref / !GetAtt / !Sub shorthand). Cause: ${safeDetail(err)}`
    );
  }
}

export async function assertCfnStackAbsent(
  cfnClient: AwsClients['cloudFormation'],
  stackName: string,
  cdkdStackName?: string
): Promise<void> {
  try {
    const resp = await cfnClient.send(new DescribeStacksCommand({ StackName: stackName }));
    const stack = resp.Stacks?.[0];
    if (!stack) return;
    // The exported stack's own signal receiver has the same name and is deleted before the IMPORT.
    if (
      stackName === cdkdStackName &&
      stack.StackStatus !== 'DELETE_COMPLETE' &&
      isReceiver(stack)
    ) {
      return;
    }
    throw new Error(
      `CloudFormation stack ${quotedOrNotShown(stackName)} already exists ` +
        `(status: ${stack.StackStatus ?? 'unknown'}). cdkd export ` +
        `only creates new stacks via IMPORT — delete or rename the existing stack first, ` +
        `or pass --cfn-stack-name to choose a different name.`
    );
  } catch (err) {
    const msg = describeAwsFailure(err).detail;
    if (/does not exist/i.test(msg)) {
      return;
    }
    throw err;
  }
}

export function refuseTransientContextIfUnsafe(options: {
  context?: string[];
  acceptTransientContext: boolean;
}): void {
  const overrides = options.context ?? [];
  if (overrides.length === 0) return;

  if (!options.acceptTransientContext) {
    const indented = overrides.map((v) => `    -c ${quotedOrNotShown(v)}`).join('\n');
    throw new Error(
      `Refusing to export: ${overrides.length} CLI context override(s) supplied via -c are ` +
        `not persisted to cdk.json / cdk.context.json, so subsequent \`cdk deploy\` ` +
        `invocations will synthesize a different template and CFn will see drift or ` +
        `replace resources.\n\n` +
        `Supplied:\n${indented}\n\n` +
        `Choose one:\n` +
        `  (recommended) Move these values into cdk.json's "context": { ... } field, then re-run\n` +
        `                ${cdkdRemedy('cdkd export')} without -c. CDK CLI reads cdk.json on every synth, so they\n` +
        `                will be picked up automatically.\n` +
        `  (escape)      Pass --accept-transient-context to proceed. You will then need to\n` +
        `                pass the SAME -c flags to every future \`cdk deploy\` for this stack.`
    );
  }

  const logger = getLogger();
  logger.warn(
    `--accept-transient-context: ${overrides.length} CLI context override(s) will not be ` +
      `persisted to cdk.json / cdk.context.json. Remember to pass the same -c flags to every ` +
      `future \`cdk deploy\` for this stack, or move them to cdk.json before then.`
  );
  for (const v of overrides) {
    logger.warn(`  -c ${quotedOrNotShown(v)}`);
  }
}

export function printNextSteps(args: {
  cfnStackName: string;
  cdkStackName: string;
  contextOverrides: string[];
}): void {
  const logger = getLogger();
  const cdkCommand = (verb: string): string =>
    pasteableCommand(verb, [
      { value: args.cdkStackName, hole: 'stack' },
      ...args.contextOverrides.map((v) => ({ flag: '-c', value: v, hole: 'context' })),
    ]).command;
  logger.info('');
  logger.info('Next steps — manage the stack with CDK CLI from now on:');
  logger.info(`  ${cdkCommand('cdk diff')}    # verify synth matches what CFn now holds`);
  logger.info(`  ${cdkCommand('cdk deploy')}  # subsequent updates`);
  if (args.contextOverrides.length > 0) {
    logger.info('');
    logger.info(
      '  NOTE: the -c flags above were captured from this export run. They MUST be ' +
        'passed on every future cdk invocation, or moved into cdk.json\'s "context" field.'
    );
  }
  logger.info('');
}

/** Call only inside `if (!options.yes)`: `confirmOrRefuse` refuses non-interactive runs. */
export async function confirmPrompt(prompt: string): Promise<boolean> {
  try {
    return await confirmOrRefuse(prompt, {
      refusal:
        'The cdkd export confirmation prompt cannot run in a non-interactive ' +
        'environment. Pass -y / --yes to confirm, or run the command from a real ' +
        'terminal.',
    });
  } catch (err) {
    // At a terminal prompt readline takes Ctrl-C itself (no SIGINT) and rejects with AbortError.
    if (err instanceof Error && err.name === 'AbortError') {
      throw new ExportInterruptedError(
        'Interrupted at the confirmation prompt: no IMPORT change set was created; ' +
          'CloudFormation and cdkd state are unchanged.'
      );
    }
    throw err;
  }
}

export function reportCrossStackReferences(
  allSynthStacks: Array<{ stackName: string; template: unknown }>,
  exportingStackName: string,
  strictCrossStack: boolean
): void {
  if (allSynthStacks.length === 0) return;
  const crossRefs = scanCrossStackReferences(allSynthStacks, exportingStackName);
  if (crossRefs.length === 0) return;
  const lines = crossRefs.map((r) => crossStackRefLine(r, exportingStackName));
  if (strictCrossStack) {
    throw new Error(
      `Refusing to export: ${crossRefs.length} cross-stack reference(s) to ` +
        `${quotedOrNotShown(exportingStackName)} found in sibling stacks. After migration, those ` +
        `references depend on the CloudFormation fallback (the migrated stack's ` +
        `outputs live in CFn; cdkd resolves them via DescribeStacks after the ` +
        `cdkd-state miss), and consumers deployed with --no-cfn-fallback break. ` +
        `Migrate consumers first, or remove the references, or drop ` +
        `--strict-cross-stack to proceed with a warning:\n` +
        lines.join('\n')
    );
  }
  const logger = getLogger();
  logger.warn(
    safeMsg`${crossRefs.length} cross-stack reference(s) to ${quotedOrNotShown(exportingStackName)} from sibling stacks. After the migration those consumers resolve this stack's outputs via the CloudFormation fallback (weak reference; the outputs now live in CFn) — they break only when deployed with --no-cfn-fallback. Migrate consumers from the leaves up if you rely on cdkd-state-only resolution.`
  );
  for (const line of lines) logger.warn(line);
}
