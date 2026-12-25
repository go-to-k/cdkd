# failed-update-accepted-write

What a failed update already sent is undone, and nothing else (go-to-k/cdkd#9326).

An IAM role's update attaches one managed policy and then fails on one that does
not exist. The IAM provider marks nothing as unsettled, so before the fix the
automatic rollback left the first policy attached, and after `--no-rollback` a
deploy of the old template said `No changes detected`.

`verify.sh` checks that the automatic rollback detaches it, that after
`--no-rollback` the old template detaches it, that a third template detaches it
too, and that two failures in a row leave nothing of either. Each time, the policies two sibling resources put on the same role must
still be there. It then destroys the stack and asserts the role is gone.
