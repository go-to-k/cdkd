# custom-resource-inline-response-module

Custom resources whose inline Lambda handlers load the `cfn-response` (Node.js)
or `cfnresponse` (Python) module
([#9179](https://github.com/go-to-k/cdkd/issues/9179)). CloudFormation adds the
module to such a function's package, and so does cdkd.

## Configuration

- Node.js 22 (callback style), Node.js 24 (promise, no `context.done`) and
  Python 3.13 inline handlers, each behind one custom resource.
- An SSM parameter per custom resource reads its `Data` (a non-ASCII value).
- A plain inline function that only names the module in a comment.

## Flow

1. Deploy: every handler responds, the readers hold the `Data`, the packages
   hold the module (the plain one only `index.js`), and no log holds the `Data`.
2. Redeploy unchanged: nothing is uploaded; `cdkd diff` and `cdkd drift` are clean.
3. Update the code and the properties: the new `Data` reaches the readers.
4. A Python and then a Node.js handler answers `FAILED`: the deploy fails with
   the handler's reason, and the readers keep their values.
5. Destroy: every handler gets its Delete, and nothing is left.
