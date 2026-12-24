import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { X } from "lucide-react";
import {
  deleteProtocol,
  duplicateProtocol,
  fetchProtocols,
  insertProtocol,
  renameProtocol,
  saveScanProtocol,
} from "./mri/api";
import type { SavedProtocol, ScanQueueEntry, SequenceInfo } from "./mri/types";
import { Overlay } from "./ImagingOverlay";
import "./protocolBrowser.css";

type ScanSnapshot = { id: string; name: string; parameters?: Record<string, unknown> };
type Edit =
  | { kind: "Save"; scan: ScanSnapshot; name: string }
  | { kind: "Rename" | "Duplicate" | "Delete"; protocol: SavedProtocol; name: string };

export function ProtocolBrowser({
  sequences,
  examId,
  scan,
  busy,
  onClose,
  onAddSequence,
  onInsert,
}: {
  sequences: SequenceInfo[];
  examId?: string;
  scan: ScanSnapshot | null;
  busy: boolean;
  onClose: () => void;
  onAddSequence: (id: string) => Promise<void>;
  onInsert: (entries: ScanQueueEntry[], protocol: SavedProtocol) => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const savedButton = useRef<HTMLButtonElement>(null);
  const operation = useRef(false);
  const [view, setView] = useState<"saved" | "catalog">("saved");
  const [protocols, setProtocols] = useState<SavedProtocol[]>([]);
  const [loadState, setLoadState] = useState<"loading" | "loaded" | "failed">("loading");
  const [loadError, setLoadError] = useState("");
  const [reload, setReload] = useState(0);
  const [pending, setPending] = useState(false);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [selectedId, setSelectedId] = useState<string>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const selected = protocols.find((protocol) => protocol.id === selectedId) ?? protocols[0];
  const disabled = busy || pending;
  const editing = edit !== null;
  const canShowModal = typeof HTMLDialogElement !== "undefined" &&
    typeof HTMLDialogElement.prototype.showModal === "function";

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    return () => element.close();
  }, []);

  useLayoutEffect(() => {
    if (!editing) savedButton.current?.focus();
  }, [editing]);

  useEffect(() => {
    const controller = new AbortController();
    void fetchProtocols(controller.signal).then(
      (items) => {
        if (controller.signal.aborted) return;
        setProtocols(items);
        setLoadState("loaded");
      },
      (reason: unknown) => {
        if (controller.signal.aborted) return;
        setLoadState("failed");
        setLoadError(reason instanceof Error ? reason.message : "Could not load saved protocols.");
      },
    );
    return () => controller.abort();
  }, [reload]);

  const perform = async (task: () => Promise<void>) => {
    if (busy || operation.current) return;
    operation.current = true;
    setPending(true);
    setError("");
    setNotice("");
    try {
      await task();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Protocol operation failed.");
    } finally {
      operation.current = false;
      setPending(false);
    }
  };

  const startEdit = (next: Edit) => {
    setError("");
    setNotice("");
    setEdit(next);
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!edit) return;
    const name = edit.name.trim();
    if (!name && edit.kind !== "Delete") return;
    void perform(async () => {
      if (edit.kind === "Delete") {
        await deleteProtocol(edit.protocol.id);
        setProtocols((items) => items.filter((item) => item.id !== edit.protocol.id));
        setNotice(`Deleted ${edit.protocol.name}.`);
      } else {
        let saved: SavedProtocol;
        if (edit.kind === "Save") {
          saved = await saveScanProtocol(edit.scan.id, name, edit.scan.parameters);
        } else if (edit.kind === "Rename") {
          saved = await renameProtocol(edit.protocol.id, name);
        } else {
          saved = await duplicateProtocol(edit.protocol.id, name);
        }
        setProtocols((items) => edit.kind === "Rename"
          ? items.map((item) => item.id === saved.id ? saved : item)
          : [...items, saved]);
        setSelectedId(saved.id);
        setNotice(`${edit.kind === "Save" ? "Saved" : edit.kind === "Rename" ? "Renamed to" : "Created"} ${saved.name}.`);
      }
      setEdit(null);
    });
  };

  const dismiss = () => {
    if (operation.current || busy) return;
    if (edit) {
      setEdit(null);
      setError("");
    } else {
      onClose();
    }
  };

  const selectView = (next: typeof view) => {
    setView(next);
    setError("");
    setNotice("");
  };

  const content = (
    <>
      <div className="ic-protocol-actions" role="group" aria-label="Protocol sources">
        <button ref={savedButton} type="button" className="settings-btn" aria-pressed={view === "saved"}
          disabled={disabled || Boolean(edit)} onClick={() => selectView("saved")}>
          Saved protocols
        </button>
        <button type="button" className="settings-btn" aria-pressed={view === "catalog"}
          disabled={disabled || Boolean(edit)} onClick={() => selectView("catalog")}>
          Sequence catalog
        </button>
      </div>

      {view === "catalog" ? (
        <>
          {!examId && <p className="ic-register-sub">Start an exam to add a sequence.</p>}
          {sequences.length === 0 && <p className="ic-register-sub">No sequences available.</p>}
          {[false, true].map((adjustment) => {
            const items = sequences.filter((sequence) => sequence.adjustment === adjustment);
            if (!items.length) return null;
            return (
              <section key={String(adjustment)} aria-label={adjustment ? "Adjustments" : "Imaging sequences"}>
                {adjustment && <h4 className="ic-dialog-sub">Adjustments</h4>}
                <ul>
                  {items.map((sequence) => (
                    <li key={sequence.id}>
                      <button type="button" disabled={!examId || disabled}
                        onClick={() => void perform(() => onAddSequence(sequence.id))}>
                        <strong>{sequence.name}</strong>
                        <span>{sequence.description || sequence.id}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
        </>
      ) : edit ? (
        <form onSubmit={submit} aria-label={`${edit.kind} protocol`}>
          <h4 className="ic-dialog-sub">{edit.kind === "Save" ? "Save selected scan" : `${edit.kind} protocol`}</h4>
          {edit.kind === "Delete" ? (
            <p className="ic-register-sub">Delete “{edit.protocol.name}” from saved protocols? Existing exams keep their scans.</p>
          ) : (
            <label className="ic-field">
              <span>Protocol name</span>
              <input autoFocus required disabled={disabled} value={edit.name}
                onChange={(event) => setEdit({ ...edit, name: event.target.value })} />
            </label>
          )}
          <div className="ic-register-actions">
            <button type="button" className="settings-btn" autoFocus={edit.kind === "Delete"}
              onClick={dismiss} disabled={disabled}>Cancel</button>
            <button type="submit" className="settings-btn settings-btn-accent"
              disabled={disabled || (edit.kind !== "Delete" && !edit.name.trim())}>{edit.kind}</button>
          </div>
        </form>
      ) : (
        <>
          <div className="ic-protocol-actions">
            <button type="button" className="settings-btn" disabled={!scan || disabled || loadState !== "loaded"}
              onClick={() => scan && startEdit({ kind: "Save", scan, name: scan.name })}>
              Save selected scan
            </button>
            {!scan && <span className="ic-register-sub">Select a scan in the exam queue to save it.</span>}
          </div>
          {loadState === "loading" && <p role="status" className="ic-register-sub">Loading saved protocols…</p>}
          {loadState === "failed" && (
            <>
              <p className="ic-register-error" role="alert">{loadError}</p>
              <button type="button" className="settings-btn" onClick={() => {
                setLoadState("loading");
                setReload((value) => value + 1);
              }}>Retry</button>
            </>
          )}
          {loadState === "loaded" && !selected && <p className="ic-register-sub">No saved protocols yet.</p>}
          {selected && (
            <>
              <ul aria-label="Saved protocols">
                {protocols.map((protocol) => (
                  <li key={protocol.id}>
                    <button type="button" aria-pressed={protocol.id === selected.id} disabled={disabled}
                      onClick={() => { setSelectedId(protocol.id); setError(""); setNotice(""); }}>
                      <strong>{protocol.name}</strong>
                      <span>{protocol.sequences.length} {protocol.sequences.length === 1 ? "sequence" : "sequences"}</span>
                    </button>
                  </li>
                ))}
              </ul>
              <ol className="ic-protocol-sequences" aria-label="Sequences in selected protocol">
                {selected.sequences.map((sequence, index) => (
                  <li key={index}>{sequence.name} <span>({sequence.sequence})</span></li>
                ))}
              </ol>
              {!examId && <p className="ic-register-sub">Start an exam to insert a protocol.</p>}
              <div className="ic-protocol-actions">
                <button type="button" className="settings-btn settings-btn-accent" disabled={!examId || disabled}
                  onClick={() => examId && void perform(async () => {
                    const entries = await insertProtocol(selected.id, examId);
                    await onInsert(entries, selected);
                  })}>Insert into exam</button>
                <button type="button" className="settings-btn" disabled={disabled}
                  onClick={() => startEdit({ kind: "Rename", protocol: selected, name: selected.name })}>Rename…</button>
                <button type="button" className="settings-btn" disabled={disabled}
                  onClick={() => startEdit({ kind: "Duplicate", protocol: selected, name: `${selected.name} copy` })}>Duplicate…</button>
                <button type="button" className="settings-btn" disabled={disabled}
                  onClick={() => startEdit({ kind: "Delete", protocol: selected, name: selected.name })}>Delete…</button>
              </div>
            </>
          )}
        </>
      )}
      {pending && <p className="ic-register-sub" role="status">Working…</p>}
      {notice && <p className="ic-register-sub" role="status">{notice}</p>}
      {error && <p className="ic-register-error" role="alert">{error}</p>}
    </>
  );

  if (!canShowModal) {
    return (
      <Overlay title="Protocol Browser" onClose={dismiss} dismissOnBackdrop={false}>
        <div className="ic-protocol-browser-body" onKeyDown={(event) => {
          if (event.key === "Escape") dismiss();
        }}>
          {content}
        </div>
      </Overlay>
    );
  }

  return (
    <dialog
      ref={dialog}
      className="ic-protocols-card ic-protocol-browser"
      aria-labelledby="ic-protocol-browser-title"
      onCancel={(event) => {
        event.preventDefault();
        dismiss();
      }}
    >
      <header>
        <h3 id="ic-protocol-browser-title">Protocol Browser</h3>
        <button type="button" aria-label="Close" onClick={dismiss} disabled={disabled}>
          <X size={16} />
        </button>
      </header>
      <div className="ic-protocol-browser-body">{content}</div>
    </dialog>
  );
}
