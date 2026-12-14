import path from 'node:path';
import { minimatch } from 'minimatch';
import * as vscode from 'vscode';
import {
  bundlePolicyNames,
  findBundleRoot,
  lintFile,
  manifestPolicyFixes,
  readXml,
} from './bundle';
import {
  bundleNameAt,
  planBundleRename,
  type BundleSymbol,
} from './bundleRename';
import { complete, type Suggestion } from './completion';
import { conditionFormat, type ConditionLayout } from './conditions';
import { registerDashboard, type WorkspaceBundle } from './dashboard';
import { disableDirectiveEdit, type TextEdit } from './fixes';
import {
  isBundleScript,
  languageVersionEdit,
  lintScript,
  type ScriptIssue,
} from './javascript';
import { classifyDocument, type LintIssue } from './linter';
import {
  findDefinitions,
  findReferences,
  outline,
  symbolAt,
  type NamedSymbol,
  type OutlineKind,
  type OutlineSymbol,
  type Place,
  type Workspace,
} from './navigation';
import {
  planPolicyRename,
  policyNameAt,
  type PlannedRename,
  type RenameMove,
  type RenameGroup,
  type RenameWorkspace,
} from './rename';
import {
  loadSpecifications,
  type DocumentKind,
  type DocumentSpec,
} from './spec';
import { parseXml, rootElementName } from './xml';
import { pluginName, type PluginSettings } from './typescriptPlugin';

/** Lint results of one document version, kept for its quick fixes. */
type Published = { version: number; issues: LintIssue[] };
type PublishedScript = { version: number; issues: ScriptIssue[] };

const setting = 'apigeeTools';
const diagnosticSource = 'Apigee Tools';
const delayMs = 250;
// Git writes conflict delimiters at the start of a line.
const mergeConflictMarker = /^(?:<{7,}|\|{7,}|>{7,})(?:[ \t][^\r\n]*)?\r?$/m;
const xmlFiles: vscode.DocumentSelector = { language: 'xml', scheme: 'file' };
const scriptFiles: vscode.DocumentSelector = {
  language: 'javascript',
  scheme: 'file',
};
const completionTriggers = ['<', ' ', '=', '"', "'", '>'];

// Documents whose steps reference policies, which completion suggests
const stepDocuments: ReadonlySet<DocumentKind | undefined> = new Set([
  'proxyEndpoint',
  'targetEndpoint',
  'sharedFlow',
]);

// Documents to re-lint when bundle files change
const referenceDocuments: ReadonlySet<DocumentKind | undefined> = new Set([
  ...stepDocuments,
  'apiProxy',
  'sharedFlowBundle',
]);
const resourceDocuments: ReadonlySet<DocumentKind | undefined> = new Set([
  'policy',
  'apiProxy',
  'sharedFlowBundle',
]);

const completionKinds: Record<Suggestion['kind'], vscode.CompletionItemKind> = {
  element: vscode.CompletionItemKind.Class,
  attribute: vscode.CompletionItemKind.Property,
  value: vscode.CompletionItemKind.Value,
};

const outlineKinds: Record<OutlineKind, vscode.SymbolKind> = {
  endpoint: vscode.SymbolKind.Module,
  flow: vscode.SymbolKind.Method,
  phase: vscode.SymbolKind.Namespace,
  step: vscode.SymbolKind.Event,
  property: vscode.SymbolKind.Property,
};

/** Reads files for navigation, preferring open documents' unsaved text. */
const navigationWorkspace: Workspace = {
  async read(file) {
    const open = vscode.workspace.textDocuments.find(
      document => document.uri.fsPath === file,
    );
    return open ? open.getText() : readXml(file);
  },
  sharedFlowDescriptors: () => bundleFiles('**/sharedflowbundle/*.xml'),
  policyFiles: () =>
    bundleFiles('**/{apiproxy,sharedflowbundle}/policies/*.xml'),
};

/** Reads files for renames, which also search flow variables in scripts. */
const renameWorkspace: RenameWorkspace = {
  ...navigationWorkspace,
  bundleFiles: () =>
    bundleFiles('**/{apiproxy,sharedflowbundle}/**/*.{xml,js,jsc,py,xsl,xslt}'),
  proxyDescriptors: () => bundleFiles('**/apiproxy/*.xml'),
  // Environments and tests of an Apigee workspace in Cloud Code
  configurationFiles: async () => [
    ...(await bundleFiles('**/environments/*/{deployments,flowhooks}.json')),
    ...(await bundleFiles('**/tests/*/products.json')),
  ],
};

