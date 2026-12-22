import type { SNSTopicProvider } from '../sns-topic-provider.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import {
  CreateTopicCommand,
  DeleteTopicCommand,
  SetTopicAttributesCommand,
  type CreateTopicCommandInput,
  type Tag,
} from '@aws-sdk/client-sns';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { stringifyValue } from '../../../utils/stringify.js';
import { coerceCfnBoolean } from '../../config-shape.js';
import { refuseMalformedDesiredTags, type CfnTagEntry } from '../../tag-list.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import type { ResourceCreateResult, CreateContext, SecretMasker } from '../../../types/resource.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { skippedCleanupText, type NameHeldBefore } from '../create-ownership.js';
import { buildDeliveryStatusAttributeMap, refuseMalformedInlineSubscription } from './shared.js';
import {
  declaresArchivePolicy,
  unsubscribeTopicSubscriptions,
} from './unsubscribe-before-delete.js';
import {
  continueAfterDeadline,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';

function wrapTopicCreateError(
  provider: SNSTopicProvider,
  error: unknown,
  logicalId: string,
  resourceType: string,
  topicName: string,
  context: CreateContext | undefined
): ProvisioningError {
  const cause = error instanceof Error ? error : undefined;
  return provider.wrapCaughtError(
    maskerOrIdentity(context?.maskSecrets),
    error,
    (text) =>
      new ProvisioningError(
        `Failed to create SNS topic ${logicalId}: ${text}`,
        resourceType,
        logicalId,
        topicName,
        cause
      )
  );
}

interface TopicCreatePreflight {
  desiredTags: CfnTagEntry[];
  topicName: string;
  deliveryStatusAttributes: Map<string, string>;
}

/** Must make no AWS call: a replacement runs this before deleting the old topic. */
export function createPreflight(
  this: SNSTopicProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): TopicCreatePreflight {
  const maskSecrets: SecretMasker = context?.maskSecrets ?? ((text) => text);
  const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
  const topicName =
    (properties['TopicName'] as string | undefined) ||
    (this.generatedCreateName(resourceType, logicalId, properties) as string);
  try {
    // 'warn' on state replay: a recorded state bag cannot be fixed in a template, so refusing
    // would block restoring the topic.
    const deliveryStatusAttributes = buildDeliveryStatusAttributeMap(
      properties['DeliveryStatusLogging'],
      logicalId,
      context?.replayingState === true ? 'warn' : 'throw',
      maskSecrets
    );
    if (Array.isArray(properties['Subscription'])) {
      for (const sub of properties['Subscription'] as Array<Record<string, unknown>>) {
        refuseMalformedInlineSubscription(sub, logicalId, maskSecrets);
      }
    }
    return { desiredTags, topicName, deliveryStatusAttributes };
  } catch (error) {
    throw wrapTopicCreateError(this, error, logicalId, resourceType, topicName, context);
  }
}

export async function create(
  this: SNSTopicProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  const maskSecrets: SecretMasker = context?.maskSecrets ?? ((text) => text);
  const warn = (message: string): void => this.logger.warn(maskSecrets(message));
  this.logger.debug(`Creating SNS topic ${logicalId}`);
  const { desiredTags, topicName, deliveryStatusAttributes } = createPreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );
  let leftBehindArn: string | undefined;

  try {
    const topicAttributes: Record<string, string> = {};

    if (properties['FifoTopic']) {
      // Coerce as the `.fifo` name rule does, so `'TRUE'` also makes the topic FIFO.
      const fifo = coerceCfnBoolean(properties['FifoTopic']);
      topicAttributes['FifoTopic'] =
        fifo === undefined ? stringifyValue(properties['FifoTopic']) : String(fifo);
    }
    if (properties['ContentBasedDeduplication']) {
      topicAttributes['ContentBasedDeduplication'] = stringifyValue(
        properties['ContentBasedDeduplication']
      );
    }
    if (properties['DisplayName']) {
      topicAttributes['DisplayName'] = properties['DisplayName'] as string;
    }
    if (properties['KmsMasterKeyId']) {
      topicAttributes['KmsMasterKeyId'] = properties['KmsMasterKeyId'] as string;
    }
    if (properties['TracingConfig']) {
      topicAttributes['TracingConfig'] = properties['TracingConfig'] as string;
    }
    if (properties['SignatureVersion']) {
      topicAttributes['SignatureVersion'] = stringifyValue(properties['SignatureVersion']);
    }
    if (properties['FifoThroughputScope']) {
      topicAttributes['FifoThroughputScope'] = properties['FifoThroughputScope'] as string;
    }
    if (properties['MaximumMessageSize'] != null) {
      topicAttributes['MaximumMessageSize'] = stringifyValue(properties['MaximumMessageSize']);
    }

    let tags: Tag[] | undefined;
    if (properties['Tags'] != null) {
      tags = desiredTags;
    }

    // CreateTopic hands back an existing topic of the same name, so cleanup may delete only one
    // whose name was free.
    const wiringDeclared =
      Boolean(properties['ArchivePolicy']) ||
      Boolean(properties['DataProtectionPolicy']) ||
      properties['DeliveryStatusLogging'] != null ||
      Array.isArray(properties['Subscription']);
    const heldBefore: NameHeldBefore = wiringDeclared
      ? await this.topicHeldBefore(topicName)
      : 'free';

    const createParams: CreateTopicCommandInput = {
      Name: topicName,
      ...(Object.keys(topicAttributes).length > 0 && { Attributes: topicAttributes }),
      ...(tags && { Tags: tags }),
    };

    const response = await this.snsClient.send(new CreateTopicCommand(createParams));

    const topicArn = response.TopicArn;
    if (!topicArn) {
      throw new Error('CreateTopic did not return TopicArn');
    }
    if (wiringDeclared && heldBefore === 'free')
      reportCreatedResource(logicalId, resourceType, topicArn);

    try {
      if (properties['ArchivePolicy']) {
        const archivePolicy =
          typeof properties['ArchivePolicy'] === 'string'
            ? properties['ArchivePolicy']
            : JSON.stringify(properties['ArchivePolicy']);
        await this.snsClient.send(
          new SetTopicAttributesCommand({
            TopicArn: topicArn,
            AttributeName: 'ArchivePolicy',
            AttributeValue: archivePolicy,
          })
        );
      }

      if (properties['DataProtectionPolicy']) {
        const dataProtectionPolicy =
          typeof properties['DataProtectionPolicy'] === 'string'
            ? properties['DataProtectionPolicy']
            : JSON.stringify(properties['DataProtectionPolicy']);
        await this.snsClient.send(
          new SetTopicAttributesCommand({
            TopicArn: topicArn,
            AttributeName: 'DataProtectionPolicy',
            AttributeValue: dataProtectionPolicy,
          })
        );
      }

      for (const [attributeName, attributeValue] of deliveryStatusAttributes) {
        throwIfDeadlineExpired();
        await this.snsClient.send(
          new SetTopicAttributesCommand({
            TopicArn: topicArn,
            AttributeName: attributeName,
            AttributeValue: attributeValue,
          })
        );
      }

      if (Array.isArray(properties['Subscription'])) {
        const subscriptions = properties['Subscription'] as Array<Record<string, unknown>>;
        for (const sub of subscriptions) {
          throwIfDeadlineExpired();
          await this.subscribeInline(topicArn, sub, logicalId, maskSecrets);
        }
      }
    } catch (innerError) {
      if (heldBefore !== 'free') {
        warn(
          skippedCleanupText(
            heldBefore,
            `SNS topic ${logicalId} (${topicArn})`,
            pasteableAwsCommand(maskSecrets)`aws sns delete-topic --topic-arn ${topicArn}`.render()
          )
        );
      } else {
        // DeleteTopic refuses a topic with an archive policy.
        const hasInline =
          Array.isArray(properties['Subscription']) &&
          properties['Subscription'].length > 0 &&
          !declaresArchivePolicy(properties);
        try {
          // go-to-k/cdkd#8837: a failed create's cleanup runs on past the --resource-timeout.
          await continueAfterDeadline(async () => {
            // Inline subscriptions outlive DeleteTopic and would deliver to the retry's topic of the
            // same name.
            if (hasInline) {
              await unsubscribeTopicSubscriptions({
                client: this.snsClient,
                topicArn,
                logicalId,
                resourceType,
                warn,
                mask: maskSecrets,
                strict: true,
              });
            }
            await this.snsClient.send(new DeleteTopicCommand({ TopicArn: topicArn }));
            retractCreatedResource(logicalId, resourceType, topicArn);
            this.logger.debug(
              `Cleaned up partially-created SNS topic ${logicalId} (${topicArn}) after wiring failure`
            );
          });
        } catch (cleanupError) {
          leftBehindArn = topicArn;
          const cleanupFailure = describeAwsFailure(cleanupError);
          const cleanupHead = `Failed to clean up partially-created SNS topic ${logicalId} (${topicArn}): `;
          if (cleanupFailure.redacted) {
            this.logger.debug(maskSecrets(`${cleanupHead}${cleanupFailure.detail}`));
          }
          warn(
            `${cleanupHead}${cleanupFailure.redacted ? `${cleanupFailure.summary} ` : `${cleanupFailure.detail}. `}Outside a rollback's re-create, the failed deploy's rollback journal records it for ${proseQuoted(cdkdRemedy('cdkd rollback', '--revert-failed'), '`')}; otherwise delete it yourself before the next deploy${declaresArchivePolicy(properties) ? `, after removing its archive policy, which DeleteTopic refuses (${pasteableAwsCommand(maskSecrets)`aws sns set-topic-attributes --topic-arn ${topicArn} --attribute-name ArchivePolicy --attribute-value {}`.render()})` : ''}${hasInline ? `, after unsubscribing each subscription it lists (DeleteTopic leaves them live, go-to-k/cdkd#8229) with aws sns unsubscribe --subscription-arn <arn>: ${pasteableAwsCommand(maskSecrets)`aws sns list-subscriptions-by-topic --topic-arn ${topicArn}`.render()}, then` : ':'} ${pasteableAwsCommand(maskSecrets)`aws sns delete-topic --topic-arn ${topicArn}`.render()}`
          );
        }
      }
      throw markAuxiliaryFailure(innerError, logicalId);
    }

    this.logger.debug(`Successfully created SNS topic ${logicalId}: ${topicArn}`);

    const extractedName = topicArn.split(':').pop() || topicName;

    return {
      physicalId: topicArn,
      attributes: {
        TopicArn: topicArn,
        TopicName: extractedName,
      },
    };
  } catch (error) {
    const thrown = wrapTopicCreateError(this, error, logicalId, resourceType, topicName, context);
    if (leftBehindArn) markCreatedBeforeFailure(thrown, logicalId, resourceType, leftBehindArn);
    throw thrown;
  }
}
