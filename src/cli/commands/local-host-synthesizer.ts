import type { CdkAppSynthesizer } from 'cdk-local';
import { expandNestedStacks } from 'cdk-local/internal';
import { refuseFailedLookups } from '../../synthesis/failed-lookups.js';
import { Synthesizer } from '../../synthesis/synthesizer.js';
import {
  getAssumedRoleCredentials,
  setAssumedRoleCredentials,
} from '../../utils/aws-client-defaults.js';
import { getLogger } from '../../utils/logger.js';

/**
 * Do not use applyRoleArnIfSet: run before cdk-local's, it makes cdk-local forward the role into
 * the container as the caller's credentials.
 */
export function cdkdHostSynthesizer(
  readOptions: () => {
    stateBucket?: string | undefined;
    verbose?: boolean | undefined;
    roleArn?: string | undefined;
  }
): CdkAppSynthesizer {
  return {
    synthesize: async (opts) => {
      const { stateBucket, verbose, roleArn } = readOptions();
      if (verbose === true) getLogger().setLevel('debug');
      if ((roleArn || process.env['CDKD_ROLE_ARN']) && getAssumedRoleCredentials() === undefined) {
        publishAssumedRoleFromEnv();
      }
      const { stacks, failedLookups } = await new Synthesizer().synthesize({
        ...opts,
        ...(stateBucket !== undefined && { stateBucket }),
        ...(opts.profile !== undefined && { macroExpandS3ClientOpts: { profile: opts.profile } }),
        failedLookupsCheckedByCaller: true,
      });
      return {
        stacks,
        checkSelectedStacks: (stackNames) =>
          refuseFailedLookups(
            stacks.filter((stack) => stackNames.includes(stack.stackName)),
            stacks,
            failedLookups
          ),
      };
    },
  };
}

function publishAssumedRoleFromEnv(): void {
  // cdkd-local-env-identity: read only, and only when `--role-arn` is set, so
  // the triple is the role cdk-local just assumed; it goes to cdkd's own
  // clients (channel 1), never into a container.
  const accessKeyId = process.env['AWS_ACCESS_KEY_ID'];
  const secretAccessKey = process.env['AWS_SECRET_ACCESS_KEY'];
  const sessionToken = process.env['AWS_SESSION_TOKEN'];
  if (!accessKeyId || !secretAccessKey || !sessionToken) {
    throw new Error(
      '--role-arn was given, but the assumed role left no session credentials in the environment; refusing to synthesize as another identity.'
    );
  }
  setAssumedRoleCredentials({ accessKeyId, secretAccessKey, sessionToken });
}

export function localCommandSynthesizer(): Pick<Synthesizer, 'synthesize'> {
  const synthesizer = new Synthesizer();
  return {
    synthesize: async (options) => {
      const result = await synthesizer.synthesize(options);
      return { ...result, stacks: expandNestedStacks(result.stacks) };
    },
  };
}
