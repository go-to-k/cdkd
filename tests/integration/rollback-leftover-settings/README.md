# rollback-leftover-settings

Integration test for [#9067](https://github.com/go-to-k/cdkd/issues/9067),
[#9141](https://github.com/go-to-k/cdkd/issues/9141) and
[#9143](https://github.com/go-to-k/cdkd/issues/9143): a failed deploy that ADDS
a setting to a resource is rolled back, and the setting is back at the value AWS
held before, or named by the rollback and reported by `cdkd drift`. Many AWS APIs
keep a value an update omits, so sending the previous template alone leaves it
live, and some reset one instead.

| Resource | Shape | After the rollback |
| --- | --- | --- |
| Route 53 health check | nested members, Cloud Control | put back; `ResourcePath` had no value before and cannot be unset, so it is named and reported |
| Cognito user pool client | top-level properties, Cloud Control | put back |
| Target group | an attribute list, SDK provider | put back |
| Athena workgroup | declared as AWS held it, and reset by the revert | named and reported |
| S3 bucket | its own update fails, and moved it to Cloud Control; S3 may or may not have applied the ownership first | as before, or named and reported |
| Network interface | `SourceDestCheck`, whose removal AWS refuses | the earlier value is sent; the template still diffs clean |
| SNS topic, Secrets Manager secret | an unset attribute that reads back as its default | put back, and not named |

The same failure runs twice: with the automatic rollback, and with
`--no-rollback` followed by `cdkd rollback --revert-failed`. A third failure is
the network interface's own update, which Cloud Control accepts and EC2 refuses:
its rollback sends the earlier `SourceDestCheck` as well.

```bash
STATE_BUCKET=<your state bucket> ./verify.sh
```
