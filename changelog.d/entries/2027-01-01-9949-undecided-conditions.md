- **`cdkd diff` no longer guesses a condition over a value it cannot read** (issue [#9949](https://github.com/go-to-k/cdkd/issues/9949)). A condition over
  an SSM-typed parameter that the identity running the diff may not read, or
  over a secret whose reference changed since the last deploy, was taken as
  false. `--fail-on=destructive` and `--fail-on=broadening` then exited 0 for a
  deploy that replaced, deleted or opened something. Such an `Fn::If` now shows
  as `(known after deploy)`, a deployed resource behind such a `Condition` is
  listed as `may be destroyed` or `may be orphaned` (`MAY_DESTROY` /
  `MAY_ORPHAN` in `--json`), and an output as one the deploy may change
  (`undecidedOutputs`). `--fail-on` counts what either verdict would do. A CI job
  whose role lacks `ssm:GetParameter` on such a parameter can therefore start
  to fail on an unchanged app: grant the permission, or use `--allow-change`. A
  condition over a secret that no deploy recorded a verdict for still takes its
  false branch, now with a warning.
  A Route 53 record set named after a resource that the same deploy replaces is
  now reported as a possible replacement too.
  Changed: `src/analyzer/undecided-gates.ts` (new),
  `src/cli/commands/diff-recursive/`, `src/analyzer/security-diff.ts`,
  `src/analyzer/destructive-changes.ts`.
