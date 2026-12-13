// The KVMs tab: the maps of an environment, of the organization,
// and of API proxies, with their entries; maps and entries change only on
// the user's request.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import * as vscode from 'vscode';
import { ApigeeError, type ApigeeClient, type KeyValueEntry } from './apigee';
import {
  entryNameError,
  exportFile,
  formatValue,
  inspectValue,
  mapNameError,
  parseImport,
  policyUse,
  valueFormat,
} from './kvm';
import {
  confirm,
  entryUri,
  protectedNote,
  scopeLabel,
  type EntryRef,
  type KvmFiles,
} from './kvmFiles';
import {
  kvmMapId,
  type HostMessage,
  type Kind,
  type KvmDifference,
  type KvmEntry,
  type KvmMap,
  type KvmScope,
  type KvmState,
  type KvmUse,
  type Snapshot,
  type WebviewMessage,
} from './protocol';

/** The messages of the KVMs tab. */
export type KvmMessage = Extract<WebviewMessage, { type: `kvm${string}` }>;

/** What the tab needs from the dashboard. */
export type KvmTabHost = {
  context: vscode.ExtensionContext;
  snapshot(): Snapshot;
  /** Finds the bundles in the workspace. */
  scanWorkspace(): Promise<{ kind: Kind; name: string; directory: string }[]>;
  /**
   * A client that gives up when `signal` aborts and sends at most
   * `concurrency` requests at a time.
   */
  client(signal?: AbortSignal, concurrency?: number): Promise<ApigeeClient>;
  send(message: HostMessage): void;
  /** The editor column beside the dashboard. */
  column(): vscode.ViewColumn;
  files: KvmFiles;
  log: vscode.LogOutputChannel;
};

export type KvmTab = {
  handle(message: KvmMessage): Promise<void>;
  /** Sends the state again, such as to a reloaded webview. */
  post(): void;
  /** Loads the maps again once the tab was opened, as Refresh does. */
  reload(): void;
  /** Forgets everything, such as when the dashboard closes. */
  reset(): void;
};

/** Tells an error's message and, for the Apigee API, how to resolve it. */
function errorText(error: unknown): string {
  if (error instanceof ApigeeError) {
    return [error.message, error.hint].filter(Boolean).join(' ');
  }
  return error instanceof Error ? error.message : String(error);
}

/** Lists an entry; a masked value says nothing and stays in the host. */
export function kvmEntry(
  { name, value }: KeyValueEntry,
  masked?: boolean,
): KvmEntry {
  if (masked) return { name, format: 'text', facts: [] };
  return { name, ...inspectValue(value), value };
}

const byName = (a: { name: string }, b: { name: string }) =>
  a.name.localeCompare(b.name);

const viewScheme = 'apigee-kvm-view';

/** A masked value comes back as asterisks. */
const maskedValue = (value: string) => /^\*+$/.test(value);

/**
 * Finds the KeyValueMapOperations policies of the workspace bundles, which
 * tell the keys that deployed proxies miss.
 */
async function scanUses(
  bundles: { kind: Kind; name: string; directory: string }[],
  signal: AbortSignal,
): Promise<KvmUse[]> {
  const uses: KvmUse[] = [];
  for (const bundle of bundles) {
    signal.throwIfAborted();
    const folder = path.join(bundle.directory, 'policies');
    const files = await readdir(folder).catch(() => [] as string[]);
    for (const file of files.filter(name => /\.xml$/i.test(name)).sort()) {
      signal.throwIfAborted();
      const absolute = path.join(folder, file);
      const xml = await readFile(absolute, 'utf8').catch(() => '');
      const use = policyUse(xml.replace(/^\uFEFF/, ''));
      if (use) uses.push({ kind: bundle.kind, bundle: bundle.name, ...use });
    }
  }
  return uses;
}

