- **`cdkd deploy` and `cdkd diff` read a stack's SSM-typed parameters in batches** (issue [#9950](https://github.com/go-to-k/cdkd/issues/9950)). Each
  `AWS::SSM::Parameter::Value<...>` parameter took its own call, one after the
  other, so an app with 150 of them waited over 20 seconds before anything
  started. cdkd now reads ten names per `ssm:GetParameters` call, three calls at
  a time. An identity without `ssm:GetParameters` needs no change: cdkd then
  reads each parameter with `ssm:GetParameter` as before. A name with a version,
  a label or an ARN is still read on its own.
  Changed: `src/deployment/intrinsic-resolver/ssm-batch-reads.ts` (new),
  `src/deployment/intrinsic-resolver/params-conditions.ts`.