/** Activates diagnostics, quick fixes, and completion for Apigee bundle XML. */
export function activate(context: vscode.ExtensionContext): void {
  const specs = loadSpecifications(context.extensionPath);
  const diagnostics =
    vscode.languages.createDiagnosticCollection('apigee-tools');
  const log = vscode.window.createOutputChannel('Apigee Tools', { log: true });
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  // Published issues keep the fix data that diagnostics cannot carry
  const published = new Map<string, Published>();
  const publishedScripts = new Map<string, PublishedScript>();
  context.subscriptions.push(diagnostics, log);
  void configureTypeScriptPlugin(log);

  function clear(uri: vscode.Uri): void {
    diagnostics.delete(uri);
    published.delete(uri.toString());
    publishedScripts.delete(uri.toString());
  }

  /** Lints a bundle script and publishes the result unless it changed. */
  async function updateScript(document: vscode.TextDocument): Promise<void> {
    const code = document.getText();
    if (mergeConflictMarker.test(code)) {
      clear(document.uri);
      return;
    }
    const configuration = settings(document);
    const version = document.version;
    const issues = await lintScript(code, document.uri.fsPath, {
      read: navigationWorkspace.read,
      rules: configuration.get('javascript.rules', {}),
      ignored: new Set(configuration.get<string[]>('ignore', [])),
    });
    if (
      document.isClosed ||
      document.version !== version ||
      !scriptApplicable(document)
    ) {
      return;
    }
    diagnostics.set(
      document.uri,
      issues.map(issue => toDiagnostic(document, issue)),
    );
    publishedScripts.set(document.uri.toString(), { version, issues });
  }

  /** Lints a document and publishes the result unless it changed meanwhile. */
  async function update(document: vscode.TextDocument): Promise<void> {
    if (scriptApplicable(document)) {
      await updateScript(document);
      return;
    }
    if (!applicable(document, specs)) {
      clear(document.uri);
      return;
    }
    const xml = document.getText();
    if (mergeConflictMarker.test(xml)) {
      clear(document.uri);
      return;
    }
    const ignored = new Set(settings(document).get<string[]>('ignore', []));
    const version = document.version;
    const issues = await lintFile(xml, document.uri.fsPath, specs, ignored);

    // Discard the result if the document changed, closed, or became excluded
    // while bundle files were read
    if (
      document.isClosed ||
      document.version !== version ||
      !applicable(document, specs)
    ) {
      return;
    }
    diagnostics.set(
      document.uri,
      issues.map(issue => toDiagnostic(document, issue)),
    );
    published.set(document.uri.toString(), { version, issues });
  }

  function cancel(key: string): void {
    const timer = timers.get(key);
    if (timer) clearTimeout(timer);
    timers.delete(key);
  }

  /** Lints a document after a delay that restarts on every change. */
  function schedule(document: vscode.TextDocument, delay = delayMs): void {
    const key = document.uri.toString();
    cancel(key);
    const version = document.version;
    timers.set(
      key,
      setTimeout(() => {
        timers.delete(key);
        if (document.version !== version) return;
        update(document).catch((error: unknown) =>
          log.error(`Linting ${document.uri.fsPath} failed:`, error),
        );
      }, delay),
    );
  }

  /** Re-lints the open documents of the given kinds. */
  function refresh(kinds: ReadonlySet<DocumentKind | undefined>): void {
    for (const document of vscode.workspace.textDocuments) {
      if (kinds.has(classifyDocument(document.uri.fsPath))) schedule(document);
    }
  }

  /** Re-lints the open bundle scripts, whose policies or libraries changed. */
  function refreshScripts(): void {
    for (const document of vscode.workspace.textDocuments) {
      if (isBundleScript(document.uri.fsPath)) schedule(document);
    }
  }

  // Watch the bundle files that references and resource checks depend on
  const referenceWatcher = vscode.workspace.createFileSystemWatcher(
    '**/{apiproxy,sharedflowbundle}/{policies,proxies,targets,sharedflows}/*.[xX][mM][lL]',
  );
  const resourceWatcher = vscode.workspace.createFileSystemWatcher(
    '**/{apiproxy,sharedflowbundle}/resources/*/*',
  );
  const refreshReferences = () => {
    refresh(referenceDocuments);
    refreshScripts();
  };
  const refreshResources = () => {
    refresh(resourceDocuments);
    refreshScripts();
  };

  context.subscriptions.push(
    referenceWatcher,
    resourceWatcher,
    referenceWatcher.onDidCreate(refreshReferences),
    referenceWatcher.onDidChange(refreshReferences),
    referenceWatcher.onDidDelete(refreshReferences),
    resourceWatcher.onDidCreate(refreshResources),
    resourceWatcher.onDidChange(refreshResources),
    resourceWatcher.onDidDelete(refreshResources),
    vscode.workspace.onDidOpenTextDocument(document => schedule(document, 0)),
    vscode.workspace.onDidChangeTextDocument(event => {
      schedule(event.document);
      // Scripts depend on the languageVersion and libraries of their policies
      if (classifyDocument(event.document.uri.fsPath) === 'policy') {
        refreshScripts();
      }
    }),
    vscode.workspace.onDidSaveTextDocument(document => schedule(document, 0)),
    vscode.workspace.onDidCloseTextDocument(document => {
      cancel(document.uri.toString());
      clear(document.uri);
    }),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (!event.affectsConfiguration(setting)) return;
      void configureTypeScriptPlugin(log);
      for (const document of vscode.workspace.textDocuments) {
        schedule(document, 0);
      }
    }),
    vscode.languages.registerCompletionItemProvider(
      xmlFiles,
      completionProvider(specs),
      ...completionTriggers,
    ),
    vscode.languages.registerCodeActionsProvider(
      xmlFiles,
      codeActionProvider(published, specs),
      {
        providedCodeActionKinds: [
          vscode.CodeActionKind.QuickFix,
          vscode.CodeActionKind.RefactorRewrite,
        ],
      },
    ),
    vscode.languages.registerCodeActionsProvider(
      scriptFiles,
      scriptCodeActionProvider(publishedScripts),
      { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] },
    ),
    vscode.languages.registerDefinitionProvider(
      xmlFiles,
      definitionProvider(specs),
    ),
    vscode.languages.registerReferenceProvider(
      xmlFiles,
      referenceProvider(specs),
    ),
    vscode.languages.registerRenameProvider(xmlFiles, renameProvider(specs)),
    vscode.languages.registerDocumentSymbolProvider(
      xmlFiles,
      outlineProvider(specs),
      { label: 'Apigee Tools' },
    ),
    {
      dispose: () => {
        for (const timer of timers.values()) clearTimeout(timer);
        timers.clear();
      },
    },
  );

  for (const document of vscode.workspace.textDocuments) schedule(document, 0);

  registerDashboard(context, {
    log,
    scanWorkspace,
  });
}

