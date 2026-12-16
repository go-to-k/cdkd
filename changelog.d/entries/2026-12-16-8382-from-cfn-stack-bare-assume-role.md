- **A bare `--assume-role` under `--from-cfn-stack` now finds the deployed role on `cdkd local invoke` and `cdkd local invoke-agentcore`.**
  CDK writes the role as an `Fn::GetAtt`, and a CloudFormation resource
  listing names the role without its ARN, so both commands warned and ran
  with your own credentials, hiding the very permission gaps `--assume-role`
  exists to show. `local invoke` now reads the role from the deployed
  function (`lambda:GetFunctionConfiguration`) and `local invoke-agentcore`
  from the deployed runtime (`bedrock-agentcore:GetAgentRuntime`), both with
  your own credentials, never the `--role-arn` role, as cdk-local's copies of
  the commands do, except in AWS Emulator mixed mode. There, every bare role
  flag (`local invoke`, `local start-api --assume-role-auto`,
  `local invoke-agentcore`, `local run-task --assume-task-role`) now assumes a
  role read from state only when the state source shows that every record it
  reads came from real AWS (for `run-task`, every record a `Fn::Join` /
  `Fn::Sub` role ARN reads too), so an emulator value never reaches real STS;
  otherwise it warns and assumes no role (`run-task` no longer falls back to a
  role named after the logical id there). `local invoke`'s bare `--assume-role` no
  longer requires `--from-state`. Unit tests for both paths and an arm of the
  `local-invoke-from-cfn-stack` integration test
  ([#8382](https://github.com/go-to-k/cdkd/issues/8382)).
