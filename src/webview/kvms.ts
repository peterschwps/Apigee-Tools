// The KVMs tab: the maps of the chosen environment, of the
// organization, and of API proxies on the left, the entries of one map on
// the right. Entries open in editors beside the dashboard.
import type { VscodeTextfield } from '@vscode-elements/elements/dist/vscode-textfield/index.js';
import { html, nothing } from 'lit';
import { resizable, type ColumnWidths } from './columns';
import {
  filterButton,
  filterChips,
  filterMenu,
  type FilterGroup,
} from './filters';
import type {
  KvmComparison,
  KvmDifference,
  KvmEntry,
  KvmMap,
  KvmState,
  KvmUse,
  ValueFormat,
  WebviewMessage,
} from '../protocol';
import {
  none,
  signs,
  statusIcon,
  type Loaded,
  type StatusInfo,
} from './deployments';

/** The sections of the map tree that a user can close. */
export type KvmSection = 'environment' | 'organization';

/** What the tab keeps in the view state. */
export type KvmView = {
  environment: string;
  /** The chosen map, by its id. */
  kvmMap: string;
  kvmFilter: string;
  kvmSort: 'asc' | 'desc';
  /** Formats to show; empty shows all. */
  kvmFormats: ValueFormat[];
  /** Whether the maps of API proxies show. */
  kvmProxies: boolean;
  /** The sections of the map tree that are closed. */
  kvmClosed: KvmSection[];
  /** Column widths a user set, by table. */
  columns: ColumnWidths;
};

export type KvmActions = {
  send(message: WebviewMessage): void;
  setView(patch: Partial<KvmView>): void;
};

/** The formats of values, with an icon each; they show no state. */
export const formats: Readonly<Record<ValueFormat, StatusInfo>> = {
  json: { label: 'JSON', icon: 'json', tone: 'plain' },
  jwks: { label: 'JWKS', icon: 'key', tone: 'plain' },
  xml: { label: 'XML', icon: 'code', tone: 'plain' },
  certificate: { label: 'Certificate', icon: 'verified', tone: 'plain' },
  publicKey: { label: 'Public Key', icon: 'key', tone: 'plain' },
  privateKey: { label: 'Private Key', icon: 'lock', tone: 'plain' },
  pem: { label: 'PEM', icon: 'file-binary', tone: 'plain' },
  jwt: { label: 'JWT', icon: 'shield', tone: 'plain' },
  url: { label: 'URL', icon: 'link', tone: 'plain' },
  list: { label: 'List', icon: 'list-unordered', tone: 'plain' },
  number: { label: 'Number', icon: 'symbol-numeric', tone: 'plain' },
  boolean: { label: 'Boolean', icon: 'symbol-boolean', tone: 'plain' },
  text: { label: 'Text', icon: 'symbol-string', tone: 'plain' },
};

const hidden = '••••••••';

/** An icon button with a tooltip, such as New Entry. */
function iconButton(icon: string, label: string, action: () => void) {
  return html`<button
    class="icon-button"
    data-tooltip=${label}
    aria-label=${label}
    @click=${action}
  >
    <vscode-icon name=${icon}></vscode-icon>
  </button>`;
}

export function kvmTab(
  snapshot: Loaded,
  state: KvmState | undefined,
  view: KvmView,
  actions: KvmActions,
  retry?: () => void,
) {
  if (!view.environment) {
    return html`<div class="page">
      <p>No Apigee environment is available.</p>
    </div>`;
  }
  if (
    !state ||
    state.organization !== snapshot.organization ||
    state.environment !== view.environment ||
    state.loading
  ) {
    if (retry) {
      return html`<div class="page">
        <p role="status">
          The key value maps are taking longer than expected to load.
        </p>
        <vscode-button @click=${retry}>Retry</vscode-button>
      </div>`;
    }
    return html`
      <div class="page">
        <div class="loading" role="status">
          <vscode-progress-ring></vscode-progress-ring>Loading key value maps…
        </div>
      </div>
    `;
  }
  const selected =
    state.maps.find(map => map.id === view.kvmMap) ?? state.maps[0];
  return html`
    <div class="page kvm">
      ${mapList(
        state,
        selected,
        view,
        actions,
        snapshot.overview.environments.length,
      )}
      <div class="kvm-main">
        ${
          selected
            ? mapPane(snapshot, state, selected, view, actions)
            : html`<p class="muted kvm-none">No maps.</p>`
        }
      </div>
    </div>
  `;
}

