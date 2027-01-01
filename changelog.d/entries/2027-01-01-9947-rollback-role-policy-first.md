- **A rollback restores a role's policy before the resources that use the role**
  (issue [#9947](https://github.com/go-to-k/cdkd/issues/9947)). A policy names
  its role, and a resource such as an AgentCore gateway target only reaches that
  role through its gateway, so nothing in state ordered the two. When a deploy
  moved a target to a new function and then failed, the rollback put the target
  back first. AWS refused it for the missing permission on every retry, for
  about 20 minutes, and the stack stayed half rolled back. cdkd now follows the
  role, also for a resource whose own update failed. The warning that a reader
  "may still reference the copy it replaced" no longer appears when the rollback
  went back to the earlier copy and restores that reader too.
  Changed: `src/deployment/rollback-executor/plan/role-policy-order.ts`.