export function deactivate(): void {
  // Resources are disposed through the extension context
}

/** Suggests elements, attributes, values, and bundle policy names. */
function completionProvider(
  specs: readonly DocumentSpec[],
): vscode.CompletionItemProvider {
  return {
    async provideCompletionItems(document, position) {
      if (!applicable(document, specs)) return [];
      const xml = document.getText();
      const offset = document.offsetAt(position);
      // ponytail: reads the policies directory per request;
      // cache per bundle if large bundles feel slow.
      const policyNames = stepDocuments.has(
        classifyDocument(document.uri.fsPath),
      )
        ? await bundlePolicyNames(document.uri.fsPath)
        : [];
      const suggestions = complete(
        xml,
        offset,
        document.uri.fsPath,
        specs,
        policyNames,
      );
      return suggestions.map(suggestion =>
        toCompletionItem(document, suggestion),
      );
    },
  };
}

/** Offers fixes for diagnostics and for the manifest's policy list. */
function codeActionProvider(
  published: ReadonlyMap<string, Published>,
  specs: readonly DocumentSpec[],
): vscode.CodeActionProvider {
  return {
    async provideCodeActions(document, range, codeActionContext, token) {
      if (!applicable(document, specs) || token.isCancellationRequested)
        return [];
      const version = document.version;
      const bulkFixes = await manifestPolicyFixes(
        document.getText(),
        document.uri.fsPath,
        document.offsetAt(range.start),
        document.offsetAt(range.end),
      );
      if (
        token.isCancellationRequested ||
        document.isClosed ||
        document.version !== version
      )
        return [];

      // Fixes need the issues of the diagnostics' document version
      const current = published.get(document.uri.toString());
      const diagnosticFixes =
        current?.version === version
          ? codeActionContext.diagnostics
              .filter(diagnostic => diagnostic.source === diagnosticSource)
              .flatMap(diagnostic =>
                quickFixes(document, diagnostic, current.issues),
              )
          : [];
      return [
        ...diagnosticFixes,
        ...bulkFixes.map(({ title, edits }) =>
          fixAction(title, undefined, edit => {
            for (const change of edits) addTextEdit(edit, document, change);
          }),
        ),
        ...conditionActions(document, range, codeActionContext),
      ];
    },
  };
}

