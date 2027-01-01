- **A DMS replication instance can be resized** (issue
  [#9959](https://github.com/go-to-k/cdkd/issues/9959)). DMS takes about 15
  minutes or longer to apply a new class or storage size to an
  `AWS::DMS::ReplicationInstance`, and its Cloud Control handler stops waiting
  after about 10 and reports an internal failure. The deploy failed, and its
  rollback failed too, because DMS refuses a change while it applies another.
  cdkd now keeps waiting until DMS is done (up to 2 hours), and checks that AWS holds the new
  values, because the handler can report success for a change that DMS refused.
  Changed: `src/provisioning/cloud-control/replication-instance-resend.ts`.
  Tests: `tests/unit/provisioning/cc-replication-instance-resend-9959.test.ts`;
  integ `dms-replication-instance-resize`.
