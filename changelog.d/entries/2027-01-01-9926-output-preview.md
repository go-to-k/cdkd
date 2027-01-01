- **`cdkd deploy --dry-run` previews output-only changes ([#9926](https://github.com/go-to-k/cdkd/issues/9926))** — It used to report an unchanged stack and print stored
  values when only outputs changed. With unchanged resources, deploy now
  compares the outputs and exports before announcing a no-op. The dry run
  shows counts only when all outputs and export names resolve. Otherwise,
  it flags the incomplete preview for that stack. It omits output values
  and leaves the outputs file and export index untouched.
  Both paths use the same comparison in `deploy-flow/no-change.ts`.
  Covered by `deploy-output-preview-9926.test.ts`
  and the `output-preview` integration fixture.
