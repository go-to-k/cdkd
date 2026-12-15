- **`cdkd local invoke` and `cdkd local start-api` now fill a `--from-cfn-stack` `Fn::GetAtt` variable from the deployed function, as their docs say.**
  A CloudFormation resource listing carries no attribute values, so an
  `Fn::GetAtt` in the function's own environment (a sibling table's ARN, an
  endpoint) was dropped with a warning on both commands, which cdkd runs
  itself rather than through cdk-local. Both now read the deployed function's
  `Environment.Variables` (`lambda:GetFunctionConfiguration`, with your own
  credentials, never the `--role-arn` role) and fill the keys static
  substitution left unresolved, as cdk-local's copies of the commands do;
  `start-api` reads once per reachable function at boot and on each `--watch`
  reload. A filled value the template says may be a secret (an access key's
  `SecretAccessKey`, a custom resource attribute, a `NoEcho` parameter) is
  kept off the `docker run` argv. `src/local/deployed-env-fill.ts`, the two
  command paths, unit tests for both, and an arm of the
  `local-invoke-from-cfn-stack` integration test
  ([#8377](https://github.com/go-to-k/cdkd/issues/8377)).
