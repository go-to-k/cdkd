# stepfunctions-s3-definition

Integration fixture for the `AWS::StepFunctions::StateMachine.DefinitionS3Location`
backfill (issue #609).

## What it exercises

- The state-machine definition (Amazon States Language) is **not inline**. It
  lives in an `s3_assets.Asset` that cdkd uploads to the bootstrap asset bucket.
  The L1 `CfnStateMachine` references it via `definitionS3Location`. cdkd fetches
  the S3 object and inlines its contents as the `CreateStateMachine` definition
  (the SDK has no `DefinitionS3Location` field — CloudFormation does the same
  fetch-and-inline).
- The definition contains a `${Greeting}` token resolved via
  `definitionSubstitutions`. cdkd's intrinsic resolver cannot reach into S3
  content, so the provider applies the substitution to the fetched body itself
  (CloudFormation parity).

- Issue #5298: `DefinitionSubstitutions` on the **inline** forms. `ChainMachine`
  carries a string `DefinitionString` plus a separate `DefinitionSubstitutions`
  map, no `Fn::Sub` (the exact pair an L2 `StateMachine` with a chain body
  synthesizes); `ObjectMachine`
  is an L1 `CfnStateMachine` with an inline object `Definition`. A redeploy with
  `-c phase=2` changes only their substitution values.

- Issue #9782: a **YAML** definition file. `YamlMachine` is created from
  `definition.asl.yaml`; `MovedMachine` moves from the JSON file to the YAML one
  in the `-c phase=2` redeploy. Step Functions takes JSON only, so cdkd converts
  the text after the substitutions, as CloudFormation does.
- Issue #9783: `StepFunctionsS3BadStack` holds a state machine whose definition
  Step Functions refuses. Its role is created in the same deploy, and the deploy
  still has to fail on the first answer.
- Issue #9928: `StepFunctionsS3MissingCodeStack` points a Lambda function at a
  code object that is not in S3, on an update and beside a role the same deploy
  creates. Both deploys fail on Lambda's first answer.

## Assertions (`verify.sh`, real AWS)

1. After deploy, `describe-state-machine`'s `definition` is the ASL from S3
   (a `Pass` state named `Greet`) — proving `DefinitionS3Location` reached AWS.
2. The `${Greeting}` token was substituted with `hello-from-cdkd` and the raw
   token is gone — proving `DefinitionSubstitutions` was applied to the S3 body.
3. `ChainMachine` / `ObjectMachine` deploy with their `${InlineGreeting}` /
   `${ObjectGreeting}` tokens substituted (`*-hello-v1`), raw tokens gone.
4. After the `-c phase=2` redeploy, the same two machines (ARNs unchanged)
   carry the `*-hello-v2` values — the update path applies substitutions too.
5. The YAML definitions arrive as JSON with CloudFormation's types (`yes` is
   `true`, `1.0` stays a float, a date stays text, a substituted number is a number), on create and on
   an in-place update.
6. `destroy` removes all five state machines + the cdkd state file with 0 errors.

## Run

```bash
/run-integ stepfunctions-s3-definition
```

Requires `STATE_BUCKET` (and `AWS_REGION`, default `us-east-1`). L1
`CfnStateMachine` is used deliberately for the S3 machine — an L2
`stepfunctions.StateMachine` would inline the definition and never set
`DefinitionS3Location`.
