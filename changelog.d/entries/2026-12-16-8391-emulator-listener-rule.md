- **`cdkd deploy --aws-emulator` now creates load balancer listener rules in the emulator.**
  AWS Emulator's Cloud Control returned an ID for
  `AWS::ElasticLoadBalancingV2::ListenerRule` but created no rule, so the
  deploy reported the rule created while `describe-rules` in the emulator
  listed only the listener's default rule. In the emulator,
  `register-providers.ts` now selects
  `elbv2-listener-rule-emulator-provider.ts` (`CreateRule`;
  `SetRulePriorities` for a new priority and `ModifyRule` for new actions,
  conditions or transforms; tags; `DeleteRule`), as CloudFormation does.
  `Ref` stays the rule ARN, the type leaves the deploy's not-verified warning,
  and real AWS keeps the Cloud Control route. A rule an earlier deploy created
  through the emulator's Cloud Control keeps that route until the emulator
  stack is destroyed and deployed again. The deploy now also warns that the
  emulator's Cloud Control stores `AWS::ElasticLoadBalancingV2::TrustStore`
  and `AWS::ElasticLoadBalancingV2::TrustStoreRevocation` without creating
  them. Unit tests cover routing, the wire requests, updates, deletes,
  read-back and import; the `local-aws-emulator` integration test checks the
  rule after create, an in-place priority and condition change, and its
  deletion on removal
  ([#8391](https://github.com/go-to-k/cdkd/issues/8391)).
