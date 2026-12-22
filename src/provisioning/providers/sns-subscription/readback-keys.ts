// FilterPolicyScope is left out: SNS reports its default once any FilterPolicy is set, so it would
// drift.
export const SNS_SUBSCRIPTION_READBACK_KEYS: readonly string[] = [
  'DeliveryPolicy',
  'Endpoint',
  'FilterPolicy',
  'Protocol',
  'RawMessageDelivery',
  'RedrivePolicy',
  'ReplayPolicy',
  'SubscriptionRoleArn',
  'TopicArn',
];