/**
 * The maps by scope, as a tree like VS Code's Explorer: a section per scope
 * that collapses, and the maps of API proxies, which load once their section
 * opens, under the name of their proxy.
 */
function mapList(
  state: KvmState,
  selected: KvmMap | undefined,
  view: KvmView,
  actions: KvmActions,
  environments: number,
) {
  const of = (kind: KvmMap['scope']['kind']) =>
    state.maps.filter(map => map.scope.kind === kind);
  const proxies = of('apiProxy');
  const byProxy = [
    ...new Set(
      proxies.map(map => (map.scope.kind === 'apiProxy' ? map.scope.name : '')),
    ),
  ];
  const closed = (key: KvmSection) => view.kvmClosed.includes(key);
  const toggle = (key: KvmSection) => {
    actions.setView({
      kvmClosed: closed(key)
        ? view.kvmClosed.filter(item => item !== key)
        : [...view.kvmClosed, key],
    });
  };
  const toggleProxies = () => actions.setView({ kvmProxies: !view.kvmProxies });
  return html`
    <nav class="kvm-maps" aria-label="Key value maps">
      ${section(
        'environment',
        'Environment',
        !closed('environment'),
        () => toggle('environment'),
        list(of('environment'), selected, actions, environments),
        !of('environment').length,
        false,
        state.organization,
        actions.send,
      )}
      ${section(
        'organization',
        'Organization',
        !closed('organization'),
        () => toggle('organization'),
        list(of('organization'), selected, actions, environments),
        !of('organization').length,
        false,
        state.organization,
        actions.send,
      )}
      ${section(
        'apiProxy',
        'API Proxies',
        view.kvmProxies,
        toggleProxies,
        html`
          ${byProxy.map(
            proxy => html`
              <div class="kvm-proxy">${proxy}</div>
              ${list(
                proxies.filter(
                  map =>
                    map.scope.kind === 'apiProxy' && map.scope.name === proxy,
                ),
                selected,
                actions,
                environments,
                true,
              )}
            `,
          )}
          ${
            state.proxies !== 'loaded'
              ? html`<div class="kvm-hint loading" role="status">
                  <vscode-progress-ring></vscode-progress-ring>Checking API
                  proxies…
                </div>`
              : nothing
          }
        `,
        state.proxies === 'loaded' && !byProxy.length,
        state.proxies !== 'loaded' && !byProxy.length,
        state.organization,
        actions.send,
      )}
    </nav>
  `;
}

/**
 * A section of the tree, which its header opens and closes; a section
 * without maps has nothing to open, nor one whose maps are still loading.
 * Its row offers New Map in the section, shown on hover as in VS Code's
 * Explorer.
 */
function section(
  scope: KvmMap['scope']['kind'],
  title: string,
  open: boolean,
  toggle: () => void,
  content: unknown,
  empty = false,
  loading = false,
  organization = '',
  send: KvmActions['send'] = () => undefined,
) {
  const label = loading
    ? html`<div class="kvm-section" role="status">
        <vscode-icon name="loading" spin size="14"></vscode-icon>${title}
        <span class="sr-only">Loading</span>
      </div>`
    : empty
      ? html`<div class="kvm-section" data-tooltip="No maps">
          <vscode-icon name="blank" size="14"></vscode-icon>${title}
        </div>`
      : html`<button
          class="kvm-section"
          aria-expanded=${open ? 'true' : 'false'}
          @click=${toggle}
        >
          <vscode-icon
            name=${open ? 'chevron-down' : 'chevron-right'}
            size="14"
          ></vscode-icon>
          ${title}
        </button>`;
  const add = `New Map in ${title}`;
  return html`
    <div
      class="kvm-section-row ${empty || loading ? 'inactive' : ''}"
      data-kvm-section=${scope}
    >
      ${label}
      <button
        class="icon-button kvm-section-add"
        data-tooltip=${add}
        aria-label=${add}
        @click=${() => send({ type: 'kvmNewMap', organization, scope })}
      >
        <vscode-icon name="add" size="14"></vscode-icon>
      </button>
    </div>
    ${open && !empty && !loading ? content : nothing}
  `;
}

