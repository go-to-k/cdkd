# Access key on another stack's IAM user

Stack `CdkdForeignKeyUserOwner` owns an IAM user named per run (`cdkd-akfu-<time>-<n>`, from
`CDKD_FOREIGN_KEY_USER_NAME`);
stack `CdkdForeignKeyHolder` owns an access key on that user, by name. Removing the
user from its stack must not delete the other stack's key (cdkd never deletes a
key with its user): CloudFormation's
`DeleteUser` fails with `DeleteConflict` while the user has keys, and cdkd
refuses the same way ([#8902](https://github.com/go-to-k/cdkd/issues/8902)).

## What it verifies

1. **Deploy both stacks**: the key is on the user.
2. **Remove the user from its stack** (`CDKD_TEST_NO_USER=true`): the deploy exits 2,
   the refusal names the user and the other stack's key id with its delete
   command, and the user and key survive in IAM and in both states.
3. **Restore and destroy both**: the user, the key and both state files are gone.
