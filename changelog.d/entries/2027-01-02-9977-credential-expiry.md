- **A deploy whose credentials expire while AWS creates resources no longer
  strands them** (issue [#9977](https://github.com/go-to-k/cdkd/issues/9977)).
  Neither the state nor the rollback journal can be written after the expiry, so
  the same deploy failed every time on its own resources (`already exists`,
  `MountTargetConflict`), and a NAT gateway stayed billed and untracked. cdkd
  now writes the creates in progress to the rollback journal 90 seconds before
  the credentials expire, or after 10 minutes when temporary credentials do not
  say when they end. The next deploy takes them back, or deletes them and
  creates them again. A NAT gateway left behind is deleted before the new one is
  created, since AWS accepts the second one and fails it minutes later. A create
  that the next deploy cannot pick up is listed with the `cdkd import` command
  that takes it over. Waits stop at once when AWS answers that the credentials
  expired. A `--role-arn` session is renewed before its hour ends, except under
  `cdkd local`. A deploy that ends before all this makes no extra call. A
  force-quit now journals a create Cloud Control is running as well.
  Changed: `src/deployment/deploy-engine/execute/{expiry-checkpoint,journal-checkpoint,expired-credentials-report,force-quit-flush}.ts`,
  `src/deployment/deploy-engine/create-over-leftover.ts`,
  `src/deployment/resource-deadline.ts`,
  `src/utils/{role-arn,aws-client-defaults,expired-credentials}.ts`.
  Tests: `tests/unit/deployment/expiry-checkpoint-9977.test.ts`,
  `specs/tla/{expiry-checkpoint,create-over-leftover}/`; integ
  `deploy-credential-expiry`.
