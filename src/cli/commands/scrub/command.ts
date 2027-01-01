import { parseContextOptions } from '../../options.js';
import { getLogger } from '../../../utils/logger.js';
import {
  Synthesizer,
  synthesisStatusMessage,
  type SynthesisOptions,
} from '../../../synthesis/synthesizer.js';
import { refuseFailedLookups } from '../../../synthesis/failed-lookups.js';
import { StageLoadError } from '../../../synthesis/failed-stages.js';
import { S3StateBackend } from '../../../state/s3-state-backend.js';
import { LockManager } from '../../../state/lock-manager.js';
import type { LockRecoveryContext } from '../../../state/lock-contention-message.js';
import { setAwsClients, AwsClients } from '../../../utils/aws-clients.js';
import { applyRoleArnIfSet } from '../../../utils/role-arn.js';
import {
  exportInferredRegionForSdk,
  foldRegionOption,
  legacyStateBucketFallbackRegion,
  resolveEffectiveRegion,
} from '../../region-options.js';
import { resolveApp, resolveStateBucketWithDefault } from '../../config-loader.js';
import { matchStacks, describeStack, renderNoStackMatch } from '../../stack-matcher.js';
import { displayStackName, safeMsg } from '../../../utils/display-safe.js';
import type { AssemblyStack } from '../../../synthesis/assembly-reader.js';
import { ScrubRefusalError } from './errors.js';
import { nestedStackPatternHint } from './nested.js';
import { runScrubTargets } from './command-loop.js';
import { orderScrubTargets } from './cross-stack-refusals.js';

export interface ScrubOptions {
  app?: string;
  output: string;
  stateBucket?: string;
  statePrefix: string;
  stack?: string;
  all?: boolean;
  dryRun?: boolean;
  fail?: boolean;
  purgeHistory?: boolean;
  maskUnpositioned?: boolean;
  yes?: boolean;
  region?: string;
  profile?: string;
  roleArn?: string;
  verbose: boolean;
  context?: string[];
  lookups?: boolean;
}

export async function scrubCommand(stacks: string[], options: ScrubOptions): Promise<void> {
  const logger = getLogger();
  if (options.verbose) logger.setLevel('debug');
  foldRegionOption(options);
  await applyRoleArnIfSet({ roleArn: options.roleArn, region: options.region });

  const app = resolveApp(options.app);
  if (!app) {
    throw new Error(
      'CDK app is required (scrub needs the template to identify secret references). ' +
        'Pass --app, set CDKD_APP, or add "app" to cdk.json.'
    );
  }

  const effectiveRegion = await resolveEffectiveRegion(options);
  exportInferredRegionForSdk(effectiveRegion);
  const region = effectiveRegion.region;
  const stateBucket = await resolveStateBucketWithDefault(
    options.stateBucket,
    region,
    legacyStateBucketFallbackRegion(effectiveRegion)
  );

  const awsClients = new AwsClients({
    region: effectiveRegion.region,
    ...(options.profile && { profile: options.profile }),
  });
  setAwsClients(awsClients);

  logger.info(synthesisStatusMessage(app, 'Synthesizing CDK app...'));
  const synthesizer = new Synthesizer();
  const context = parseContextOptions(options.context);
  const synthOptions: SynthesisOptions = {
    app,
    output: options.output,
    ...(options.region && { region: options.region }),
    ...(options.profile && { profile: options.profile }),
    ...(Object.keys(context).length > 0 && { context }),
    ...(options.lookups !== undefined && { lookups: options.lookups }),
    stateBucket,
    deferMacroExpansion: true,
    failedLookupsCheckedByCaller: true,
  };
  let result: Awaited<ReturnType<typeof synthesizer.synthesize>>;
  try {
    result = await synthesizer.synthesize(synthOptions);
  } catch (error) {
    if (error instanceof StageLoadError) {
      throw new ScrubRefusalError(error.message, 'SCRUB_STAGE_LOAD_FAILED');
    }
    throw error;
  }
  const allStacks = result.stacks;

  const stackPatterns = stacks.length > 0 ? stacks : options.stack ? [options.stack] : [];
  if (allStacks.length === 0) {
    throw new Error(renderNoStackMatch(stackPatterns, allStacks));
  }
  let targetStacks: AssemblyStack[];
  if (options.all) {
    targetStacks = allStacks;
  } else if (stackPatterns.length > 0) {
    targetStacks = matchStacks(allStacks, stackPatterns, { dedupe: 'identity' });
  } else if (allStacks.length === 1) {
    targetStacks = allStacks;
  } else {
    throw new Error(
      `Multiple stacks found: ${allStacks.map(describeStack).join(', ')}. ` +
        `Specify stack name(s) or use --all`
    );
  }
  if (targetStacks.length === 0) {
    const nestedSpellings = stackPatterns.filter((p) => p.includes('~'));
    const nestedHint =
      nestedSpellings.length > 0 ? ` ${nestedStackPatternHint(nestedSpellings)}` : '';
    throw new Error(`${renderNoStackMatch(stackPatterns, allStacks)}${nestedHint}`);
  }
  const unmatchedNested = stackPatterns.filter(
    (p) => p.includes('~') && matchStacks(allStacks, [p]).length === 0
  );
  if (unmatchedNested.length > 0) {
    logger.warn(
      safeMsg`${unmatchedNested.map((p) => displayStackName(p)).join(', ')} matched no stack and was NOT scrubbed. ${nestedStackPatternHint(unmatchedNested)}`
    );
  }
  refuseFailedLookups(targetStacks, allStacks, result.failedLookups);

  await synthesizer.expandMacrosForStacks(targetStacks, synthOptions);

  targetStacks = orderScrubTargets(targetStacks);

  const stateConfig = { bucket: stateBucket, prefix: options.statePrefix };
  const refusalRecovery: LockRecoveryContext = {
    profile: options.profile,
    stateBucket,
    statePrefix: options.statePrefix,
  };
  const stateS3 = new AwsClients({
    region,
    ...(options.profile && { profile: options.profile }),
  });
  const stateBackend = new S3StateBackend(stateS3.s3, stateConfig, {
    region,
    ...(options.profile && { profile: options.profile }),
  });
  const lockManager = new LockManager(stateS3.s3, stateConfig);
  await runScrubTargets({
    options,
    logger,
    effectiveRegion,
    region,
    stateBucket,
    allStacks,
    targetStacks,
    refusalRecovery,
    stateS3,
    stateBackend,
    lockManager,
  });
}
