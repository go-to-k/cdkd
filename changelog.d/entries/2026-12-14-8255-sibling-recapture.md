- **Drift no longer restores what a removed sibling wrote on its parent**
  (go-to-k/cdkd#8255, a recurrence of #1498). `cdkd drift` skips such a key when the parent's create-time snapshot read it
  empty, because a sibling resource or an AWS service fills it later. An
  in-place update of the parent (or a rollback's revert of it) re-read the key
  with that writer's value — a CodeDeploy deployment group's launch hook on an
  Auto Scaling group, a capacity provider on an ECS cluster, a
  `SubnetCidrBlock`'s IPv6 CIDR on a subnet — and recorded it. Once the writer
  was removed, `cdkd drift` reported the value lost, and `drift --revert` wrote
  it back (an orphaned launch hook that stalled every new instance) or failed
  forever. An in-place re-capture now names each undeclared key the previous
  snapshot of the same resource recorded empty (or left out, on a key another
  resource type writes) and that now reads set, in the record's
  `undeclaredWrittenKeys`, and drift does not compare it while it stays
  undeclared (`provisioning/undeclared-unset-recapture.ts`), matching
  CloudFormation, which compares only declared properties. The snapshot itself
  keeps the value as read. A snapshot an earlier cdkd already recorded this way
  is cleared by `cdkd drift --accept` or `cdkd state refresh-observed` once the
  writer is gone.
