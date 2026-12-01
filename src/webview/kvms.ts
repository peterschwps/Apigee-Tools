// The Key Value Maps tab: the maps of the chosen environment, of the
// organization, and of API proxies on the left, the entries of one map on
// the right. Entries open in editors beside the dashboard.
import type { VscodeTextfield } from '@vscode-elements/elements/dist/vscode-textfield/index.js';
import { html, nothing } from 'lit';
import type {
  KvmEntry,
  KvmMap,
  KvmState,
  ValueFormat,
  WebviewMessage,
} from '../protocol';
import {
  columnFilter,
  signs,
  statusIcon,
  type Loaded,
  type StatusInfo,
} from './deployments';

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
) {
  if (
    !state ||
    state.organization !== snapshot.organization ||
    state.environment !== view.environment ||
    state.loading
  ) {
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
      ${mapList(state, selected, view, actions)}
      <div class="kvm-main">
        ${
          selected
            ? mapPane(state, selected, view, actions)
            : html`<p class="muted kvm-none">
                Neither ${state.environment} nor the organization has key value
                maps yet.
              </p>`
        }
      </div>
    </div>
  `;
}

/** The maps by scope; those of API proxies load once their group opens. */
function mapList(
  state: KvmState,
  selected: KvmMap | undefined,
  view: KvmView,
  actions: KvmActions,
) {
  const of = (kind: KvmMap['scope']['kind']) =>
    state.maps.filter(map => map.scope.kind === kind);
  const proxies = of('apiProxy');
  const byProxy = [
    ...new Set(
      proxies.map(map => (map.scope.kind === 'apiProxy' ? map.scope.name : '')),
    ),
  ];
  const toggle = () => {
    actions.setView({ kvmProxies: !view.kvmProxies });
    if (!view.kvmProxies && state.proxies === 'idle') {
      actions.send({ type: 'kvmProxies', organization: state.organization });
    }
  };
  return html`
    <nav class="card kvm-maps" aria-label="Key value maps">
      <div class="card-head">
        <h3>Maps</h3>
        ${iconButton('add', 'New Map', () =>
          actions.send({ type: 'kvmNewMap', organization: state.organization }),
        )}
      </div>
      ${group(`Environment ${state.environment}`, of('environment'), selected, actions)}
      ${group('Organization', of('organization'), selected, actions)}
      <button
        class="group-toggle"
        aria-expanded=${view.kvmProxies ? 'true' : 'false'}
        @click=${toggle}
      >
        <vscode-icon
          name=${view.kvmProxies ? 'chevron-down' : 'chevron-right'}
          size="14"
        ></vscode-icon>
        API Proxies
      </button>
      ${
        !view.kvmProxies
          ? nothing
          : state.proxies !== 'loaded'
            ? html`<div class="kvm-hint loading" role="status">
                <vscode-progress-ring></vscode-progress-ring>Checking API
                proxies…
              </div>`
            : byProxy.length
              ? byProxy.map(proxy =>
                  group(
                    proxy,
                    proxies.filter(
                      map =>
                        map.scope.kind === 'apiProxy' &&
                        map.scope.name === proxy,
                    ),
                    selected,
                    actions,
                    true,
                  ),
                )
              : html`<p class="muted kvm-hint">No API proxy has maps.</p>`
      }
    </nav>
  `;
}

function group(
  title: string,
  maps: KvmMap[],
  selected: KvmMap | undefined,
  actions: KvmActions,
  nested = false,
) {
  return html`
    <div class="group-title ${nested ? 'nested' : ''}">${title}</div>
    ${
      maps.length
        ? html`<ul class="kvm-list">
            ${maps.map(map => mapItem(map, map.id === selected?.id, actions))}
          </ul>`
        : html`<p class="muted kvm-hint">None</p>`
    }
  `;
}

function mapItem(map: KvmMap, current: boolean, actions: KvmActions) {
  const count = map.entries?.length;
  return html`<li>
    <button
      class="kvm-map"
      data-map=${map.id}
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
              data-tooltip="Masks its values"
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
            ? html`<span data-tooltip="Reading…"
                >${statusIcon(signs.loading)}<span class="sr-only"
                  >Reading…</span
                ></span
              >`
            : html`<span class="kvm-count"
                >${count}<span class="sr-only">
                  ${count === 1 ? 'entry' : 'entries'}</span
                ></span
              >`
      }
    </button>
  </li>`;
}

/** Where a map is kept, as its subtitle says. */
function scopeOf(map: KvmMap): string {
  switch (map.scope.kind) {
    case 'organization':
      return 'Organization';
    case 'environment':
      return `Environment ${map.scope.name}`;
    case 'apiProxy':
      return `API Proxy ${map.scope.name}`;
  }
}

/** The chosen map: its entries, filtered by name, value, and format. */
function mapPane(
  state: KvmState,
  map: KvmMap,
  view: KvmView,
  actions: KvmActions,
) {
  const { organization } = state;
  const query = view.kvmFilter.trim().toLowerCase();
  const entries = map.entries ?? [];
  const shown = entries.filter(
    entry =>
      (entry.name.toLowerCase().includes(query) ||
        Boolean(entry.value?.toLowerCase().includes(query))) &&
      (!view.kvmFormats.length || view.kvmFormats.includes(entry.format)),
  );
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
        <vscode-icon slot="content-before" name="filter"></vscode-icon>
      </vscode-textfield>
      ${
        map.entries
          ? html`<span class="count" aria-live="polite" aria-atomic="true">
              ${shown.length} of ${entries.length} shown
            </span>`
          : nothing
      }
    </div>
    <section class="card">
      <div class="card-head">
        <div class="kvm-title">
          <h3>${map.name}</h3>
          <span class="muted">${scopeOf(map)}</span>
        </div>
        <div class="details-actions">
          ${iconButton('add', 'New Entry', () =>
            actions.send({ type: 'kvmNewEntry', organization, map: map.id }),
          )}
          ${iconButton('trash', 'Delete Map', () =>
            actions.send({ type: 'kvmDeleteMap', organization, map: map.id }),
          )}
        </div>
      </div>
      ${
        map.error
          ? html`<p class="kvm-error">
              ${statusIcon(signs.error)} ${map.error}
            </p>`
          : map.entries
            ? entryTable(organization, map, shown, view, actions)
            : html`<div class="loading" role="status">
                <vscode-progress-ring></vscode-progress-ring>Reading entries…
              </div>`
      }
    </section>
  `;
}

