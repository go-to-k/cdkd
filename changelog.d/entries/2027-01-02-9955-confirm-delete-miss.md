- **A database delete answered "not found" is checked with a read** (issue
  [#9955](https://github.com/go-to-k/cdkd/issues/9955), class of
  [#9951](https://github.com/go-to-k/cdkd/issues/9951)). A delete call can
  answer "not found" for a resource that still exists, and cdkd then reported
  success and lost the record. FSx already confirmed it; now RDS, DocumentDB and
  Neptune clusters and instances and ElastiCache clusters do too, through one
  shared step (`src/provisioning/confirm-delete-miss.ts`). If the resource is
  still there, the delete fails and the record stays. If it is already being
  deleted, cdkd waits for it, and with `DeletionPolicy: Snapshot` only when that
  delete takes cdkd's final snapshot. An ordinary delete makes no extra request.
  A GameLift game server group that is still there after such an answer keeps its
  record too. After any delete of these databases, a denied status read no longer
  counts as proof in a rollback that the old database was kept.
  Every other type with its own provider now states why its answer can be
  trusted, and a new one without a reason fails the tests.
