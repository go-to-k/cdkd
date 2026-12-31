# rollback-autodelete-bucket-rename

Regression fixture for issue #9886: a deploy that renames an S3 bucket with
`autoDeleteObjects` fails, and its automatic rollback must delete the new
bucket. The auto-delete custom resource answers the bucket's name as its
physical id, so the new bucket's record held that id until the bucket's own
step, which kept the bucket for the id. Every later deploy of the corrected
template was then refused, since the kept bucket held the name.

1. Deploy bucket `one`, with an object in it and two parameters reading its name.
2. Rename to `two` plus a queue AWS refuses: the deploy fails, the rollback
   deletes `two`, and `one` keeps its object.
3. The same, but what fails is the update of a parameter that reads the bucket.
4. Deploy the rename alone: `two` is live and `one` is gone.
5. Destroy leaves nothing, state versions swept.

Run with `/run-integ rollback-autodelete-bucket-rename`.
