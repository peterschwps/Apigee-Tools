// The Key Value Maps tab: the maps of an environment, of the organization,
// and of API proxies, with their entries; maps and entries change only on
// the user's request.
import * as vscode from 'vscode';
import { ApigeeError, type ApigeeClient, type KeyValueEntry } from './apigee';
import { entryNameError, inspectValue, mapNameError } from './kvm';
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
  type KvmEntry,
  type KvmMap,
  type KvmScope,
  type KvmState,
  type Snapshot,
  type WebviewMessage,
} from './protocol';

/** The messages of the Key Value Maps tab. */
export type KvmMessage = Extract<WebviewMessage, { type: `kvm${string}` }>;

/** What the tab needs from the dashboard. */
export type KvmTabHost = {
  snapshot(): Snapshot;
  /** A client that gives up when `signal` aborts. */
  client(signal?: AbortSignal): Promise<ApigeeClient>;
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

/** Lists an entry; a secret's value and a masked one stay in the host. */
export function kvmEntry(
  { name, value }: KeyValueEntry,
  masked?: boolean,
): KvmEntry {
  if (masked) return { name, format: 'text', secret: true, facts: [] };
  const info = inspectValue(name, value);
  return { name, ...info, ...(!info.secret && { value }) };
}

const byName = (a: { name: string }, b: { name: string }) =>
  a.name.localeCompare(b.name);

export function kvmTab(host: KvmTabHost): KvmTab {
  let state: KvmState | undefined;
  let controller: AbortController | undefined;
  // The maps being read, so that choosing one twice reads it once
  let reads = new Map<string, Promise<void>>();
  let postTimer: ReturnType<typeof setTimeout> | undefined;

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

  /** Loads the maps of an environment and of the organization. */
  async function load(environment: string, first?: string): Promise<void> {
    const snapshot = host.snapshot();
    const organization = snapshot.organization;
    if (!organization || !vscode.workspace.isTrusted) return;
    controller?.abort();
    const current = new AbortController();
    controller = current;
    reads = new Map();
    state = {
      organization,
      environment,
      loading: true,
      maps: [],
      proxies: 'idle',
      notes: [],
    };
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
      state = { ...state, loading: false, maps, notes };
      post();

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
            list.value.every(entry => /^\*+$/.test(entry.value));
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
      const client = await host.client(current.signal);
      const lists = await Promise.allSettled(
        proxies.map(name =>
          client.keyValueMaps(organization, { kind: 'apiProxy', name }),
        ),
      );
      if (current.signal.aborted || !state) return;
      const maps: KvmMap[] = [];
      // Configurable proxies have no maps of their own, which Apigee reports
      // as a client error; only other failures are worth a note
      let failed = 0;
      lists.forEach((list, index) => {
        const scope: KvmScope = { kind: 'apiProxy', name: proxies[index] };
        if (list.status === 'fulfilled') {
          maps.push(
            ...[...list.value]
              .sort()
              .map(name => ({ id: kvmMapId(scope, name), scope, name })),
          );
        } else if (
          !(list.reason instanceof ApigeeError) ||
          !list.reason.status ||
          list.reason.status >= 500 ||
          list.reason.status === 403 ||
          list.reason.status === 429
        ) {
          failed++;
        }
      });
      state = {
        ...state,
        proxies: 'loaded',
        maps: [...state.maps, ...maps],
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
      await Promise.all(maps.map(map => read(map.id, current)));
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

  /** Asks for a name, then opens an empty editor whose save creates it. */
  async function newEntry(map: KvmMap, given?: string): Promise<void> {
    const existing = (map.entries ?? []).map(entry => entry.name);
    const name =
      given !== undefined && !entryNameError(given, existing)
        ? given
        : await vscode.window.showInputBox({
            title: `New Entry in ${map.name}`,
            prompt: `The key of the entry in ${scopeLabel(map.scope)}`,
            value: given,
            validateInput: value => entryNameError(value, existing),
          });
    if (!name) return;
    await host.files.create(refOf(map, name), host.column());
  }

  /** Asks where and how, then creates an empty map and chooses it. */
  async function newMap(): Promise<void> {
    if (!state) return;
    const { organization, environment } = state;
    const title = 'New Key Value Map';
    const where = await vscode.window.showQuickPick(
      [
        {
          label: `Environment ${environment}`,
          scope: { kind: 'environment', name: environment } as KvmScope,
        },
        {
          label: 'Organization',
          description: 'Applies to every environment',
          scope: { kind: 'organization' } as KvmScope,
        },
        {
          label: 'API Proxy…',
          description: 'Applies to one proxy in every environment',
          scope: undefined,
        },
      ],
      { title, placeHolder: 'Where the map is kept' },
    );
    if (!where) return;
    let picked = where.scope;
    if (!picked) {
      const proxy = await vscode.window.showQuickPick(
        (host.snapshot().rows ?? [])
          .filter(row => row.kind === 'apis')
          .map(row => row.name)
          .sort(),
        { title, placeHolder: 'The API proxy of the map' },
      );
      if (!proxy) return;
      picked = { kind: 'apiProxy', name: proxy };
    }
    const scope = picked;
    const id = (name: string) => kvmMapId(scope, name);
    const name = await vscode.window.showInputBox({
      title,
      prompt: `The name of the map in ${scopeLabel(scope)}`,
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
      { title, placeHolder: 'Whether Apigee masks the values' },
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

  // Saved and deleted entries show at once
  host.files.onDidChange(({ ref, value }) => {
    if (!state || state.organization !== ref.organization) return;
    const id = kvmMapId(ref.scope, ref.map);
    const map = mapOf(id);
    if (!map?.entries) return;
    const others = map.entries.filter(entry => entry.name !== ref.key);
    update(id, {
      entries:
        value === undefined
          ? others
          : [...others, kvmEntry({ name: ref.key, value }, map.masked)].sort(
              byName,
            ),
    });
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
        );
        return;
      }
      if (!state || state.organization !== message.organization) return;
      if (message.type === 'kvmProxies') {
        await loadProxies();
        return;
      }
      if (message.type === 'kvmNewMap') {
        await newMap();
        return;
      }
      const map = mapOf(message.map);
      if (!map) return;
      switch (message.type) {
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
              `${map.name} masks its values. Save a new value to replace the one of ${message.entry}.`,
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
      if (state) void load(state.environment);
    },
    reset() {
      controller?.abort();
      controller = undefined;
      clearTimeout(postTimer);
      postTimer = undefined;
      reads = new Map();
      state = undefined;
    },
  };
}
