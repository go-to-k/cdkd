- **A new feature or a throughput change of an `AWS::SageMaker::FeatureGroup` that has, or once had, a `TtlDuration` no longer fails the deploy** (issue [#8945](https://github.com/go-to-k/cdkd/issues/8945)):
  SageMaker made such a change, but Cloud Control then reported `You can't specify more than one action when you update a FeatureGroup`, because its handler
  calls the service a second time with an empty TTL. The deploy failed after AWS had changed, its automatic rollback failed too, and state stayed behind AWS
  until the next deploy. CloudFormation completes the same update. cdkd now reads the group back after that message and counts the update as made once AWS
  shows everything that was sent (up to a minute); no other update gains a call. An update that really holds two actions, such as a feature and a TTL
  change, still fails and changes nothing, as with CloudFormation: deploy them one after the other.
  A deploy also no longer re-sends an unsettled feature list for 3 minutes because the group still holds a feature the template dropped.
  Files: `src/provisioning/cloud-control/feature-group-second-call.ts`, `src/provisioning/cloud-control/update.ts`, `src/provisioning/cloud-control/late-apply-settle.ts`. Tests:
  `tests/unit/provisioning/cc-feature-group-second-call-8945.test.ts`; integ `cc-read-back-resends`.
