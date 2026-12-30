- **Reverting a failed update no longer takes what the update attempted for what AWS holds** (issue [#9797](https://github.com/go-to-k/cdkd/issues/9797)). When a
  deploy added a custom attribute to an `AWS::Cognito::UserPool` and AWS refused
  the update, `cdkd rollback --revert-failed` (or the automatic rollback, when it
  reverted the pool) recorded the attribute although the pool never got it. The
  corrected deploy then reported "No changes detected" and never added it, and a
  template without it was refused with advice to recreate the pool. cdkd now reads
  the pool before it plans a `Schema` change. This also lets a deploy finish when
  an earlier failed one had already added the attribute; AWS used to refuse the
  second add. A deploy that does not change `Schema` makes no extra call. If an
  older version left such a record, `cdkd drift` shows the missing attribute;
  add it with `aws cognito-idp add-custom-attributes`. In the same way (issue
  [#9804](https://github.com/go-to-k/cdkd/issues/9804)), the
  revert of a Multi-AZ `AWS::RDS::DBCluster` update that RDS refused recorded the
  larger `AllocatedStorage` as if the cluster had it, and could grow the cluster
  to it; it now takes the size the cluster has. Reverting
  a refused update that would add Object Lock to an `AWS::S3::Bucket` turned
  Object Lock on, for good (issue
  [#9806](https://github.com/go-to-k/cdkd/issues/9806)); it now reads the bucket
  and also leaves a hand-made retention rule or notification alone. The revert
  keeps the real database and collection of a DocumentDB event source, and the
  real password mode of an `AWS::DocDB::DBCluster`. Changed
  `src/provisioning/providers/`: `cognito/update.ts`,
  `rds/{cluster-members,cluster-update,instance-update}.ts`,
  `s3-bucket/{update-delete,apply-diffs}.ts`,
  `lambda-eventsource/{shared,update}.ts`, `docdb/cluster-update.ts`; fixtures
  `cognito-schema-rollback`, `rds-multiaz-cluster`, `s3-object-lock`.
