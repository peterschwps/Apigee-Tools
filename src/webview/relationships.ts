// The Relationships tab: who uses what in an organization, in columns from the
// owners of apps to the shared flows that proxies call, with the details of
// the chosen node beside them.
import type { VscodeTextfield } from '@vscode-elements/elements/dist/vscode-textfield/index.js';
import { html, nothing, svg, type TemplateResult } from 'lit';
import { ref } from 'lit/directives/ref.js';
import type {
  App,
  Attribute,
  FlowHookPoint,
  KeyRef,
  Relationships,
  Row,
} from '../protocol';
import {
  checking,
  signs,
  statuses,
  statusIcon,
  statusOf,
  type Loaded,
} from './deployments';
import {
  buildGraph,
  columns,
  curve,
  gutterWidth,
  layout,
  lineage,
  pitch,
  search,
  type Column,
  type Finding,
  type Graph,
  type GraphNode,
  type KeyState,
  type Layout,
} from './graph';

/** The selection, filters, and attribute column width of the tab. */
export type RelationshipState = {
  environment: string;
  /** The chosen node, or empty. */
  node: string;
  /** The node whose chain stays shown while others are chosen, or empty. */
  pinned: string;
  /** The search text, never kept: it may hold a full API key. */
  query: string;
  /** Whether the host found no app with the key searched for. */
  missingKey: boolean;
  /** The key whose copy button briefly confirms the clipboard write. */
  copiedKey?: KeyRef;
  /** The node of each column that keyboard focus enters it at. */
  roving: Partial<Record<Column, string>>;
  attributeNameWidth?: number;
};

export type RelationshipActions = {
  select(node: string): void;
  /** Keeps the chain of a node shown, or with an empty node, no longer. */
  pin(node: string): void;
  /** Clears the search, the choice, and the pin. */
  showAll(): void;
  setQuery(query: string): void;
  findKey(key: string): void;
  copyKey(app: string, key: number): void;
  resizeAttributes(width: number): void;
  rove(column: Column, node: string): void;
  openDetails(row: Row): void;
};

type Sign = Parameters<typeof statusIcon>[0];
type Prepared = {
  graph: Graph;
  layout: Layout;
  matches: string[];
  /** The nodes shown; all when absent. */
  shown?: Set<string>;
};

const titles: Readonly<Record<Column, string>> = {
  // App groups own apps like developers and show among them
  owners: 'Developers',
  apps: 'Apps',
  products: 'API Products',
  apis: 'API Proxies',
  sharedflows: 'Shared Flows',
};

export const hookNames: Readonly<Record<FlowHookPoint, string>> = {
  PreProxyFlowHook: 'Pre-Proxy',
  PreTargetFlowHook: 'Pre-Target',
  PostTargetFlowHook: 'Post-Target',
  PostProxyFlowHook: 'Post-Proxy',
};

// Entries per group in the side panel's search results and overview
const listLimit = 50;

let cache: { key: readonly unknown[]; value: Prepared } | undefined;

