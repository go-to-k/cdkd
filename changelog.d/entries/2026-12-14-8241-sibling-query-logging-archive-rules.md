- **`cdkd drift --revert` no longer deletes a hosted zone's query logging
  config or an analyzer's archive rule that another resource in the stack
  created** (go-to-k/cdkd#8241). A standalone `AWS::Route53::QueryLoggingConfig`
  showed up on its zone's `QueryLoggingConfig`, and a standalone
  `AWS::AccessAnalyzer::ArchiveRule` in its analyzer's `ArchiveRules`, so
  `cdkd drift` reported them as the parent's drift and `--revert` removed them.
  Both pairs are now rows of the sibling-owned table
  (`sibling-owned-members/rows.ts`), as the #6610 pairs are: drift leaves out
  what such a resource writes, `--revert` keeps it, and a deploy that removes
  it drops it from the parent's recorded snapshot. The table is now held to a
  population derived from `@aws-cdk/aws-service-spec`
  (`sibling-owned-population-8241.test.ts`); unclassified candidates are in
  `scripts/sibling-owned-unreviewed-baseline.txt`, which only shrinks.
