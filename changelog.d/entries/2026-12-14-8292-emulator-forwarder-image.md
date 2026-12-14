- **`cdkd deploy --aws-emulator` now works with an empty Docker cache for the loopback forwarder.**
  Local custom resource handlers used to fail with `No such image` until
  you pulled the forwarder image yourself. `aws-emulator-activation.ts` now
  lets the container runner check the cache and fetch the image when a
  handler needs it. Commands that start no handler still skip the pull.
  Covered by the activation test and a cold-cache run of
  `local-aws-emulator` ([#8292](https://github.com/go-to-k/cdkd/issues/8292)).
