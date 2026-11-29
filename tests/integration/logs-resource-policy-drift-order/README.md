# Logs resource policy drift order

Exercises `AWS::Logs::ResourcePolicy`, which cdkd routes through Cloud Control
(Refs #7264). One account-scoped CloudWatch Logs resource policy whose
`PolicyDocument` is a JSON string listing two values at `Principal.Service`,
`Action` and `Resource`, each in a non-sorted order. Its `Resource` ARNs name
log groups that need not exist. Beside it, a log group whose object-form
`ResourcePolicyDocument` lists two service principals, kept as a measurement
of that sibling.

CloudWatch Logs returns such lists in either order from one read to the next,
so before the fix `cdkd drift` compared the deploy-time document against a
read in the other order and reported the unchanged policy as drifted.

`verify.sh` deploys, then reads `cdkd drift --json` six times five seconds
apart and requires the policy to be clean on each read, printing the order a
Cloud Control read returned just before it. Because Logs may happen to return
the baseline's order on every read, it then stores the same policy with every
list reversed through `PutResourcePolicy` and requires three more clean reads.
It then adds a service principal out of band, requires `cdkd drift` to report
the policy, runs `cdkd drift --revert`, and checks the principal is gone and
three more reads are clean. A `NOTE` line reports the log group's measurement:
the principal orders its reads returned and how many drift reads reported it.
That never fails the run. It then destroys the stack and checks that the
policy, the log group and the state are gone.

An account holds at most 10 Logs resource policies per region, so a deploy
fails when the region already holds 10.

Build the repository first. The maintainer runs this fixture via `/run-integ
logs-resource-policy-drift-order`, with `STATE_BUCKET` and `AWS_REGION` set. It
deploys real AWS resources and is not run as part of the local unit checks.
