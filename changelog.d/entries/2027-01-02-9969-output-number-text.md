- **An output that reads a `Number` parameter publishes the text it was given**
  (issue [#9969](https://github.com/go-to-k/cdkd/issues/9969)). An output whose
  value is a `Ref` to a `Number` parameter, or an `Fn::Select` from a
  `List<Number>` one, published the number: `15.1` for `15.10`, `7` for `007`.
  Importing stacks, a parent stack and `--outputs-file` got that value, where
  CloudFormation publishes the text. An export whose name reads a `Number`
  parameter was dropped without a message; it is now published. An existing
  output takes the text on the next deploy. If another stack imports it, that
  deploy is refused with `EXPORT_IN_USE` and a warning says how to keep the
  published value or move to the new one.
  Changed: `src/deployment/intrinsic-function-resolver.ts`,
  `src/deployment/intrinsic-resolver/{context,number-text}.ts`,
  `src/deployment/number-spelling-refusal.ts`,
  `src/deployment/export-change-guard.ts`,
  `src/deployment/deploy-engine/{execute,outputs/resolve,deploy-flow/change-plan,deploy-flow/plan-checks}.ts`,
  `src/analyzer/outputs-diff/resolve.ts`,
  `src/cli/commands/diff-recursive/{output-changes,resolve-recording}.ts`,
  `src/cli/commands/scrub/stack-resolve.ts`.
  Tests: `tests/unit/deployment/output-number-text-9969.test.ts`; integ
  `conditions`.
