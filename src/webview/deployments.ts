// The Deployments tab: the proxies and shared flows of one environment in a
// tab each, with their status, revision, and comparison with the workspace; a
// name opens its details.
import type { VscodeTextfield } from '@vscode-elements/elements/dist/vscode-textfield/index.js';
import { html, nothing } from 'lit';
import { resizable, type ColumnWidths } from './columns';
import type {
  Cell,
  Kind,
  Overview,
  Row,
  Snapshot,
  WebviewMessage,
} from '../protocol';

/** A snapshot with data to show. */
export type Loaded = Snapshot & { overview: Overview; rows: Row[] };

/** How a deployment is doing in its environment. */
type StatusKey =
  'ready' | 'warnings' | 'failed' | 'deploying' | 'unknown' | 'none';

/** How a deployment compares with the local bundle of its name. */
type ComparisonKey = 'matches' | 'differs' | 'unknown' | 'absent';

/** The tab and the filters of the Deployments tab; empty filters show all. */
export type DeploymentView = {
  environment: string;
  kind: Kind;
  filter: string;
  status: StatusKey[];
  comparison: ComparisonKey[];
  /** The order of the names. */
  sort: 'asc' | 'desc';
  /** The proxy or shared flow of `kind` whose details show, if any. */
  detail: string;
  /** Column widths a user set, by table. */
  columns: ColumnWidths;
};

/** How the tabs report actions: messages to the extension and view changes. */
export type Actions = {
  send(message: WebviewMessage): void;
  setView(patch: Partial<DeploymentView>): void;
  /** Shows the details of a row and loads what they still miss. */
  openDetails(row: Row): void;
  /** Shows the relationships of a node, such as `apis:orders-v1`. */
  openRelationships(node: string): void;
  /** Shows the flow of a row in a panel beside the dashboard. */
  openFlow(row: Row): void;
};

/**
 * How a state shows: an icon whose shape differs per state, never color
 * alone; the label is its filter option and, unless a tooltip says more, its
 * tooltip and accessible name.
 */
export type StatusInfo = {
  label: string;
  tooltip?: string;
  /** Codicon name without the `codicon-` prefix. */
  icon: string;
  /** Plain icons keep the theme's icon color, as they show no state. */
  tone: 'success' | 'warning' | 'error' | 'info' | 'neutral' | 'plain';
};

export const kindLabels: Readonly<Record<Kind, string>> = {
  apis: 'API Proxy',
  sharedflows: 'Shared Flow',
};

/** The plural nouns of the empty table messages, one per kind. */
const emptyNouns: Readonly<Record<Kind, string>> = {
  apis: 'API proxies',
  sharedflows: 'shared flows',
};

const tabs: [Kind, string][] = [
  ['apis', 'API Proxies'],
  ['sharedflows', 'Shared Flows'],
];

type Sign = Pick<StatusInfo, 'icon' | 'tone'>;

/**
 * The icons of the dashboard, one per meaning: every view shows the same
 * meaning with the same icon and color.
 */
export const signs = {
  good: { icon: 'pass-filled', tone: 'success' },
  warning: { icon: 'warning', tone: 'warning' },
  error: { icon: 'error', tone: 'error' },
  unknown: { icon: 'question', tone: 'info' },
  /** A deployment whose files differ from the workspace. */
  differs: { icon: 'diff-modified', tone: 'warning' },
  /** Apigee is still working on it. */
  busy: { icon: 'sync', tone: 'neutral' },
  /** The dashboard is still loading it. */
  loading: { icon: 'clock', tone: 'neutral' },
  /** A missing value. */
  none: { icon: 'dash', tone: 'neutral' },
} satisfies Record<string, Sign>;

export const statuses: Readonly<Record<StatusKey, StatusInfo>> = {
  ready: { label: 'Ready', ...signs.good },
  warnings: { label: 'Warnings', ...signs.warning },
  failed: { label: 'Failed', ...signs.error },
  deploying: { label: 'Deploying', ...signs.busy },
  unknown: { label: 'Unknown', ...signs.unknown },
  none: { label: 'Not Deployed', ...signs.none },
};

export const comparisons: Readonly<Record<ComparisonKey, StatusInfo>> = {
  matches: {
    label: 'Same',
    tooltip: 'Same as in the workspace',
    ...signs.good,
  },
  differs: {
    label: 'Differs',
    tooltip: 'Differs from the workspace',
    ...signs.differs,
  },
  // A comparison that failed needs attention, unlike an unknown status
  unknown: { label: 'Not Compared', ...signs.warning },
  absent: {
    label: 'Not in Workspace',
    tooltip: 'Not in the workspace',
    ...signs.none,
  },
};

// Unknown states while a load may still bring them
export const checking: StatusInfo = { label: 'Checking…', ...signs.loading };
const comparing: StatusInfo = { ...checking, label: 'Comparing…' };

