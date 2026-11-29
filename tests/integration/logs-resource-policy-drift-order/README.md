# Logs resource policy drift order

Exercises `AWS::Logs::ResourcePolicy`, which cdkd routes through Cloud Control
(Refs #7264). One account-scoped CloudWatch Logs resource policy whose
`PolicyDocument` is a JSON string listing two values at `Principal.Service`,
`Action` and `Resource`, each in a non-sorted order. Its `Resource` ARNs name
log groups that need not exist, so the stack holds nothing else.

CloudWatch Logs returns such lists in either order from one read to the next,
so before the fix `cdkd drift` compared the deploy-time document against a
read in the other order and reported the unchanged policy as drifted.

`verify.sh` deploys, then reads `cdkd drift --json` six times five seconds
apart and requires each read to be clean, printing the order a Cloud Control
read returned just before it (a `NOTE` when no read differed from the
baseline's order, since then the run did not exercise the reorder). It then
adds a service principal out of band with `PutResourcePolicy`, requires
`cdkd drift` to report the policy, runs `cdkd drift --revert`, and checks the
principal is gone and three more drift reads are clean. It then destroys the
stack and checks that the policy and state are gone.

An account holds at most 10 Logs resource policies per region, so a deploy
fails when the region already holds 10.

Build the repository first. The maintainer runs this fixture via `/run-integ
logs-resource-policy-drift-order`, with `STATE_BUCKET` and `AWS_REGION` set. It
deploys real AWS resources and is not run as part of the local unit checks.
