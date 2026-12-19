// Excel-style line grid (point 14): column headers, row numbers, Enter moves down,
// "Add lines" adds several rows at once, and each row can be removed.
import type { KeyboardEvent, ReactNode } from "react";

export interface GridCol<T> {
  key: string;
  head: string;
  width: string; // CSS grid track, e.g. "2fr" or "90px"
  cell: (row: T, set: (patch: Partial<T>) => void) => ReactNode;
  readOnly?: boolean;
}

interface Props<T> {
  rows: T[];
  setRows: (rows: T[]) => void;
  cols: GridCol<T>[];
  blank: () => T;
  addLabel?: string;
  addCount?: number[];
}

export function LineGrid<T>({ rows, setRows, cols, blank, addLabel = "Add line", addCount = [1, 5] }: Props<T>) {
  const template = `44px ${cols.map((c) => c.width).join(" ")} 40px`;

  function setAt(i: number, patch: Partial<T>) {
    setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  }

  // Enter moves to the same column in the next row; on the last row it adds one.
  function onEnter(e: KeyboardEvent<HTMLDivElement>, r: number) {
    if (e.key !== "Enter") return;
    e.preventDefault();
    const row = e.currentTarget.closest("[data-grid-row]") as HTMLElement | null;
    const colIdx = Number(e.currentTarget.dataset.col ?? 0);
    const grid = row?.parentElement;
    if (!grid) return;
    if (r === rows.length - 1) setRows([...rows, blank()]);
    setTimeout(() => {
      const next = grid.querySelectorAll<HTMLElement>("[data-grid-row]")[r + 1];
      const target = next?.querySelectorAll<HTMLElement>("[data-cell]")[colIdx];
      target?.querySelector<HTMLElement>("input,select")?.focus();
    }, 0);
  }

  return (
    <div className="line-grid">
      <div className="line-grid-head" style={{ gridTemplateColumns: template }}>
        <span>#</span>
        {cols.map((c) => <span key={c.key}>{c.head}</span>)}
        <span />
      </div>
      {rows.map((row, i) => (
        <div key={i} className="line-grid-row" data-grid-row style={{ gridTemplateColumns: template }}>
          <span className="line-grid-no">{i + 1}</span>
          {cols.map((c, ci) => (
            <div key={c.key} data-cell data-col={ci} className={c.readOnly ? "line-grid-ro" : undefined}
              onKeyDown={c.readOnly ? undefined : (e) => onEnter(e, i)}>
              {c.cell(row, (patch) => setAt(i, patch))}
            </div>
          ))}
          <button type="button" className="line-grid-del" aria-label={`Remove line ${i + 1}`}
            onClick={() => { const rest = rows.filter((_, j) => j !== i); setRows(rest.length ? rest : [blank()]); }}>×</button>
        </div>
      ))}
      <div className="line-grid-add">
        {addCount.map((n) => (
          <button key={n} type="button" className="secondary"
            onClick={() => setRows([...rows, ...Array.from({ length: n }, blank)])}>
            {n === 1 ? addLabel : `${addLabel} (+${n})`}
          </button>
        ))}
      </div>
    </div>
  );
}
