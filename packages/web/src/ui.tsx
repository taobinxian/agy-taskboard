import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  X,
  Sparkles,
  Terminal,
  Check,
  Inbox,
  LoaderCircle,
} from "lucide-react";
import {
  DEFAULT_MODEL_CATALOG,
  fetchModelCatalog,
  type ModelCatalog,
} from "./api";
export function ExecutorBadge({ executor }: { executor: string }) {
  return (
    <span className={`executor ${executor}`}>
      {executor === "codex" ? <Terminal size={11} /> : <Sparkles size={11} />}{" "}
      {executor === "codex" ? "Codex" : "Antigravity"}
    </span>
  );
}
export function StatusDot({ status }: { status: string }) {
  return (
    <span className={`status-dot ${status}`}>
      {status === "done" && <Check size={9} strokeWidth={3} />}
    </span>
  );
}
export function Modal({
  title,
  children,
  onClose,
  wide = false,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const before = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    ref.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeRef.current();
      if (e.key === "Tab") {
        const items = Array.from(
          ref.current?.querySelectorAll<HTMLElement>(
            'button:not(:disabled),input,select,textarea,a[href],[tabindex="0"]',
          ) ?? [],
        );
        const first = items[0],
          last = items.at(-1);
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last?.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first?.focus();
        }
      }
    };
    document.addEventListener("keydown", key);
    return () => {
      document.body.style.overflow = before;
      document.removeEventListener("keydown", key);
      previous?.focus();
    };
  }, []);
  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        className={`modal ${wide ? "wide" : ""}`}
      >
        <header className="modal-heading">
          <h2>{title}</h2>
          <button
            className="icon-button"
            aria-label="关闭弹窗"
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </header>
        {children}
      </div>
    </div>
  );
}
export function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: ReactNode;
  hint?: string;
}) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}
export function ModelSelect({
  executor,
  value,
  onChange,
  name,
  emptyLabel,
}: {
  executor: "antigravity" | "codex";
  value: string;
  onChange: (value: string) => void;
  name?: string;
  emptyLabel?: string;
}) {
  const [catalog, setCatalog] = useState<ModelCatalog>(DEFAULT_MODEL_CATALOG);
  useEffect(() => {
    let alive = true;
    void fetchModelCatalog().then((data) => {
      if (alive) setCatalog(data);
    });
    return () => {
      alive = false;
    };
  }, []);
  const entry = catalog[executor] ?? catalog.antigravity;
  const hasCurrent =
    !value || entry.models.some((option) => option.id === value);
  return (
    <select
      name={name}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    >
      <option value="">
        {emptyLabel ?? `使用默认（${entry.defaultModel}）`}
      </option>
      {!hasCurrent && <option value={value}>{value}（已保存）</option>}
      {entry.models.map((option) => (
        <option key={option.id} value={option.id}>
          {option.label}
        </option>
      ))}
    </select>
  );
}
export function Empty({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state">
      <div className="empty-icon">
        <Inbox size={24} />
      </div>
      <h3>{title}</h3>
      <p>{description}</p>
      {action}
    </div>
  );
}
export function Loading() {
  return (
    <div className="skeleton-grid" aria-label="正在加载">
      <span className="sr-only">正在加载</span>
      {Array.from({ length: 5 }, (_, i) => (
        <div className="skeleton-column" key={i}>
          <div className="skeleton-line" />
          {[0, 1, 2].map((j) => (
            <div className="skeleton-card" key={j} />
          ))}
        </div>
      ))}
    </div>
  );
}
export function Submit({
  busy,
  children,
}: {
  busy: boolean;
  children: ReactNode;
}) {
  return (
    <button className="button primary" type="submit" disabled={busy}>
      {busy && <LoaderCircle className="spin" size={14} />} {children}
    </button>
  );
}
export async function copy(text: string, notify: (s: string) => void) {
  try {
    await navigator.clipboard.writeText(text);
    notify("已复制到剪贴板");
  } catch {
    notify("复制失败，请手动选择并复制");
  }
}
