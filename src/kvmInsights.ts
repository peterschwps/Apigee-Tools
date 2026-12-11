// What editors of key value map entries tell beyond the text: hovers that
// decode certificates, keys, and tokens, and diagnostics for expiring
// certificates and broken PEM blocks, which a quick fix repairs.
import * as vscode from 'vscode';
import {
  hoverAt,
  inspectValue,
  jwtLanguage,
  languageOf,
  listLanguage,
  listProblems,
  pemInfo,
  repairPem,
} from './kvm';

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

  /**
   * Shows the problem of a value on its first line, and the empty and
   * repeated items of a list where they are. Plain text that turns into a
   * list or a JWT, as in a new entry, gets the colors of one.
   */
  const check = (document: vscode.TextDocument) => {
    if (document.uri.scheme !== scheme) return;
    const text = document.getText();
    const language = languageOf(text);
    if (
      document.languageId === 'plaintext' &&
      (language === listLanguage || language === jwtLanguage)
    ) {
      void vscode.languages.setTextDocumentLanguage(document, language);
      return;
    }
    const found: vscode.Diagnostic[] = [];
    const { format, problem } = inspectValue(text);
    if (problem && checked.has(format)) {
      const diagnostic = new vscode.Diagnostic(
        document.lineAt(0).range,
        problem.message,
        problem.sign === 'error'
          ? vscode.DiagnosticSeverity.Error
          : vscode.DiagnosticSeverity.Warning,
      );
      if (pemInfo(text).broken) diagnostic.code = repairCode;
      found.push(diagnostic);
    }
    if (document.languageId === listLanguage) {
      for (const { start, end, message } of listProblems(text)) {
        found.push(
          new vscode.Diagnostic(
            new vscode.Range(
              document.positionAt(start),
              document.positionAt(end),
            ),
            message,
            vscode.DiagnosticSeverity.Warning,
          ),
        );
      }
    }
    for (const diagnostic of found) diagnostic.source = 'Apigee Tools';
    diagnostics.set(document.uri, found);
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
        provideHover: (document, position) => {
          const hover = hoverAt(
            document.getText(),
            document.offsetAt(position),
          );
          return hover
            ? new vscode.Hover(
                new vscode.MarkdownString(hover.text),
                new vscode.Range(
                  document.positionAt(hover.start),
                  document.positionAt(hover.end),
                ),
              )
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
