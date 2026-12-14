// Filters of a table: one funnel button at the end of its search field opens
// a menu with the filterable columns on the left and the states of the chosen
// column on the right; a click turns a state on or off and leaves the menu
// open. Chips below the search field show the filters that are set.
import { html, nothing, type TemplateResult } from 'lit';
import { statusIcon, type StatusInfo } from './deployments';

/** A filterable column: its states, and those chosen. */
export type FilterGroup = {
  label: string;
  options: Readonly<Record<string, StatusInfo>>;
  selected: readonly string[];
  select(keys: string[]): void;
};

// The column each menu shows on the right, by menu
const shownColumn = new Map<string, number>();

const labelOf = (groups: readonly FilterGroup[]) =>
  `Filter by ${groups.map(group => group.label).join(' or ')}`;

/**
 * The funnel at the end of a search field, which goes inside the field; its
 * menu, from `filterMenu`, follows the field.
 */
export function filterButton(
  id: string,
  groups: readonly FilterGroup[],
): TemplateResult {
  const active = groups.some(group => group.selected.length);
  const label = labelOf(groups);
  return html`<button
    slot="content-after"
    class="icon-button filter-button ${active ? 'active' : ''}"
    popovertarget=${id}
    aria-haspopup="menu"
    aria-label=${label}
    data-tooltip=${label}
  >
    <vscode-icon name=${active ? 'filter-filled' : 'filter'}></vscode-icon>
  </button>`;
}

/** The menu of a funnel: the columns on the left, their states right. */
export function filterMenu(
  id: string,
  groups: readonly FilterGroup[],
): TemplateResult {
  const label = labelOf(groups);
  const shown = Math.min(shownColumn.get(id) ?? 0, groups.length - 1);
  const several = groups.length > 1;
  return html`
    <div
      id=${id}
      class="menu filter-menu ${several ? 'columns' : ''}"
      popover
      role="menu"
      aria-label=${label}
      @beforetoggle=${placeMenu}
      @toggle=${focusOnToggle}
      @keydown=${moveInMenu}
      @focusout=${closeOnLeave}
    >
      ${
        several
          ? html`<div class="filter-columns">
              ${groups.map(
                (group, index) => html`
                  <button
                    class="menu-item filter-column"
                    role="menuitem"
                    aria-haspopup="menu"
                    aria-expanded=${index === shown ? 'true' : 'false'}
                    @click=${(event: Event) => showColumn(event, id, index)}
                    @pointerenter=${(event: Event) =>
                      showColumn(event, id, index)}
                  >
                    <span class="filter-column-label">${group.label}</span>
                    ${
                      group.selected.length
                        ? html`<vscode-badge variant="counter"
                            >${group.selected.length}</vscode-badge
                          >`
                        : nothing
                    }
                    <vscode-icon name="chevron-right"></vscode-icon>
                  </button>
                `,
              )}
            </div>`
          : nothing
      }
      ${groups.map(
        (group, index) => html`
          <div
            class="filter-values"
            role="group"
            aria-label=${group.label}
            ?hidden=${index !== shown}
          >
            ${states(group)}
          </div>
        `,
      )}
    </div>
  `;
}

/** "All", then each state of a column with its icon. */
function states(group: FilterGroup) {
  const keys = Object.keys(group.options);
  // The chosen states keep the order of the menu, also in the chips
  const toggle = (key: string) =>
    keys.filter(other =>
      other === key
        ? !group.selected.includes(other)
        : group.selected.includes(other),
    );
  const item = (
    label: string,
    checked: boolean,
    next: string[],
    sign?: StatusInfo,
  ) => html`
    <button
      class="menu-item"
      role="menuitemcheckbox"
      aria-checked=${checked ? 'true' : 'false'}
      @click=${() => group.select(next)}
    >
      ${sign ? statusIcon(sign) : html`<span class="no-icon"></span>`} ${label}
    </button>
  `;
  return html`
    ${item('All', !group.selected.length, [])}
    ${keys.map(key =>
      item(
        group.options[key].label,
        group.selected.includes(key),
        toggle(key),
        group.options[key],
      ),
    )}
  `;
}

