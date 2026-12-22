import type { EventBridgeRuleProvider, RuleTarget } from '../eventbridge-rule-provider.js';
import {
  PutRuleCommand,
  PutTargetsCommand,
  RemoveTargetsCommand,
  DeleteRuleCommand,
  DescribeRuleCommand,
  ListTargetsByRuleCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-eventbridge';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import type { ResourceCreateResult, CreateContext } from '../../../types/resource.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import {
  hasErrorName,
  nameHeldBefore,
  skippedCleanupText,
  type NameHeldBefore,
} from '../create-ownership.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { continueAfterDeadline } from '../../../deployment/resource-deadline.js';

export function createPreflight(
  this: EventBridgeRuleProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): { desiredTags: ReturnType<typeof refuseMalformedDesiredTags> } {
  const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
  return { desiredTags };
}

export async function create(
  this: EventBridgeRuleProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  const mask = maskerOrIdentity(context?.maskSecrets);
  this.logger.debug(`Creating EventBridge rule ${logicalId}`);
  const { desiredTags } = createPreflight.call(this, logicalId, resourceType, properties, context);

  const ruleName =
    (properties['Name'] as string | undefined) ||
    (this.generatedCreateName(resourceType, logicalId, properties) as string);
  const targets = properties['Targets'] as RuleTarget[] | undefined;

  let leftLiveArn: string | undefined;
  try {
    // PutRule overwrites an existing rule of that name, so cleanup may delete only if the name was
    // free.
    const heldBefore: NameHeldBefore =
      targets && targets.length > 0
        ? await nameHeldBefore(
            async () => {
              await this.eventBridgeClient.send(
                new DescribeRuleCommand({
                  Name: ruleName,
                  ...(properties['EventBusName'] !== undefined && {
                    EventBusName: properties['EventBusName'] as string,
                  }),
                })
              );
              return true;
            },
            (error) =>
              error instanceof ResourceNotFoundException ||
              hasErrorName(error, ['ResourceNotFoundException'])
          )
        : 'free';

    const putRuleParams: Record<string, unknown> = {
      Name: ruleName,
    };

    if (properties['Description'] !== undefined) {
      putRuleParams['Description'] = properties['Description'];
    }
    if (properties['EventBusName'] !== undefined) {
      putRuleParams['EventBusName'] = properties['EventBusName'];
    }
    if (properties['EventPattern'] !== undefined) {
      putRuleParams['EventPattern'] =
        typeof properties['EventPattern'] === 'string'
          ? properties['EventPattern']
          : JSON.stringify(properties['EventPattern']);
    }
    if (properties['State'] !== undefined) {
      putRuleParams['State'] = properties['State'];
    }
    if (properties['ScheduleExpression'] !== undefined) {
      putRuleParams['ScheduleExpression'] = properties['ScheduleExpression'];
    }
    if (properties['RoleArn'] !== undefined) {
      putRuleParams['RoleArn'] = properties['RoleArn'];
    }

    if (properties['Tags']) {
      putRuleParams['Tags'] = desiredTags;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-argument
    const response = await this.eventBridgeClient.send(new PutRuleCommand(putRuleParams as any));

    const ruleArn = response.RuleArn!;
    this.logger.debug(`Created EventBridge rule: ${ruleName} (${ruleArn})`);
    if (heldBefore === 'free') reportCreatedResource(logicalId, resourceType, ruleArn);

    // PutRule has committed: if PutTargets fails, clean up a rule this create made, or it is
    // orphaned with no state record.
    const eventBusName = properties['EventBusName'] as string | undefined;
    try {
      if (targets && targets.length > 0) {
        await this.eventBridgeClient.send(
          new PutTargetsCommand({
            Rule: ruleName,
            EventBusName: eventBusName,
            Targets: this.toSdkTargets(targets),
          })
        );
        this.logger.debug(`Added ${targets.length} targets to rule ${ruleName}`);
      }
    } catch (innerError) {
      const aws = pasteableAwsCommand(mask);
      const busArg = eventBusName ? aws` --event-bus-name ${eventBusName}` : aws``;
      // Pass ids as one JSON-list word: an id starting with `-` given bare is parsed as a CLI
      // option.
      const command = aws`aws events remove-targets --rule ${ruleName}${busArg} --ids "$(aws events list-targets-by-rule --rule ${ruleName}${busArg} --query 'Targets[].Id' --output json)"; aws events delete-rule --name ${ruleName}${busArg}`;
      if (heldBefore !== 'free') {
        this.logger.warn(
          mask(
            skippedCleanupText(
              heldBefore,
              `EventBridge rule ${logicalId} (${ruleName})`,
              command.render()
            )
          )
        );
      } else {
        try {
          // go-to-k/cdkd#8837: a failed create's cleanup runs on past the --resource-timeout.
          await continueAfterDeadline(async () => {
            // AWS rejects DeleteRule while targets exist, and PutTargets may have partly succeeded.
            const targetsResponse = await this.eventBridgeClient.send(
              new ListTargetsByRuleCommand({ Rule: ruleName, EventBusName: eventBusName })
            );
            const targetIds = (targetsResponse.Targets || [])
              .map((t) => t.Id)
              .filter((id): id is string => id !== undefined);
            if (targetIds.length > 0) {
              await this.eventBridgeClient.send(
                new RemoveTargetsCommand({
                  Rule: ruleName,
                  EventBusName: eventBusName,
                  Ids: targetIds,
                })
              );
            }
            await this.eventBridgeClient.send(
              new DeleteRuleCommand({ Name: ruleName, EventBusName: eventBusName })
            );
            retractCreatedResource(logicalId, resourceType, ruleArn);
            this.logger.debug(
              `Cleaned up partially-created EventBridge rule ${logicalId} (${ruleName}) after wiring failure`
            );
          });
        } catch (cleanupError) {
          leftLiveArn = ruleArn;
          const cleanupFailure = describeAwsFailure(cleanupError);
          const cleanupHead = `Failed to clean up partially-created EventBridge rule ${logicalId} (${ruleName}): `;
          if (cleanupFailure.redacted) {
            this.logger.debug(mask(`${cleanupHead}${cleanupFailure.detail}`));
          }
          this.logger.warn(
            mask(
              `${cleanupHead}${cleanupFailure.redacted ? `${cleanupFailure.summary} ` : `${cleanupFailure.detail}. `}Manual deletion may be required before the next deploy` +
                (command.text === undefined
                  ? `: ${command.render()}`
                  : `. If the rule has no targets left, the remove-targets step reports an empty id list; that error is harmless and the delete-rule step still runs: ${command.render()}`)
            )
          );
        }
      }
      // Mark as auxiliary so a wiring "already exists" is not read as the rule's name collision.
      throw markAuxiliaryFailure(innerError, logicalId);
    }

    return {
      physicalId: ruleArn,
      attributes: {
        Arn: ruleArn,
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create EventBridge rule ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          ruleName,
          cause
        )
    );
    if (leftLiveArn) markCreatedBeforeFailure(thrown, logicalId, resourceType, leftLiveArn);
    throw thrown;
  }
}
