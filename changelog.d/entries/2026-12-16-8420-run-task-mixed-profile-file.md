- **`cdkd local run-task --profile` in AWS Emulator mixed mode now mounts the profile's credentials file.**
  With `--aws-emulator` and a `"real-aws"` exception, a container that kept
  the exception got only the access-key triple: no credentials file and no
  `AWS_PROFILE`, so code calling `fromIni({ profile })` failed there while it
  worked under `run-task --profile` without `--aws-emulator` and under
  mixed-mode `local invoke`. `local-run-task/credentials.ts` now writes the
  caller's `--profile` credentials to the file in mixed mode, and
  `ecs-task-runner/docker-run-args.ts` mounts it with `AWS_PROFILE` only into a
  container whose env keys are those credentials. A container that takes the
  task role assumed in real AWS (`--assume-task-role` with STS excepted) gets
  no file, since `AWS_PROFILE` would win over the role's keys, and a container
  that keeps no exception still gets no file, no `AWS_PROFILE` and no real
  keys. Unit tests cover each container kind with and without `--profile` and
  the task role; the `local-invoke-aws-emulator-mixed-cfn` integration test
  runs a task whose excepting container reaches the real account through the
  file alone
  ([#8420](https://github.com/go-to-k/cdkd/issues/8420)).
