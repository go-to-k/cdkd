# S3 configuration order

Run `verify.sh` with `STATE_BUCKET` set and a built CLI. Use a single run per
account and region. The stack creates one general purpose bucket with two
entries each for analytics, Intelligent-Tiering, inventory and metrics.
Only one analytics entry exports data. The metrics edit changes the literal
prefix `[2024]` to `[ 2024 ]`, which selects different object keys.

The update changes one prefix in each pair. The test checks the other
prefix, the bucket's contents and the recorded update. It simulates an older
capture by marking analytics and metrics as unconfirmed. The template also
declares empty filter and optional field lists. After editing all four
prefixes through S3, it runs `cdkd drift --revert`, checks both entries in
each list and verifies that drift is clear before destroying the stack.
