# Access key on another stack's IAM user

Stack `CdkdForeignKeyUserOwner` owns an IAM user named per run (`cdkd-akfu-<time>-<n>`, from
`CDKD_FOREIGN_KEY_USER_NAME`);
stack `CdkdForeignKeyHolder` owns an access key on that user, by name. CloudFormation's
user handler deletes the user's remaining access keys; cdkd does the same except for a key a
cdkd state records. Removing the user from its stack must therefore refuse and keep the other
stack's key ([#8902](https://github.com/go-to-k/cdkd/issues/8902)).

## What it verifies

1. **Deploy both stacks**: the key is on the user.
2. **Remove the user from its stack** (`CDKD_TEST_NO_USER=true`): the deploy exits 2,
   the refusal names the user and the other stack's key id with its delete
   command, and the user and key survive in IAM and in both states.
3. **Restore the user, destroy the holder, add an out-of-band key** (`aws iam create-access-key`,
   recorded by no state), **then destroy the owner**: the user goes with that key, as
   CloudFormation's handler does, and both state files are gone.