/** Offers to format the conditions that a range touches. */
function conditionActions(
  document: vscode.TextDocument,
  range: vscode.Range,
  codeActionContext: vscode.CodeActionContext,
): vscode.CodeAction[] {
  const kind = vscode.CodeActionKind.RefactorRewrite;
  if (codeActionContext.only && !codeActionContext.only.contains(kind)) {
    return [];
  }
  const { count, edits } = conditionFormat(
    document.getText(),
    document.offsetAt(range.start),
    document.offsetAt(range.end),
    conditionLayout(document),
  );
  if (!count) return [];
  const action = new vscode.CodeAction(
    count === 1 ? 'Format condition' : `Format ${count} conditions`,
    kind,
  );
  action.edit = new vscode.WorkspaceEdit();
  for (const change of edits) addTextEdit(action.edit, document, change);
  return [action];
}

/** Indents conditions like the editor of the document indents its lines. */
function conditionLayout(document: vscode.TextDocument): ConditionLayout {
  const options = vscode.window.visibleTextEditors.find(
    editor => editor.document === document,
  )?.options;
  const editorSettings = vscode.workspace.getConfiguration('editor', document);
  const tabSize =
    typeof options?.tabSize === 'number'
      ? options.tabSize
      : editorSettings.get<number>('tabSize', 4);
  const insertSpaces =
    typeof options?.insertSpaces === 'boolean'
      ? options.insertSpaces
      : editorSettings.get<boolean>('insertSpaces', true);
  // Conditions longer than the configured width break over lines
  const width = settings(document).get<number>('conditionLineWidth', 80);
  return {
    indentUnit: insertSpaces ? ' '.repeat(tabSize) : '\t',
    tabSize,
    width: Number.isFinite(width) && width > 0 ? width : 80,
  };
}

/**
 * Leads from a step to its policy, from a route rule to its target endpoint,
 * and from a flow callout to its shared flow bundle.
 */
function definitionProvider(
  specs: readonly DocumentSpec[],
): vscode.DefinitionProvider {
  return {
    async provideDefinition(document, position) {
      const symbol = navigationSymbol(document, position, specs);
      if (!symbol) return undefined;
      const places = await findDefinitions(
        symbol,
        document.uri.fsPath,
        navigationWorkspace,
      );
      const origin = toRange(document, symbol.start, symbol.end);
      return places.map(place => {
        const location = toLocation(place);
        return {
          originSelectionRange: origin,
          targetUri: location.uri,
          targetRange: location.range,
        };
      });
    },
  };
}

/**
 * Finds the steps that run a policy, the route rules of a target endpoint,
 * and the flow callouts of a shared flow.
 */
function referenceProvider(
  specs: readonly DocumentSpec[],
): vscode.ReferenceProvider {
  return {
    async provideReferences(document, position, referenceContext) {
      const symbol = navigationSymbol(document, position, specs);
      if (!symbol) return undefined;
      const places = await findReferences(
        symbol,
        document.uri.fsPath,
        navigationWorkspace,
        referenceContext.includeDeclaration,
      );
      return places.map(toLocation);
    },
  };
}

/**
 * Renames a policy, API proxy, or shared flow with its files and the places
 * that name it. Changes that may belong to another bundle of the same name
 * need confirmation in the preview.
 */