export function relationshipsTab(
  snapshot: Loaded,
  data: Relationships | undefined,
  state: RelationshipState,
  actions: RelationshipActions,
): TemplateResult {
  if (!data || data.organization !== snapshot.organization) {
    return html`
      <div class="page">
        <div class="loading" role="status">
          <vscode-progress-ring></vscode-progress-ring>Loading relationships…
        </div>
      </div>
    `;
  }
  const prepared = prepare(data, snapshot.rows, state);
  const rows = new Map(
    snapshot.rows.map(row => [`${row.kind}:${row.name}`, row]),
  );
  const live = (node: GraphNode) =>
    liveState(node, rows, state.environment, snapshot.loading);
  const total = prepared.graph.nodes.size;
  const shown = prepared.shown?.size ?? total;
  const query = state.query.trim();
  // A pin from another organization or a node since deleted does nothing;
  // without a choice of its own, a pinned chain shows its node's details
  const nodes = prepared.graph.nodes;
  const pinned = nodes.has(state.pinned) ? state.pinned : '';
  const chosen = nodes.has(state.node) ? state.node : query ? '' : pinned;
  return html`
    <div class="page">
      <div class="toolbar">
        <vscode-textfield
          placeholder="Search by name, email, attribute=value, or API key"
          .label=${'Search the relationships'}
          .value=${state.query}
          @input=${(event: Event) =>
            actions.setQuery((event.target as VscodeTextfield).value)}
          @keydown=${(event: KeyboardEvent) => {
            // The field's own text, which a render may not have caught up with
            const text = (event.target as VscodeTextfield).value.trim();
            if (
              event.key === 'Enter' &&
              text &&
              !search(prepared.graph, text).length
            ) {
              actions.findKey(text);
            }
          }}
        >
          <vscode-icon slot="content-before" name="search"></vscode-icon>
        </vscode-textfield>
        ${
          state.node || pinned || query
            ? html`<button
                class="icon-button labeled show-all"
                @click=${() => actions.showAll()}
              >
                <vscode-icon name="clear-all"></vscode-icon>Show All
              </button>`
            : nothing
        }
        <span class="count" aria-live="polite" aria-atomic="true">
          ${shown} of ${total} shown
        </span>
      </div>
      ${
        query && !prepared.matches.length
          ? html`<p class="muted" role="status">
              ${
                state.missingKey
                  ? 'No app found for this API key.'
                  : 'No matches. Press Enter to search for an exact API key.'
              }
            </p>`
          : nothing
      }
      <div class="relations">
        <section class="card graph-card">
          <div class="graph-scroll">
            ${graphView(prepared, state, { chosen, pinned }, actions, live)}
          </div>
        </section>
        <aside class="card side" aria-label="Details">
          ${side(prepared, state, chosen, actions, live)}
        </aside>
      </div>
    </div>
  `;
}

/**
 * Builds the graph and its layout, again only when the data, the
 * environment's revisions, the choice, the pin, or the search changed. A
 * pinned chain stays shown, whatever is chosen or searched.
 */
function prepare(
  data: Relationships,
  rows: readonly Row[],
  state: RelationshipState,
): Prepared {
  const revisions = rows
    .map(
      row =>
        `${row.kind}/${row.name}@${row.cells[state.environment]?.revision ?? ''}`,
    )
    .join(',');
  const key = [
    data,
    state.environment,
    revisions,
    state.node,
    state.query,
    state.pinned,
  ];
  if (cache?.key.every((part, index) => part === key[index])) {
    return cache.value;
  }
  const sameGraph = cache?.key
    .slice(0, 3)
    .every((part, index) => part === key[index]);
  const graph =
    sameGraph && cache
      ? cache.value.graph
      : buildGraph(data, rows, state.environment, Date.now());
  const matches = search(graph, state.query);
  const chosen = graph.nodes.has(state.node) ? [state.node] : [];
  const roots = graph.nodes.has(state.pinned)
    ? [state.pinned]
    : chosen.length
      ? chosen
      : matches;
  const shown = roots.length
    ? lineage(graph, roots)
    : state.query.trim()
      ? new Set<string>()
      : undefined;
  const value = {
    graph,
    matches,
    shown,
    layout: layout(graph, shown, { hooks: roots.length > 0 }),
  };
  cache = { key, value };
  return value;
}

function graphView(
  prepared: Prepared,
  state: RelationshipState,
  { chosen, pinned }: { chosen: string; pinned: string },
  actions: RelationshipActions,
  live: (node: GraphNode) => { sign: Sign; label: string },
): TemplateResult {
  const { graph, layout: shape } = prepared;
  const matches = new Set(prepared.matches);
  const rowsDrawn = Math.max(
    1,
    ...shape.columns.map(column => column.ids.length),
  );
  return html`
    <div
      class="graph"
      @keydown=${(event: KeyboardEvent) =>
        moveInGraph(event, graph, shape, actions)}
    >
      ${columns.map((column, index) => {
        const { ids } = shape.columns[index];
        // Keyboard focus enters a column at its last focused node
        const entry = ids.includes(state.roving[column] ?? '')
          ? state.roving[column]
          : ids[0];
        return html`
          <section class="graph-column" aria-label=${titles[column]}>
            <h3 class="column-title">
              <span>${titles[column]}</span>
              <vscode-badge variant="counter">${ids.length}</vscode-badge>
            </h3>
            <ul>
              ${ids.map(id => {
                const node = graph.nodes.get(id)!;
                return nodeItem(node, live(node), actions, {
                  tabbable: id === entry,
                  chosen: id === chosen,
                  pinned: id === pinned,
                  match: matches.has(id),
                });
              })}
            </ul>
          </section>
          ${
            index < columns.length - 1
              ? html`<div class="gutter" aria-hidden="true">
                  <svg width=${gutterWidth} height=${rowsDrawn * pitch}>
                    ${shape.gutters[index].map(
                      edge =>
                        svg`<path class=${`edge ${edge.kind ?? ''}`} d=${curve(edge.from, edge.to)}></path>`,
                    )}
                  </svg>
                </div>`
              : nothing
          }
        `;
      })}
    </div>
  `;
}

