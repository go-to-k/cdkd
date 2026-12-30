- **A `cdkd rollback` re-run no longer deletes or reverts a resource that only
  reuses the id of a copy an interrupted run re-created**
  (issue [#9741](https://github.com/go-to-k/cdkd/issues/9741)). The re-run
  trusted the journal's "re-created" link, so a fixed name freed and taken again
  between the two runs was deleted. A link now also journals the identity the
  re-create's create returned and the identity of the copy it replaced (a new
  segment field older cdkd ignores; the journal stays version 1, no state
  change). Across runs the re-run reads the identity, again right before it sends
  the delete (also for a copy re-created under its own name), and acts only on an
  exact match, for the IAM, DynamoDB, RDS, DocumentDB, Neptune, log group, state
  machine and ECR types cdkd already records an identity for, and now Kinesis and
  Firehose streams, Auto Scaling groups, CodeBuild projects, EventBridge archives,
  Glue security configurations, CodeCommit repositories, ECS services and Lambda
  function URLs. An id AWS generates acts with no read. Any other type, a failed
  read or an older cdkd's link is left with a warning naming the id and exit 2,
  where it used to be deleted; the journal is kept. The plan before the prompt
  makes the same read and shows the same skips.
  New `src/deployment/rollback-executor/recreated-copy-vouch.ts`; TLA+ model
  `live-identity`; fixture `rollback-deferred-old-gone`.
