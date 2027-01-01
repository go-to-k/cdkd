- **`cdkd deploy --dry-run` counts confirmed output changes beside an unresolved one ([#9939](https://github.com/go-to-k/cdkd/issues/9939))** — With unchanged resources, one
  output value or export name that could not be resolved used to hide every
  output count of its stack. The dry run now counts the changes that hold
  however the unresolved outputs turn out, labels them as partial, and still
  says that some outputs could not be resolved. It leaves out the unresolved
  outputs, export aliases added or changed beside them, and removals an unknown
  export name could cancel. Real deploys and fully resolved previews are unchanged.
  The evidence is collected in `deploy-engine/outputs/resolve.ts` and counted
  in `deploy-flow/no-change.ts`.
  Covered by `deploy-output-preview-9926.test.ts`, `specs/tla/output-preview`
  and the `output-preview` integration fixture.
