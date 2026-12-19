import type { ReactNode } from "react";

// A full-screen entry screen (point 2: SAP-style). The header stays at the top; the form scrolls under it.
// It closes only with the X: clicks outside and the Escape key do not close it, so typed entries are not lost.
export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className="modal-backdrop">
      <div className="modal" role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button type="button" className="link" onClick={onClose} aria-label="Close" title="Close">×</button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}
