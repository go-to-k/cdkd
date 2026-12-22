/**
 * IAM throttles readily; a throttled cleanup leaves the role behind, and the create's replay then
 * fails with EntityAlreadyExists.
 */
export const IAM_MAX_ATTEMPTS = 8;