/** The filters that are set, each with a button that removes it. */
export function filterChips(groups: readonly FilterGroup[]) {
  const active = groups.filter(group => group.selected.length);
  if (!active.length) return nothing;
  return html`
    <div class="filter-chips">
      ${active.map(
        group => html`
          <span class="chip">
            <span class="chip-label">${group.label}:</span>
            ${group.selected
              .map(key => group.options[key]?.label ?? key)
              .join(', ')}
            <button
              class="icon-button chip-remove"
              aria-label=${`Remove the ${group.label} filter`}
              @click=${() => group.select([])}
            >
              <vscode-icon name="close" size="14"></vscode-icon>
            </button>
          </span>
        `,
      )}
      ${
        active.length > 1
          ? html`<button
              class="link"
              @click=${() => active.forEach(group => group.select([]))}
            >
              Clear Filters
            </button>`
          : nothing
      }
    </div>
  `;
}

/** Shows the states of column `index` on the right, without a new render. */
function showColumn(event: Event, id: string, index: number) {
  shownColumn.set(id, index);
  const menu = (event.currentTarget as HTMLElement).closest('.filter-menu');
  menu?.querySelectorAll('.filter-column').forEach((item, other) => {
    item.setAttribute('aria-expanded', String(other === index));
  });
  menu
    ?.querySelectorAll<HTMLElement>('.filter-values')
    .forEach((values, other) => {
      values.hidden = other !== index;
    });
}

/** The button that opens a menu. */
function opener(menu: HTMLElement): HTMLElement | null {
  return (menu.getRootNode() as ShadowRoot).querySelector<HTMLElement>(
    `[popovertarget="${menu.id}"]`,
  );
}

/** Places a menu below the button that opens it, inside the window. */
function placeMenu(event: ToggleEvent) {
  if (event.newState !== 'open') return;
  const menu = event.target as HTMLElement;
  const box = opener(menu)?.getBoundingClientRect();
  if (!box) return;
  menu.style.top = `${box.bottom + 4}px`;
  // Near the right edge, the menu ends at the button instead of starting there
  const width = menu.classList.contains('columns') ? 380 : 200;
  const right = box.left + width > innerWidth;
  menu.style.left = right ? 'auto' : `${box.left}px`;
  menu.style.right = right ? `${innerWidth - box.right}px` : 'auto';
}

/**
 * Focuses the chosen column, or the first checked state, of a menu that
 * opened, and the button again when a menu closes with the focus inside,
 * such as after Escape.
 */
function focusOnToggle(event: ToggleEvent) {
  const menu = event.target as HTMLElement;
  if (event.newState === 'open') {
    menu
      .querySelector<HTMLElement>(
        '.filter-column[aria-expanded="true"], .filter-values:not([hidden]) [aria-checked="true"]',
      )
      ?.focus();
    return;
  }
  const focused = (menu.getRootNode() as ShadowRoot).activeElement;
  if (!focused || menu.contains(focused)) opener(menu)?.focus();
}

/**
 * Moves the focus with the arrow keys, Home, and End: up and down within the
 * columns or the states, right from a column into its states, and left back.
 */
function moveInMenu(event: KeyboardEvent) {
  const menu = event.currentTarget as HTMLElement;
  const target = event.target as HTMLElement;
  const inColumns = target.classList.contains('filter-column');
  if (event.key === 'ArrowRight' && inColumns) {
    event.preventDefault();
    target.click();
    menu
      .querySelector<HTMLElement>('.filter-values:not([hidden]) .menu-item')
      ?.focus();
    return;
  }
  if (event.key === 'ArrowLeft' && !inColumns) {
    event.preventDefault();
    menu
      .querySelector<HTMLElement>('.filter-column[aria-expanded="true"]')
      ?.focus();
    return;
  }
  const items = [
    ...(target.parentElement?.querySelectorAll<HTMLElement>(
      ':scope > .menu-item',
    ) ?? []),
  ];
  const index = items.indexOf(target);
  if (index < 0) return;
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