function renameProvider(specs: readonly DocumentSpec[]): vscode.RenameProvider {
  return {
    prepareRename(document, position) {
      const target = renameTarget(document, position, specs);
      if (!target) {
        throw new Error(
          'Rename works on the names of policies, API proxies, and shared flows.',
        );
      }
      const { symbol } = target;
      return {
        range: toRange(document, symbol.start, symbol.end),
        placeholder: symbol.name,
      };
    },
    async provideRenameEdits(document, position, newName) {
      const target = renameTarget(document, position, specs);
      if (!target) return undefined;
      // A RenameError's message is shown in the rename field
      const file = document.uri.fsPath;
      if (target.type === 'policy') {
        const rename = await planPolicyRename(
          target.symbol,
          file,
          newName,
          renameWorkspace,
        );
        return toWorkspaceEdit(rename, 'policy');
      }
      const rename = await planBundleRename(
        target.symbol,
        file,
        newName,
        renameWorkspace,
      );
      return toWorkspaceEdit(rename, 'bundle');
    },
  };
}

/** What a rename at a position renames: a policy, or a proxy or shared flow. */
type RenameTarget =
  | { type: 'policy'; symbol: NamedSymbol }
  | { type: 'bundle'; symbol: BundleSymbol };

function renameTarget(
  document: vscode.TextDocument,
  position: vscode.Position,
  specs: readonly DocumentSpec[],
): RenameTarget | undefined {
  if (!applicable(document, specs)) return undefined;
  const xml = document.getText();
  const offset = document.offsetAt(position);
  const kind = classifyDocument(document.uri.fsPath);
  const policy = policyNameAt(xml, offset, kind);
  if (policy) return { type: 'policy', symbol: policy };
  const bundle = bundleNameAt(xml, offset, kind);
  return bundle && { type: 'bundle', symbol: bundle };
}

/**
 * Converts a rename to a workspace edit whose entries the preview groups by
 * their reason; changes that need a check start unchecked there.
 */
function toWorkspaceEdit(
  rename: PlannedRename,
  moveGroup: RenameGroup,
): vscode.WorkspaceEdit {
  const edit = new vscode.WorkspaceEdit();
  const groups = new Map<string, vscode.WorkspaceEditEntryMetadata>();
  // The preview shows one group per reason and per other bundle
  const metadata = (
    group: RenameGroup,
    bundle: string,
    confirm = false,
  ): vscode.WorkspaceEditEntryMetadata => {
    const key = [group, confirm, group === 'otherBundles' ? bundle : ''].join();
    const entry = groups.get(key) ?? renameMetadata(group, bundle, confirm);
    groups.set(key, entry);
    return entry;
  };

  // Move files and folders first and edit files at their new paths, since
  // VS Code orders file operations first when it passes an edit between
  // extensions
  for (const move of rename.moves) {
    edit.renameFile(
      vscode.Uri.file(move.from),
      vscode.Uri.file(move.to),
      { overwrite: false },
      metadata(moveGroup, ''),
    );
  }
  for (const change of rename.changes) {
    edit.replace(
      vscode.Uri.file(movedPath(change.file, rename.moves)),
      toLocation(change).range,
      change.text,
      metadata(change.group, change.bundle, change.confirm),
    );
  }
  return edit;
}

/** Returns where a file ends up after the moves, which may move its folder. */
function movedPath(file: string, moves: readonly RenameMove[]): string {
  return moves.reduce((current, { from, to }) => {
    if (current === from) return to;
    return current.startsWith(from + path.sep)
      ? to + current.slice(from.length)
      : current;
  }, file);
}

function renameMetadata(
  group: RenameGroup,
  bundle: string,
  confirm: boolean,
): vscode.WorkspaceEditEntryMetadata {
  // Another proxy or shared flow of the same name may be meant
  const unsure = {
    description: 'Another bundle has the same name',
    needsConfirmation: true,
  };
  switch (group) {
    case 'policy':
      return { label: 'Policy name and file', needsConfirmation: false };
    case 'references':
      return {
        label: 'Manifest entries and flow steps',
        needsConfirmation: false,
      };
    case 'variables':
      return { label: 'Flow variables', needsConfirmation: false };
    case 'otherBundles':
      return {
        label: `Flow variables in ${bundle}`,
        description: 'Check whether they read this policy',
        needsConfirmation: true,
      };
    case 'bundle':
      return {
        label: 'Name, descriptor, and folder',
        needsConfirmation: false,
      };
    case 'callers':
      return confirm
        ? { label: 'Calls from other bundles', ...unsure }
        : { label: 'Calls from other bundles', needsConfirmation: false };
    case 'configuration':
      return confirm
        ? { label: 'Environment and test configuration', ...unsure }
        : {
            label: 'Environment and test configuration',
            needsConfirmation: false,
          };
  }
}

