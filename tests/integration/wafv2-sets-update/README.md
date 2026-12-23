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
drift clean); the IP set's addresses and the regex list are changed out of
band, drift reports exactly those two, `drift --revert` restores them;
`CDKD_TEST_UPDATE=desc` declares a description on the IP set and the next
`true` deploy removes it again (gone on AWS, drift clean);
`CDKD_TEST_UPDATE=capacity` raises the rule group's capacity: `cdkd diff` marks
the replacement, the deploy creates a new group, the web ACL uses it and the old
one is gone (go-to-k/cdkd#9049); destroy, and each resource and the state file
are gone.
