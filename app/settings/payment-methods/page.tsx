"use client";

import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { commitPaymentMethodChanges, listPaymentMethods, seedDefaultData, subscribeToLocalDataChanges } from "@/lib/db";
import { paymentMethodDraftChangeCount, paymentMethodDrafts, type PaymentMethodDraft } from "@/lib/payment-method-draft";
import type { PaymentMethod } from "@/lib/types";
import { OfflineAwareLink } from "@/components/offline-aware-link";
import { useNavigationBlocker } from "@/components/navigation-blocker";

type Notice = { kind: "success" | "error"; text: string };
type StoredDraft = { snapshot: PaymentMethod[]; draft: PaymentMethodDraft[]; addName?: string };
const DRAFT_STORAGE_KEY = "payment-manager:method-editor-draft";
const LEGACY_DRAFT_STORAGE_KEY = "payment-manager:method-name-drafts";

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "処理に失敗しました。もう一度お試しください。";
}

function isStoredDraft(value: unknown): value is StoredDraft {
  if (!value || typeof value !== "object") return false;
  const stored = value as Partial<StoredDraft>;
  return Array.isArray(stored.snapshot) && Array.isArray(stored.draft) &&
    stored.snapshot.every((method) => method && typeof method.id === "string" && typeof method.name === "string" &&
      typeof method.isActive === "boolean" && typeof method.sortOrder === "number" &&
      typeof method.createdAt === "string" && typeof method.updatedAt === "string" &&
      (method.deletedAt === null || typeof method.deletedAt === "string")) &&
    stored.draft.every((method) => method && typeof method.id === "string" && typeof method.name === "string" &&
      method.name.length <= 40 && typeof method.isActive === "boolean") &&
    (stored.addName === undefined || (typeof stored.addName === "string" && stored.addName.length <= 40));
}

function restoreDraft(methods: PaymentMethod[]): StoredDraft | null {
  try {
    const raw = window.sessionStorage.getItem(DRAFT_STORAGE_KEY);
    if (raw) {
      const stored: unknown = JSON.parse(raw);
      if (isStoredDraft(stored) && (paymentMethodDraftChangeCount(stored.snapshot, stored.draft) > 0 || stored.addName)) return stored;
    }
    // Preserve name edits made before this version introduced full-page drafts.
    const legacy = window.sessionStorage.getItem(LEGACY_DRAFT_STORAGE_KEY);
    if (legacy) {
      const names: unknown = JSON.parse(legacy);
      if (names && typeof names === "object" && !Array.isArray(names)) {
        const draft = paymentMethodDrafts(methods).map((method) => {
          const candidate = (names as Record<string, unknown>)[method.id];
          return typeof candidate === "string" && candidate.length <= 40 ? { ...method, name: candidate } : method;
        });
        if (paymentMethodDraftChangeCount(methods, draft) > 0) return { snapshot: methods, draft };
      }
    }
  } catch {
    // Storage may be unavailable or contain an obsolete/corrupt draft.
  }
  return null;
}

function clearStoredDraft() {
  try {
    window.sessionStorage.removeItem(DRAFT_STORAGE_KEY);
    window.sessionStorage.removeItem(LEGACY_DRAFT_STORAGE_KEY);
  } catch {
    // An unavailable storage API must not prevent a user-initiated discard.
  }
}