/**
 * A node of the graph. Its context menu pins its chain: the dashboard tells
 * VS Code which node it is when the menu opens.
 */
function nodeItem(
  node: GraphNode,
  state: { sign: Sign; label: string },
  actions: RelationshipActions,
  {
    tabbable,
    chosen,
    pinned,
    match,
  }: { tabbable: boolean; chosen: boolean; pinned: boolean; match: boolean },
): TemplateResult {
  const hooks = node.hooks?.length
    ? `Flow hook: ${node.hooks.map(point => hookNames[point]).join(', ')}`
    : '';
  const description = [state.label, hooks, pinned ? 'Pinned' : ''].filter(
    Boolean,
  );
  return html`
    <li>
      <button
        class=${match ? 'node match' : 'node'}
        data-id=${node.id}
        data-column=${node.column}
        tabindex=${tabbable ? 0 : -1}
        aria-current=${chosen ? 'true' : nothing}
        data-tooltip=${[node.name, ...description].join('\n')}
        @click=${() => actions.select(chosen ? '' : node.id)}
        @focus=${() => actions.rove(node.column, node.id)}
      >
        ${statusIcon(state.sign)}<span class="node-name">${node.name}</span>${
          hooks
            ? html`<vscode-icon name="plug" class="hook"></vscode-icon>`
            : nothing
        }${
          pinned
            ? html`<vscode-icon name="pinned" class="pin"></vscode-icon>`
            : nothing
        }<span class="sr-only">${description.join(', ')}</span>
      </button>
    </li>
  `;
}

/**
 * Moves the focus with the arrow keys: up and down within a column, left and
 * right to a connected node of the next column, or else the same row there.
 * Escape clears the choice, which shows all nodes again unless pinned.
 */
function moveInGraph(
  event: KeyboardEvent,
  graph: Graph,
  shape: Layout,
  actions: RelationshipActions,
): void {
  const target = event.target as HTMLElement;
  const id = target.dataset.id;
  if (!id) return;
  const column = columns.indexOf(target.dataset.column as Column);
  const ids = shape.columns[column].ids;
  const row = ids.indexOf(id);
  let next: string | undefined;
  switch (event.key) {
    case 'ArrowDown':
      next = ids[Math.min(row + 1, ids.length - 1)];
      break;
    case 'ArrowUp':
      next = ids[Math.max(row - 1, 0)];
      break;
    case 'Home':
      next = ids[0];
      break;
    case 'End':
      next = ids[ids.length - 1];
      break;
    case 'ArrowRight':
    case 'ArrowLeft': {
      const right = event.key === 'ArrowRight';
      const others = shape.columns[column + (right ? 1 : -1)]?.ids ?? [];
      const linked = new Set(
        (right ? graph.outgoing : graph.incoming)
          .get(id)
          ?.map(edge => (right ? edge.to : edge.from)),
      );
      next =
        others.find(other => linked.has(other)) ??
        others[Math.min(row, others.length - 1)];
      break;
    }
    case 'Escape':
      actions.select('');
      return;
    default:
      return;
  }
  event.preventDefault();
  if (!next) return;
  (event.currentTarget as HTMLElement)
    .querySelector<HTMLElement>(`[data-id="${CSS.escape(next)}"]`)
    ?.focus();
}

