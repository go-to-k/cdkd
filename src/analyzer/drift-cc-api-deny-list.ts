/** List only types whose Cloud Control shape is verified to diverge from the CFn template shape. */
export const CC_API_FALLBACK_DENY_LIST: Record<string, string> = {
  'AWS::CloudFormation::Stack':
    'cdkd deploys nested stacks itself: no CloudFormation stack exists, and the physicalId is a cdkd-local placeholder ARN',
};
