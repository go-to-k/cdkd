import { Option, type Command } from 'commander';
import { cdkdHostSynthesizer } from './local-host-synthesizer.js';
import {
  createLocalStartMicrovmCommand as createCdkLocalStartMicrovmCommand,
  getEmbedConfig,
} from 'cdk-local';
import { cdkdExtraStateProviders } from './local-state-source.js';
import { adoptRegionFlag } from '../region-options.js';

export function createLocalStartMicrovmCommand(): Command {
  const cmd: Command = createCdkLocalStartMicrovmCommand({
    embedConfig: getEmbedConfig(),
    extraStateProviders: cdkdExtraStateProviders,
    synthesizer: cdkdHostSynthesizer(() =>
      cmd.opts<{ stateBucket?: string; verbose?: boolean; roleArn?: string }>()
    ),
  });

  cmd.addOption(
    new Option(
      '--from-state',
      "Read cdkd's S3 state for the target stack and substitute Ref / Fn::GetAtt / Fn::Sub / " +
        'Fn::ImportValue / Fn::GetStackOutput intrinsics in the MicroVM image environment variables. ' +
        'Mutually exclusive with --from-cfn-stack.'
    ).default(false)
  );
  cmd.addOption(
    new Option(
      '--state-bucket <bucket>',
      'S3 bucket for --from-state. Falls back to CDKD_STATE_BUCKET env or cdk.json context.cdkd.stateBucket. ' +
        'Also receives the transient upload of a CloudFormation-macro template too large to expand inline.'
    )
  );
  cmd.addOption(
    new Option('--state-prefix <prefix>', 'S3 key prefix for --from-state state files.').default(
      'cdkd'
    )
  );

  return adoptRegionFlag(cmd);
}
