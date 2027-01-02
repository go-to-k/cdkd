- **`cdkd import --migrate-from-cloudformation` adopts every resource of a stack with more than 100**
  (issue [#10025](https://github.com/go-to-k/cdkd/issues/10025)) — it asked
  CloudFormation for the stack's resources with a call that answers with the
  first 100 only. The others were left in AWS unmanaged, the CloudFormation
  stack was deleted and the command exited 0. cdkd now lists all of them, for
  nested stacks too. This needs `cloudformation:ListStackResources` for a stack
  of 100 resources or more; without it the migration stops before it changes
  anything. A plain `cdkd import` of such a stack finds the resources past the
  first 100 by their CloudFormation ids as well, and a value read from a nested
  stack past its parent's first 100 resources is recorded under the right name.