/** Outlines the flows, steps, and route rules of endpoints and shared flows. */
function outlineProvider(
  specs: readonly DocumentSpec[],
): vscode.DocumentSymbolProvider {
  return {
    provideDocumentSymbols(document) {
      if (!applicable(document, specs)) return [];
      return outline(document.getText()).map(symbol =>
        toDocumentSymbol(document, symbol),
      );
    },
  };
}

function navigationSymbol(
  document: vscode.TextDocument,
  position: vscode.Position,
  specs: readonly DocumentSpec[],
): NamedSymbol | undefined {
  if (!applicable(document, specs)) return undefined;
  return symbolAt(
    document.getText(),
    document.offsetAt(position),
    classifyDocument(document.uri.fsPath),
  );
}

/** Lists bundle files of the workspace, without excluded files and builds. */
async function bundleFiles(pattern: string): Promise<string[]> {
  const files = await vscode.workspace.findFiles(
    pattern,
    '**/{node_modules,target}/**',
  );
  return files
    .filter(uri => !matchesExclude(uri))
    .map(uri => uri.fsPath)
    .sort();
}

function toLocation(place: Place): vscode.Location {
  return new vscode.Location(
    vscode.Uri.file(place.file),
    new vscode.Range(
      place.start.line,
      place.start.character,
      place.end.line,
      place.end.character,
    ),
  );
}

function toDocumentSymbol(
  document: vscode.TextDocument,
  symbol: OutlineSymbol,
): vscode.DocumentSymbol {
  const result = new vscode.DocumentSymbol(
    symbol.name,
    symbol.detail ?? '',
    outlineKinds[symbol.kind],
    toRange(document, symbol.start, symbol.end),
    toRange(document, symbol.selectionStart, symbol.selectionEnd),
  );
  result.children = symbol.children.map(child =>
    toDocumentSymbol(document, child),
  );
  return result;
}

function settings(
  document: vscode.TextDocument,
): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration(setting, document.uri);
}

/**
 * Returns whether the extension handles a document: an enabled XML file that
 * is not excluded and lies in a bundle or has a documented root element.
 */
function applicable(
  document: vscode.TextDocument,
  specs: readonly DocumentSpec[],
): boolean {
  if (document.languageId !== 'xml' || document.uri.scheme !== 'file') {
    return false;
  }
  if (excluded(document.uri)) return false;
  if (classifyDocument(document.uri.fsPath)) return true;

  // Outside a bundle, a documented root element qualifies the file
  const root = rootElementName(document.getText());
  return Boolean(root && specs.some(spec => spec.root === root));
}

/**
 * Returns whether the extension lints a document as a bundle script: an
 * enabled JavaScript file in `resources/jsc` that is not excluded.
 */
function scriptApplicable(document: vscode.TextDocument): boolean {
  return (
    document.languageId === 'javascript' &&
    document.uri.scheme === 'file' &&
    isBundleScript(document.uri.fsPath) &&
    !excluded(document.uri) &&
    settings(document).get<boolean>('javascript.enabled', true)
  );
}

/** Returns whether the settings turn the extension off for a file. */
function excluded(uri: vscode.Uri): boolean {
  const enabled = vscode.workspace
    .getConfiguration(setting, uri)
    .get<boolean>('enabled', true);
  return !enabled || matchesExclude(uri);
}

/** Returns whether a file's workspace-relative path matches `exclude`. */
function matchesExclude(uri: vscode.Uri): boolean {
  const relative = vscode.workspace
    .asRelativePath(uri, false)
    .replace(/\\/g, '/');
  return vscode.workspace
    .getConfiguration(setting, uri)
    .get<string[]>('exclude', [])
    .some(pattern => minimatch(relative, pattern, { dot: true }));
}

/**
 * Finds the bundles in the workspace; an open descriptor counts with unsaved
 * changes. Excluded files and build output under `target` are not bundles.
 */