export default function PaymentMethodsPage() {
  const [snapshot, setSnapshot] = useState<PaymentMethod[]>([]);
  const [draft, setDraft] = useState<PaymentMethodDraft[]>([]);
  const [addName, setAddName] = useState("");
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const latestRefresh = useRef(0);
  const initialized = useRef(false);
  const dirtyRef = useRef(false);
  const operationInFlight = useRef(false);
  const { setIsBlocked, setBusy, setDiscardHandler } = useNavigationBlocker();

  const baselineById = useMemo(() => new Map(snapshot.map((method) => [method.id, method])), [snapshot]);
  const isDeleted = useCallback((id: string) => Boolean(baselineById.get(id)?.deletedAt), [baselineById]);
  const activeMethods = useMemo(() => draft.filter((method) => method.isActive && !isDeleted(method.id)), [draft, isDeleted]);
  const archivedMethods = useMemo(() => draft.filter((method) => !method.isActive || isDeleted(method.id)), [draft, isDeleted]);
  const changeCount = paymentMethodDraftChangeCount(snapshot, draft);
  const hasUnaddedName = addName.trim().length > 0;
  const hasUnsavedChanges = changeCount > 0 || hasUnaddedName;
  const hasInvalidName = draft.some((method) => !method.name.trim());
  dirtyRef.current = hasUnsavedChanges;

  const refresh = useCallback(async () => {
    const sequence = ++latestRefresh.current;
    try {
      const nextMethods = await listPaymentMethods(true);
      if (sequence !== latestRefresh.current) return;
      if (!initialized.current) {
        initialized.current = true;
        const stored = restoreDraft(nextMethods);
        setSnapshot(stored?.snapshot ?? nextMethods);
        setDraft(stored?.draft ?? paymentMethodDrafts(nextMethods));
        setAddName(stored?.addName ?? "");
      } else if (!dirtyRef.current && !operationInFlight.current) {
        setSnapshot(nextMethods);
        setDraft(paymentMethodDrafts(nextMethods));
      }
      setLoading(false);
    } catch (error) {
      if (sequence === latestRefresh.current) {
        setNotice({ kind: "error", text: `一覧の読み込みに失敗しました: ${errorMessage(error)}` });
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void seedDefaultData().then(refresh).catch((error) => {
      setNotice({ kind: "error", text: `初期化に失敗しました: ${errorMessage(error)}` });
      setLoading(false);
    });
    const unsubscribe = subscribeToLocalDataChanges((change) => {
      if (change.kind === "paymentMethods") void refresh();
    });
    return () => {
      latestRefresh.current += 1;
      unsubscribe();
    };
  }, [refresh]);

  useEffect(() => {
    if (!initialized.current) return;
    try {
      if (hasUnsavedChanges || addName) window.sessionStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify({ snapshot, draft, addName }));
      else clearStoredDraft();
    } catch {
      // Editing remains possible when session storage is disabled.
    }
  }, [snapshot, draft, addName, hasUnsavedChanges]);

  useEffect(() => {
    setIsBlocked(hasUnsavedChanges);
    return () => setIsBlocked(false);
  }, [hasUnsavedChanges, setIsBlocked]);

  useEffect(() => () => setBusy(false), [setBusy]);

  useEffect(() => {
    setDiscardHandler(() => {
      clearStoredDraft();
      dirtyRef.current = false;
      setDraft(paymentMethodDrafts(snapshot));
      setAddName("");
    });
    return () => setDiscardHandler(null);
  }, [snapshot, setDiscardHandler]);

  useEffect(() => {
    if (!hasUnsavedChanges) return;
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warnBeforeUnload);
    return () => window.removeEventListener("beforeunload", warnBeforeUnload);
  }, [hasUnsavedChanges]);

  function editMethod(id: string, update: (method: PaymentMethodDraft) => PaymentMethodDraft) {
    if (operationInFlight.current || isDeleted(id)) return;
    setDraft((previous) => previous.map((method) => method.id === id ? update(method) : method));
    setNotice(null);
  }

  function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (operationInFlight.current || !addName.trim()) return;
    setDraft((previous) => {
      const added: PaymentMethodDraft = { id: `draft:${crypto.randomUUID()}`, name: addName.trim(), isActive: true };
      return [...previous.filter((method) => method.isActive && !isDeleted(method.id)), added,
        ...previous.filter((method) => !method.isActive || isDeleted(method.id))];
    });
    setAddName("");
    setNotice(null);
  }

  function move(id: string, direction: -1 | 1) {
    if (operationInFlight.current) return;
    setDraft((previous) => {
      const active = previous.filter((method) => method.isActive && !isDeleted(method.id));
      const index = active.findIndex((method) => method.id === id);
      const target = index + direction;
      if (index < 0 || target < 0 || target >= active.length) return previous;
      [active[index], active[target]] = [active[target], active[index]];
      return [...active, ...previous.filter((method) => !method.isActive || isDeleted(method.id))];
    });
    setNotice(null);
  }

  function changeActive(id: string, isActive: boolean) {
    if (operationInFlight.current || isDeleted(id)) return;
    setDraft((previous) => {
      const updated = previous.map((method) => method.id === id ? { ...method, isActive } : method);
      return [...updated.filter((method) => method.isActive && !isDeleted(method.id)),
        ...updated.filter((method) => !method.isActive || isDeleted(method.id))];
    });
    setNotice(null);
  }

  function cancelAddedMethod(id: string) {
    if (operationInFlight.current || !id.startsWith("draft:") || baselineById.has(id)) return;
    setDraft((previous) => previous.filter((method) => method.id !== id));
    setNotice(null);
  }

  function discard() {
    if (operationInFlight.current) return;
    clearStoredDraft();
    dirtyRef.current = false;
    setDraft(paymentMethodDrafts(snapshot));
    setAddName("");
    setNotice(null);
    void refresh();
  }

  async function save() {
    if (operationInFlight.current || changeCount === 0 || hasUnaddedName) return;
    if (hasInvalidName) {
      setNotice({ kind: "error", text: "支払い方法名は1〜40文字で入力してください。" });
      return;
    }
    operationInFlight.current = true;
    setBusy(true);
    setPending(true);
    setNotice(null);
    try {
      const saved = await commitPaymentMethodChanges(snapshot, draft);
      clearStoredDraft();
      dirtyRef.current = false;
      setSnapshot(saved);
      setDraft(paymentMethodDrafts(saved));
      setNotice({ kind: "success", text: "支払い方法の変更を保存しました。" });
    } catch (error) {
      setNotice({ kind: "error", text: `保存に失敗しました: ${errorMessage(error)}` });
    } finally {
      operationInFlight.current = false;
      setBusy(false);
      setPending(false);
    }
  }

  if (loading) return <div className="loading-state">支払い方法を読み込んでいます…</div>;

  return <div className="page-narrow method-editor-page">
    <OfflineAwareLink href="/settings" className="back-link">← 設定に戻る</OfflineAwareLink>
    <div className="page-header"><div><div className="eyebrow">Payment methods</div><h1>支払い方法</h1><p className="lede">よく使う順に並べておくと、入力がさらに速くなります。</p></div></div>
    <p className="helper-text method-edit-guide">名前変更・並び替え・追加・アーカイブを編集した後、画面下の「変更を保存」で一括確定します。Enterでは保存されません。</p>
    {hasUnsavedChanges ? <p role="status" className="method-draft-warning">未保存の変更があります。移動する前に保存または破棄してください。</p> : null}
    {notice ? <p role={notice.kind === "error" ? "alert" : "status"} className={notice.kind === "error" ? "error-banner" : "method-success"}>{notice.text}</p> : null}
    {pending ? <p role="status" className="helper-text method-pending">変更の保存中…</p> : null}
    <form className="group-add" onSubmit={add}><input className="text-input" value={addName} onChange={(event) => setAddName(event.target.value.slice(0, 40))} placeholder="例：楽天Pay、デビットカード" maxLength={40} aria-label="支払い方法名" disabled={pending} /><button className="secondary-button" type="submit" disabled={pending || !addName.trim()}>＋ 追加</button></form>
    {hasUnaddedName ? <p className="method-draft-warning" role="status">入力中の名前はまだ追加されていません。「＋ 追加」を押してから一括保存してください。</p> : null}
    <section className="method-panel"><div className="panel-heading"><h2>利用中</h2><span className="helper-text">{activeMethods.length}件</span></div>
      {activeMethods.length === 0 ? <div className="empty-state">利用できる支払い方法がありません。</div> : activeMethods.map((method, index) => {
        const originalName = baselineById.get(method.id)?.name ?? method.name;
        const nameChanged = baselineById.get(method.id)?.name !== method.name;
        return <div className="method-item" key={method.id}>
          <div className="method-editor"><input className="text-input" value={method.name} maxLength={40} aria-label={`${originalName}の名前`} aria-invalid={!method.name.trim()} disabled={pending} onChange={(event) => editMethod(method.id, (previous) => ({ ...previous, name: event.target.value }))} onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }} />{nameChanged ? <span className="method-draft-hint">{method.name.trim() ? "未保存" : "名前を入力してください"}</span> : null}</div>
          <div className="method-controls">
            <button className="small-button" type="button" disabled={pending || index === 0} onClick={() => move(method.id, -1)} aria-label="上へ">↑</button>
            <button className="small-button" type="button" disabled={pending || index === activeMethods.length - 1} onClick={() => move(method.id, 1)} aria-label="下へ">↓</button>
            <button className="small-button ghost" type="button" disabled={pending} onClick={() => changeActive(method.id, false)}>アーカイブ</button>
            {method.id.startsWith("draft:") && !baselineById.has(method.id) ? <button className="small-button ghost" type="button" disabled={pending} onClick={() => cancelAddedMethod(method.id)}>追加を取り消す</button> : null}
          </div>
        </div>;
      })}
    </section>
    {archivedMethods.length > 0 ? <section className="method-panel archive-list" style={{ marginTop: 16 }}><div className="panel-heading"><h2>アーカイブ</h2><span className="helper-text">履歴の参照用に保持</span></div>{archivedMethods.map((method) => <div className="method-item" key={method.id}><span>{method.name}</span><div className="method-controls">{isDeleted(method.id) ? <span className="helper-text">削除済み（再表示不可）</span> : <button className="small-button ghost" type="button" disabled={pending} onClick={() => changeActive(method.id, true)}>再表示</button>}{method.id.startsWith("draft:") && !baselineById.has(method.id) ? <button className="small-button ghost" type="button" disabled={pending} onClick={() => cancelAddedMethod(method.id)}>追加を取り消す</button> : null}</div></div>)}</section> : null}
    <p className="helper-text" style={{ marginTop: 16 }}>履歴から参照されている支払い方法は物理削除せず、アーカイブして残します。</p>
    {hasUnsavedChanges ? <div className="method-save-bar" role="region" aria-label="未保存の変更">
      <span className="method-save-count">{changeCount > 0 ? `${changeCount}件の未保存の変更` : "追加欄に未確定の入力があります"}</span>
      <div className="method-save-actions"><button className="secondary-button" type="button" disabled={pending} onClick={discard}>変更を破棄</button><button className="primary-button" type="button" disabled={pending || changeCount === 0 || hasUnaddedName || hasInvalidName} onClick={() => void save()}>{pending ? "保存中…" : "変更を保存"}</button></div>
    </div> : null}
  </div>;
}
