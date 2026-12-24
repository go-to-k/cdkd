# rollback-leftover-settings

Integration test for [#9067](https://github.com/go-to-k/cdkd/issues/9067): a
failed deploy that ADDS a setting to a resource is rolled back, and the setting
is back at the value AWS held before, or named by the rollback and reported by
`cdkd drift`. Many AWS APIs keep a value an update omits, so sending the
previous template alone leaves it live.

`CdkdRollbackLeftoverSettings` covers three shapes: nested members (a Route 53
health check, Cloud Control), top-level properties (a Cognito user pool client,
Cloud Control) and an attribute list (a target group, SDK provider). The health
check's `ResourcePath` had no value before and cannot be unset by an update, so
it is the one drift reports.

The same failure runs twice: with the automatic rollback, and with
`--no-rollback` followed by `cdkd rollback`.

```bash
STATE_BUCKET=<your state bucket> ./verify.sh
```
