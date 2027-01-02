import {
  DescribeStacksCommand,
  GetTemplateCommand,
  UpdateStackCommand,
  waitUntilStackUpdateComplete,
} from '@aws-sdk/client-cloudformation';
import { cdkdRemedy } from '../../../utils/pasteable-command.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { getLogger } from '../../../utils/logger.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { confirmOrRefuse } from '../confirm-prompt.js';
import { throwIfInterruptHeld } from '../../../state/lock-interrupt-guard.js';
import { STABLE_TERMINAL_STATUSES } from '../../cfn-stack-states.js';
import { MIGRATE_TMP_PREFIX } from '../../upload-cfn-template.js';
import type { TemplateFormat } from '../../yaml-cfn.js';
import {
  TEMPLATE_BODY_LIMIT,
  TEMPLATE_URL_LIMIT,
  type RetireCloudFormationStackOptions,
  type CloudFormationRetirementPreparation,
} from './types.js';
import { MANUAL_RETIREMENT_ROUTE, RetainUpdateFailedError } from './failure-text.js';
import {
  uploadTemplateForUpdateStack,
  injectRetainPolicies,
  templateContainsNestedStackRows,
  injectRetainPoliciesRecursive,
  RecursiveRetainInjectionError,
} from './retain-injection.js';
import { getCloudFormationResourceTree } from './resource-tree.js';

async function drainTemplateUploads(
  cleanups: readonly (() => Promise<void>)[],
  stateBucket: string,
  labels: { what: string; when?: string }
): Promise<void> {
  const logger = getLogger();
  for (const cleanup of cleanups) {
    try {
      await cleanup();
    } catch (cleanupErr) {
      const msg = describeAwsFailure(cleanupErr).detail;
      logger.warn(
        `Failed to delete ${labels.what} from '${stateBucket}'${labels.when ? ` ${labels.when}` : ''}. ` +
          `Clean up manually under prefix '${MIGRATE_TMP_PREFIX}/'. Cause: ${msg}`
      );
    }
  }
}

/**
 * Run the Retain update before writing state: it can REPLACE resources, so physical ids must be
 * re-read afterwards.
 */
