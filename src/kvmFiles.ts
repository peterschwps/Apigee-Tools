// Entries of key value maps as documents: an editor shows a value, saving
// keeps the change, and only Update Value writes it to Apigee, in its compact
// form. A change that the editor closes with asks to be written or dropped.
import * as vscode from 'vscode';
import { ApigeeError, type ApigeeClient } from './apigee';
import { formatError, formatValue, languageOf, normalizeValue } from './kvm';
import { registerKvmInsights } from './kvmInsights';
import type { KvmScope } from './protocol';

export const kvmScheme = 'apigee-kvm';

/** An entry of a key value map, as the path of its document names it. */
export type EntryRef = {
  organization: string;
  scope: KvmScope;
  map: string;
  key: string;
};

/** A saved value, or a deleted entry when the value is absent. */
export type EntryChange = { ref: EntryRef; value?: string };

/** What the editors of entries need from the dashboard. */
export type KvmFilesHost = {
  client(): Promise<ApigeeClient>;
};

/** What the dashboard can do with entries. */
export type KvmFiles = {
  /** Shows an entry, in a preview tab while it stays unchanged. */
  open(ref: EntryRef, column: vscode.ViewColumn): Promise<void>;
  /** Opens an empty editor whose first save creates the entry. */
  create(ref: EntryRef, column: vscode.ViewColumn): Promise<void>;
  /**
   * Opens an empty editor whose save replaces a value that the map masks,
   * so that it cannot be read.
   */
  replace(ref: EntryRef, column: vscode.ViewColumn): Promise<void>;
  /** Deletes an entry once confirmed; returns whether it was deleted. */
  remove(ref: EntryRef): Promise<boolean>;
  onDidChange: vscode.Event<EntryChange>;
};

/**
 * The value a document was read from and when it last changed. A pending
 * document has no value yet: its update creates the entry or replaces a
 * masked value. A draft is a saved change that is not in Apigee yet.
 */
type Known = {
  value?: string;
  mtime: number;
  pending?: 'create' | 'replace';
  draft?: string;
};

/** Where a map applies, for a sentence such as "… in eval". */
function placeOf(scope: KvmScope): string {
  switch (scope.kind) {
    case 'organization':
      return 'every environment';
    case 'environment':
      return scope.name;
    case 'apiProxy':
      return `API proxy ${scope.name}, in every environment`;
  }
}

/** Returns the document of an entry. */
export function entryUri(ref: EntryRef): vscode.Uri {
  return vscode.Uri.from({
    scheme: kvmScheme,
    path: `/${[ref.organization, ...scopePath(ref.scope), ref.map, ref.key].join('/')}`,
  });
}

/** Reads the entry that a document shows, or nothing for other paths. */
export function entryRef(uri: vscode.Uri): EntryRef | undefined {
  if (uri.scheme !== kvmScheme) return undefined;
  const parts = uri.path.split('/').slice(1);
  if (parts.some(part => !part)) return undefined;
  const [organization, kind, ...rest] = parts;
  if (kind === 'organization' && rest.length === 2) {
    return {
      organization,
      scope: { kind: 'organization' },
      map: rest[0],
      key: rest[1],
    };
  }
  if ((kind === 'environments' || kind === 'apis') && rest.length === 3) {
    const scope: KvmScope =
      kind === 'environments'
        ? { kind: 'environment', name: rest[0] }
        : { kind: 'apiProxy', name: rest[0] };
    return { organization, scope, map: rest[1], key: rest[2] };
  }
  return undefined;
}

function scopePath(scope: KvmScope): string[] {
  switch (scope.kind) {
    case 'organization':
      return ['organization'];
    case 'environment':
      return ['environments', scope.name];
    case 'apiProxy':
      return ['apis', scope.name];
  }
}

/** Names a scope in a sentence, such as "Saved flag to eval". */
export function scopeLabel(scope: KvmScope): string {
  switch (scope.kind) {
    case 'organization':
      return 'the organization';
    case 'environment':
      return scope.name;
    case 'apiProxy':
      return `API proxy ${scope.name}`;
  }
}

/**
 * Says why a change needs confirmation: the environment is protected, or
 * the map applies to every environment while some are.
 */
export function protectedNote(scope: KvmScope): string | undefined {
  const protectedEnvironments = vscode.workspace
    .getConfiguration('apigeeTools')
    .get<string[]>('protectedEnvironments', []);
  if (scope.kind === 'environment') {
    return protectedEnvironments.includes(scope.name)
      ? `${scope.name} is a protected environment.`
      : undefined;
  }
  return protectedEnvironments.length
    ? `The map applies to every environment, including the protected ${protectedEnvironments.join(', ')}.`
    : undefined;
}