async function scanWorkspace(): Promise<WorkspaceBundle[]> {
  const files = await vscode.workspace.findFiles(
    '**/{apiproxy,sharedflowbundle}/**/*.xml',
    '**/{node_modules,target}/**',
  );
  const open = new Map(
    vscode.workspace.textDocuments.map(document => [
      document.uri.toString(),
      document,
    ]),
  );
  const bundles = new Map<string, WorkspaceBundle>();

  /** Adds a file to its bundle; the descriptor names the bundle. */
  const scanFile = async (uri: vscode.Uri) => {
    const directory = findBundleRoot(uri.fsPath);
    const kind = classifyDocument(uri.fsPath);
    if (!directory || !kind || matchesExclude(uri)) return;
    const bundle = bundles.get(directory) ?? {
      kind:
        path.basename(directory).toLowerCase() === 'apiproxy'
          ? 'apis'
          : 'sharedflows',
      name: path.basename(path.dirname(directory)),
      directory,
    };
    bundles.set(directory, bundle);
    if (kind !== 'apiProxy' && kind !== 'sharedFlowBundle') return;

    // The descriptor names the bundle, as Apigee does
    bundle.descriptor = uri.fsPath;
    try {
      const xml =
        open.get(uri.toString())?.getText() ?? (await readXml(uri.fsPath));
      bundle.name =
        parseXml(xml).root?.attributes.find(
          attribute => attribute.name === 'name',
        )?.value || path.basename(uri.fsPath, path.extname(uri.fsPath));
    } catch {
      bundle.name = path.basename(uri.fsPath, path.extname(uri.fsPath));
    }
  };

  // A few files at a time, so that large workspaces keep file handles free
  const queue = [...files];
  await Promise.all(
    Array.from({ length: 16 }, async () => {
      for (let uri = queue.shift(); uri; uri = queue.shift()) {
        await scanFile(uri);
      }
    }),
  );

  // Shallow directories first, so a source bundle precedes nested copies
  return [...bundles.values()].sort(
    (a, b) =>
      a.name.localeCompare(b.name) || a.directory.length - b.directory.length,
  );
}

/** Offers the fixes of script findings, including policy languageVersion edits. */
function scriptCodeActionProvider(
  published: ReadonlyMap<string, PublishedScript>,
): vscode.CodeActionProvider {
  return {
    async provideCodeActions(document, _range, codeActionContext, token) {
      if (!scriptApplicable(document)) return [];
      const current = published.get(document.uri.toString());
      if (current?.version !== document.version) return [];
      const actions: vscode.CodeAction[] = [];
      for (const diagnostic of codeActionContext.diagnostics) {
        if (diagnostic.source !== diagnosticSource) continue;
        const rule = ruleOf(diagnostic);
        const start = document.offsetAt(diagnostic.range.start);
        const issue = current.issues.find(
          item => item.rule === rule && item.start === start,
        );
        for (const fix of issue?.fixes ?? []) {
          const action = fixAction(fix.title, diagnostic, edit => {
            for (const change of fix.edits) addTextEdit(edit, document, change);
          });
          if (fix.languageVersion) {
            const { version, policies } = fix.languageVersion;
            for (const file of policies) {
              const policy = await vscode.workspace.openTextDocument(file);
              const change = languageVersionEdit(policy.getText(), version);
              if (change) addTextEdit(action.edit!, policy, change);
            }
          }
          action.isPreferred = fix.preferred;
          actions.push(action);
        }
      }
      return token.isCancellationRequested ? [] : actions;
    },
  };
}

/** Converts a finding to a diagnostic whose code links the documentation. */
function toDiagnostic(
  document: vscode.TextDocument,
  issue: LintIssue,
): vscode.Diagnostic {
  const severity =
    issue.severity === 'warning'
      ? vscode.DiagnosticSeverity.Warning
      : vscode.DiagnosticSeverity.Error;
  const diagnostic = new vscode.Diagnostic(
    toRange(document, issue.start, issue.end),
    issue.message,
    severity,
  );
  diagnostic.source = diagnosticSource;
  diagnostic.code = issue.source
    ? { value: issue.rule, target: vscode.Uri.parse(issue.source) }
    : issue.rule;
  return diagnostic;
}

/**
 * Returns fixes for the finding and a directive that disables the rule.
 */
