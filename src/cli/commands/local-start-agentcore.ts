import { Option, type Command } from 'commander';
import { cdkdHostSynthesizer } from './local-host-synthesizer.js';
import {
  createLocalStartAgentCoreCommand as createCdkLocalStartAgentCoreCommand,
  getEmbedConfig,
} from 'cdk-local';
import { cdkdExtraStateProviders } from './local-state-source.js';
import { adoptRegionFlag } from '../region-options.js';

/** cdk-local's factory calls `setEmbedConfig`: pass cdkd's config or branding resets to `cdkl`. */
export function createLocalStartAgentCoreCommand(): Command {
  const cmd: Command = createCdkLocalStartAgentCoreCommand({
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
        'Fn::ImportValue / Fn::GetStackOutput intrinsics in the AgentCore runtime container image ' +
        'and environment variables. Mutually exclusive with --from-cfn-stack.'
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

  // Commander adds no negation for optional-value options; register after the positive form so
  // absent stays `undefined`.
  cmd.addOption(
    new Option(
      '--no-assume-role',
      'Explicitly opt out of assuming the deployed execution role: forward your ambient AWS ' +
        'credentials (or the --profile overlay) unchanged, and suppress the "re-run with ' +
        '--assume-role" hint that omitting the flag prints when deployed state is loaded.'
    )
  );

  return adoptRegionFlag(cmd);
}