/** Asks in a modal dialog; returns whether the user chose `action`. */
export async function confirm(
  message: string,
  detail: string | undefined,
  action: string,
): Promise<boolean> {
  const choice = await vscode.window.showWarningMessage(
    message,
    { modal: true, detail },
    action,
  );
  return choice === action;
}

/** Turns failures into errors that VS Code shows for documents. */
function fileError(error: unknown, uri: vscode.Uri): vscode.FileSystemError {
  if (error instanceof vscode.FileSystemError) return error;
  if (error instanceof ApigeeError) {
    if (error.status === 404) return vscode.FileSystemError.FileNotFound(uri);
    return new vscode.FileSystemError(
      [error.message, error.hint].filter(Boolean).join(' '),
    );
  }
  return new vscode.FileSystemError(
    error instanceof Error ? error.message : String(error),
  );
}

/**
 * Registers the documents of entries, their Format and Delete buttons, and
 * the language of restored editors.
 */
export function registerKvmFiles(
  context: vscode.ExtensionContext,
  host: KvmFilesHost,
): KvmFiles {
  const fileChanged = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  const decorationsChanged = new vscode.EventEmitter<vscode.Uri>();
  const entryChanged = new vscode.EventEmitter<EntryChange>();
  const known = new Map<string, Known>();

  /** Refuses to reach Apigee from an untrusted workspace. */
  function trusted(): void {
    if (!vscode.workspace.isTrusted) {
      throw new vscode.FileSystemError(
        'Trust this workspace to read and change key value maps.',
      );
    }
  }

  /** Reads the current value; a changed one gets a new modification time. */
  async function read(uri: vscode.Uri, ref: EntryRef): Promise<Known> {
    trusted();
    try {
      const client = await host.client();
      const { value } = await client.keyValueEntry(
        ref.organization,
        ref.scope,
        ref.map,
        ref.key,
      );
      const before = known.get(uri.toString());
      // Apigee sends asterisks for the values of a masked map: the document
      // opens empty, and its update replaces the value
      const state: Known = /^\*+$/.test(value)
        ? {
            mtime: before?.mtime ?? Date.now(),
            pending: 'replace',
            draft: before?.draft,
          }
        : {
            value,
            mtime: before && before.value === value ? before.mtime : Date.now(),
            draft: before?.draft,
          };
      known.set(uri.toString(), state);
      return state;
    } catch (error) {
      throw fileError(error, uri);
    }
  }

  /** Returns the value in Apigee, or nothing when the entry is gone. */
  async function remoteValue(
    client: ApigeeClient,
    ref: EntryRef,
  ): Promise<string | undefined> {
    try {
      const entry = await client.keyValueEntry(
        ref.organization,
        ref.scope,
        ref.map,
        ref.key,
      );
      return entry.value;
    } catch (error) {
      if (error instanceof ApigeeError && error.status === 404)
        return undefined;
      throw error;
    }
  }

  /**
   * Saves a document as a draft: checked and compact, but not in Apigee
   * until Update Value writes it. A value saved back as it is in Apigee
   * leaves no draft.
   */
  async function write(uri: vscode.Uri, content: Uint8Array): Promise<void> {
    const ref = entryRef(uri);
    if (!ref) throw vscode.FileSystemError.NoPermissions(uri);
    trusted();
    const state = known.get(uri.toString()) ?? (await read(uri, ref));
    const result = normalizeValue(
      Buffer.from(content).toString('utf8'),
      state.value,
    );
    if ('error' in result) throw new vscode.FileSystemError(result.error);
    const unchanged = !state.pending && result.value === state.value;
    known.set(uri.toString(), {
      ...state,
      mtime: Date.now(),
      draft: unchanged ? undefined : result.value,
    });
    draftsChanged(uri);
  }

  /** Tells the buttons, the tab badge, and the comparison about drafts. */
  function draftsChanged(uri: vscode.Uri): void {
    void vscode.commands.executeCommand(
      'setContext',
      'apigeeTools.kvmDrafts',
      [...known]
        .filter(([, state]) => state.draft !== undefined)
        .map(([key]) => key),
    );
    decorationsChanged.fire(uri);
    apigeeChanged.fire(apigeeUri(uri));
  }

  /**
   * Writes the draft of a document to Apigee, once saved, after asking when
   * the value changed in Apigee meanwhile or the environment is protected.
   * Returns whether nothing is left to write.
   */
  async function update(uri: vscode.Uri): Promise<boolean> {
    const ref = entryRef(uri);
    if (!ref) return false;
    const document = vscode.workspace.textDocuments.find(
      item => item.uri.toString() === uri.toString(),
    );
    if (document?.isDirty && !(await document.save())) return false;
    const state = known.get(uri.toString());
    const value = state?.draft;
    if (!state || value === undefined) return true;
    try {
      trusted();
      const client = await host.client();
      const current =
        state.pending === 'create' ? undefined : await remoteValue(client, ref);

      // Ask before replacing someone else's change or a protected value
      if (current === undefined && state.pending !== 'create') {
        const again = await confirm(
          `${ref.key} was deleted in Apigee meanwhile.`,
          'Updating creates it again.',
          'Create',
        );
        if (!again) return false;
      }
      const changedMeanwhile =
        current !== undefined &&
        state.value !== undefined &&
        current !== state.value;
      if (changedMeanwhile) {
        const overwrite = await confirm(
          `${ref.key} changed in Apigee since you opened it.`,
          'Updating replaces that change.',
          'Overwrite',
        );
        if (!overwrite) return false;
      }
      const note = protectedNote(ref.scope);
      if (
        note &&
        !(await confirm(
          `Update ${ref.key} in ${scopeLabel(ref.scope)}?`,
          note,
          'Update',
        ))
      ) {
        return false;
      }

      const entry = { name: ref.key, value };
      if (current === value) {
        // Already so in Apigee
      } else if (current === undefined) {
        await client.createKeyValueEntry(
          ref.organization,
          ref.scope,
          ref.map,
          entry,
        );
      } else {
        await client.updateKeyValueEntry(
          ref.organization,
          ref.scope,
          ref.map,
          entry,
        );
      }
    } catch (error) {
      const failure = fileError(error, uri);
      void vscode.window.showErrorMessage(
        `Could not update ${ref.key}: ${failure.message}`,
      );
      return false;
    }
    // The modification time stays, or the next save would see a conflict
    known.set(uri.toString(), { value, mtime: state.mtime });
    draftsChanged(uri);
    entryChanged.fire({ ref, value });
    vscode.window.setStatusBarMessage(
      `Updated ${ref.key} in ${scopeLabel(ref.scope)}`,
      5000,
    );
    return true;
  }

  /** Drops the draft of a document; it shows the value in Apigee again. */
  function discard(uri: vscode.Uri): void {
    const state = known.get(uri.toString());
    if (!state) return;
    if (state.pending === 'create') known.delete(uri.toString());
    // A new modification time makes open documents read the value again
    else
      known.set(uri.toString(), {
        ...state,
        mtime: Date.now(),
        draft: undefined,
      });
    draftsChanged(uri);
    fileChanged.fire([{ type: vscode.FileChangeType.Changed, uri }]);
  }

  /** The value in Apigee, formatted like the editor, for comparisons. */
  const apigeeScheme = 'apigee-kvm-apigee';
  const apigeeUri = (uri: vscode.Uri) => uri.with({ scheme: apigeeScheme });
  const apigeeChanged = new vscode.EventEmitter<vscode.Uri>();

  /** Compares the value in Apigee with the change in the editor. */
  async function showChanges(uri: vscode.Uri): Promise<void> {
    const ref = entryRef(uri);
    if (!ref) return;
    await vscode.commands.executeCommand(
      'vscode.diff',
      apigeeUri(uri),
      uri,
      `${ref.key}: Apigee ↔ Your Change`,
    );
  }

  /**
   * Asks what becomes of a change whose last editor closed: Update Value
   * writes it, Discard drops it, and Cancel opens the editor again.
   */
  async function closed(uri: vscode.Uri): Promise<void> {
    const ref = entryRef(uri);
    if (!ref || known.get(uri.toString())?.draft === undefined) return;
    const choice = await vscode.window.showInformationMessage(
      `Update the value of ${ref.key}?`,
      {
        modal: true,
        detail: `This changes the key value map ${ref.map} in ${placeOf(ref.scope)}.`,
      },
      'Update Value',
      'Show Changes',
      'Discard',
    );
    if (choice === 'Discard') {
      discard(uri);
    } else if (choice === 'Show Changes') {
      await showChanges(uri);
    } else if (choice !== 'Update Value' || !(await update(uri))) {
      await show(uri, vscode.ViewColumn.Active, false);
    }
  }

  /** Whether an editor of a tab, also one side of a diff, shows `uri`. */
  const shows = (tab: vscode.Tab, uri: vscode.Uri) =>
    (tab.input instanceof vscode.TabInputText &&
      tab.input.uri.toString() === uri.toString()) ||
    (tab.input instanceof vscode.TabInputTextDiff &&
      tab.input.modified.toString() === uri.toString());

  const provider: vscode.FileSystemProvider = {
    onDidChangeFile: fileChanged.event,
    watch: () => new vscode.Disposable(() => undefined),
    async stat(uri) {
      // Paths above an entry stand for folders, which breadcrumbs ask about
      const ref = entryRef(uri);
      if (!ref) {
        return { type: vscode.FileType.Directory, ctime: 0, mtime: 0, size: 0 };
      }
      const state = known.get(uri.toString()) ?? (await read(uri, ref));
      return {
        type: vscode.FileType.File,
        ctime: state.mtime,
        mtime: state.mtime,
        size: Buffer.byteLength(state.value ?? ''),
      };
    },
    readDirectory: () => [],
    createDirectory: uri => {
      throw vscode.FileSystemError.NoPermissions(uri);
    },
    async readFile(uri) {
      const ref = entryRef(uri);
      if (!ref) throw vscode.FileSystemError.FileNotFound(uri);
      const state = known.get(uri.toString());
      if (state?.draft !== undefined) return pretty(state.draft);
      if (state?.pending) return new Uint8Array();
      return pretty((await read(uri, ref)).value ?? '');
    },
    writeFile: write,
    delete: uri => {
      throw vscode.FileSystemError.NoPermissions(uri);
    },
    rename: uri => {
      throw vscode.FileSystemError.NoPermissions(uri);
    },
  };

  /**
   * JSON and XML open formatted, unless the setting says otherwise; saving
   * makes them compact again.
   */
  function pretty(value: string): Uint8Array {
    const formatted = vscode.workspace
      .getConfiguration('apigeeTools')
      .get<boolean>('formatKVMValues', true)
      ? formatValue(value)
      : undefined;
    return Buffer.from(formatted ?? value, 'utf8');
  }

  /** Gives a document the language of its value, as it opens. */
  async function withLanguage(
    document: vscode.TextDocument,
  ): Promise<vscode.TextDocument> {
    const language = languageOf(document.getText());
    return document.languageId === language
      ? document
      : vscode.languages.setTextDocumentLanguage(document, language);
  }

  async function show(
    uri: vscode.Uri,
    column: vscode.ViewColumn,
    preview: boolean,
  ): Promise<void> {
    const document = await withLanguage(
      await vscode.workspace.openTextDocument(uri),
    );
    await vscode.window.showTextDocument(document, {
      viewColumn: column,
      preview,
    });
  }

  /** Formats the value of an editor, with the editor's indentation. */
  async function format(uri?: vscode.Uri): Promise<void> {
    const editor =
      vscode.window.visibleTextEditors.find(
        item => item.document.uri.toString() === uri?.toString(),
      ) ?? vscode.window.activeTextEditor;
    if (editor?.document.uri.scheme !== kvmScheme) return;
    const { insertSpaces, tabSize } = editor.options;
    const indent =
      insertSpaces === false ? '\t' : ' '.repeat(Number(tabSize) || 2);
    const text = editor.document.getText();
    const formatted = formatValue(text, indent);
    if (formatted === undefined) {
      void vscode.window.showWarningMessage(formatError(text));
      return;
    }
    if (formatted === text) return;
    const whole = new vscode.Range(
      editor.document.positionAt(0),
      editor.document.positionAt(text.length),
    );
    await editor.edit(edit => edit.replace(whole, formatted));
  }

  async function remove(ref: EntryRef): Promise<boolean> {
    const note = protectedNote(ref.scope);
    const confirmed = await confirm(
      `Delete ${ref.key} from ${ref.map}?`,
      [
        `The entry is deleted from ${scopeLabel(ref.scope)} and cannot be restored.`,
        note,
      ]
        .filter(Boolean)
        .join(' '),
      'Delete',
    );
    if (!confirmed) return false;
    const uri = entryUri(ref);
    try {
      const client = await host.client();
      await client.deleteKeyValueEntry(
        ref.organization,
        ref.scope,
        ref.map,
        ref.key,
      );
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      const hint = error instanceof ApigeeError ? error.hint : undefined;
      void vscode.window.showErrorMessage(
        [`Could not delete ${ref.key}: ${failure.message}`, hint]
          .filter(Boolean)
          .join(' '),
      );
      return false;
    }
    known.delete(uri.toString());
    draftsChanged(uri);
    fileChanged.fire([{ type: vscode.FileChangeType.Deleted, uri }]);
    entryChanged.fire({ ref });

    // Unchanged editors of the entry close; changed ones stay to be saved
    const tabs = vscode.window.tabGroups.all
      .flatMap(group => group.tabs)
      .filter(
        tab =>
          tab.input instanceof vscode.TabInputText &&
          tab.input.uri.toString() === uri.toString() &&
          !tab.isDirty,
      );
    await vscode.window.tabGroups.close(tabs);
    return true;
  }

  registerKvmInsights(context, kvmScheme);
  context.subscriptions.push(
    fileChanged,
    entryChanged,
    vscode.workspace.registerFileSystemProvider(kvmScheme, provider, {
      isCaseSensitive: true,
    }),
    // Restored editors open without the dashboard, which sets the language
    vscode.workspace.onDidOpenTextDocument(document => {
      if (document.uri.scheme === kvmScheme) void withLanguage(document);
    }),
    // A pending document closed without a change leaves nothing behind
    vscode.workspace.onDidCloseTextDocument(document => {
      const state = known.get(document.uri.toString());
      if (state?.pending && state.draft === undefined) {
        known.delete(document.uri.toString());
      }
    }),
    // A change whose last editor closes asks what becomes of it
    vscode.window.tabGroups.onDidChangeTabs(async event => {
      const uris = new Map<string, vscode.Uri>();
      for (const tab of event.closed) {
        const uri =
          tab.input instanceof vscode.TabInputText
            ? tab.input.uri
            : tab.input instanceof vscode.TabInputTextDiff
              ? tab.input.modified
              : undefined;
        if (uri?.scheme === kvmScheme) uris.set(uri.toString(), uri);
      }
      const open = vscode.window.tabGroups.all.flatMap(group => group.tabs);
      for (const uri of uris.values()) {
        if (!open.some(tab => shows(tab, uri))) await closed(uri);
      }
    }),
    decorationsChanged,
    apigeeChanged,
    vscode.window.registerFileDecorationProvider({
      onDidChangeFileDecorations: decorationsChanged.event,
      provideFileDecoration: uri =>
        uri.scheme === kvmScheme &&
        known.get(uri.toString())?.draft !== undefined
          ? new vscode.FileDecoration(
              'M',
              'Not updated in Apigee',
              new vscode.ThemeColor('gitDecoration.modifiedResourceForeground'),
            )
          : undefined,
    }),
    vscode.workspace.registerTextDocumentContentProvider(apigeeScheme, {
      onDidChange: apigeeChanged.event,
      provideTextDocumentContent: uri => {
        const state = known.get(uri.with({ scheme: kvmScheme }).toString());
        return Buffer.from(pretty(state?.value ?? '')).toString('utf8');
      },
    }),
    vscode.commands.registerCommand(
      'apigeeTools.updateValue',
      async (uri?: vscode.Uri) => {
        const target = uri ?? vscode.window.activeTextEditor?.document.uri;
        if (target?.scheme === kvmScheme) await update(target);
      },
    ),
    vscode.commands.registerCommand(
      'apigeeTools.showValueChanges',
      async (uri?: vscode.Uri) => {
        const target = uri ?? vscode.window.activeTextEditor?.document.uri;
        if (target?.scheme === kvmScheme) await showChanges(target);
      },
    ),
    vscode.commands.registerCommand('apigeeTools.formatValue', format),
    vscode.commands.registerCommand(
      'apigeeTools.deleteEntry',
      async (uri?: vscode.Uri) => {
        const target = uri ?? vscode.window.activeTextEditor?.document.uri;
        const ref = target && entryRef(target);
        if (ref) await remove(ref);
      },
    ),
  );

  return {
    open: (ref, column) => show(entryUri(ref), column, true),
    async create(ref, column) {
      known.set(entryUri(ref).toString(), {
        mtime: Date.now(),
        pending: 'create',
      });
      await show(entryUri(ref), column, false);
    },
    async replace(ref, column) {
      const uri = entryUri(ref);
      known.set(uri.toString(), { mtime: Date.now(), pending: 'replace' });
      // An editor that still shows the masked value reads the empty one
      fileChanged.fire([{ type: vscode.FileChangeType.Changed, uri }]);
      await show(uri, column, false);
    },
    remove,
    onDidChange: entryChanged.event,
  };
}