function entryTable(
  organization: string,
  map: KvmMap,
  shown: KvmEntry[],
  view: KvmView,
  actions: KvmActions,
) {
  const order = view.kvmSort === 'desc' ? -1 : 1;
  const sorted = [...shown].sort(
    (a, b) => order * a.name.localeCompare(b.name),
  );
  const reverse =
    view.kvmSort === 'desc' ? 'Sort ascending' : 'Sort descending';
  // The filter offers the formats that the map holds
  const present = Object.fromEntries(
    (Object.keys(formats) as ValueFormat[])
      .filter(format => map.entries?.some(entry => entry.format === format))
      .map(format => [format, formats[format]]),
  ) as Record<ValueFormat, StatusInfo>;
  return html`
    <div class="table-scroll">
      <table class="deployments kvm-entries">
        <caption class="sr-only">
          Entries of ${map.name}
        </caption>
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
            </th>
            <th scope="col" class="icon-cell">
              <span class="column-head">
                Format
                ${columnFilter(
                  'kvm-format',
                  'Format',
                  view.kvmFormats,
                  present,
                  kvmFormats => actions.setView({ kvmFormats }),
                )}
              </span>
            </th>
            <th scope="col">Value</th>
          </tr>
        </thead>
        <tbody>
          ${
            sorted.length
              ? sorted.map(entry => entryRow(organization, map, entry, actions))
              : html`
                  <tr>
                    <td class="empty" colspan="3">
                      ${
                        map.entries?.length
                          ? 'No results match the current filters.'
                          : 'No entries yet.'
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

function entryRow(
  organization: string,
  map: KvmMap,
  entry: KvmEntry,
  actions: KvmActions,
) {
  const format = formats[entry.format];
  const formatTip = [format.label, ...entry.facts].join('\n');
  const hiddenTip = map.masked
    ? 'Apigee masks the values of this map. Open the entry to replace its value.'
    : 'Hidden, as it looks like a secret. Open the entry to see it.';
  return html`
    <tr data-map=${map.id} data-entry=${entry.name}>
      <th scope="row">
        <span class="kvm-entry">
          <button
            class="link"
            @click=${() =>
              actions.send({
                type: 'kvmOpen',
                organization,
                map: map.id,
                entry: entry.name,
              })}
          >
            ${entry.name}
          </button>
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
          entry.value === undefined
            ? html`<span class="muted" data-tooltip=${hiddenTip}
                >${hidden}<span class="sr-only">${hiddenTip}</span></span
              >`
            : entry.value
        }
      </td>
    </tr>
  `;
}
