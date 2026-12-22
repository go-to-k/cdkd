import { Command, Option } from 'commander';
import { withErrorHandling, LocalStartServiceError } from '../../utils/error-handler.js';
import { cdkdHostSynthesizer } from './local-host-synthesizer.js';
import { listTargets, getEmbedConfig } from 'cdk-local';
import {
  addCommonEcsServiceOptions,
  addStartServiceSpecificOptions,
  runEcsServiceEmulator,
  type EcsServiceEmulatorOptions,
  type EmulatorStrategy,
  type ServiceBoot,
} from './ecs-service-emulator.js';
import { cdkdExtraStateProviders } from './local-state-source.js';
import { adoptRegionFlag } from '../region-options.js';

export interface LocalStartServiceOptions extends EcsServiceEmulatorOptions {
  fromState: boolean;
  stateBucket?: string;
  statePrefix: string;
}

export function serviceStrategy(): EmulatorStrategy {
  return {
    pickEntries: (stacks) => listTargets(stacks).ecsServices,
    pickerMessage: 'Select one or more ECS services to run',
    pickerNoun: 'ECS services',
    onMissing: () =>
      new LocalStartServiceError(
        `${getEmbedConfig().cliName} start-service requires at least one <target>. ` +
          "Pass one or more service paths like 'Stack/Orders' 'Stack/Frontend', " +
          'or run it in a TTY to pick interactively.'
      ),
    resolveBoots: (_stacks, chosenTargets) => ({
      boots: chosenTargets.map((target): ServiceBoot => ({ target })),
      warnings: [],
    }),
    lbPortOverrides: {},
    supportsWatch: true,
  };
}

export function createLocalStartServiceCommand(): Command {
  // Do not call `setEmbedConfig` here: it would reset cdkd's branding to cdk-local's `cdkl`
  // defaults.
  const cmd = new Command('start-service')
    .description(
      'Run one or more AWS::ECS::Service resources locally as a long-running emulator. Spins up ' +
        'DesiredCount task replicas per service (clamped by --max-tasks) using the same per-task ' +
        'docker network + metadata sidecar pattern as `cdkd local run-task`, then keeps each ' +
        'replica running and restarts it on exit per --restart-policy. ^C tears every replica + ' +
        'sidecar + network down. Each <target> accepts a CDK display path (MyStack/MyService) ' +
        'or stack-qualified logical ID (MyStack:MyServiceXYZ); single-stack apps may omit the ' +
        'stack prefix. When two or more <target>s are supplied, every service is booted into a ' +
        'shared Cloud Map / Service Connect registry so peer services discover each other via ' +
        'docker --add-host overlay. Omit <targets> in an interactive terminal to ' +
        'multi-select the ECS services from a list.'
    )
    .argument(
      '[targets...]',
      'One or more CDK display paths or stack-qualified logical IDs of the AWS::ECS::Service resources to run (omit to multi-select interactively in a TTY)'
    )
    .addOption(
      new Option(
        '--from-state',
        "Read cdkd's S3 state for the target stack and substitute Ref / Fn::GetAtt / Fn::Sub / " +
          'Fn::ImportValue / Fn::GetStackOutput intrinsics in container images, environment ' +
          'variables, secrets, role ARNs, and volumes. Mutually exclusive with --from-cfn-stack.'
      ).default(false)
    )
    .addOption(
      new Option(
        '--state-bucket <bucket>',
        'S3 bucket for --from-state. Falls back to CDKD_STATE_BUCKET env or cdk.json context.cdkd.stateBucket. ' +
          'Also receives the transient upload of a CloudFormation-macro template too large to expand inline.'
      )
    )
    .addOption(
      new Option('--state-prefix <prefix>', 'S3 key prefix for --from-state state files.').default(
        'cdkd'
      )
    )
    .action(
      withErrorHandling(async (targets: string[], options: LocalStartServiceOptions) => {
        await runEcsServiceEmulator(
          targets,
          options,
          serviceStrategy(),
          cdkdExtraStateProviders,
          cdkdHostSynthesizer(() => options)
        );
      })
    );

  addStartServiceSpecificOptions(cmd);
  // `adoptRegionFlag` must wrap last, after cdk-local's `--region` has been added.
  return adoptRegionFlag(addCommonEcsServiceOptions(cmd));
}