/** What Apigee's route conflicts mean; its own messages follow. */
export const conflictHint =
  'Base path conflict: another environment in the same environment group serves this base path too, so Apigee routes its requests to only one of them.';

/** The messages of a deployment: errors, then explained route conflicts. */
export function messagesOf(cell: Cell): string[] {
  const conflicts = cell.routeConflicts ?? [];
  return [
    ...(cell.errors ?? []),
    ...(conflicts.length ? [conflictHint, ...conflicts] : []),
  ];
}

/** Returns whether a deployment failed or has a route conflict. */
export function isProblem(cell: Cell): boolean {
  return cell.state === 'ERROR' || Boolean(cell.routeConflicts?.length);
}

/** Returns how a deployment is doing; without a cell, it is not deployed. */
export function statusOf(cell: Cell | undefined): StatusKey {
  if (!cell) return 'none';
  if (cell.state === 'ERROR') return 'failed';
  if (cell.routeConflicts?.length) return 'warnings';
  if (cell.state === 'READY') return 'ready';
  if (cell.state === 'PROGRESSING') return 'deploying';
  return 'unknown';
}

/** Returns how a deployment compares with the bundle of its name, if any. */
function comparisonOf(snapshot: Loaded, row: Row, cell: Cell): ComparisonKey {
  if (row.local) {
    if (cell.drift === undefined) return 'unknown';
    return cell.drift ? 'differs' : 'matches';
  }
  return sharesName(snapshot, row) ? 'unknown' : 'absent';
}

/** Returns whether several bundles in the workspace have the name of a row. */
function sharesName(snapshot: Loaded, row: Row): boolean {
  const bundles = (snapshot.bundles ?? []).filter(
    bundle => bundle.kind === row.kind && bundle.name === row.name,
  );
  return bundles.length > 1;
}

/** Renders a status icon, colored by tone. */
export function statusIcon(status: Sign) {
  return html`<vscode-icon
    name=${status.icon}
    class="tone-${status.tone}"
  ></vscode-icon>`;
}

/** A progress ring with what is loading, which screen readers announce. */
export function progress(text: string) {
  return html`
    <div class="loading" role="status">
      <vscode-progress-ring></vscode-progress-ring>${text}
    </div>
  `;
}

/** A cell with the icon of a state, which its tooltip names. */
function stateCell(status: StatusInfo | undefined) {
  const tooltip = status && (status.tooltip ?? status.label);
  return html`<td class="icon-cell" data-tooltip=${tooltip ?? nothing}>
    ${
      status
        ? html`${statusIcon(status)}<span class="sr-only">${tooltip}</span>`
        : nothing
    }
  </td>`;
}

/** A dash for a missing value, which screen readers read as "None". */
export function none() {
  return html`${statusIcon(statuses.none)}<span class="sr-only">None</span>`;
}

/** The status of a deployment. */
export function statusCell(snapshot: Loaded, cell: Cell | undefined) {
  const key = statusOf(cell);
  return stateCell(
    key === 'unknown' && snapshot.loading ? checking : statuses[key],
  );
}

export function revisionCell(cell: Cell | undefined) {
  return html`<td class="revision">${cell ? cell.revision : none()}</td>`;
}

/**
 * How a deployment compares with the workspace; the icon of one that differs
 * opens the comparison.
 */
export function workspaceCell(
  snapshot: Loaded,
  row: Row,
  environment: string,
  actions: Actions,
) {
  const cell = row.cells[environment];
  if (!cell) return stateCell(statuses.none);
  const key = comparisonOf(snapshot, row, cell);
  if (key === 'differs') {
    const tooltip = comparisons.differs.tooltip;
    return html`<td class="icon-cell">
      <button
        class="icon-button"
        data-tooltip=${`${tooltip}\nClick to compare`}
        aria-label=${`${tooltip}. Compare revision ${cell.revision}`}
        @click=${() =>
          actions.send({
            type: 'compare',
            kind: row.kind,
            name: row.name,
            environment,
          })}
      >
        ${statusIcon(comparisons.differs)}
      </button>
    </td>`;
  }
  if (key === 'unknown' && !row.local) {
    return stateCell({
      ...comparisons.unknown,
      tooltip: 'Not compared: several bundles share this name',
    });
  }
  return stateCell(
    key === 'unknown' && snapshot.loading ? comparing : comparisons[key],
  );
}

/** Returns the Apigee console page of a proxy or shared flow. */
export function consoleUrl(projectId: string, row: Row): string {
  const collection = row.kind === 'apis' ? 'proxies' : 'sharedflows';
  return `https://console.cloud.google.com/apigee/${collection}/${encodeURIComponent(row.name)}/overview?project=${encodeURIComponent(projectId)}`;
}

