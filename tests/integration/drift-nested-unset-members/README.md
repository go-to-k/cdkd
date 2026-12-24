# Drift revert of nested members unset at record time E2E Test

Real-AWS test for go-to-k/cdkd#8846, #8910 and #9069. Most APIs keep a member an
update omits, so `cdkd drift --revert` left a nested member someone added
outside cdkd live. Each measured member is now sent the value that clears it,
or withheld with the reason.

## What it does

1. `cdkd deploy`: an HTTP API with an integration and a stage, a REST API stage
   with an access log and no format, a second HTTP API with no CORS, an Auto Scaling group with a mixed
   instances policy and a lifecycle hook, an ECS service, a cache policy, an
   origin request policy and a response headers policy (all on Cloud Control), and a Firehose stream. The
   group and the service hold no instance or task.
2. `cdkd drift` is clean.
3. Set a member each block leaves out, with the AWS CLI.
4. `cdkd drift` reports all eleven resources (exit 1).
5. `cdkd drift --revert --yes` exits 2. Every member is cleared, read back from
   AWS, except two that AWS cannot clear in place: the lifecycle hook's role
   and Firehose's S3 backup mode. Both are withheld with the reason, and the
   rest of their resource is reverted.
6. `cdkd drift` reports only those two resources.
7. Remove a declared REST stage variable, record that with
   `cdkd state refresh-observed`, then set it again beside an undeclared one.
   The revert (exit 2) keeps the declared variable and removes the other.
8. `cdkd destroy`; every resource and `state.json` are gone.

## Run

```bash
/run-integ drift-nested-unset-members
```
