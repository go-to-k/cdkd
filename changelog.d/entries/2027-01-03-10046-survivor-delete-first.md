- **A failed change of a VPC's CIDR is rolled back with its internet gateway** (issue
  [#10046](https://github.com/go-to-k/cdkd/issues/10046), recurrence of
  [#6958](https://github.com/go-to-k/cdkd/issues/6958)). An internet gateway holds one attachment,
  so the rollback has to delete the new attachment before it re-creates the old one. It created the
  old one first whenever the same deploy had also replaced the VPC, AWS refused with
  `Resource.AlreadyAssociated`, and the old VPC stayed without its gateway, on every re-run of
  `cdkd rollback` too. The rollback now reads the old VPC from AWS and, when it still exists, deletes
  the new attachment first. The same holds for the other types cdkd replaces delete-first, such as
  an Elastic IP association whose instance was replaced. When AWS does not show the old resource,
  the new copy is still kept until the old one is re-created. Files:
  `src/deployment/rollback-executor/plan/delete-first.ts`,
  `src/deployment/rollback-executor/replaced-survivor.ts`,
  `src/deployment/rollback-executor/replay-reverse-replacement.ts`,
  `src/cli/commands/rollback/preview-holds.ts`.
