import { resolveApp } from '../config-loader.js';
import { parseContextOptions } from '../options.js';
import { describeStack, renderNoStackMatch } from '../stack-matcher.js';
import type { StackInfo } from '../../synthesis/assembly-reader.js';
import { synthesisStatusMessage, Synthesizer } from '../../synthesis/synthesizer.js';
import { CdkdError } from '../../utils/error-handler.js';
import { getLogger } from '../../utils/logger.js';

export interface SoleAppStackOptions {
  app?: string;
  output?: string;
  region?: string;
  profile?: string;
  context?: string[];
  lookups?: boolean;
}

/**
 * The stack a history command reads when none is named. It comes from the app, not the state
 * bucket: the bucket spans every app, and a rolled-back first deploy leaves no state record.
 */
export async function soleAppStack(options: SoleAppStackOptions): Promise<StackInfo> {
  const app = resolveApp(options.app);
  if (!app) {
    throw new CdkdError(
      'No stack name given, and no app to find it from. ' +
        'Name the stack, or use --app, set CDKD_APP env var, or add "app" to cdk.json',
      'NO_STACK_SELECTED'
    );
  }
  getLogger().info(synthesisStatusMessage(app, 'Synthesizing CDK app to find its stack...'));
  // An app may read its region from these, as it does under deploy.
  if (options.region) {
    process.env['AWS_REGION'] = options.region;
    process.env['AWS_DEFAULT_REGION'] = options.region;
  }
  const context = parseContextOptions(options.context);
  const { stacks } = await new Synthesizer().synthesize({
    app,
    output: options.output || 'cdk.out',
    ...(options.region && { region: options.region }),
    ...(options.profile && { profile: options.profile }),
    ...(Object.keys(context).length > 0 && { context }),
    ...(options.lookups !== undefined && { lookups: options.lookups }),
    // Only the stack's name and region are read, so neither may stop the command.
    deferMacroExpansion: true,
    failedLookupsCheckedByCaller: true,
  });
  const [stack, ...others] = stacks;
  if (stack === undefined) {
    throw new CdkdError(renderNoStackMatch([], stacks), 'NO_STACK_SELECTED');
  }
  if (others.length > 0) {
    throw new CdkdError(
      `Multiple stacks found: ${stacks.map(describeStack).join(', ')}. ` +
        `Specify a stack by its physical CloudFormation name`,
      'NO_STACK_SELECTED'
    );
  }
  return stack;
}
