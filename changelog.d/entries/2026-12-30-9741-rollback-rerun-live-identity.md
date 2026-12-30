- **A `cdkd rollback` re-run no longer deletes or reverts a resource that only
  reuses the id of a copy an interrupted run re-created**
  (issue [#9741](https://github.com/go-to-k/cdkd/issues/9741)). The re-run
  trusted the journal's "re-created" link, so a fixed name freed and taken again
  between the two runs was deleted. A link now also journals the identity the
  re-create's create returned and the identity of the copy it replaced (a new
  segment field older cdkd ignores; the journal stays version 1, no state
  change). Across runs the re-run acts only when the record carries that
  identity, and the provider's delete compares it with the live resource, for
  the IAM, DynamoDB, RDS, DocumentDB, Neptune and ECR types cdkd already records
  an identity for (on Cloud Control, those whose model returns it). A reversal
  that re-creates the old copy first reads the identity before it creates. An id
  AWS generates acts with no identity. Any other type (log groups and state
  machines included), a record without the identity or an older cdkd's link is
  left with a warning naming the id and exit 2, where it used to be deleted; the
  journal is kept. The plan before the prompt shows the same skips.
  New `src/deployment/rollback-executor/recreated-copy-vouch.ts`; TLA+ model
  `live-identity`; fixture `rollback-deferred-old-gone`.
