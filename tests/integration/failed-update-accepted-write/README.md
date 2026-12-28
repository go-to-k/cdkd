# failed-update-accepted-write

What a failed update already sent is undone, and nothing else (go-to-k/cdkd#9326).

An IAM role's update attaches one managed policy and then fails on one that does
not exist. The IAM provider marks nothing as unsettled, so before the fix the
automatic rollback left the first policy attached, and after `--no-rollback` a
deploy of the old template said `No changes detected`.

`verify.sh` checks that the automatic rollback detaches it, that after
`--no-rollback` the old template detaches it, that a third template detaches it
too, and that two failures in a row leave nothing of either. A security group update
that opens one port and then fails on a rule AWS cannot parse checks that the
port is closed again although AWS refuses to undo the rule, and that a rule
added by hand stays. Each time, the policies two sibling resources put on the same role must
still be there. It then destroys the stack and asserts the role is gone.

A custom resource changed together with its handler, whose new code writes and
then fails, checks that the handler is called again with the previous
properties, by its old code, before the bucket it filled is deleted: in the automatic rollback, in
`cdkd rollback --revert-failed`, and in a deploy of the old template
(go-to-k/cdkd#9329).

A second role reads two secrets in `Fn::Base64`, one through a parameter and one
inline, which state and the rollback journal hold only as `***`. An update to
other keys of the secret changes its description and then fails on a tag value
that is too long. After `--no-rollback`, `cdkd diff` lists the role, the old
template puts the description back, the deploy after that finds no changes, and
no secret value is in state, the rollback journal or the output
(go-to-k/cdkd#9209).

An endpoint moved to a route table that does not exist, and a stream given an
encryption beside a retention past the maximum, are updates AWS refuses whole,
and it refuses their undo as well. `cdkd rollback --revert-failed` must finish, with both as they
were (go-to-k/cdkd#9599).
