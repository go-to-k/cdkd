# Drift of a property AWS refused to return E2E Test

Real-AWS test for go-to-k/cdkd#9150, #9151, #9152 and #9161.

## What it does

1. Build cdkd and install the app.
2. `cdkd deploy`: five Glue resources with a declared `Tags` and five without,
   a REST API, an EFS file system, a DynamoDB table, a global table with one
   replica, a gateway VPC endpoint, a log group, a Cognito identity pool with two ordered
   role-mapping rules, and a role denied `glue:GetTags` and
   `dynamodb:GetResourcePolicy`. `cdkd drift` is clean.
3. `cdkd drift --role-arn <that role>` exits 2 and names the missing
   permissions; `--revert` under it leaves the declared Glue tags in AWS.
4. A deploy under the same role changes the tags. Its own read of them is
   denied, so state records them as unread. `cdkd drift` with full permissions
   is then clean and `--revert` keeps the tags.
5. Out of band: a tag on each untagged Glue resource, a policy on the REST API,
   the file system, both tables, the endpoint and the log group, and the two role-mapping rules
   swapped.
6. `cdkd drift` reports all twelve (exit 1).
7. `cdkd drift --revert --yes` removes or restores each; drift is clean.
8. `cdkd destroy`; every resource is gone.

## Run it

```bash
AWS_REGION=us-east-1 ./verify.sh
```
