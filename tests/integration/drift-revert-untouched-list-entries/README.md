# Drift revert of list entries a deploy leaves untouched

Real-AWS test for [#9335](https://github.com/go-to-k/cdkd/issues/9335).

An update of an IAM role's managed and inline policies, or of a security
group's ingress rules, applies only the difference between the previous and the
new template, so an entry added outside cdkd stays in AWS. The capture right
after that update must not record the list as unshown, or `cdkd drift --revert`
refuses to remove the added entry.

## Steps

1. Deploy a role (two managed policies, one inline policy) and a security group
   (two ingress rules); drift is clean.
2. Outside cdkd: attach `ReadOnlyAccess`, put an inline policy `oob`, and
   authorize port 3306.
3. Deploy with `CDKD_TEST_UPDATE=shrink` (one managed policy and one rule fewer,
   one more inline policy). The three additions survive; neither record lists
   the changed keys in `sentUnshownKeys`.
4. `cdkd drift` reports the three additions (exit 1).
5. `cdkd drift --revert -y` removes them (exit 0), with physical ids unchanged.
6. `cdkd drift` is clean; destroy.

```bash
./verify.sh
```
