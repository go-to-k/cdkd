- **`cdkd local run-task --profile` in AWS Emulator mixed mode now mounts the profile's credentials file.**
  With `--aws-emulator` and a `"real-aws"` exception, a container that kept
  the exception got only the access-key triple and no credentials file, so
  code calling `fromIni({ profile })` failed there while it worked under
  `run-task --profile` without `--aws-emulator` and under mixed-mode
  `local invoke`. `local-run-task/credentials.ts` now writes the caller's
  `--profile` credentials to the file in mixed mode, and
  `ecs-task-runner/docker-run-args.ts` mounts it with
  `AWS_SHARED_CREDENTIALS_FILE` only into a container whose env keys are those
  credentials, judged on the env after task secrets and `--env-vars`.
  `AWS_PROFILE` is not set in mixed mode, so the env keys stay the default
  chain's answer even where the container user cannot read the mode-0600 file.
  A container that takes the task role assumed in real AWS gets no file, and a
  container that keeps no exception still gets no file and no real keys. A
  signal while the file is being written no longer leaves it behind. Unit tests
  cover each container kind, a secret that removes an exception, and the
  signal window; the `local-invoke-aws-emulator-mixed-cfn` integration test
  runs a task whose excepting containers reach the real account through the
  file alone, from the AWS CLI and from the AWS SDK for JavaScript's `fromIni`
  ([#8420](https://github.com/go-to-k/cdkd/issues/8420)).
