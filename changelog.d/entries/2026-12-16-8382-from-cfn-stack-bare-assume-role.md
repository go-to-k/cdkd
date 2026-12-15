- **A bare `--assume-role` under `--from-cfn-stack` now finds the deployed role on `cdkd local invoke` and `cdkd local invoke-agentcore`.**
  CDK writes the role as an `Fn::GetAtt`, and a CloudFormation resource
  listing names the role without its ARN, so both commands warned and ran
  with your own credentials, hiding the very permission gaps `--assume-role`
  exists to show. `local invoke` now reads the role from the deployed
  function (`lambda:GetFunctionConfiguration`) and `local invoke-agentcore`
  from the deployed runtime (`bedrock-agentcore:GetAgentRuntime`), both with
  your own credentials, never the `--role-arn` role, as cdk-local's copies of
  the commands do, except in AWS Emulator mixed mode, where an emulator role
  cannot be told from a real one. `local invoke`'s bare `--assume-role` no
  longer requires `--from-state`. Unit tests for both paths and an arm of the
  `local-invoke-from-cfn-stack` integration test
  ([#8382](https://github.com/go-to-k/cdkd/issues/8382)).
