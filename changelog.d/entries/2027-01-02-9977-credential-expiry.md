- **Creates running when the credentials expire are not stranded** (issue [#9977](https://github.com/go-to-k/cdkd/issues/9977)).
  Neither the state nor the rollback journal can be written after the expiry, so
  the same deploy failed every time on its own resources (`already exists`,
  `MountTargetConflict`), and a NAT gateway stayed billed and untracked. cdkd
  now writes the creates in progress to the rollback journal 90 seconds before
  the credentials expire, or after 10 minutes when temporary credentials do not
  say when they end. The next deploy takes them over, or deletes them and
  creates them again. A Cloud Control create whose id is a name is taken over
  too, when its creation time proves that the earlier deploy made it. A NAT
  gateway left behind is deleted before the new one is created, since AWS
  accepts the second one and fails it minutes later. A create that the next
  deploy cannot pick up is listed, with the `cdkd import` command that takes it
  over where there is one. Waits stop at once when AWS answers that the
  credentials expired. A `--role-arn` session is renewed before its hour ends,
  except under `cdkd local`. A deploy that ends before all this makes no extra
  call. A force-quit now journals a create Cloud Control is running as well.
  Changed: `src/deployment/deploy-engine/execute/{expiry-checkpoint,journal-checkpoint,expired-credentials-report,force-quit-flush}.ts`,
  `src/deployment/deploy-engine/create-over-leftover.ts`,
  `src/deployment/cc-pending-requests.ts`,
  `src/provisioning/cloud-control/created-by-request.ts`,
  `src/deployment/resource-deadline.ts`,
  `src/utils/{role-arn,aws-client-defaults,expired-credentials}.ts`.
  Tests: `tests/unit/deployment/expiry-checkpoint-9977.test.ts`,
  `specs/tla/{expiry-checkpoint,create-over-leftover}/`; integ
  `deploy-credential-expiry`.
