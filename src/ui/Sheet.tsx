/** "Abgleich und Einstellungen": a sheet from the bottom of the home screen. */

import { useEffect, useRef } from "preact/hooks";
import { ChevronIcon, CloseIcon } from "./icons";

export function SettingsSheet(props: {
  open: boolean;
  status: string;
  lastSync: string | null;
  busy: boolean;
  includeArchive: boolean;
  onIncludeArchive: (on: boolean) => void;
  onSync: () => void;
  onSetup: () => void;
  onClose: () => void;
}) {
  const { open, onClose } = props;
  const sheet = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  // Focus goes into the sheet and back to where it was.
  useEffect(() => {
    if (!open) return;
    const before = document.activeElement;
    sheet.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close.current();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (before instanceof HTMLElement) before.focus({ preventScroll: true });
    };
  }, [open]);

  return (
    <div class={`blatt-ebene${open ? " offen" : ""}`} inert={!open}>
      <div class="blatt-schleier" onClick={onClose} />
      <div class="blatt" role="dialog" aria-modal="true" aria-label="Abgleich und Einstellungen" ref={sheet} tabIndex={-1}>
        <div class="titel-zeile">
          <h2>{props.status}</h2>
          <button type="button" class="rund-knopf" aria-label="Schließen" onClick={onClose}>
            <CloseIcon />
          </button>
        </div>
        <p class="gedaempft">{props.lastSync ? `Zuletzt abgeglichen ${props.lastSync}` : "Noch nie abgeglichen"}</p>
        <ul class="liste liste-eng">
          <li>
            <label class="zeile">
              <span class="zeile-name">Fächer im Archiv mitlernen</span>
              <input
                type="checkbox"
                role="switch"
                class="schalter"
                checked={props.includeArchive}
                onChange={(e) => props.onIncludeArchive(e.currentTarget.checked)}
              />
            </label>
          </li>
          <li>
            <button type="button" class="zeile" onClick={props.onSetup}>
              <span class="zeile-name">Zugang ändern</span>
              <span class="gedaempft">
                <ChevronIcon />
              </span>
            </button>
          </li>
        </ul>
        <button type="button" class="knopf" onClick={props.onSync} disabled={props.busy}>
          {props.busy ? "Gleiche ab …" : "Jetzt abgleichen"}
        </button>
        <p class="gedaempft blatt-fuss">Vor dem Lernen am Mac in Obsidian Pull ausführen.</p>
      </div>
    </div>
  );
}
