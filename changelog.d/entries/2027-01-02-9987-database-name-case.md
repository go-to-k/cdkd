- **`Ref` of a database, a cache or one of their groups now gives the name AWS stores**
  (issue [#9987](https://github.com/go-to-k/cdkd/issues/9987)) — RDS, DocumentDB, Neptune, ElastiCache, DAX and Redshift store these names in
  lower case, and CloudFormation returns that. cdkd returned the name as the
  template spells it. Two things broke for a name with upper-case letters:
  creating an Aurora, DocumentDB or Neptune cluster whose subnet group is a
  `Ref` failed with `DBSubnetGroupNotFoundFault`, and a CloudWatch alarm on
  `MyService-Db` named a dimension that has no metric, so it never fired. A
  create and an import now record the lower-case name for DB clusters and
  instances, global clusters, DAX clusters, DB, cache and DAX subnet groups,
  cache clusters, replication groups, serverless caches, RDS option groups,
  RDS, DocumentDB, Neptune, DAX and Redshift parameter groups, and RDS proxies
  and their endpoints, including the names cdkd generates for proxies and
  endpoints.
  A resource already in state keeps its recorded case, also when it is imported
  again, until it is replaced, and a `Ref` to it gives that case. A new RDS,
  DocumentDB or Neptune cluster that reads such a subnet group still works,
  because cdkd sends the lower-case name, unless cdkd creates that cluster
  through Cloud Control. To correct an alarm on such a resource, write the
  lower-case name in the alarm. cdkd treats both spellings as one resource
  wherever it decides whether another record still holds it, so a deploy, a
  rollback or a cleanup does not delete it over a difference in case. `cdkd drift`
  and `cdkd import` no longer report such a resource as different from its
  template because AWS shows its name in lower case, and changing only the case
  of the name in the template no longer plans a replacement.
