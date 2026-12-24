import ts from 'typescript-v6';

const READ = /^(Get|Describe|List|Head|BatchGet|Search)\w*Command$/;

/** Write commands and awaited helpers before a refusal or a replacement inside update(), in that function only. */
export function callsBeforeRefusal(files: ReadonlyMap<string, string>): {
  sites: number;
  calls: string[];
} {
  let sites = 0;
  const calls = new Set<string>();
  for (const [name, text] of files) {
    if (!/new ResourceUpdateNotSupportedError|beforeReplace/.test(text)) continue;
    const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      const refuses =
        ts.isNewExpression(node) && node.expression.getText() === 'ResourceUpdateNotSupportedError';
      const replaces = ts.isCallExpression(node) && /\bbeforeReplace$/.test(node.expression.getText());
      if (refuses || replaces) {
        sites++;
        let fn: ts.Node | undefined = node;
        while (fn !== undefined && !ts.isFunctionLike(fn)) fn = fn.parent;
        if (fn !== undefined) collect(fn, node.pos);
      }
      ts.forEachChild(node, visit);
    };
    const collect = (fn: ts.Node, before: number): void => {
      const label = (fn as ts.FunctionDeclaration).name?.getText() ?? '';
      const walk = (node: ts.Node): void => {
        if (node.pos >= before) return;
        if (ts.isNewExpression(node)) {
          const command = node.expression.getText();
          if (command.endsWith('Command') && !READ.test(command)) {
            calls.add(`${name}#${label}: ${command}`);
          }
        } else if (ts.isAwaitExpression(node) && !/new \w+Command\(/.test(node.getText())) {
          const called = (
            ts.isCallExpression(node.expression) ? node.expression.expression : node.expression
          )
            .getText()
            .replace(/\s+/g, '');
          if (!/\.config\.region$|\bbeforeReplace$/.test(called)) calls.add(`${name}#${label}: ${called}`);
        }
        ts.forEachChild(node, walk);
      };
      ts.forEachChild(fn, walk);
    };
    visit(file);
  }
  return { sites, calls: [...calls].sort() };
}
