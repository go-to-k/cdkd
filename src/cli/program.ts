import { Command } from 'commander';

import { getCdkdVersion } from '../version.js';
import { guardStackRegionOptions } from './options.js';
import { setPasteableAwsProfile } from '../utils/pasteable-aws-profile.js';
import { setPasteableRunFlags, setPasteableVerbFlags } from '../utils/pasteable-run-context.js';
import {
  resolveS3ClientDefaults,
  setS3ClientDefaultsDebugLog,
} from '../utils/s3-client-defaults.js';
import { getLogger } from '../utils/logger.js';
import { handleError } from '../utils/error-handler.js';
import {
  addAwsEmulatorOptions,
  guardAwsEmulatorValues,
  markAwsEmulatorOptionsExperimental,
  prepareAwsEmulatorForCommand,
} from './aws-emulator.js';
import { setLocalCustomResourceRuntimeEnabled } from '../local/custom-resource-runtime-gate.js';

import { createBootstrapCommand } from './commands/bootstrap.js';
import { createSynthCommand } from './commands/synth.js';
import { createListCommand } from './commands/list.js';
import { createDeployCommand } from './commands/deploy.js';
import { createDiffCommand } from './commands/diff.js';
import { createScrubCommand } from './commands/scrub.js';
import { createDriftCommand } from './commands/drift.js';
import { createDestroyCommand } from './commands/destroy.js';
import { createRollbackCommand } from './commands/rollback.js';
import { createEventsCommand } from './commands/events.js';
import { createDiagnoseCommand } from './commands/diagnose.js';
import { createValidateCommand } from './commands/validate.js';
import { createGcCommand } from './commands/gc.js';
import { createOrphanCommand } from './commands/orphan.js';
import { createRefactorCommand } from './commands/refactor.js';
import { createPublishAssetsCommand } from './commands/publish-assets.js';
import { createForceUnlockCommand } from './commands/force-unlock.js';
import { createStateCommand } from './commands/state.js';
import { createImportCommand } from './commands/import.js';
import { createLocalCommand } from './commands/local-invoke.js';
import { createExportCommand } from './commands/export.js';

export function buildProgram(): Command {
  const program = new Command();

  program
    .name('cdkd')
    .description(
      'Drop-in CDK CLI for existing CDK apps - up to 15x faster deploys via direct AWS SDK calls instead of CloudFormation'
    )
    .version(getCdkdVersion());

  setS3ClientDefaultsDebugLog((message) => getLogger().debug(message));

  program.hook('preAction', async (_thisCommand, actionCommand) => {
    // Must run first: `--aws-emulator` drops profile, role and credential env before anything
    // below records or mirrors them.
    let activateAwsEmulator: (() => Promise<void>) | undefined;
    try {
      activateAwsEmulator = prepareAwsEmulatorForCommand(actionCommand);
    } catch (err) {
      handleError(err);
    }
    const { profile } = actionCommand.optsWithGlobals<{ profile?: string }>();
    setPasteableAwsProfile(profile);
    // Pasteable hints record only what was typed; env values reach a pasted command through the
    // same shell.
    const { stateBucket, roleArn } = actionCommand.optsWithGlobals<{
      stateBucket?: string;
      roleArn?: string;
    }>();
    const prefixFromCli = actionCommand.getOptionValueSourceWithGlobals('statePrefix') === 'cli';
    setPasteableRunFlags({
      profile,
      stateBucket,
      statePrefix: prefixFromCli
        ? actionCommand.optsWithGlobals<{ statePrefix?: string }>().statePrefix
        : undefined,
      roleArn: roleArn !== undefined,
      awsEmulator:
        actionCommand.getOptionValueSourceWithGlobals('awsEmulator') === 'cli'
          ? actionCommand.optsWithGlobals<{ awsEmulator?: string | true }>().awsEmulator
          : undefined,
    });
    if (profile !== undefined) {
      process.env['AWS_PROFILE'] = profile;
    }
    // Emulator wiring must precede every AWS client, the S3 probe below included.
    if (activateAwsEmulator !== undefined) {
      try {
        await activateAwsEmulator();
      } catch (err) {
        handleError(err);
      }
    }
    setLocalCustomResourceRuntimeEnabled(
      actionCommand.optsWithGlobals<{ localCustomResources?: boolean }>().localCustomResources !==
        false,
      actionCommand.parent?.parent
        ? `${actionCommand.parent.name()} ${actionCommand.name()}`
        : actionCommand.name()
    );
    // Must follow the AWS_PROFILE mirror: the S3 endpoint override and addressing_style can come
    // from the profile.
    await resolveS3ClientDefaults({ profile });
  });

  program.addCommand(createBootstrapCommand());
  program.addCommand(createSynthCommand());
  program.addCommand(createListCommand());
  program.addCommand(createDeployCommand());
  program.addCommand(createDiffCommand());
  program.addCommand(createDriftCommand());
  program.addCommand(createDestroyCommand());
  program.addCommand(createRollbackCommand());
  program.addCommand(createScrubCommand());
  program.addCommand(createEventsCommand());
  program.addCommand(createDiagnoseCommand());
  program.addCommand(createValidateCommand());
  program.addCommand(createGcCommand());
  program.addCommand(createOrphanCommand());
  program.addCommand(createRefactorCommand());
  program.addCommand(createImportCommand());
  program.addCommand(createPublishAssetsCommand());
  program.addCommand(createForceUnlockCommand());
  program.addCommand(createStateCommand());
  program.addCommand(createLocalCommand());
  program.addCommand(createExportCommand());

  guardStackRegionOptions(program);

  addAwsEmulatorOptions(program);
  markAwsEmulatorOptionsExperimental(program);
  guardAwsEmulatorValues(program);

  setPasteableVerbFlags(collectVerbFlags(program));

  return program;
}

function collectVerbFlags(program: Command): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  const walk = (cmd: Command, path: string): void => {
    for (const sub of cmd.commands) {
      const verb = `${path} ${sub.name()}`;
      map.set(
        verb,
        new Set(sub.options.map((o) => o.long).filter((l): l is string => l !== undefined))
      );
      walk(sub, verb);
    }
  };
  walk(program, 'cdkd');
  return map;
}
