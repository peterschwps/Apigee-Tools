// Columns whose widths a user drags: a handle at the right edge of a header
// changes the column and its right neighbor by the same amount, so nothing
// else moves. Widths are kept as fractions of the table, which follow the
// window; a column never gets narrower than its header.
import { html, nothing, type TemplateResult } from 'lit';
import { ref } from 'lit/directives/ref.js';

/** Widths a user set, as fractions of the table, by table. */
export type ColumnWidths = Readonly<Record<string, readonly number[]>>;

/** Keeps only widths that fit a table: fractions that add up to one. */
export function validWidths(saved: unknown): ColumnWidths {
  if (typeof saved !== 'object' || saved === null) return {};
  return Object.fromEntries(
    Object.entries(saved).filter(
      ([, widths]) =>
        Array.isArray(widths) &&
        widths.length > 1 &&
        widths.every(width => typeof width === 'number' && width > 0) &&
        Math.abs(widths.reduce((sum, width) => sum + width, 0) - 1) < 0.01,
    ),
  );
}

/** What a table needs for columns that a user resizes. */
export type Resizable = {
  /** Sets fixed widths once a user changed them; otherwise as today. */
  sized: boolean;
  /** The columns, with the widths a user set. */
  colgroup: TemplateResult;
  /** The handle at the right edge of the header of column `index`. */
  handle(index: number, label: string): TemplateResult | typeof nothing;
};

type Drag = {
  start: number;
  widths: number[];
  mins: number[];
  total: number;
};

const drags = new WeakMap<HTMLElement, Drag>();

// Keyboard steps, in pixels
const step = 16;

/**
 * Columns of the table `key` with `count` columns. `saved` are the widths
 * the user set before, and `save` keeps new ones.
 */
export function resizable(
  key: string,
  count: number,
  saved: ColumnWidths,
  save: (widths: ColumnWidths) => void,
): Resizable {
  const fractions = saved[key]?.length === count ? saved[key] : undefined;
  const store = (widths: number[], total: number) =>
    save({ ...saved, [key]: widths.map(width => width / total) });

  /** Measures the columns as they are, and how narrow each may get. */
  const measure = (handle: HTMLElement): Drag | undefined => {
    const table = handle.closest('table');
    const cells = table?.tHead?.rows[0]?.cells;
    if (!table || !cells || cells.length !== count) return undefined;
    const widths = [...cells].map(cell => cell.getBoundingClientRect().width);
    return {
      start: 0,
      widths,
      mins: [...cells].map(minWidth),
      total: widths.reduce((sum, width) => sum + width, 0),
    };
  };

  /** Shows widths at once, without waiting for the next render. */
  const show = (handle: HTMLElement, widths: number[], total: number) => {
    const table = handle.closest('table')!;
    table.classList.add('sized');
    table.querySelectorAll('col').forEach((col, index) => {
      col.style.setProperty('width', `${(widths[index] / total) * 100}%`);
    });
  };

  /** Moves the edge after `index` by `delta`, within both columns' limits. */
  const moved = (drag: Drag, index: number, delta: number) => {
    const { widths, mins } = drag;
    const room = Math.min(
      Math.max(delta, mins[index] - widths[index]),
      widths[index + 1] - mins[index + 1],
    );
    const next = [...widths];
    next[index] += room;
    next[index + 1] -= room;
    return next;
  };

  return {
    sized: Boolean(fractions),
    colgroup: html`<colgroup>
      ${Array.from(
        { length: count },
        (_, index) =>
          html`<col
            ${ref(element => {
              (element as HTMLTableColElement | undefined)?.style.setProperty(
                'width',
                fractions ? `${fractions[index] * 100}%` : '',
              );
            })}
          />`,
      )}
    </colgroup>`,
    handle: (index, label) =>
      index >= count - 1
        ? nothing
        : html`<span
            class="column-resizer"
            role="separator"
            tabindex="0"
            aria-label=${`Resize ${label}`}
            aria-orientation="vertical"
            @pointerdown=${(event: PointerEvent) => {
              if (!event.isPrimary || event.button !== 0) return;
              const handle = event.currentTarget as HTMLElement;
              const drag = measure(handle);
              if (!drag) return;
              event.preventDefault();
              drags.set(handle, { ...drag, start: event.clientX });
              handle.setPointerCapture(event.pointerId);
              handle.classList.add('dragging');
            }}
            @pointermove=${(event: PointerEvent) => {
              const handle = event.currentTarget as HTMLElement;
              const drag = drags.get(handle);
              if (!drag || !handle.hasPointerCapture(event.pointerId)) return;
              show(
                handle,
                moved(drag, index, event.clientX - drag.start),
                drag.total,
              );
            }}
            @pointerup=${(event: PointerEvent) => {
              const handle = event.currentTarget as HTMLElement;
              const drag = drags.get(handle);
              drags.delete(handle);
              handle.classList.remove('dragging');
              if (!drag || event.clientX === drag.start) return;
              store(moved(drag, index, event.clientX - drag.start), drag.total);
            }}
            @dblclick=${(event: MouseEvent) => {
              // Fits the column to its widest cell
              const handle = event.currentTarget as HTMLElement;
              const drag = measure(handle);
              const table = handle.closest('table');
              if (!drag || !table) return;
              const widest = Math.max(
                drag.mins[index],
                ...[...table.rows].map(row => {
                  const cell = row.cells[index];
                  return cell && cell.colSpan === 1 ? contentWidth(cell) : 0;
                }),
              );
              const next = moved(drag, index, widest - drag.widths[index]);
              show(handle, next, drag.total);
              store(next, drag.total);
            }}
            @keydown=${(event: KeyboardEvent) => {
              if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')
                return;
              event.preventDefault();
              const handle = event.currentTarget as HTMLElement;
              const drag = measure(handle);
              if (!drag) return;
              const next = moved(
                drag,
                index,
                event.key === 'ArrowLeft' ? -step : step,
              );
              show(handle, next, drag.total);
              store(next, drag.total);
            }}
          ></span>`,
  };
}

/**
 * The width of what a cell shows, with its padding, but not the handle: a
 * hidden copy of its content takes the width it needs.
 */
function contentWidth(cell: HTMLTableCellElement): number {
  const probe = document.createElement('span');
  probe.className = 'column-probe';
  for (const node of cell.childNodes) {
    if (!(node instanceof Element && node.classList.contains('column-resizer')))
      probe.append(node.cloneNode(true));
  }
  cell.append(probe);
  const width = probe.getBoundingClientRect().width;
  probe.remove();
  const style = getComputedStyle(cell);
  return (
    Math.ceil(width) +
    parseFloat(style.paddingLeft) +
    parseFloat(style.paddingRight)
  );
}

/** A header and its padding, with room left for the handle. */
function minWidth(cell: HTMLTableCellElement): number {
  return contentWidth(cell) + 8;
}