export function deployments(
  snapshot: Loaded,
  view: DeploymentView,
  actions: Actions,
) {
  const { environment } = view;
  const query = view.filter.trim().toLowerCase();
  const shown = snapshot.rows.filter(row => {
    const cell = row.cells[environment];
    return (
      row.name.toLowerCase().includes(query) &&
      (!view.status.length || view.status.includes(statusOf(cell))) &&
      (!view.comparison.length ||
        (cell && view.comparison.includes(comparisonOf(snapshot, row, cell))))
    );
  });
  const count = (rows: Row[]) =>
    rows.filter(row => row.kind === view.kind).length;
  return html`
    <div class="page">
      <div class="toolbar">
        <vscode-textfield
          placeholder="Filter by name"
          .label=${'Filter by name'}
          .value=${view.filter}
          @input=${(event: Event) =>
            actions.setView({
              filter: (event.target as VscodeTextfield).value,
            })}
        >
          <vscode-icon slot="content-before" name="search"></vscode-icon>
        </vscode-textfield>
        <span class="count" aria-live="polite" aria-atomic="true">
          ${count(shown)} of ${count(snapshot.rows)} shown
        </span>
      </div>
      <section class="card">
        ${
          environment
            ? kindTabs(snapshot, shown, view, actions)
            : html`<p class="muted">No environments.</p>`
        }
      </section>
    </div>
  `;
}

/**
 * A filter in a column header: an icon button that opens a menu of the
 * column's states, with "All" first. A click turns a state on or off and
 * leaves the menu open; an active filter fills the icon.
 */
export function columnFilter<Key extends string>(
  id: string,
  column: string,
  selected: readonly Key[],
  options: Readonly<Record<Key, StatusInfo>>,
  select: (keys: Key[]) => void,
) {
  const keys = Object.keys(options) as Key[];
  // The chosen states keep the order of the menu, also in the tooltip
  const toggle = (key: Key) =>
    keys.filter(other =>
      other === key ? !selected.includes(other) : selected.includes(other),
    );
  const item = (
    label: string,
    checked: boolean,
    next: Key[],
    sign?: StatusInfo,
  ) => html`
    <button
      class="menu-item"
      role="menuitemcheckbox"
      aria-checked=${checked ? 'true' : 'false'}
      @click=${() => select(next)}
    >
      ${sign ? statusIcon(sign) : html`<span class="no-icon"></span>`} ${label}
    </button>
  `;
  const tooltip = selected.length
    ? `${column}: ${selected.map(key => options[key].label).join(', ')}`
    : `Filter by ${column}`;
  return html`
    <button
      class="icon-button ${selected.length ? 'active' : ''}"
      popovertarget=${id}
      aria-haspopup="menu"
      aria-label=${tooltip}
      data-tooltip=${tooltip}
    >
      <vscode-icon
        name=${selected.length ? 'filter-filled' : 'filter'}
        size="14"
      ></vscode-icon>
    </button>
    <div
      id=${id}
      class="menu"
      popover
      role="menu"
      aria-label=${`Filter by ${column}`}
      @beforetoggle=${placeMenu}
      @toggle=${focusOnToggle}
      @keydown=${moveInMenu}
      @focusout=${closeOnLeave}
    >
      ${item('All', !selected.length, [])}
      ${keys.map(key =>
        item(
          options[key].label,
          selected.includes(key),
          toggle(key),
          options[key],
        ),
      )}
    </div>
  `;
}

/** Places a menu below the button that opens it, inside the window. */
function placeMenu(event: ToggleEvent) {
  if (event.newState !== 'open') return;
  const menu = event.target as HTMLElement;
  const box = (
    menu.previousElementSibling as HTMLElement
  ).getBoundingClientRect();
  menu.style.top = `${box.bottom + 2}px`;
  // Near the right edge, the menu ends at the button instead of starting there
  const right = box.left + 200 > innerWidth;
  menu.style.left = right ? 'auto' : `${box.left}px`;
  menu.style.right = right ? `${innerWidth - box.right}px` : 'auto';
}

/**
 * Focuses the first checked item of a menu that opened, and the button again
 * when a menu closes with the focus inside, such as after Escape.
 */
function focusOnToggle(event: ToggleEvent) {
  const menu = event.target as HTMLElement;
  if (event.newState === 'open') {
    menu.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
    return;
  }
  const focused = (menu.getRootNode() as ShadowRoot).activeElement;
  if (!focused || menu.contains(focused)) {
    (menu.previousElementSibling as HTMLElement).focus();
  }
}

