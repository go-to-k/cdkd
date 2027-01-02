- **Deploys of stacks with many nested stacks no longer wait for one nested stack at a time** (issue
  [#10038](https://github.com/go-to-k/cdkd/issues/10038)). After every successful deploy, one without
  changes included, cdkd clears the rollback journal of each nested stack. It did so one nested stack
  after another, about 2.3 s each, so a deploy without changes of 40 nested stacks took 85 s. Nested
  stacks that do not contain each other are now cleared at the same time, up to 10 at once; a nested
  stack still follows the ones it contains, and one that cannot be cleared still does not stop the
  others. Resources a failed deploy left are still deleted for one nested stack at a time. The same
  applies after an automatic rollback and `cdkd rollback`.
  Changed: `src/deployment/nested-child-journal.ts`, `src/deployment/deploy-engine/rollback/settle.ts`,
  `src/deployment/rollback-executor/journaled-orphans.ts`. Tests:
  `tests/unit/deployment/nested-journal-sweep-10038.test.ts`,
  `tests/unit/deployment/deploy-engine-nested-journal.test.ts`; integ `nested-stack-many`.