/** The details of the chosen node, the matches of a search, or the findings. */
function side(
  prepared: Prepared,
  state: RelationshipState,
  chosen: string,
  actions: RelationshipActions,
  live: (node: GraphNode) => { sign: Sign; label: string },
): TemplateResult {
  const { graph } = prepared;
  const node = graph.nodes.get(chosen);
  if (node) return details(node, graph, state, actions, live);
  const link = (node: GraphNode, text = node.name) => html`
    <button class="link" @click=${() => actions.select(node.id)}>
      ${text}
    </button>
  `;
  if (state.query.trim()) {
    const matches = prepared.matches.slice(0, listLimit);
    return html`
      <div class="card-head"><h3>Matches</h3></div>
      ${
        matches.length
          ? html`<ul class="relation-list">
              ${matches.map(id => {
                const node = graph.nodes.get(id)!;
                return html`<li>
                  ${statusIcon(live(node).sign)} ${link(node)}
                  <span class="muted">${singular[node.column]}</span>
                </li>`;
              })}
            </ul>`
          : html`<p class="muted">Nothing matches.</p>`
      }
    `;
  }

  // Without a choice, what needs attention, grouped by column
  const groups = columns.flatMap(column => {
    const noted = [...graph.nodes.values()]
      .filter(node => node.column === column && node.findings.length)
      .sort((a, b) => worst(a) - worst(b) || a.name.localeCompare(b.name));
    return noted.length ? [[column, noted] as const] : [];
  });
  return html`
    <div class="card-head"><h3>Findings</h3></div>
    ${
      groups.length
        ? groups.map(
            ([column, noted]) => html`
              <h4 class="group-title">${titles[column]}</h4>
              <ul class="relation-list">
                ${noted.slice(0, listLimit).map(
                  node =>
                    html`<li>
                      ${statusIcon(toneSign(node.findings[0].tone))}
                      ${link(node)}
                      <span class="muted"
                        >${node.findings.map(finding => finding.text).join(' · ')}</span
                      >
                    </li>`,
                )}
              </ul>
            `,
          )
        : html`<p class="muted">Nothing needs attention.</p>`
    }
    <p class="muted hint">Choose a node to see what it uses and who uses it.</p>
  `;
}

const singular: Readonly<Record<Column, string>> = {
  owners: 'Developer',
  apps: 'App',
  products: 'API Product',
  apis: 'API Proxy',
  sharedflows: 'Shared Flow',
};

function details(
  node: GraphNode,
  graph: Graph,
  state: RelationshipState,
  actions: RelationshipActions,
  live: (node: GraphNode) => { sign: Sign; label: string },
): TemplateResult {
  const current = live(node);
  const link = (other: GraphNode, text = other.name) => html`
    <button class="link" @click=${() => actions.select(other.id)}>
      ${text}
    </button>
  `;
  const kind =
    node.owner?.kind === 'appGroup' ? 'App Group' : singular[node.column];
  const details = facts(node, state);
  const attributes =
    node.app?.attributes ?? node.owner?.attributes ?? node.product?.attributes;

  // Neighbors by column; a shared flow lists its flow hooks instead of every proxy
  const neighbors = new Map<Column, { node: GraphNode; note?: string }[]>();
  const add = (other: GraphNode | undefined, note?: string) => {
    if (!other) return;
    neighbors.set(other.column, [
      ...(neighbors.get(other.column) ?? []),
      { node: other, note },
    ]);
  };
  for (const edge of graph.incoming.get(node.id) ?? []) {
    if (edge.kind !== 'hook')
      add(graph.nodes.get(edge.from), approval(edge.kind));
  }
  for (const edge of graph.outgoing.get(node.id) ?? []) {
    add(
      graph.nodes.get(edge.to),
      edge.kind === 'hook' ? 'Flow hook' : approval(edge.kind),
    );
  }

  // The findings along its chain explain why calls may fail; a pinned chain
  // may be another one
  const lineal = [...lineage(graph, [node.id])];
  const chain = lineal
    .map(id => graph.nodes.get(id)!)
    .flatMap(other =>
      other.findings
        // The node's own keys show their state in its list of keys
        .filter(finding =>
          other === node ? finding.key === undefined : finding.tone !== 'info',
        )
        .map(finding => ({ node: other, finding })),
    )
    .sort((a, b) => rank(a.finding) - rank(b.finding));

  return html`
    <div class="side-head">
      ${statusWithTooltip(current.sign, current.label)}
      <h3 tabindex="-1">${node.name}</h3>
    </div>
    <p class="muted">${kind}</p>
    ${
      details.length
        ? html`<h4 class="group-title">${kind} Details</h4>
            <dl class="facts">${details}</dl>`
        : nothing
    }
    ${
      attributes?.length
        ? attributesTable(
            attributes,
            state.attributeNameWidth ?? 40,
            actions.resizeAttributes,
          )
        : nothing
    }
    ${
      node.app && node.keys?.length
        ? keysView(node.app, node.keys, actions, state.copiedKey)
        : nothing
    }
    ${
      node.row
        ? html`<button
            class="icon-button labeled"
            @click=${() => actions.openDetails(node.row!)}
          >
            <vscode-icon name="go-to-file"></vscode-icon>Show Details
          </button>`
        : nothing
    }
    ${columns.flatMap(column => {
      const list = neighbors.get(column);
      if (!list) return [];
      return html`
        <h4 class="group-title">${titles[column]}</h4>
        <ul class="relation-list">
          ${list.map(({ node: other, note }) => {
            const status = live(other);
            return html`<li>
              ${statusWithTooltip(status.sign, status.label)} ${link(other)}
              ${note ? html`<span class="muted">${note}</span>` : nothing}
            </li>`;
          })}
        </ul>
      `;
    })}
    ${
      chain.length
        ? html`
            <h4 class="group-title">Findings in This Chain</h4>
            <ul class="relation-list">
              ${chain.map(
                ({ node: other, finding }) =>
                  html`<li>
                    ${statusIcon(toneSign(finding.tone))}
                    ${
                      other === node
                        ? html`<span class="fill">${finding.text}</span>`
                        : html`${link(other)}<span class="muted"
                              >${finding.text}</span
                            >`
                    }
                  </li>`,
              )}
            </ul>
          `
        : nothing
    }
  `;
}

