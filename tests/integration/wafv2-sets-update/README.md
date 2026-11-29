# wafv2-sets-update

WAFv2 `IPSet`, `RegexPatternSet` and `RuleGroup` in their CDK-default shape (no
name, no description) update in place, and `cdkd drift --revert` restores an
out-of-band change (go-to-k/cdkd#7262). Before the fix every update and every
revert failed: Cloud Control reads back `Description: ""` and its model
validation refuses it against the schema pattern.

```bash
STATE_BUCKET=<bucket> AWS_REGION=us-east-1 ./verify.sh
```

Phases: create; `CDKD_TEST_UPDATE=true` changes the addresses, the regex list
and the rule's country codes (physical ids unchanged, live values read back,
drift clean); the IP set's addresses are changed out of band, drift reports
exactly it, `drift --revert` restores them; destroy, and each resource and the
state file are gone.