function list(
  maps: KvmMap[],
  selected: KvmMap | undefined,
  actions: KvmActions,
  environments: number,
  nested = false,
) {
  return maps.length
    ? html`<ul class="kvm-list ${nested ? 'nested' : ''}">
        ${maps.map(map =>
          mapItem(
            map,
            map.id === selected?.id,
            actions,
            map.scope.kind === 'environment' && environments > 1,
          ),
        )}
      </ul>`
    : nothing;
}

function mapItem(
  map: KvmMap,
  current: boolean,
  actions: KvmActions,
  comparable: boolean,
) {
  const count = map.entries?.length;
  return html`<li>
    <button
      class="kvm-map"
      data-map=${map.id}
      data-masked=${map.masked ? 'true' : nothing}
      data-comparable=${comparable ? 'true' : nothing}
      aria-current=${current ? 'true' : 'false'}
      @click=${() => actions.setView({ kvmMap: map.id })}
    >
      <span class="kvm-map-name">${map.name}</span>
      ${
        map.masked
          ? html`<vscode-icon
              name="lock"
              size="14"
              class="kvm-lock"
              data-tooltip="Masked values"
            ></vscode-icon>`
          : nothing
      }
      ${
        map.error
          ? html`<span data-tooltip=${map.error}
              >${statusIcon(signs.error)}<span class="sr-only"
                >${map.error}</span
              ></span
            >`
          : count === undefined
            ? html`<span class="kvm-reading" data-tooltip="Reading…"
                ><vscode-icon name="loading" spin size="14"></vscode-icon
                ><span class="sr-only">Reading…</span></span
              >`
            : html`<vscode-badge variant="counter"
                >${count}<span class="sr-only">
                  ${count === 1 ? 'entry' : 'entries'}</span
                ></vscode-badge
              >`
      }
    </button>
  </li>`;
}

/** A key that deployed policies read but the map lacks, with its readers. */
type MissingKey = { name: string; readers: string[] };

/** The policies of the workspace that use a map. */
function usesOf(state: KvmState, map: KvmMap): KvmUse[] {
  return state.uses.filter(use => {
    if (use.map !== map.name) return false;
    switch (map.scope.kind) {
      case 'environment':
        return use.scope === 'environment';
      case 'organization':
        return use.scope === 'organization';
      case 'apiProxy':
        return (
          use.scope === 'apiproxy' &&
          use.kind === 'apis' &&
          use.bundle === map.scope.name
        );
    }
  });
}

/** The environment in which a map's entries are read at runtime. */
function runtimeOf(state: KvmState, map: KvmMap): string {
  return map.scope.kind === 'environment' ? map.scope.name : state.environment;
}

/** Whether a bundle of a use is deployed in an environment. */
function deployed(snapshot: Loaded, use: KvmUse, environment: string) {
  return snapshot.rows.some(
    row =>
      row.kind === use.kind &&
      row.name === use.bundle &&
      Object.hasOwn(row.cells, environment),
  );
}

/** Keys that the policies deployed in the environment read, but the map lacks. */
function missingKeys(
  snapshot: Loaded,
  state: KvmState,
  map: KvmMap,
): MissingKey[] {
  if (!map.entries) return [];
  const environment = runtimeOf(state, map);
  const names = new Set(map.entries.map(entry => entry.name));
  const missing = new Map<string, string[]>();
  for (const use of usesOf(state, map)) {
    if (!deployed(snapshot, use, environment)) continue;
    for (const key of use.reads) {
      if (names.has(key)) continue;
      missing.set(key, [
        ...(missing.get(key) ?? []),
        `${use.bundle} (${use.policy})`,
      ]);
    }
  }
  return [...missing].map(([name, readers]) => ({ name, readers }));
}

