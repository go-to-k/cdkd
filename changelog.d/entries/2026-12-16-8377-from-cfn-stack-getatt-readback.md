- **`cdkd local invoke` and `cdkd local start-api` now fill a `--from-cfn-stack` `Fn::GetAtt` variable from the deployed function, as their docs say.**
  A CloudFormation resource listing carries no attribute values, so an
  `Fn::GetAtt` in the function's own environment (a sibling table's ARN, an
  endpoint) was dropped with a warning on both commands, which cdkd runs
  itself rather than through cdk-local. Both now read the deployed function's
  `Environment.Variables` (`lambda:GetFunctionConfiguration`, with your own
  credentials, never the `--role-arn` role) and fill the keys static
  substitution left unresolved, as cdk-local's copies of the commands do;
  `start-api` reads once per served function at boot and on each `--watch`
  reload. Every filled value is kept off the `docker run` argv, since nothing
  proves a deployed value is not a secret; under `CDK_DOCKER=finch` on macOS
  or Windows nothing is read back (the variables drop with one warning) unless
  `CDKD_ALLOW_SECRETS_ON_ARGV=1`. A key an `--env-vars` override replaces is no longer
  substituted by `start-api`, as `invoke` already did. A WebSocket API's Lambda
  in a stack no HTTP route reaches now reads deployed state too (its
  intrinsic values were dropped under either flag). `src/local/deployed-env-fill.ts`, the two command paths,
  unit tests for both, and arms of the `local-invoke-from-cfn-stack`
  integration test ([#8377](https://github.com/go-to-k/cdkd/issues/8377)).
