- **A CloudTrail trail update waits for its role's new CloudWatch Logs grant**
  (issue [#9941](https://github.com/go-to-k/cdkd/issues/9941)). CloudTrail
  checks the role while it updates the trail, and refuses a grant the same
  deploy or rollback wrote a few seconds before ("Access denied. Verify in IAM
  that the role has adequate permissions"). cdkd failed at once, and a rollback
  left the trail on the failed deploy's values. It now sends the update again
  until the grant has propagated, as it already did for the role's trust policy.
  A role that never gets the grant fails after the same retries.
  Changed: `src/deployment/retryable-errors/patterns.ts`.
