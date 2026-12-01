// What editors of key value map entries tell beyond the text: hovers that
// decode certificates, keys, and tokens, and diagnostics for expiring
// certificates and broken PEM blocks, which a quick fix repairs.
import * as vscode from 'vscode';
import { describeValue, inspectValue, pemInfo, repairPem } from './kvm';

const repairCode = 'repair-pem';

/** The formats whose problems the editor shows; JSON has its own checks. */
const checked = new Set([
  'certificate',
  'publicKey',
  'privateKey',
  'pem',
  'jwt',
]);

export function registerKvmInsights(
  context: vscode.ExtensionContext,
  scheme: string,
): void {
  const diagnostics = vscode.languages.createDiagnosticCollection('apigee-kvm');

  /** Shows the problem of a value on its first line. */
  const check = (document: vscode.TextDocument) => {
    if (document.uri.scheme !== scheme) return;
    const text = document.getText();
    const { format, problem } = inspectValue('', text);
    if (!problem || !checked.has(format)) {
      diagnostics.delete(document.uri);
      return;
    }
    const diagnostic = new vscode.Diagnostic(
      document.lineAt(0).range,
      problem.message,
      problem.sign === 'error'
        ? vscode.DiagnosticSeverity.Error
        : vscode.DiagnosticSeverity.Warning,
    );
    diagnostic.source = 'Apigee Tools';
    if (pemInfo(text).broken) diagnostic.code = repairCode;
    diagnostics.set(document.uri, [diagnostic]);
  };

  context.subscriptions.push(
    diagnostics,
    vscode.workspace.onDidOpenTextDocument(check),
    vscode.workspace.onDidChangeTextDocument(event => check(event.document)),
    vscode.workspace.onDidCloseTextDocument(document =>
      diagnostics.delete(document.uri),
    ),
    vscode.languages.registerHoverProvider(
      { scheme },
      {
        provideHover: document => {
          const description = describeValue(document.getText());
          return description
            ? new vscode.Hover(new vscode.MarkdownString(description))
            : undefined;
        },
      },
    ),
    vscode.languages.registerCodeActionsProvider(
      { scheme },
      {
        provideCodeActions: (document, _range, { diagnostics: found }) => {
          const broken = found.filter(item => item.code === repairCode);
          if (!broken.length) return [];
          const action = new vscode.CodeAction(
            'Repair PEM',
            vscode.CodeActionKind.QuickFix,
          );
          const text = document.getText();
          action.edit = new vscode.WorkspaceEdit();
          action.edit.replace(
            document.uri,
            new vscode.Range(
              document.positionAt(0),
              document.positionAt(text.length),
            ),
            repairPem(text),
          );
          action.diagnostics = broken;
          action.isPreferred = true;
          return [action];
        },
      },
      { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] },
    ),
  );
  vscode.workspace.textDocuments.forEach(check);
}