function statusWithTooltip(sign: Sign, label: string): TemplateResult {
  return html`<span
    class="sign"
    role="img"
    aria-label=${label}
    data-tooltip=${label}
    >${statusIcon(sign)}</span
  >`;
}

function attributesTable(
  attributes: readonly Attribute[],
  nameWidth: number,
  resize: (width: number) => void,
): TemplateResult {
  const min = 20;
  const max = 80;
  const setWidth = (width: number) => {
    const next = Math.min(max, Math.max(min, Math.round(width)));
    if (next !== nameWidth) resize(next);
  };
  return html`<h4 class="group-title" id="custom-attributes-title">
      Custom Attributes
    </h4>
    <table class="custom-attributes" aria-labelledby="custom-attributes-title">
      <colgroup>
        <col
          ${ref(element => {
            (element as HTMLTableColElement | undefined)?.style.setProperty(
              'width',
              `${nameWidth}%`,
            );
          })}
        />
        <col />
      </colgroup>
      <thead>
        <tr>
          <th scope="col">
            Name
            <span
              class="attribute-resizer"
              role="separator"
              tabindex="0"
              aria-label="Resize attribute columns"
              aria-orientation="vertical"
              aria-valuemin=${min}
              aria-valuemax=${max}
              aria-valuenow=${nameWidth}
              aria-valuetext=${`Name column ${nameWidth}%`}
              @pointerdown=${(event: PointerEvent) => {
                if (!event.isPrimary || event.button !== 0) return;
                const handle = event.currentTarget as HTMLElement;
                handle.setPointerCapture(event.pointerId);
              }}
              @pointermove=${(event: PointerEvent) => {
                const handle = event.currentTarget as HTMLElement;
                if (!handle.hasPointerCapture(event.pointerId)) return;
                const box = handle.closest('table')!.getBoundingClientRect();
                if (box.width)
                  setWidth(((event.clientX - box.left) / box.width) * 100);
              }}
              @keydown=${(event: KeyboardEvent) => {
                if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')
                  return;
                event.preventDefault();
                setWidth(nameWidth + (event.key === 'ArrowLeft' ? -5 : 5));
              }}
            ></span>
          </th>
          <th scope="col">Value</th>
        </tr>
      </thead>
      <tbody>
        ${attributes.map(
          ({ name, value }) =>
            html`<tr>
              <th scope="row">${name}</th>
              <td>${value}</td>
            </tr>`,
        )}
      </tbody>
    </table>`;
}

/**
 * The API keys of an app, by their last four characters, each with its state
 * and a button that copies the full key, which only the extension knows.
 */
