- **`cdkd drift` and `--revert` leave alone a hosted zone's query logging
  config and an analyzer's archive rules that another resource in the stack
  writes** (go-to-k/cdkd#8241). A standalone `AWS::Route53::QueryLoggingConfig`
  shows up on its zone's `QueryLoggingConfig`, and a standalone
  `AWS::AccessAnalyzer::ArchiveRule` in its analyzer's `ArchiveRules`. Once an
  update of the zone or analyzer recorded them in its snapshot, a later change
  or removal of that resource read as the parent's drift, and `--revert` wrote
  the old config back or deleted the rule. Both pairs are now rows of the
  sibling-owned table (`sibling-owned-members/rows.ts`), as the #6610 pairs
  are: drift leaves out what such a resource writes, `--revert` keeps it, and a
  deploy that removes it drops it from the parent's recorded snapshot. The
  table is now held to a population derived from `@aws-cdk/aws-service-spec`
  (`sibling-owned-population-8241.test.ts`); unclassified candidates are in
  `scripts/sibling-owned-unreviewed-baseline.txt`, which only shrinks.
