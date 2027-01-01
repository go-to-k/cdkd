- **A long text that holds a secret reference can be updated and compared**
  (issue [#9973](https://github.com/go-to-k/cdkd/issues/9973)). cdkd matched the
  text around the reference with a regular expression, and the JavaScript engine
  refuses one over some 32,500 characters. So the update of a dashboard, state
  machine or API definition of that length failed with "Regular expression too
  large", and `cdkd drift` could not compare the resource. In `cdkd drift` the
  characters `***`, a Markdown rule, were enough. A secret that is itself that
  long made the save of the state fail.
  Changed: `src/utils/regexp.ts`, `src/provisioning/secret-reference-immutable.ts`,
  `src/deployment/secret-redaction/{moved-secret,rendered-definition,rules,redact-state,positions/skeleton}.ts`,
  `src/cli/commands/{state-refresh-observed,scrub/cross-stack-findings}.ts`.
  Tests: `tests/unit/utils/texts-between-9973.test.ts`,
  `tests/unit/deployment/long-text-beside-secret-9973.test.ts`; integ
  `cc-oversized-update`.
