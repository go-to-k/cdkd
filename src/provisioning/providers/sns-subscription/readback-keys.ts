/** go-to-k/cdkd#8234: the keys `readCurrentState` reports whenever the attribute is set (see ResourceProvider.getDriftReadbackKeys). */
// `FilterPolicyScope` is left out: SNS reports its default once any
// `FilterPolicy` is set, so it would drift beside the policy (#8234).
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