/** The chosen map: its entries, filtered by name, value, and format. */
function mapPane(
  snapshot: Loaded,
  state: KvmState,
  map: KvmMap,
  view: KvmView,
  actions: KvmActions,
) {
  const { organization } = state;
  const query = view.kvmFilter.trim().toLowerCase();
  const matches = (name: string, value?: string) =>
    name.toLowerCase().includes(query) ||
    Boolean(value?.toLowerCase().includes(query));
  const entries = map.entries ?? [];
  const shown = entries.filter(
    entry =>
      matches(entry.name, entry.value) &&
      (!view.kvmFormats.length || view.kvmFormats.includes(entry.format)),
  );
  const compare = state.compare?.map === map.id ? state.compare : undefined;
  // Comparing makes sense between environments, with another one to compare
  const comparable =
    map.scope.kind === 'environment' &&
    snapshot.overview.environments.length > 1;
  const compareLabel = compare
    ? `Stop comparing with ${compare.environment}`
    : 'Compare with another environment';
  const missing = view.kvmFormats.length
    ? []
    : missingKeys(snapshot, state, map).filter(key => matches(key.name));
  // Only the formats the map holds can be chosen
  const filters: FilterGroup[] = [
    {
      label: 'Format',
      options: Object.fromEntries(
        (Object.keys(formats) as ValueFormat[])
          .filter(
            format =>
              entries.some(entry => entry.format === format) ||
              view.kvmFormats.includes(format),
          )
          .map(format => [format, formats[format]]),
      ),
      selected: view.kvmFormats,
      select: kvmFormats =>
        actions.setView({ kvmFormats: kvmFormats as ValueFormat[] }),
    },
  ];
  return html`
    <div class="toolbar">
      <vscode-textfield
        placeholder="Filter by name or value"
        .label=${'Filter by name or value'}
        .value=${view.kvmFilter}
        @input=${(event: Event) =>
          actions.setView({
            kvmFilter: (event.target as VscodeTextfield).value,
          })}
      >
        <vscode-icon slot="content-before" name="search"></vscode-icon>
        ${filterButton('kvm-filters', filters)}
      </vscode-textfield>
      ${filterMenu('kvm-filters', filters)}
      ${
        map.entries
          ? html`<span class="count" aria-live="polite" aria-atomic="true">
              ${shown.length} of ${entries.length} shown
            </span>`
          : nothing
      }
    </div>
    ${filterChips(filters)}
    <section class="card">
      <div class="card-head">
        <h3 class="kvm-title">${map.name}</h3>
        <div class="details-actions">
          ${iconButton('add', 'New Entry', () =>
            actions.send({ type: 'kvmNewEntry', organization, map: map.id }),
          )}
          ${
            comparable
              ? html`<button
                  class="icon-button ${compare ? 'pressed' : ''}"
                  data-tooltip=${compareLabel}
                  aria-label=${compareLabel}
                  aria-pressed=${compare ? 'true' : 'false'}
                  @click=${() =>
                    actions.send({
                      type: 'kvmCompare',
                      organization,
                      map: map.id,
                      ...(compare && { environment: '' }),
                    })}
                >
                  <vscode-icon name="git-compare"></vscode-icon>
                </button>`
              : nothing
          }
        </div>
      </div>
      ${
        compare?.note
          ? html`<p class="kvm-note">
              ${statusIcon(signs.unknown)} ${compare.note}
            </p>`
          : nothing
      }
      ${
        map.error
          ? html`<p class="kvm-error">
              ${statusIcon(signs.error)} ${map.error}
            </p>`
          : map.entries
            ? entryTable(
                organization,
                map,
                shown,
                missing,
                compare,
                view,
                actions,
              )
            : html`<div class="loading" role="status">
                <vscode-progress-ring></vscode-progress-ring>Reading entries…
              </div>`
      }
    </section>
  `;
}

/** How an entry compares, by its difference. */
const differences: Readonly<
  Record<KvmDifference, (environment: string) => StatusInfo>
> = {
  same: environment => ({ label: `Same in ${environment}`, ...signs.good }),
  differs: environment => ({
    label: `Differs in ${environment}`,
    ...signs.differs,
  }),
  missing: environment => ({ label: `Not in ${environment}`, ...signs.none }),
  only: environment => ({ label: `Only in ${environment}`, ...signs.differs }),
  unknown: () => ({
    label: 'Masked values cannot be compared',
    ...signs.unknown,
  }),
};

