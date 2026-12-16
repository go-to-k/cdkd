- **`cdkd local` mixed mode reads a shared stack deployed with `cdk deploy` beside a test copy deployed with `cdkd deploy --aws-emulator`.**
  In AWS Emulator mixed mode one state flag decided how BOTH copies of a stack
  were read, so `--from-cfn-stack` could not find a cdkd-deployed emulator
  copy (the unexcepted names were dropped) and `--from-state` could not read a
  `cdk deploy`-ed real copy (the excepted names kept the emulator's values).
  The state flag now names how the REAL-AWS copy was deployed:
  `--from-state` for `cdkd deploy`, `--from-cfn-stack` for `cdk deploy`. The
  emulator copy is found in cdkd's state or the emulator's CloudFormation,
  with one line naming which; when the emulator holds both, the run stops and
  names `cdkd destroy --aws-emulator` and `cdk destroy` against the emulator.
  The same detection applies under `--aws-emulator` without an exception.
  `local invoke`, `start-api` and `run-task` also take `--profile`'s
  configured region for `--from-cfn-stack`, as `invoke-agentcore` did, so an
  env-agnostic stack no longer fails for want of a region. cdkd's `--from-state` factory
  (`local-state-source.ts`) opts in with cdk-local's
  `withSideAwareStateProvider`, and `mixed-mode-state.ts` builds one provider
  per copy. A warning of a read that found the stack (a case-variant region
  pick, an unreadable nested child) now prints on the real side too. Docs:
  `aws-emulator.md`, `local-emulation.md`, `local-integration-tests.md`. Unit
  tests cover the four combinations and the refusal; the
  `local-invoke-aws-emulator-mixed-cfn` integration test runs them against
  AWS Emulator and real AWS
  ([#8374](https://github.com/go-to-k/cdkd/issues/8374)).
