- **An output that reads a `Number` parameter publishes the text it was given**
  (issue [#9969](https://github.com/go-to-k/cdkd/issues/9969)). An output whose
  value is a `Ref` to a `Number` parameter, or an `Fn::Select` from a
  `List<Number>` one, published the number: `15.1` for `15.10`, `7` for `007`.
  Importing stacks, a parent stack and `--outputs-file` got that value, where
  CloudFormation publishes the text. An export whose name reads a `Number`
  parameter was dropped without a message; it is now published, and an
  `Fn::ImportValue` can name it the same way. `Fn::Join` and `Fn::Sub` over an
  `Fn::Select` from a literal list write the text too. An existing output takes
  the text on the next deploy, which runs a nested stack once for it. If another
  stack imports it, that deploy is refused with `EXPORT_IN_USE`, and a resource
  that would be replaced only for the new spelling is refused too; both messages
  say how to keep the published value.
  Changed: `src/deployment/intrinsic-function-resolver.ts`,
  `src/deployment/intrinsic-resolver/{context,number-text,string-functions,cross-stack/import-value}.ts`,
  `src/deployment/{child-number-spellings,number-spelling-refusal,export-change-guard,nested-outside-reads}.ts`,
  `src/deployment/deploy-engine/{execute,outputs/resolve,update/{create-only-moves,resolve-inputs}}.ts`,
  `src/deployment/deploy-engine/deploy-flow/{change-plan,diff,plan-checks}.ts`,
  `src/analyzer/{outputs-diff/resolve,cross-stack-deps,cross-stack-preview}.ts`,
  `src/cli/commands/diff-recursive/`, `src/cli/commands/scrub/stack-resolve.ts`.
  Tests: `tests/unit/deployment/output-number-text-9969.test.ts`; integ
  `conditions`.
