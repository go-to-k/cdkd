/**
 * Do not suggest "run cdkd deploy": it diffs against state, not AWS, so an unchanged template
 * recreates nothing.
 */
export const DELETED_RESOURCE_REMEDY =
  `First confirm it is really gone (in the AWS console or with the AWS CLI). A deploy that ` +
  `does not change it will not recreate it: to recreate it, remove it from the CDK app and ` +
  `deploy, then restore it and deploy again; if it is meant to be gone, the first of those ` +
  `deploys is enough. Anything in the app that references it has to come out with it, and ` +
  `that deploy DELETES those resources too.`;