function entryTable(
  organization: string,
  map: KvmMap,
  shown: KvmEntry[],
  missing: MissingKey[],
  compare: KvmComparison | undefined,
  view: KvmView,
  actions: KvmActions,
) {
  const order = view.kvmSort === 'desc' ? -1 : 1;
  const sorted = [...shown].sort(
    (a, b) => order * a.name.localeCompare(b.name),
  );
  const reverse =
    view.kvmSort === 'desc' ? 'Sort Ascending' : 'Sort Descending';
  const query = view.kvmFilter.trim().toLowerCase();
  const only = (compare?.only ?? []).filter(
    entry =>
      (entry.name.toLowerCase().includes(query) ||
        Boolean(entry.value?.toLowerCase().includes(query))) &&
      (!view.kvmFormats.length || view.kvmFormats.includes(entry.format)),
  );
  const columns = compare ? 4 : 3;
  const rows = sorted.length + missing.length + only.length;
  const widths = resizable(`kvm-${columns}`, columns, view.columns, saved =>
    actions.setView({ columns: saved }),
  );
  return html`
    <div class="table-scroll">
      <table
        class="deployments kvm-entries resizable ${compare ? 'compared' : ''} ${widths.sized ? 'sized' : ''}"
      >
        <caption class="sr-only">
          Entries of ${map.name}
        </caption>
        ${widths.colgroup}
        <thead>
          <tr>
            <th
              scope="col"
              aria-sort=${view.kvmSort === 'desc' ? 'descending' : 'ascending'}
            >
              <span class="column-head">
                Name
                <button
                  class="icon-button"
                  data-tooltip=${reverse}
                  aria-label=${reverse}
                  @click=${() =>
                    actions.setView({
                      kvmSort: view.kvmSort === 'desc' ? 'asc' : 'desc',
                    })}
                >
                  <vscode-icon
                    name=${view.kvmSort === 'desc' ? 'arrow-down' : 'arrow-up'}
                    size="14"
                  ></vscode-icon>
                </button>
              </span>
              ${widths.handle(0, 'Name')}
            </th>
            <th scope="col" class="icon-cell">
              <span class="column-head"> Format </span>
              ${widths.handle(1, 'Format')}
            </th>
            <th scope="col">Value ${widths.handle(2, 'Value')}</th>
            ${
              compare
                ? html`<th scope="col" class="icon-cell kvm-compared">
                    <span class="column-head">
                      ${compare.environment}
                      ${
                        compare.loading
                          ? html`<span data-tooltip="Comparing…"
                              >${statusIcon(signs.loading)}</span
                            >`
                          : nothing
                      }
                    </span>
                  </th>`
                : nothing
            }
          </tr>
        </thead>
        <tbody>
          ${sorted.map(entry =>
            entryRow(organization, map, entry, compare, actions),
          )}
          ${missing.map(key => missingRow(organization, map, key, columns, actions))}
          ${only.map(entry => onlyRow(organization, map, entry, compare, actions))}
          ${
            rows
              ? nothing
              : html`
                  <tr>
                    <td class="empty" colspan=${columns}>
                      ${
                        map.entries?.length
                          ? 'No matching entries.'
                          : 'No entries.'
                      }
                    </td>
                  </tr>
                `
          }
        </tbody>
      </table>
    </div>
  `;
}

/** The cell of a comparison; a difference opens both values side by side. */
function differenceCell(
  organization: string,
  map: KvmMap,
  name: string,
  difference: KvmDifference | undefined,
  compare: KvmComparison,
  actions: KvmActions,
) {
  if (!difference) {
    return html`<td class="icon-cell" data-tooltip="Comparing…">
      ${statusIcon(signs.loading)}<span class="sr-only">Comparing…</span>
    </td>`;
  }
  const sign = differences[difference](compare.environment);
  if (difference !== 'differs' && difference !== 'only') {
    return html`<td class="icon-cell" data-tooltip=${sign.label}>
      ${statusIcon(sign)}<span class="sr-only">${sign.label}</span>
    </td>`;
  }
  return html`<td class="icon-cell">
    <button
      class="icon-button"
      data-tooltip=${`${sign.label}\nClick to compare`}
      aria-label=${`${sign.label}. Compare ${name}`}
      @click=${() =>
        actions.send({
          type: 'kvmDiff',
          organization,
          map: map.id,
          entry: name,
        })}
    >
      ${statusIcon(sign)}
    </button>
  </td>`;
}

