import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { useI18n } from "../../i18n/I18nContext";
import { isImeComposing } from "../../lib/ime";

export function EditableTitle({ value, onRename, className }: {
  value: string;
  onRename: (title: string) => Promise<boolean>;
  className: string;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const savingRef = useRef(false);
  const cancelledRef = useRef(false);

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  const save = async () => {
    if (savingRef.current) return;
    if (draft === value) { setEditing(false); return; }
    savingRef.current = true;
    setSaving(true);
    try {
      if (await onRename(draft)) setEditing(false);
    } catch {
      // The owner reports rename errors; keep the draft available for retry.
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event.nativeEvent)) return;
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      void save();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancelledRef.current = true;
      setEditing(false);
    }
  };

  return editing ? <input ref={inputRef} className="filename-input" aria-label={t("renameAria")}
      value={draft} disabled={saving} onChange={(event) => setDraft(event.target.value)}
    onKeyDown={onKeyDown} onBlur={() => { if (!cancelledRef.current) void save(); }} />
    : <button type="button" className={`editable-title ${className}`} title={t("renameHint")}
      aria-label={`${t("renameAria")}: ${value}`} onClick={() => { cancelledRef.current = false; setDraft(value); setEditing(true); }}>{value}</button>;
}