export function kvmTab(host: KvmTabHost): KvmTab {
  let state: KvmState | undefined;
  let controller: AbortController | undefined;
  // The maps being read, so that choosing one twice reads it once
  let reads = new Map<string, Promise<void>>();
  let postTimer: ReturnType<typeof setTimeout> | undefined;
  // The values of a comparison, which stay in the host
  let comparison:
    | {
        map: string;
        environment: string;
        here: Map<string, string>;
        there: Map<string, string>;
        masked: boolean;
      }
    | undefined;
  // Formatted values for the comparison editors
  const views = new Map<string, string>();
  const viewChanged = new vscode.EventEmitter<vscode.Uri>();
  host.context.subscriptions.push(
    viewChanged,
    vscode.workspace.registerTextDocumentContentProvider(viewScheme, {
      onDidChange: viewChanged.event,
      provideTextDocumentContent: uri => views.get(uri.toString()) ?? '',
    }),
  );

  function post(): void {
    clearTimeout(postTimer);
    postTimer = undefined;
    if (state) host.send({ type: 'kvm', kvm: state });
  }

  /** Posts at most every 100 ms while maps arrive. */
  function schedulePost(): void {
    postTimer ??= setTimeout(post, 100);
  }

  function update(id: string, patch: Partial<KvmMap>): void {
    if (!state) return;
    state = {
      ...state,
      maps: state.maps.map(map => (map.id === id ? { ...map, ...patch } : map)),
    };
    schedulePost();
  }

  const mapOf = (id: unknown) =>
    typeof id === 'string' ? state?.maps.find(map => map.id === id) : undefined;

  const refOf = (map: KvmMap, key: string): EntryRef => ({
    organization: state?.organization ?? '',
    scope: map.scope,
    map: map.name,
    key,
  });

  /**
   * Loads the maps of an environment and of the organization. The maps of
   * API proxies apply to every environment, so they stay unless `refresh`.
   */
  async function load(
    environment: string,
    first?: string,
    refresh = false,
  ): Promise<void> {
    const snapshot = host.snapshot();
    const organization = snapshot.organization;
    if (!organization || !vscode.workspace.isTrusted) return;
    const kept =
      !refresh &&
      state?.organization === organization &&
      state.proxies === 'loaded'
        ? state.maps.filter(map => map.scope.kind === 'apiProxy')
        : undefined;
    controller?.abort();
    const current = new AbortController();
    controller = current;
    reads = new Map();
    state = {
      organization,
      environment,
      loading: true,
      maps: [],
      proxies: kept ? 'loaded' : 'idle',
      uses: [],
      notes: [],
    };
    comparison = undefined;
    post();
    try {
      const client = await host.client(current.signal);
      const scopes: KvmScope[] = [
        { kind: 'environment', name: environment },
        { kind: 'organization' },
      ];
      const lists = await Promise.allSettled(
        scopes.map(scope => client.keyValueMaps(organization, scope)),
      );
      if (current.signal.aborted) return;
      const maps: KvmMap[] = [];
      const notes = [...state.notes];
      lists.forEach((list, index) => {
        const scope = scopes[index];
        if (list.status === 'rejected') {
          notes.push({
            tone: 'warning',
            text: `The key value maps of ${scopeLabel(scope)} could not be read: ${errorText(list.reason)}`,
          });
          return;
        }
        maps.push(
          ...[...list.value]
            .sort()
            .map(name => ({ id: kvmMapId(scope, name), scope, name })),
        );
      });
      state = {
        ...state,
        loading: false,
        maps: [...maps, ...(kept ?? [])],
        notes,
      };
      post();

      // Missing keys are supplemental. A slow workspace scan must not hold up
      // the maps.
      void Promise.resolve()
        .then(() => host.scanWorkspace())
        .then(bundles => scanUses(bundles, current.signal))
        .then(uses => {
          if (current.signal.aborted || !state) return;
          state = { ...state, uses };
          post();
        })
        .catch(() => {
          if (current.signal.aborted || !state) return;
          state = {
            ...state,
            notes: [
              ...state.notes,
              {
                tone: 'warning',
                text: 'The workspace policies could not be read, so missing keys are not shown.',
              },
            ],
          };
          post();
        });

      // The maps of API proxies follow by themselves, a request per proxy
      if (!kept) void loadProxies();

      // Every map is read for its entries, the chosen one first
      const ids = maps.map(map => map.id);
      const ordered =
        first && ids.includes(first)
          ? [first, ...ids.filter(id => id !== first)]
          : ids;
      await Promise.all(ordered.map(id => read(id, current)));
    } catch (error) {
      if (current.signal.aborted || !state) return;
      host.log.warn('Loading the key value maps failed:', errorText(error));
      state = {
        ...state,
        loading: false,
        notes: [
          ...state.notes,
          {
            tone: 'warning',
            text: `The key value maps could not be read: ${errorText(error)}`,
          },
        ],
      };
      post();
    }
  }

  /** Reads a map's entries and whether it masks their values. */
  function read(id: string, current = controller): Promise<void> {
    let pending = reads.get(id);
    if (!pending && current) {
      pending = readMap(id, current);
      reads.set(id, pending);
    }
    return pending ?? Promise.resolve();
  }

  async function readMap(id: string, current: AbortController): Promise<void> {
    const map = mapOf(id);
    if (!map || !state) return;
    const { organization } = state;
    try {
      const client = await host.client(current.signal);
      const [details, list] = await Promise.allSettled([
        client.keyValueMap(organization, map.scope, map.name),
        client.keyValueEntries(organization, map.scope, map.name),
      ]);
      if (current.signal.aborted) return;
      // Without permission to read the map itself, a masked map tells by its values
      const masked =
        details.status === 'fulfilled'
          ? Boolean(details.value.maskedValues)
          : list.status === 'fulfilled' &&
            list.value.length > 0 &&
            list.value.every(entry => maskedValue(entry.value));
      update(
        id,
        list.status === 'fulfilled'
          ? {
              masked,
              entries: list.value
                .map(entry => kvmEntry(entry, masked))
                .sort(byName),
              error: undefined,
            }
          : { masked, error: errorText(list.reason) },
      );
    } catch (error) {
      if (!current.signal.aborted) update(id, { error: errorText(error) });
    }
  }

  /** Lists the maps of every API proxy, which takes a request each. */
  async function loadProxies(): Promise<void> {
    const current = controller;
    if (!state || !current || state.proxies !== 'idle') return;
    const { organization } = state;
    state = { ...state, proxies: 'loading' };
    post();
    const proxies = (host.snapshot().rows ?? [])
      .filter(row => row.kind === 'apis')
      .map(row => row.name)
      .sort();
    try {
      // One request per proxy, so more at a time than elsewhere; each proxy's
      // maps show as soon as they arrive
      const client = await host.client(current.signal, 10);
      let failed = 0;
      await Promise.all(
        proxies.map(async name => {
          const scope: KvmScope = { kind: 'apiProxy', name };
          let names: string[];
          try {
            names = await client.keyValueMaps(organization, scope);
          } catch (error) {
            // Configurable proxies have no maps of their own, which Apigee
            // reports as a client error; only other failures are worth a note
            const status = error instanceof ApigeeError ? error.status : 0;
            if (!status || status >= 500 || status === 403 || status === 429) {
              failed++;
            }
            return;
          }
          if (current.signal.aborted || !state || !names.length) return;
          const maps = [...names]
            .sort()
            .map(map => ({ id: kvmMapId(scope, map), scope, name: map }));
          state = {
            ...state,
            maps: [...state.maps, ...maps].sort(
              (a, b) =>
                Number(a.scope.kind === 'apiProxy') -
                  Number(b.scope.kind === 'apiProxy') ||
                (a.scope.kind === 'apiProxy' && b.scope.kind === 'apiProxy'
                  ? a.scope.name.localeCompare(b.scope.name)
                  : 0),
            ),
          };
          schedulePost();
          await Promise.all(maps.map(map => read(map.id, current)));
        }),
      );
      if (current.signal.aborted || !state) return;
      state = {
        ...state,
        proxies: 'loaded',
        notes: failed
          ? [
              ...state.notes,
              {
                tone: 'warning',
                text: `The key value maps of ${failed} API ${failed === 1 ? 'proxy' : 'proxies'} could not be read.`,
              },
            ]
          : state.notes,
      };
      post();
    } catch (error) {
      if (current.signal.aborted || !state) return;
      state = {
        ...state,
        proxies: 'idle',
        notes: [
          ...state.notes,
          {
            tone: 'warning',
            text: `The key value maps of API proxies could not be read: ${errorText(error)}`,
          },
        ],
      };
      post();
    }
  }

  /** Asks for a name, then opens an empty editor whose update creates it. */
  async function newEntry(map: KvmMap, given?: string): Promise<void> {
    const existing = (map.entries ?? []).map(entry => entry.name);
    const name =
      given !== undefined && !entryNameError(given, existing)
        ? given
        : await vscode.window.showInputBox({
            title: `New Entry in ${map.name}`,
            prompt: 'Enter the key of the new entry',
            value: given,
            validateInput: value => entryNameError(value, existing),
          });
    if (!name) return;
    await host.files.create(refOf(map, name), host.column());
  }

  /** Asks where and how, then creates an empty map and chooses it. */
  async function newMap(kind?: KvmScope['kind']): Promise<void> {
    if (!state) return;
    const { organization, environment } = state;
    const title = 'New Key Value Map';
    // A section of the tree names the scope; the menu of the tab does not
    const scopes = {
      environment: { kind: 'environment', name: environment },
      organization: { kind: 'organization' },
      apiProxy: undefined,
    } satisfies Record<KvmScope['kind'], KvmScope | undefined>;
    const where = kind
      ? { scope: scopes[kind] }
      : await vscode.window.showQuickPick(
          [
            {
              label: 'Environment',
              description: `Only in ${environment}`,
              scope: { kind: 'environment', name: environment } as KvmScope,
            },
            {
              label: 'Organization',
              description: 'In every environment',
              scope: { kind: 'organization' } as KvmScope,
            },
            {
              label: 'API Proxy',
              description: 'For one proxy, in every environment',
              scope: undefined,
            },
          ],
          { title, placeHolder: 'Choose the scope of the map' },
        );
    if (!where) return;
    let picked = where.scope;
    if (!picked) {
      const proxy = await vscode.window.showQuickPick(
        (host.snapshot().rows ?? [])
          .filter(row => row.kind === 'apis')
          .map(row => row.name)
          .sort(),
        { title, placeHolder: 'Choose the API proxy' },
      );
      if (!proxy) return;
      picked = { kind: 'apiProxy', name: proxy };
    }
    const scope = picked;
    const id = (name: string) => kvmMapId(scope, name);
    const name = await vscode.window.showInputBox({
      title,
      prompt: 'Enter the name of the new map',
      validateInput: value =>
        mapNameError(
          value,
          (state?.maps ?? [])
            .filter(map => map.id === id(map.name))
            .map(map => map.name),
        ),
    });
    if (!name) return;
    const visibility = await vscode.window.showQuickPick(
      [
        {
          label: 'Show Values',
          description: 'Values can be read here and through the API',
          masked: false,
        },
        {
          label: 'Mask Values',
          description: 'Values can be replaced but never read again',
          masked: true,
        },
      ],
      { title, placeHolder: 'Choose whether Apigee masks the values' },
    );
    if (!visibility) return;
    try {
      const client = await host.client();
      await client.createKeyValueMap(
        organization,
        scope,
        name,
        visibility.masked,
      );
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Could not create ${name}: ${errorText(error)}`,
      );
      return;
    }
    if (state?.organization !== organization) return;
    // A map of a proxy shows only once the maps of proxies are listed
    const shown = scope.kind !== 'apiProxy' || state.proxies === 'loaded';
    state = {
      ...state,
      maps: shown
        ? [
            ...state.maps,
            {
              id: id(name),
              scope,
              name,
              masked: visibility.masked,
              entries: [],
            },
          ]
        : state.maps,
      focus: shown ? id(name) : undefined,
    };
    post();
  }

  /** Deletes a map once confirmed, and closes the editors of its entries. */
  async function deleteMap(map: KvmMap): Promise<void> {
    if (!state) return;
    const { organization } = state;
    const count = map.entries?.length;
    const confirmed = await confirm(
      `Delete the map ${map.name}${
        count === undefined
          ? ''
          : ` with ${count} ${count === 1 ? 'entry' : 'entries'}`
      }?`,
      [
        `It is deleted from ${scopeLabel(map.scope)} and cannot be restored.`,
        protectedNote(map.scope),
      ]
        .filter(Boolean)
        .join(' '),
      'Delete',
    );
    if (!confirmed) return;
    try {
      const client = await host.client();
      await client.deleteKeyValueMap(organization, map.scope, map.name);
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Could not delete ${map.name}: ${errorText(error)}`,
      );
      return;
    }
    if (state?.organization === organization) {
      state = { ...state, maps: state.maps.filter(item => item.id !== map.id) };
      post();
    }
    const prefix = entryUri(refOf(map, '')).toString();
    const tabs = vscode.window.tabGroups.all
      .flatMap(group => group.tabs)
      .filter(
        tab =>
          tab.input instanceof vscode.TabInputText &&
          tab.input.uri.toString().startsWith(prefix) &&
          !tab.isDirty,
      );
    await vscode.window.tabGroups.close(tabs);
  }

  /** Shows an updated, copied, or deleted value in the list of its map. */
  function changed(id: string, key: string, value: string | undefined): void {
    const map = mapOf(id);
    if (!map?.entries) return;
    const others = map.entries.filter(entry => entry.name !== key);
    update(id, {
      entries:
        value === undefined
          ? others
          : [...others, kvmEntry({ name: key, value }, map.masked)].sort(
              byName,
            ),
    });
  }

  /** Compares the values of the current comparison again and posts them. */
  function showDifferences(): void {
    if (!state?.compare || !comparison) return;
    const { here, there, masked } = comparison;
    const difference = (name: string, value: string): KvmDifference => {
      const other = there.get(name);
      if (other === undefined) return 'missing';
      if (masked) return 'unknown';
      return other === value ? 'same' : 'differs';
    };
    state = {
      ...state,
      compare: {
        ...state.compare,
        loading: false,
        entries: [...here].map(([name, value]) => ({
          name,
          difference: difference(name, value),
        })),
        only: [...there]
          .filter(([name]) => !here.has(name))
          .map(([name, value]) => kvmEntry({ name, value }, masked))
          .sort(byName),
      },
    };
    schedulePost();
  }

  /**
   * Compares a map with the map of its name in another environment, which
   * the user chooses when there are several; an empty one ends it.
   */
  async function compare(map: KvmMap, environment?: string): Promise<void> {
    const current = controller;
    if (!state || !current || map.scope.kind !== 'environment') return;
    if (environment === '') {
      comparison = undefined;
      state = { ...state, compare: undefined };
      post();
      return;
    }
    const here = map.scope;
    const others = (host.snapshot().overview?.environments ?? [])
      .map(item => item.name)
      .filter(name => name !== here.name);
    let other =
      environment !== undefined && others.includes(environment)
        ? environment
        : undefined;
    if (!other) {
      other =
        others.length === 1
          ? others[0]
          : await vscode.window.showQuickPick(others, {
              title: `Compare ${map.name}`,
              placeHolder: 'Choose the environment to compare with',
            });
    }
    if (!other || !state) return;
    const { organization } = state;
    state = {
      ...state,
      // Compare in the context menu of another map shows that map
      focus: map.id,
      compare: {
        map: map.id,
        environment: other,
        loading: true,
        entries: [],
        only: [],
      },
    };
    post();
    const there: KvmScope = { kind: 'environment', name: other };
    try {
      const client = await host.client(current.signal);
      const [hereDetails, hereList, thereDetails, thereList] =
        await Promise.allSettled([
          client.keyValueMap(organization, here, map.name),
          client.keyValueEntries(organization, here, map.name),
          client.keyValueMap(organization, there, map.name),
          client.keyValueEntries(organization, there, map.name),
        ]);
      if (
        current.signal.aborted ||
        state?.compare?.map !== map.id ||
        state.compare.environment !== other
      ) {
        return;
      }
      if (hereList.status === 'rejected') throw hereList.reason;
      // A map missing there compares as if it were empty
      let note: string | undefined;
      let thereValues: [string, string][] = [];
      if (thereList.status === 'fulfilled') {
        thereValues = thereList.value.map(entry => [entry.name, entry.value]);
      } else if (
        thereList.reason instanceof ApigeeError &&
        thereList.reason.status === 404
      ) {
        note = `${other} has no map named ${map.name}.`;
      } else {
        throw thereList.reason;
      }
      const masked =
        (hereDetails.status === 'fulfilled' &&
          Boolean(hereDetails.value.maskedValues)) ||
        (thereDetails.status === 'fulfilled' &&
          Boolean(thereDetails.value.maskedValues)) ||
        hereList.value.some(entry => maskedValue(entry.value));
      comparison = {
        map: map.id,
        environment: other,
        here: new Map(hereList.value.map(entry => [entry.name, entry.value])),
        there: new Map(thereValues),
        masked,
      };
      state = {
        ...state,
        compare: { ...state.compare, ...(note && { note }) },
      };
      showDifferences();
    } catch (error) {
      if (current.signal.aborted || !state) return;
      state = {
        ...state,
        compare: {
          map: map.id,
          environment: other,
          loading: false,
          entries: [],
          only: [],
          note: `The comparison failed: ${errorText(error)}`,
        },
      };
      post();
    }
  }

  /** A formatted, read-only value for the comparison editor. */
  function viewOf(
    environment: string,
    map: string,
    key: string,
    value: string,
  ) {
    const format = valueFormat(value);
    const extension =
      format === 'json' || format === 'jwks'
        ? '.json'
        : format === 'xml'
          ? '.xml'
          : '';
    const uri = vscode.Uri.from({
      scheme: viewScheme,
      path: `/${environment}/${map}/${key}${extension}`,
    });
    views.set(uri.toString(), formatValue(value) ?? value);
    viewChanged.fire(uri);
    return uri;
  }

  /** Shows the values of an entry in both environments side by side. */
  async function diff(map: KvmMap, key: string): Promise<void> {
    if (
      !comparison ||
      comparison.map !== map.id ||
      comparison.masked ||
      map.scope.kind !== 'environment'
    ) {
      return;
    }
    const here = map.scope.name;
    const other = comparison.environment;
    await vscode.commands.executeCommand(
      'vscode.diff',
      viewOf(here, map.name, key, comparison.here.get(key) ?? ''),
      viewOf(other, map.name, key, comparison.there.get(key) ?? ''),
      `${key} (${here} ↔ ${other})`,
      { viewColumn: host.column(), preview: true },
    );
  }

  /** Copies a value to the compared environment, or from it, once confirmed. */
  async function copy(
    map: KvmMap,
    key: string,
    to: 'there' | 'here',
  ): Promise<void> {
    if (
      !state ||
      !comparison ||
      comparison.map !== map.id ||
      comparison.masked ||
      map.scope.kind !== 'environment'
    ) {
      return;
    }
    const { organization } = state;
    const current = comparison;
    const there: KvmScope = { kind: 'environment', name: current.environment };
    const [source, target, scope] =
      to === 'there'
        ? [current.here, current.there, there]
        : [current.there, current.here, map.scope];
    const value = source.get(key);
    if (value === undefined) return;
    const environment = scopeLabel(scope);
    const exists = target.has(key);
    const confirmed = await confirm(
      `Copy ${key} to ${environment}?`,
      [
        exists
          ? `This replaces its value in ${environment}.`
          : `It is created in ${environment}.`,
        protectedNote(scope),
      ]
        .filter(Boolean)
        .join(' '),
      'Copy',
    );
    if (!confirmed) return;
    try {
      const client = await host.client();
      const entry = { name: key, value };
      if (exists) {
        await client.updateKeyValueEntry(organization, scope, map.name, entry);
      } else {
        await client.createKeyValueEntry(organization, scope, map.name, entry);
      }
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Could not copy ${key}: ${errorText(error)}`,
      );
      return;
    }
    target.set(key, value);
    if (to === 'here') changed(map.id, key, value);
    if (comparison === current) showDifferences();
    vscode.window.setStatusBarMessage(`Copied ${key} to ${environment}`, 5000);
  }

  /** Writes a map to a file; masked values cannot be read, so not exported. */
  async function exportMap(map: KvmMap): Promise<void> {
    if (!state) return;
    const { organization } = state;
    let entries: KeyValueEntry[];
    let masked: boolean;
    try {
      const client = await host.client();
      const [details, list] = await Promise.all([
        client
          .keyValueMap(organization, map.scope, map.name)
          .catch(() => undefined),
        client.keyValueEntries(organization, map.scope, map.name),
      ]);
      entries = list;
      masked =
        Boolean(details?.maskedValues) ||
        (list.length > 0 && list.every(entry => maskedValue(entry.value)));
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Could not read ${map.name}: ${errorText(error)}`,
      );
      return;
    }
    if (masked) {
      void vscode.window.showErrorMessage(
        `${map.name} masks its values, so they cannot be exported.`,
      );
      return;
    }
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
    const target = await vscode.window.showSaveDialog({
      title: `Export ${map.name}`,
      defaultUri: folder && vscode.Uri.joinPath(folder, `${map.name}.json`),
      filters: { JSON: ['json'] },
    });
    if (!target) return;
    await vscode.workspace.fs.writeFile(
      target,
      Buffer.from(exportFile(entries), 'utf8'),
    );
    vscode.window.setStatusBarMessage(
      `Exported ${entries.length} ${entries.length === 1 ? 'entry' : 'entries'} of ${map.name}`,
      5000,
    );
  }

  /**
   * Imports a file into a map: the user picks among the new and changed
   * entries, which are then written one by one.
   */
  async function importMap(map: KvmMap): Promise<void> {
    if (!state) return;
    const { organization } = state;
    const [file] =
      (await vscode.window.showOpenDialog({
        title: `Import into ${map.name}`,
        canSelectMany: false,
        filters: { JSON: ['json'] },
      })) ?? [];
    if (!file) return;
    const parsed = parseImport(
      Buffer.from(await vscode.workspace.fs.readFile(file)).toString('utf8'),
    );
    if ('error' in parsed) {
      void vscode.window.showErrorMessage(
        `Cannot import ${path.basename(file.fsPath)}: ${parsed.error}`,
      );
      return;
    }
    let client: ApigeeClient;
    let current: Map<string, string>;
    try {
      client = await host.client();
      current = new Map(
        (await client.keyValueEntries(organization, map.scope, map.name)).map(
          entry => [entry.name, entry.value],
        ),
      );
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Could not read ${map.name}: ${errorText(error)}`,
      );
      return;
    }
    // Masked values cannot be compared, so every entry may replace one
    const masked = Boolean(map.masked);
    const changes = parsed.entries.filter(
      entry => masked || current.get(entry.name) !== entry.value,
    );
    if (!changes.length) {
      void vscode.window.showInformationMessage(
        `${map.name} already holds every entry of ${path.basename(file.fsPath)}.`,
      );
      return;
    }
    const picks = await vscode.window.showQuickPick(
      changes.map(entry => ({
        label: entry.name,
        description: !current.has(entry.name)
          ? 'New'
          : masked
            ? 'Replaces a masked value'
            : 'Changed',
        picked: true,
        entry,
      })),
      {
        title: `Import into ${map.name}`,
        placeHolder: `Choose the entries to write to ${map.name}`,
        canPickMany: true,
      },
    );
    if (!picks?.length) return;
    const note = protectedNote(map.scope);
    if (
      note &&
      !(await confirm(
        `Import ${picks.length} ${picks.length === 1 ? 'entry' : 'entries'} into ${map.name}?`,
        note,
        'Import',
      ))
    ) {
      return;
    }
    const failed: string[] = [];
    for (const { entry } of picks) {
      try {
        if (current.has(entry.name)) {
          await client.updateKeyValueEntry(
            organization,
            map.scope,
            map.name,
            entry,
          );
        } else {
          await client.createKeyValueEntry(
            organization,
            map.scope,
            map.name,
            entry,
          );
        }
        if (state?.organization === organization) {
          changed(map.id, entry.name, entry.value);
        }
      } catch (error) {
        failed.push(`${entry.name}: ${errorText(error)}`);
      }
    }
    const written = picks.length - failed.length;
    const summary = `Imported ${written} ${written === 1 ? 'entry' : 'entries'} into ${map.name}.`;
    if (failed.length) {
      void vscode.window.showErrorMessage(
        `${summary} ${failed.length} failed: ${failed.join('; ')}`,
      );
    } else {
      void vscode.window.showInformationMessage(summary);
    }
  }

  // Updated and deleted entries show at once, also in a comparison
  host.files.onDidChange(({ ref, value }) => {
    if (!state || state.organization !== ref.organization) return;
    const id = kvmMapId(ref.scope, ref.map);
    changed(id, ref.key, value);
    if (!comparison || ref.scope.kind !== 'environment') return;
    const compared = mapOf(comparison.map);
    if (compared?.name !== ref.map) return;
    const side =
      comparison.map === id
        ? comparison.here
        : ref.scope.name === comparison.environment
          ? comparison.there
          : undefined;
    if (!side) return;
    if (value === undefined) side.delete(ref.key);
    else side.set(ref.key, value);
    showDifferences();
  });

  return {
    async handle(message) {
      const snapshot = host.snapshot();
      if (!snapshot.trusted || message.organization !== snapshot.organization) {
        return;
      }
      if (message.type === 'kvm') {
        // Only environments of the organization are read
        const known = snapshot.overview?.environments.some(
          item => item.name === message.environment,
        );
        if (!known) return;
        if (
          message.reload !== true &&
          state?.organization === message.organization &&
          state.environment === message.environment
        ) {
          post();
          if (message.map) await read(message.map);
          return;
        }
        await load(
          message.environment,
          typeof message.map === 'string' ? message.map : undefined,
          message.reload === true,
        );
        return;
      }
      if (!state || state.organization !== message.organization) return;
      if (message.type === 'kvmNewMap') {
        const kinds: unknown[] = ['environment', 'organization', 'apiProxy'];
        await newMap(
          kinds.includes(message.scope)
            ? (message.scope as KvmScope['kind'])
            : undefined,
        );
        return;
      }
      const map = mapOf(message.map);
      if (!map) return;
      switch (message.type) {
        case 'kvmExport':
          await exportMap(map);
          break;
        case 'kvmImport':
          await importMap(map);
          break;
        case 'kvmCompare':
          await compare(
            map,
            typeof message.environment === 'string'
              ? message.environment
              : undefined,
          );
          break;
        case 'kvmDiff':
          if (typeof message.entry === 'string') {
            await diff(map, message.entry);
          }
          break;
        case 'kvmCopy':
          if (
            typeof message.entry === 'string' &&
            (message.to === 'there' || message.to === 'here')
          ) {
            await copy(map, message.entry, message.to);
          }
          break;
        case 'kvmSelect':
          await read(map.id);
          break;
        case 'kvmNewEntry':
          await newEntry(
            map,
            typeof message.entry === 'string' ? message.entry : undefined,
          );
          break;
        case 'kvmDeleteMap':
          await deleteMap(map);
          break;
        case 'kvmOpen':
        case 'kvmDelete': {
          // Only entries that the tab listed
          if (!map.entries?.some(entry => entry.name === message.entry)) return;
          const ref = refOf(map, message.entry);
          if (message.type === 'kvmDelete') {
            await host.files.remove(ref);
          } else if (map.masked) {
            // A masked value cannot be read, only replaced
            await host.files.replace(ref, host.column());
            void vscode.window.showInformationMessage(
              `Enter the new value of ${message.entry} and choose Update Value. Its current value is masked.`,
            );
          } else {
            await host.files.open(ref, host.column());
          }
          break;
        }
      }
    },
    post,
    reload() {
      if (state) void load(state.environment, undefined, true);
    },
    reset() {
      controller?.abort();
      controller = undefined;
      clearTimeout(postTimer);
      postTimer = undefined;
      reads = new Map();
      comparison = undefined;
      state = undefined;
    },
  };
}