function entryRow(
  organization: string,
  map: KvmMap,
  entry: KvmEntry,
  compare: KvmComparison | undefined,
  actions: KvmActions,
) {
  const format = formats[entry.format];
  const formatTip = [format.label, ...entry.facts].join('\n');
  const maskedTip =
    'Apigee masks the values of this map. Right-click to replace the value.';
  const difference = compare?.entries.find(
    item => item.name === entry.name,
  )?.difference;
  return html`
    <tr
      data-map=${map.id}
      data-entry=${entry.name}
      data-listed="true"
      data-masked=${map.masked ? 'true' : nothing}
      data-copy-there=${difference === 'differs' || difference === 'missing' ? 'true' : nothing}
      data-copy-here=${difference === 'differs' ? 'true' : nothing}
    >
      <th scope="row">
        <span class="kvm-entry">
          ${
            // A masked value cannot be read, so there is nothing to open
            map.masked
              ? html`<span class="kvm-name" data-tooltip=${entry.name}
                  >${entry.name}</span
                >`
              : html`<button
                  class="link kvm-name"
                  data-tooltip=${entry.name}
                  @click=${() =>
                    actions.send({
                      type: 'kvmOpen',
                      organization,
                      map: map.id,
                      entry: entry.name,
                    })}
                >
                  ${entry.name}
                </button>`
          }
          ${
            entry.problem
              ? html`<span data-tooltip=${entry.problem.message}
                  >${statusIcon(signs[entry.problem.sign])}<span class="sr-only"
                    >${entry.problem.message}</span
                  ></span
                >`
              : nothing
          }
        </span>
      </th>
      <td class="icon-cell" data-tooltip=${map.masked ? 'Masked' : formatTip}>
        ${map.masked ? statusIcon(signs.none) : statusIcon(format)}<span
          class="sr-only"
          >${map.masked ? 'Masked' : formatTip}</span
        >
      </td>
      <td class="kvm-value">
        ${
          map.masked || entry.value === undefined
            ? html`<span class="muted" data-tooltip=${maskedTip}
                >${hidden}<span class="sr-only">${maskedTip}</span></span
              >`
            : entry.value
        }
      </td>
      ${
        compare
          ? differenceCell(
              organization,
              map,
              entry.name,
              compare.loading ? undefined : difference,
              compare,
              actions,
            )
          : nothing
      }
    </tr>
  `;
}

/** A key that deployed policies read but the map lacks; a click creates it. */
function missingRow(
  organization: string,
  map: KvmMap,
  key: MissingKey,
  columns: number,
  actions: KvmActions,
) {
  const tooltip = `Read by ${key.readers.join(', ')}, but missing\nClick to create it`;
  return html`
    <tr class="kvm-missing">
      <th scope="row">
        <span class="kvm-entry">
          <button
            class="link"
            data-tooltip=${tooltip}
            @click=${() =>
              actions.send({
                type: 'kvmNewEntry',
                organization,
                map: map.id,
                entry: key.name,
              })}
          >
            ${key.name}
          </button>
          ${statusIcon(signs.warning)}<span class="sr-only">${tooltip}</span>
        </span>
      </th>
      <td class="icon-cell">${none()}</td>
      <td class="kvm-value muted" colspan=${columns - 2}>Missing</td>
    </tr>
  `;
}

/** An entry that only the compared environment has. */
function onlyRow(
  organization: string,
  map: KvmMap,
  entry: KvmEntry,
  compare: KvmComparison | undefined,
  actions: KvmActions,
) {
  if (!compare) return nothing;
  const format = formats[entry.format];
  return html`
    <tr
      class="kvm-only"
      data-map=${map.id}
      data-entry=${entry.name}
      data-copy-here="true"
    >
      <th scope="row" class="muted">${entry.name}</th>
      <td class="icon-cell" data-tooltip=${format.label}>
        ${statusIcon(format)}<span class="sr-only">${format.label}</span>
      </td>
      <td class="kvm-value muted">${entry.value ?? hidden}</td>
      ${differenceCell(organization, map, entry.name, 'only', compare, actions)}
    </tr>
  `;
}