/** Moves the focus through a menu with the arrow keys, Home, and End. */
function moveInMenu(event: KeyboardEvent) {
  const items = [
    ...(event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>(
      '[role^="menuitem"]',
    ),
  ];
  const index = items.indexOf(event.target as HTMLElement);
  const next = {
    ArrowDown: (index + 1) % items.length,
    ArrowUp: (index - 1 + items.length) % items.length,
    Home: 0,
    End: items.length - 1,
  }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  items[next].focus();
}

/** Closes a menu once the focus leaves it, such as with Tab. */
function closeOnLeave(event: FocusEvent) {
  const menu = event.currentTarget as HTMLElement;
  if (!menu.contains(event.relatedTarget as Node | null)) menu.hidePopover();
}

/** The proxies and the shared flows in a tab each, counted after filtering. */
function kindTabs(
  snapshot: Loaded,
  shown: Row[],
  view: DeploymentView,
  actions: Actions,
) {
  const selected = Math.max(
    0,
    tabs.findIndex(([kind]) => kind === view.kind),
  );
  return html`
    <vscode-tabs
      selected-index=${selected}
      @vsc-tabs-select=${(event: CustomEvent<{ selectedIndex: number }>) =>
        actions.setView({ kind: tabs[event.detail.selectedIndex][0] })}
    >
      ${tabs.map(
        ([kind, label]) => html`
          <vscode-tab-header slot="header">
            <span class="tab-label">${label}</span>
            <vscode-badge variant="counter" slot="content-after"
              >${shown.filter(row => row.kind === kind).length}</vscode-badge
            >
          </vscode-tab-header>
        `,
      )}
      ${tabs.map(([kind, label]) => {
        const rows = shown.filter(row => row.kind === kind);
        return html`
          <vscode-tab-panel>
            ${table(snapshot, rows, kind, label, view, actions)}
          </vscode-tab-panel>
        `;
      })}
    </vscode-tabs>
  `;
}

/** The deployments of one kind in the chosen environment, sorted by name. */
function table(
  snapshot: Loaded,
  rows: Row[],
  kind: Kind,
  label: string,
  view: DeploymentView,
  actions: Actions,
) {
  const { environment } = view;
  const order = view.sort === 'desc' ? -1 : 1;
  const sorted = [...rows].sort((a, b) => order * a.name.localeCompare(b.name));
  const reverse = view.sort === 'desc' ? 'Sort Ascending' : 'Sort Descending';
  const widths = resizable('deployments', 4, view.columns, columns =>
    actions.setView({ columns }),
  );
  return html`
    <div class="table-scroll">
      <table class="deployments resizable ${widths.sized ? 'sized' : ''}">
        <caption class="sr-only">
          ${label} in ${environment}
        </caption>
        ${widths.colgroup}
        <thead>
          <tr>
            <th
              scope="col"
              aria-sort=${view.sort === 'desc' ? 'descending' : 'ascending'}
            >
              <span class="column-head">
                Name
                <button
                  class="icon-button"
                  data-tooltip=${reverse}
                  aria-label=${reverse}
                  @click=${() =>
                    actions.setView({
                      sort: view.sort === 'desc' ? 'asc' : 'desc',
                    })}
                >
                  <vscode-icon
                    name=${view.sort === 'desc' ? 'arrow-down' : 'arrow-up'}
                    size="14"
                  ></vscode-icon>
                </button>
              </span>
              ${widths.handle(0, 'Name')}
            </th>
            <th scope="col" class="icon-cell">
              <span class="column-head">
                Status
                ${columnFilter(
                  `${kind}-status`,
                  'Status',
                  view.status,
                  statuses,
                  status => actions.setView({ status }),
                )}
              </span>
              ${widths.handle(1, 'Status')}
            </th>
            <th scope="col" class="revision">
              Revision ${widths.handle(2, 'Revision')}
            </th>
            <th scope="col" class="icon-cell">
              <span class="column-head">
                Workspace
                ${columnFilter(
                  `${kind}-comparison`,
                  'Workspace',
                  view.comparison,
                  comparisons,
                  comparison => actions.setView({ comparison }),
                )}
              </span>
            </th>
          </tr>
        </thead>
        <tbody>
          ${
            sorted.length
              ? sorted.map(row =>
                  deploymentRow(snapshot, row, environment, actions),
                )
              : html`
                  <tr>
                    <td class="empty" colspan="4">
                      ${
                        snapshot.rows.some(row => row.kind === kind)
                          ? `No matching ${emptyNouns[kind]}.`
                          : `No ${emptyNouns[kind]}.`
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

/** One row; its name opens the details. */
function deploymentRow(
  snapshot: Loaded,
  row: Row,
  environment: string,
  actions: Actions,
) {
  const cell = row.cells[environment];
  return html`
    <tr>
      <th scope="row">
        <button
          class="link"
          data-name=${`${row.kind}/${row.name}`}
          @click=${() => actions.openDetails(row)}
        >
          ${row.name}
        </button>
      </th>
      ${statusCell(snapshot, cell)} ${revisionCell(cell)}
      ${workspaceCell(snapshot, row, environment, actions)}
    </tr>
  `;
}