function keysView(
  app: App,
  keys: readonly KeyState[],
  actions: RelationshipActions,
  copiedKey?: KeyRef,
): TemplateResult {
  return html`
    <h4 class="group-title">API Keys</h4>
    <ul class="relation-list keys">
      ${app.keys.map((key, index) => {
        const state = keys[index];
        const copied = copiedKey?.app === app.id && copiedKey.key === index;
        const products = key.products.map(product =>
          product.status === 'pending'
            ? `${product.name} (waiting for approval)`
            : product.status === 'revoked'
              ? `${product.name} (revoked)`
              : product.name,
        );
        const more = [
          key.issuedAt ? `Issued on ${date(key.issuedAt)}` : '',
          key.expiresAt
            ? `${key.expiresAt > Date.now() ? 'Expires' : 'Expired'} on ${date(key.expiresAt)}`
            : 'Never expires',
          products.length
            ? `API products: ${products.join(', ')}`
            : 'No API products linked',
        ].filter(Boolean);
        return html`<li>
          ${statusWithTooltip(signs[state.sign], state.label)}
          <span data-tooltip=${more.join('\n')}>${state.name}</span>
          ${
            key.hint
              ? html`<button
                  type="button"
                  class="icon-button key-copy"
                  aria-disabled=${copied ? 'true' : 'false'}
                  aria-label=${
                    copied
                      ? `Copied API Key ${state.name}`
                      : `Copy API Key ${state.name}`
                  }
                  @click=${() => {
                    if (!copied) actions.copyKey(app.id, index);
                  }}
                >
                  <vscode-icon
                    name=${copied ? 'check' : 'copy'}
                    aria-hidden="true"
                  ></vscode-icon>
                </button>`
              : nothing
          }
          <span class="sr-only">${more.join('. ')}</span>
        </li>`;
      })}
    </ul>
  `;
}

/** The facts of a node, as terms and descriptions. */
function facts(node: GraphNode, state: RelationshipState): TemplateResult[] {
  const fact = (term: string, value: unknown) =>
    value === undefined || value === ''
      ? []
      : [
          html`<dt>${term}</dt>
            <dd>${value}</dd>`,
        ];
  if (node.owner) {
    return [
      ...fact('Name', node.owner.displayName),
      ...fact('Created', date(node.owner.createdAt)),
    ];
  }
  if (node.app) {
    return fact('Created', date(node.app.createdAt));
  }
  if (node.product) {
    const product = node.product;
    return [
      ...fact('Display Name', product.displayName),
      ...fact(
        'Approval',
        product.approvalType === 'manual'
          ? 'Manual'
          : product.approvalType === 'auto'
            ? 'Automatic'
            : undefined,
      ),
      ...fact(
        'Environments',
        product.environments.length ? product.environments.join(', ') : 'All',
      ),
      ...fact('Quota', product.quota),
    ];
  }
  if (node.hooks?.length) {
    return fact(
      'Flow Hooks',
      `${node.hooks.map(point => hookNames[point]).join(', ')}, for every API proxy in ${state.environment}`,
    );
  }
  return [];
}

/** Returns the live state of a node; proxies and shared flows by deployment. */
function liveState(
  node: GraphNode,
  rows: ReadonlyMap<string, Row>,
  environment: string,
  loading: boolean,
): { sign: Sign; label: string } {
  if (node.column !== 'apis' && node.column !== 'sharedflows') {
    return { sign: signs[node.sign ?? 'unknown'], label: node.label ?? '' };
  }
  const row = rows.get(node.id);
  if (!row) return { sign: signs.unknown, label: node.label ?? 'Not found' };
  const cell = row.cells[environment];
  if (!cell)
    return { sign: signs.none, label: `Not deployed in ${environment}` };
  const status = cell.state || !loading ? statuses[statusOf(cell)] : checking;
  return { sign: status, label: `${status.label} · Revision ${cell.revision}` };
}

/** What an edge between an app and an API product says, if anything. */
function approval(kind: string | undefined): string | undefined {
  if (kind === 'pending') return 'Waiting for approval';
  if (kind === 'revoked') return 'No usable API key';
  return undefined;
}

// Remarks look like the info notes above the tabs
const remark: Sign = { icon: 'info', tone: 'neutral' };

function toneSign(tone: Finding['tone']): Sign {
  return tone === 'error'
    ? signs.error
    : tone === 'warning'
      ? signs.warning
      : remark;
}

function rank(finding: Finding): number {
  return ['error', 'warning', 'info'].indexOf(finding.tone);
}

function worst(node: GraphNode): number {
  return Math.min(...node.findings.map(rank));
}

function date(time?: number): string | undefined {
  return time
    ? new Date(time).toLocaleDateString(undefined, { dateStyle: 'medium' })
    : undefined;
}