export async function prepareCloudFormationStackRetirement(
  options: RetireCloudFormationStackOptions
): Promise<CloudFormationRetirementPreparation> {
  const logger = getLogger();
  const { cfnStackName, cfnClient, yes, stateBucket, s3ClientOpts, resourceTree } = options;

  if (resourceTree && resourceTree.stackName !== cfnStackName) {
    throw new Error(
      `prepareCloudFormationStackRetirement: caller-supplied resourceTree.stackName='${resourceTree.stackName}' ` +
        `does not match cfnStackName='${cfnStackName}'. The tree's root must be the stack being retired.`
    );
  }

  logger.info(`[1/4] Inspecting CloudFormation stack '${cfnStackName}'...`);
  const desc = await cfnClient.send(new DescribeStacksCommand({ StackName: cfnStackName }));
  const stack = desc.Stacks?.[0];
  if (!stack) {
    throw new Error(`CloudFormation stack '${cfnStackName}' not found.`);
  }
  const status = stack.StackStatus ?? '';
  if (!STABLE_TERMINAL_STATUSES.has(status)) {
    throw new Error(
      `CloudFormation stack '${cfnStackName}' is in status '${status}', ` +
        `which is not a stable terminal state. Wait for the stack to settle ` +
        `(or roll back) before retiring it.`
    );
  }
  const capabilities = stack.Capabilities ?? [];

  const tpl = await cfnClient.send(
    new GetTemplateCommand({ StackName: cfnStackName, TemplateStage: 'Original' })
  );
  if (!tpl.TemplateBody) {
    throw new Error(`GetTemplate returned no body for '${cfnStackName}'.`);
  }
  const nestedCleanups: (() => Promise<void>)[] = [];
  const hasNestedChildren = templateContainsNestedStackRows(tpl.TemplateBody);
  let newBody: string;
  let modified: boolean;
  let format: TemplateFormat;
  if (hasNestedChildren) {
    const tree = resourceTree ?? (await getCloudFormationResourceTree(cfnStackName, cfnClient));
    try {
      const recursive = await injectRetainPoliciesRecursive(tpl.TemplateBody, cfnStackName, tree, {
        cfnClient,
        stateBucket,
        ...(s3ClientOpts && { s3ClientOpts }),
      });
      newBody = recursive.body;
      modified = recursive.modified;
      format = recursive.format;
      nestedCleanups.push(...recursive.cleanups);
    } catch (err) {
      if (err instanceof RecursiveRetainInjectionError) {
        await drainTemplateUploads(err.cleanups, stateBucket, {
          what: 'partial nested-template upload',
          when: 'during error recovery',
        });
      }
      throw err;
    }
  } else {
    ({ body: newBody, modified, format } = injectRetainPolicies(tpl.TemplateBody, cfnStackName));
  }

  if (!yes) {
    // Drain uploads unless proceeding: `confirmPrompt` also throws on non-interactive stdin.
    let proceed = false;
    try {
      proceed = await confirmPrompt(
        `Set DeletionPolicy=Retain and UpdateReplacePolicy=Retain on every resource in ` +
          safeMsg`CloudFormation stack '${cfnStackName}', and delete the stack once cdkd state ` +
          `is written? AWS resources will NOT be deleted.`
      );
    } finally {
      if (!proceed) {
        await drainTemplateUploads(nestedCleanups, stateBucket, {
          what: 'temporary nested-template upload',
          when: 'during cancel cleanup',
        });
      }
    }
    if (!proceed) {
      logger.info(
        'CloudFormation stack retirement cancelled. The stack is unchanged and will not be deleted.'
      );
      return { outcome: 'cancelled' };
    }
  }

  let templateUpdated = false;
  if (!modified) {
    logger.info(`[2/4] Template already has Retain on every resource — skipping UpdateStack.`);
    await drainTemplateUploads(nestedCleanups, stateBucket, {
      what: 'temporary nested-template upload',
    });
  } else {
    logger.info(`[2/4] Injected DeletionPolicy=Retain and UpdateReplacePolicy=Retain.`);
    if (newBody.length > TEMPLATE_URL_LIMIT) {
      throw new Error(
        `Modified template is ${newBody.length} bytes, exceeds the ` +
          `CloudFormation UpdateStack TemplateURL limit (${TEMPLATE_URL_LIMIT}). ` +
          `cdkd state has not been written; shrink or split the template and retry. ` +
          MANUAL_RETIREMENT_ROUTE
      );
    }
    type UpdateInput = { TemplateBody: string } | { TemplateURL: string };
    let updateInput: UpdateInput;
    let s3Cleanup: (() => Promise<void>) | undefined;
    if (newBody.length <= TEMPLATE_BODY_LIMIT) {
      updateInput = { TemplateBody: newBody };
    } else {
      logger.info(
        `  Template is ${newBody.length} bytes (over ${TEMPLATE_BODY_LIMIT} inline limit) — ` +
          `uploading to state bucket '${stateBucket}'.`
      );
      const uploaded = await uploadTemplateForUpdateStack({
        bucket: stateBucket,
        body: newBody,
        cfnStackName,
        format,
        ...(s3ClientOpts && { s3ClientOpts }),
      });
      updateInput = { TemplateURL: uploaded.url };
      s3Cleanup = uploaded.cleanup;
    }
    try {
      throwIfInterruptHeld('The CloudFormation stack was not changed, and nothing was imported.');
      logger.info(`[3/4] Updating CloudFormation stack with Retain policies...`);
      let updateRan = false;
      try {
        // `UsePreviousValue` keeps CFn from using parameter defaults, which may be missing or
        // differ from current values.
        const previousParameters = (stack.Parameters ?? []).map((p) => ({
          ParameterKey: p.ParameterKey,
          UsePreviousValue: true,
        }));
        await cfnClient.send(
          new UpdateStackCommand({
            StackName: cfnStackName,
            ...updateInput,
            Capabilities: capabilities,
            ...(previousParameters.length > 0 && { Parameters: previousParameters }),
          })
        );
        updateRan = true;
      } catch (err) {
        const msg = describeAwsFailure(err).detail;
        if (/No updates are to be performed/i.test(msg)) {
          logger.info(`  CloudFormation reports no updates needed.`);
        } else {
          throw new RetainUpdateFailedError(cfnStackName, 'rejected', err);
        }
      }
      if (updateRan) {
        try {
          await waitUntilStackUpdateComplete(
            { client: cfnClient, maxWaitTime: 1800, minDelay: 5, maxDelay: 10 },
            { StackName: cfnStackName }
          );
        } catch (err) {
          throw new RetainUpdateFailedError(cfnStackName, 'unfinished', err);
        }
        templateUpdated = true;
      }
    } finally {
      await drainTemplateUploads(
        [...(s3Cleanup ? [s3Cleanup] : []), ...nestedCleanups],
        stateBucket,
        {
          what: 'temporary template upload',
        }
      );
    }
  }

  return { outcome: 'ready', templateUpdated };
}

export async function confirmPrompt(prompt: string): Promise<boolean> {
  return confirmOrRefuse(prompt, {
    refusal:
      'The CloudFormation stack retirement confirmation prompt cannot run in a ' +
      'non-interactive environment. Pass -y / --yes on ' +
      `${cdkdRemedy('cdkd import', '--migrate-from-cloudformation')}. ` +
      'Alternatively, run it from a real terminal. ' +
      'Nothing has been written yet: cdkd state and the CloudFormation stack are ' +
      'unchanged, so re-running with -y / --yes is the whole recovery.',
  });
}
