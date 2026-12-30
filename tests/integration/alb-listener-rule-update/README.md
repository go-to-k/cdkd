# ALB listener rule update

Exercises `AWS::ElasticLoadBalancingV2::ListenerRule`, which cdkd updates
through Cloud Control (Refs #6663). One internet-facing ALB in a two-AZ VPC
with public subnets only (no NAT gateway), a listener with a fixed-response
default action, and two rules: RuleA with a path and an HTTP header condition, RuleB with a host
and a path condition. CDK synthesizes both in the `PathPatternConfig` /
`HostHeaderConfig` / `HttpHeaderConfig` form.

Cloud Control's read model carries each such condition twice (the legacy
`Values` too), and `ModifyRule` refuses both spellings together, so before the
fix any update that did not change the conditions failed.

Right after the create, `verify.sh` deploys `CDKD_TEST_UPDATE=swap`, which
swaps RuleA's and RuleB's priorities: `ModifyRule` refuses it, so the deploy
fails and rolls back (Refs #8827). AWS reads each condition back with its
legacy `Values` beside the `*Config` member; the script checks the rollback
printed no "does not yet show the requested Conditions" warning, no record
is left unsettled, both rules are back, and `cdkd drift` is clean.

`verify.sh` deploys, then redeploys with `CDKD_TEST_UPDATE=true` (RuleA's
message body and RuleB's priority change, the conditions do not) and checks
both reached AWS with the conditions intact. It then changes RuleA's action
and priority out of band, runs `cdkd drift` (both reported) and
`cdkd drift --revert`, and checks the live rule is back and `cdkd drift` is
clean. RuleC gains a second condition on the update (Refs #7271); the script
changes its priority out of band and runs `cdkd drift --revert`. It then makes
the recorded baseline and AWS hold RuleC's two conditions in different orders:
it re-sends the conditions reversed out of band, and when AWS keeps its own
order, reverses the recorded list in state instead. It checks that premise
holds, that `cdkd drift` is clean and that `cdkd drift --revert` has nothing to
do.

RuleD and RuleE each hold a path condition and a secret HTTP header
(Refs #9730); RuleE's secret has three characters. The script drops their
baselines with `--no-capture-observed-state`, lets the next deploy record them
with no secret in hand, then writes the two masked shapes earlier versions
recorded into state. After each deploy the baseline must hold the secret's
reference and no mask, and `cdkd drift` must exit 0. It then edits RuleE's path
out of band and checks `cdkd drift` reports it and `--revert` restores it.

An HTTPS listener on port 8443 (Refs #8427, #8428), on a self-signed
server certificate the script uploads to IAM, has an `authenticate-oidc` default
action whose `ClientSecret` is write-only. The script changes its port out of
band and checks `cdkd drift --revert` restores it, sending the template's
secret (`ModifyListener` refuses an OIDC action without one) and printing it
nowhere. It then drops the record's read-back baseline, checks `cdkd drift`
compares the listener clean against its template without printing the secret,
and reverts another port change from that baseline. That template leaves out
the members AWS fills (`Scope`, `SessionCookieName`,
`OnUnauthenticatedRequest`, the fixed response's `ContentType`) and spells
`SessionTimeout` as a string (Refs #8430). A listener on port 8080 forwarding to
one target group, read back with the `ForwardConfig` that target means, drops
its read-back baseline at the same step and compares clean too.

A deploy with `CDKD_TEST_OIDC_KEEP=true` then names that listener's secret no
more and changes its scope (Refs #9822), and turns an OIDC rule from its secret
to `UseExistingClientSecret: true` (Refs #9823). The script checks the scope
reached AWS, nothing is left unsettled, `cdkd drift` is clean and an unchanged
deploy sends nothing. It changes the rule's client id out of band and checks
`cdkd drift --revert` restores it.

A listener on port 8081 forwards to two target groups by weight, a template
that leaves out the stickiness AWS fills (Refs #8442). The script then turns
the OIDC and weighted listener records into Cloud Control ones with no
read-back baseline, each recorded list (the OIDC listener's two actions, the
weighted forward's two target groups) the reverse of the order AWS reads it,
and checks `cdkd drift` is clean without printing the secret. It moves the
weights out of band, checks `cdkd drift` reports the weighted listener, puts
them back and checks drift is clean again.

It then destroys the stack and checks that the load balancer, VPC, state and
the server certificate are gone.

Build the repository first. The maintainer runs this fixture via `/run-integ
alb-listener-rule-update`, with `STATE_BUCKET` and `AWS_REGION` set. It
deploys real AWS resources and is not run as part of the local unit checks.
