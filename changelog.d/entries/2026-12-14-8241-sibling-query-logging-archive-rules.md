- **Drift no longer reverts a sibling's query logging config or archive rule**
  (go-to-k/cdkd#8241). A standalone `AWS::Route53::QueryLoggingConfig` shows
  up on its hosted zone's `QueryLoggingConfig`, and a standalone
  `AWS::AccessAnalyzer::ArchiveRule` in its analyzer's `ArchiveRules`. Where
  the parent's recorded snapshot did not hold such a member but compared the
  key (the analyzer declares its own `ArchiveRules`), `cdkd drift` reported it
  and `--revert` deleted it. Where the snapshot did hold it (an update of the
  parent re-read it), a later change or removal of that resource read as
  drift, and `--revert` wrote the old value back. Both pairs are now rows of
  the sibling-owned table (`sibling-owned-members/rows.ts`), as the #6610 pairs
  are: drift leaves out what such a resource writes, `--revert` keeps it, and a
  deploy that removes it drops it from the parent's recorded snapshot. The
  table is now held to a population derived from `@aws-cdk/aws-service-spec`
  (`sibling-owned-population-8241.test.ts`); unclassified candidates are in
  `scripts/sibling-owned-unreviewed-baseline.txt`, which only shrinks.
