- **An `AWS::Assurance::Environment` whose generated domain prefix starts with a digit can now be updated** (issue [#8908](https://github.com/go-to-k/cdkd/issues/8908)):
  Cloud Control refuses every update of such an environment over its own `DomainPrefix`, so any change but a tag change failed, and the way out was a
  replacement. After that refusal, which applies nothing, cdkd now sends the changed properties through Assurance's `UpdateEnvironment` in one call and then the
  tag difference, and reads the result back. An environment Cloud Control accepts keeps its route, with no extra AWS call. Removals end as with
  CloudFormation: `KmsKeyArn` is cleared, `EnvironmentScope` returns to `SINGLE_ACCOUNT`; `Description`, `Regions` and `OperatorRole` keep their value. Removing
  `IdentityStore` stays refused at plan time where AWS reports its read-only members. Properties the template does not change are not sent, so a change made outside cdkd stays. A failed call leaves the
  properties it may have changed marked unsettled, and a rollback restores them the same way. A masked or unresolved secret value is never sent to
  Assurance, nor in a tag to the service of any type that has this tag step. A successful update of `IdentityStore`, of `OrganizationalUnitIds` and to `ORGANIZATION` was not measured (the test account has no
  organization and no Identity Center), nor their removal; their calls have the shapes CloudFormation sends.
  Files: `src/provisioning/cloud-control/assurance-environment-update.ts`, `service-tag-types.ts`, `service-tags.ts`, `update.ts`,
  `src/provisioning/cc-top-level-removals-batch-14.ts`. Tests: `tests/unit/provisioning/assurance-environment-update-8908.test.ts`; integ `cc-service-tags`.
