# Drift JSON-string content

Exercises a property whose value is a JSON document carried as a string
(Refs #7496). Before the fix, `cdkd drift` compared such a string byte for
byte, so the same document saved out of band with other whitespace or key
order was reported as drift, where CloudFormation's drift detection reports it
in sync.

- Stack `CdkdDriftJsonStringContentExample`: one Cloud Control-routed
  `AWS::ECR::RepositoryCreationTemplate` (prefix
  `cdkd-integ-drift-json-string`) whose `LifecyclePolicy` is
  `JSON.stringify(...)` of one expire rule. It creates no repository.

`verify.sh` deploys the stack and requires a clean `cdkd drift --json`. It
then stores the same lifecycle policy out of band with spaces and reordered
keys, checks that the live string differs from the deployed one, and requires
`cdkd drift` to stay clean. Next it stores a real change (`countNumber` 5 to
50): `cdkd drift` must report the template, `cdkd drift --revert --yes` must
put `countNumber` 5 back, and the next read must be clean. It then destroys the
stack and checks that the template and the state are gone.