function quickFixes(
  document: vscode.TextDocument,
  diagnostic: vscode.Diagnostic,
  issues: readonly LintIssue[],
): vscode.CodeAction[] {
  // Find the finding behind the diagnostic by rule and start
  const rule = ruleOf(diagnostic);
  const start = document.offsetAt(diagnostic.range.start);
  const issue = issues.find(item => item.rule === rule && item.start === start);
  if (!issue) return [];

  const actions: vscode.CodeAction[] = [];
  const { replacement, remove, createFile } = issue;
  if (replacement) {
    const action = fixAction(`Change to "${replacement}"`, diagnostic, edit =>
      edit.replace(document.uri, diagnostic.range, replacement),
    );
    action.isPreferred = true;
    actions.push(action);
  }
  if (remove) {
    const action = fixAction(remove.title, diagnostic, edit =>
      addTextEdit(edit, document, remove),
    );
    actions.push(action);
  }
  if (createFile) {
    const uri = vscode.Uri.file(createFile);
    const title = `Create policies/${uri.path.split('/').at(-1)}`;
    const action = fixAction(title, diagnostic, edit =>
      edit.createFile(uri, { ignoreIfExists: true }),
    );
    action.command = {
      command: 'vscode.open',
      title: 'Open policy file',
      arguments: [uri],
    };
    actions.push(action);
  }
  const directive = disableDirectiveEdit(
    document.getText(),
    issue.start,
    issue.rule,
  );
  if (directive) {
    const title = `Disable ${issue.rule} for this line`;
    const action = fixAction(title, diagnostic, edit =>
      addTextEdit(edit, document, directive),
    );
    actions.push(action);
  }
  return actions;
}

/** Creates a quick fix for a diagnostic with an edit that `fill` builds. */
function fixAction(
  title: string,
  diagnostic: vscode.Diagnostic | undefined,
  fill: (edit: vscode.WorkspaceEdit) => void,
): vscode.CodeAction {
  const action = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
  action.edit = new vscode.WorkspaceEdit();
  fill(action.edit);
  if (diagnostic) action.diagnostics = [diagnostic];
  return action;
}

/** Returns a diagnostic's rule ID, with or without a documentation link. */
function ruleOf(diagnostic: vscode.Diagnostic): string {
  return typeof diagnostic.code === 'object'
    ? String(diagnostic.code.value)
    : String(diagnostic.code);
}

/** Converts a suggestion to a completion item; attributes insert a snippet. */
function toCompletionItem(
  document: vscode.TextDocument,
  suggestion: Suggestion,
): vscode.CompletionItem {
  const item = new vscode.CompletionItem(
    suggestion.label,
    completionKinds[suggestion.kind],
  );
  item.range = toRange(
    document,
    suggestion.replaceStart,
    suggestion.replaceEnd,
  );
  item.insertText =
    suggestion.kind === 'attribute'
      ? new vscode.SnippetString(`${suggestion.label}="$1"`)
      : suggestion.insertText;
  if (suggestion.source) {
    item.documentation = new vscode.MarkdownString(
      `[Google Apigee reference](${suggestion.source})`,
    );
  }
  return item;
}

function addTextEdit(
  edit: vscode.WorkspaceEdit,
  document: vscode.TextDocument,
  textEdit: TextEdit,
): void {
  edit.replace(
    document.uri,
    toRange(document, textEdit.start, textEdit.end),
    textEdit.text,
  );
}

function toRange(
  document: vscode.TextDocument,
  start: number,
  end: number,
): vscode.Range {
  return new vscode.Range(document.positionAt(start), document.positionAt(end));
}

/** The part of the TypeScript extension's API that configures plugins. */
type TypeScriptApi = {
  getAPI(
    version: 0,
  ): { configurePlugin(pluginId: string, settings: unknown): void } | undefined;
};

/**
 * Sends the settings to the TypeScript server plugin, which completes
 * Apigee's object model in scripts unless the settings turn it off.
 */
async function configureTypeScriptPlugin(
  log: vscode.LogOutputChannel,
): Promise<void> {
  const typescript = vscode.extensions.getExtension<TypeScriptApi>(
    'vscode.typescript-language-features',
  );
  if (!typescript) return;
  const config = vscode.workspace.getConfiguration(setting);
  const settings: PluginSettings = {
    enabled:
      config.get<boolean>('enabled', true) &&
      config.get<boolean>('javascript.enabled', true),
  };
  try {
    const api = (await typescript.activate())?.getAPI(0);
    api?.configurePlugin(pluginName, settings);
  } catch (error) {
    log.error('Configuring the TypeScript plugin failed:', error);
  }
}
