- **`cdkd local run-task --image-override` now runs a container whose original image cannot be resolved, with any state flag.**
  When `--from-state` or `--from-cfn-stack` was passed (the AWS Emulator copy
  and mixed mode included) and the deployed stack had no record of the
  same-stack ECR repository that `ContainerImage.fromEcrRepository` names,
  cdkd stopped with `unsupported Fn::Join Image shape` before the override
  applied. Without a state flag the same task ran. An unparseable `Image`, or
  a pseudo parameter or other placeholder left unresolved, also stopped the
  run that way. Now `src/local/ecs-task-resolver/image.ts` records each of
  these as an unresolved image, and the run stops only for a container that
  no `--image-override` replaces. It stops before any container starts, with
  the same message as before. In
  `src/cli/commands/local-run-task/image-override.ts`, `--strict-overrides`
  no longer replaces that message, and the override build no longer runs
  first when another container's image is refused.
  `docs/local-run-task-images.md` says so. A unit test generated over image
  shape, state source and override covers it
  ([#8418](https://github.com/go-to-k/cdkd/issues/8418)).
