- **`Ref` of a database or a cache cluster now gives the name AWS stores**
  (issue [#9987](https://github.com/go-to-k/cdkd/issues/9987)) — RDS, DocumentDB, Neptune and ElastiCache store these names in lower case, and
  CloudFormation returns that. cdkd returned the name as the template spells
  it, so a CloudWatch alarm on `MyService-Db` named a dimension that has no
  metric and never fired, and `deploy`, `diff` and `drift` all reported
  success. A create and an import now record the lower-case name for DB
  clusters, DB instances, DB and cache subnet groups, cache clusters, and RDS
  proxies and their endpoints, including a proxy name cdkd generates. Nothing
  changes for a resource an earlier version created: its record, and what
  reads it, keep the declared case until it is replaced. To correct an alarm
  on one, give the alarm the lower-case name in the template. An RDS proxy
  name also counts as the same name in any case when a replacement looks for
  the holder of a name that is taken.
