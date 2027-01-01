- **A stack dependency no longer means a namesake in another Region**
  (issue [#9975](https://github.com/go-to-k/cdkd/issues/9975)). cdkd
  looked a declared dependency up by `stackName`. With one `stackName` in two
  Regions, `cdkd deploy` of a stack that reads its namesake in the other Region
  (`crossRegionReferences`) did not deploy the namesake first and failed, with
  `--all` too. `cdkd destroy` left the dependent stack out, or destroyed a stack
  that depended on the other namesake. The dependency is now looked up by the
  artifact id in the cloud assembly, in the stack's own Stage, for `deploy`,
  `diff`, `destroy`, `list` and `scrub`. A `Fn::GetStackOutput` that names a
  Region, a removed export in `diff`, the `scrub` check of a producer, `local
  run-task` and `local invoke-agentcore` also take the stack of the right Region.
  When stacks read each other, the declared order holds, and `deploy` runs where
  it stopped with `Deadlock detected`.
  Changed: `src/synthesis/assembly-reader.ts`, `src/cli/stack-matcher.ts`,
  `src/analyzer/{cross-stack-deps,cross-stack-preview}.ts`,
  `src/cli/commands/{deploy,destroy,diff-recursive,scrub}/`,
  `src/cli/commands/list.ts`,
  `src/cli/commands/{local-run-task,local-invoke-agentcore}/command.ts`.
  Tests: `tests/unit/cli/dependency-by-artifact-9975.test.ts`,
  `tests/unit/cli/cross-stack-order-random-9975.test.ts`; integ
  `cross-region-same-name-dependency`.
