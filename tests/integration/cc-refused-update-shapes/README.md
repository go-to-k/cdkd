# cc-refused-update-shapes

Four requests Cloud Control refused although CloudFormation completes the same
template:

- A step `AWS::AutoScaling::ScalingPolicy` reads back a `MetricAggregationType`
  the template never declared, and Auto Scaling refuses it on a simple policy
  ([#9105](https://github.com/go-to-k/cdkd/issues/9105)).
- `AWS::IoT::ThingGroup` cannot gain or lose its `QueryString` in place, so that
  change is a replacement
  ([#9101](https://github.com/go-to-k/cdkd/issues/9101)). Checked with
  `cdkd diff` only: creating a group with a query needs fleet indexing, an
  account setting this fixture does not touch.
- `AWS::ResilienceHubV2::System` refuses its delete for a few seconds after the
  delete of its service completed
  ([#9106](https://github.com/go-to-k/cdkd/issues/9106)).
- `AWS::Athena::DataCatalog` stores its declared `function` as two other
  members, so after a refused update the re-send of `function` alone is refused
  ([#9131](https://github.com/go-to-k/cdkd/issues/9131)).

`verify.sh` deploys a step policy, checks the replacement preview, switches the
policy to simple in a deploy that fails and is rolled back, switches it for good,
has a malformed catalog function refused with and without a rollback, deploys
again, and destroys the stack in one run.

About 7 minutes.
