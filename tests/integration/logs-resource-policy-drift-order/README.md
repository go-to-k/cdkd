# Logs resource policy drift order

Exercises the two CloudWatch Logs resource policy stores, both routed through
Cloud Control (Refs #7264). CloudWatch Logs returns a policy's multi-value lists
in either order from one read to the next, so before the fix `cdkd drift`
compared the deploy-time document against a read in the other order and
reported the unchanged policy as drifted.

- Stack `CdkdLogsResourcePolicyDriftOrderExample`: one account-scoped
  `AWS::Logs::ResourcePolicy` whose `PolicyDocument` is a JSON string listing
  two values at `Principal.Service`, `Action` and `Resource`, each in a
  non-sorted order. Its `Resource` ARNs name log groups that need not exist.
- Stack `CdkdLogsResourcePolicyDriftOrderGroupExample`: one log group whose
  object-form `ResourcePolicyDocument` lists two service principals.

`verify.sh` deploys both, then reads `cdkd drift --json` six times five seconds
apart and requires both stacks to be clean on each read. It then stores both
policies with every list reversed (the resource policy through
`PutResourcePolicy` with its keys reordered too, the log group's through a
Cloud Control `UpdateResource`) and requires three more clean reads. It counts the reads
whose resource policy differed from the baseline string and in list order, and
the log group reads whose document differed from its baseline in list order, with a
`NOTE` when either never reordered (the run then did not exercise that arm).

Each policy then takes an out-of-band principal: the resource policy through
`PutResourcePolicy`, the log group's through a Cloud Control `UpdateResource`.
For each, `cdkd drift` must report it, `cdkd drift --revert` on its stack must
remove the principal, and three more reads must be clean. It then destroys
both stacks and checks that the policy, the log group and both states are gone.

An account holds at most 10 Logs resource policies per region, so a deploy
fails when the region already holds 10.

Build the repository first. The maintainer runs this fixture via `/run-integ
logs-resource-policy-drift-order`, with `STATE_BUCKET` and `AWS_REGION` set. It
deploys real AWS resources and is not run as part of the local unit checks.
