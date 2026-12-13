"use client";

import { FormEvent, useEffect, useMemo, useState } from "react";
import {
  listAllGroups,
  listCategories,
  listPaymentMethods,
  listPaymentPresets,
  savePaymentPreset,
  seedDefaultData,
  setPaymentPresetActive,
  subscribeToLocalDataChanges,
  uuid,
} from "@/lib/db";
import { formatYen } from "@/lib/format";
import { MAX_PRESET_ITEMS } from "@/lib/payment-preset";
import type { Category, Group, PaymentMethod, PaymentPreset } from "@/lib/types";
import { OfflineAwareLink } from "@/components/offline-aware-link";

type ItemDraft = {
  id: string;
  title: string;
  amount: string;
  paymentMethodId: string;
  groupId: string;
  categoryId: string;
  isSecret: boolean;
};

type PresetDraft = { name: string; items: ItemDraft[] };

function blankItem(paymentMethodId = ""): ItemDraft {
  return { id: uuid(), title: "", amount: "", paymentMethodId, groupId: "", categoryId: "", isSecret: false };
}

function draftFromPreset(preset: PaymentPreset): PresetDraft {
  return {
    name: preset.name,
    items: preset.items.map((item) => ({
      id: item.id,
      title: item.title,
      amount: String(item.amount),
      paymentMethodId: item.paymentMethodId,
      groupId: item.groupId ?? "",
      categoryId: item.categoryId ?? "",
      isSecret: item.isSecret,
    })),
  };
}

export default function PresetsPage() {
  const [presets, setPresets] = useState<PaymentPreset[]>([]);
  const [methods, setMethods] = useState<PaymentMethod[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [draft, setDraft] = useState<PresetDraft>({ name: "", items: [blankItem()] });
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  async function refresh() {
    await seedDefaultData();
    const [nextPresets, nextMethods, nextGroups, nextCategories] = await Promise.all([
      listPaymentPresets(true),
      listPaymentMethods(true),
      listAllGroups(),
      listCategories(true),
    ]);
    setPresets(nextPresets);
    setMethods(nextMethods);
    setGroups(nextGroups);
    setCategories(nextCategories);
    setDraft((current) => current.items.some((item) => item.paymentMethodId)
      ? current
      : { ...current, items: current.items.map((item) => ({ ...item, paymentMethodId: nextMethods.find((method) => method.isActive && !method.deletedAt)?.id ?? "" })) });
    setLoading(false);
  }

  useEffect(() => {
    void refresh().catch((cause) => {
      setError(cause instanceof Error ? cause.message : "プリセットを読み込めませんでした。");
      setLoading(false);
    });
    return subscribeToLocalDataChanges((change) => {
      if (change.kind === "paymentPresets" || change.kind === "paymentMethods" || change.kind === "groups" || change.kind === "categories") {
        void refresh();
      }
    });
  }, []);

  const existing = presets.find((preset) => preset.id === editingId);
  const activePresets = useMemo(() => presets.filter((preset) => preset.isActive && !preset.deletedAt), [presets]);
  const archivedPresets = useMemo(() => presets.filter((preset) => !preset.isActive || preset.deletedAt), [presets]);

  function setItem(id: string, update: (item: ItemDraft) => ItemDraft) {
    setDraft((current) => ({ ...current, items: current.items.map((item) => item.id === id ? update(item) : item) }));
    setError("");
  }

  function resetEditor() {
    setEditingId(null);
    setDraft({ name: "", items: [blankItem(methods.find((method) => method.isActive && !method.deletedAt)?.id ?? "")] });
    setError("");
  }

  function startEditing(preset: PaymentPreset) {
    setEditingId(preset.id);
    setDraft(draftFromPreset(preset));
    setError("");
    setMessage("");
    document.getElementById("preset-editor")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function moveItem(id: string, direction: -1 | 1) {
    setDraft((current) => {
      const items = [...current.items];
      const index = items.findIndex((item) => item.id === id);
      const target = index + direction;
      if (index < 0 || target < 0 || target >= items.length) return current;
      [items[index], items[target]] = [items[target], items[index]];
      return { ...current, items };
    });
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const name = draft.name.trim();
    if (!name || name.length > 80) return setError("プリセット名は1〜80文字で入力してください。");
    if (draft.items.length === 0 || draft.items.length > MAX_PRESET_ITEMS) return setError(`明細は1〜${MAX_PRESET_ITEMS}件にしてください。`);
    const items = draft.items.map((item, index) => {
      const amount = Number(item.amount);
      return {
        id: item.id,
        title: item.title.trim(),
        amount,
        paymentMethodId: item.paymentMethodId,
        groupId: item.groupId || null,
        categoryId: item.categoryId || null,
        isSecret: item.isSecret,
        index,
      };
    });
    const invalid = items.find((item) => !item.title || item.title.length > 200 || !Number.isSafeInteger(item.amount) || item.amount <= 0 || !item.paymentMethodId);
    if (invalid) return setError(`明細${invalid.index + 1}の名称・金額・支払い方法を確認してください。`);
    if (items.some((item) => !methods.some((method) => method.id === item.paymentMethodId))) return setError("利用できない支払い方法が含まれています。選び直してください。");
    if (items.some((item) => item.groupId && !groups.some((group) => group.id === item.groupId))) return setError("利用できないグループが含まれています。選び直してください。");
    if (items.some((item) => item.categoryId && !categories.some((category) => category.id === item.categoryId))) return setError("利用できないカテゴリが含まれています。選び直してください。");
    const timestamp = new Date(Math.max(
      Date.now(),
      Date.parse(existing?.updatedAt ?? "") || 0,
      Date.parse(existing?.statusUpdatedAt ?? "") || 0,
    ) + 1).toISOString();
    const preset: PaymentPreset = {
      id: existing?.id ?? uuid(),
      name,
      items: items.map(({ index: _index, ...item }) => item),
      isActive: existing?.isActive ?? true,
      statusUpdatedAt: existing?.statusUpdatedAt ?? timestamp,
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
      deletedAt: existing?.deletedAt ?? null,
    };
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await savePaymentPreset(preset);
      await refresh();
      resetEditor();
      setMessage(existing ? "プリセットを更新しました。" : "プリセットを追加しました。");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "プリセットを保存できませんでした。");
    } finally {
      setBusy(false);
    }
  }

  async function toggle(preset: PaymentPreset) {
    if (busy) return;
    if (preset.isActive && !window.confirm(`「${preset.name}」をアーカイブしますか？\n記録済みの支払いは残り、記録画面のプリセット一覧から外れます。`)) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await setPaymentPresetActive(preset.id, !preset.isActive);
      await refresh();
      if (editingId === preset.id) resetEditor();
      setMessage(preset.isActive ? "プリセットをアーカイブしました。" : "プリセットを再表示しました。");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "プリセットの状態を変更できませんでした。");
    } finally {
      setBusy(false);
    }
  }

  function presetCard(preset: PaymentPreset) {
    const total = preset.items.reduce((sum, item) => sum + item.amount, 0);
    return <article className={preset.isActive && !preset.deletedAt ? "preset-card" : "preset-card preset-card-archived"} key={preset.id}>
      <div className="preset-card-main">
        <div>
          <h3>{preset.name}</h3>
          <p className="helper-text">{preset.items.length}明細 · 合計 {formatYen(total)}</p>
        </div>
        {!preset.isActive || preset.deletedAt ? <span className="tag">アーカイブ済み</span> : null}
      </div>
      <ul className="preset-item-summary">
        {preset.items.map((item) => {
          const method = methods.find((candidate) => candidate.id === item.paymentMethodId);
          const group = groups.find((candidate) => candidate.id === item.groupId);
          return <li key={item.id}>
            <span>{item.title}</span>
            <span>{group ? `${group.name} · ` : ""}{method?.name ?? "支払い方法不明"}{!method || !method.isActive || method.deletedAt ? "（利用不可）" : ""}</span>
            <strong>{formatYen(item.amount)}</strong>
          </li>;
        })}
      </ul>
      <div className="form-actions">
        <button className="small-button" type="button" disabled={busy || Boolean(preset.deletedAt)} onClick={() => startEditing(preset)}>編集</button>
        {preset.deletedAt ? <span className="helper-text">削除済み（再表示不可）</span> : <button className="small-button ghost" type="button" disabled={busy} onClick={() => void toggle(preset)}>{preset.isActive ? "アーカイブ" : "再表示"}</button>}
      </div>
    </article>;
  }

  if (loading) return <div className="loading-state">プリセットを読み込んでいます…</div>;

  return <div className="page-narrow preset-page">
    <OfflineAwareLink href="/settings" className="back-link">← 設定に戻る</OfflineAwareLink>
    <div className="page-header"><div><div className="eyebrow">Payment presets</div><h1>支払いプリセット</h1><p className="lede">通勤や買い物など、毎回同じ複数明細をまとめて登録できます。実行しても記録済みの支払いは変更されません。</p></div></div>

    {error ? <div className="error-banner" role="alert">{error}</div> : null}
    {message ? <p className="method-success" role="status">{message}</p> : null}

    <section className="panel preset-editor-panel" aria-labelledby="preset-editor">
      <div className="panel-heading"><h2 id="preset-editor">{editingId ? "プリセットを編集" : "プリセットを追加"}</h2>{editingId ? <button className="small-button" type="button" onClick={resetEditor}>編集をやめる</button> : null}</div>
      <form onSubmit={(event) => void save(event)}>
        <label className="field" htmlFor="preset-name"><span className="field-label">プリセット名</span><input id="preset-name" className="text-input" value={draft.name} onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value.slice(0, 80) }))} maxLength={80} placeholder="例：出勤、いつもの買い物" required disabled={busy} /></label>
        <div className="preset-item-editor-list">
          {draft.items.map((item, index) => {
            const selectableMethods = methods.filter((method) => (method.isActive && !method.deletedAt) || method.id === item.paymentMethodId);
            const selectableGroups = groups.filter((group) => (group.status === "active" && !group.deletedAt) || group.id === item.groupId);
            const selectableCategories = categories.filter((category) => (category.isActive && !category.deletedAt) || category.id === item.categoryId);
            return <fieldset className="preset-item-editor" key={item.id}>
              <legend>明細{index + 1}</legend>
              <div className="preset-item-grid">
                <label className="field"><span className="field-label">名称</span><input className="text-input" value={item.title} maxLength={200} placeholder="例：行き・電車" aria-label={`明細${index + 1}の名称`} required disabled={busy} onChange={(event) => setItem(item.id, (current) => ({ ...current, title: event.target.value }))} /></label>
                <label className="field"><span className="field-label">金額（円）</span><input className="text-input" inputMode="numeric" pattern="[0-9]*" value={item.amount} placeholder="例：210" aria-label={`明細${index + 1}の金額`} required disabled={busy} onChange={(event) => setItem(item.id, (current) => ({ ...current, amount: event.target.value.replace(/[^0-9]/g, "") }))} /></label>
                <label className="field"><span className="field-label">支払い方法</span><select className="select-input" value={item.paymentMethodId} aria-label={`明細${index + 1}の支払い方法`} required disabled={busy} onChange={(event) => setItem(item.id, (current) => ({ ...current, paymentMethodId: event.target.value }))}><option value="">選択してください</option>{selectableMethods.map((method) => <option value={method.id} key={method.id}>{method.name}{!method.isActive || method.deletedAt ? "（アーカイブ済み）" : ""}</option>)}</select></label>
                <label className="field"><span className="field-label">グループ（任意）</span><select className="select-input" value={item.groupId} aria-label={`明細${index + 1}のグループ`} disabled={busy} onChange={(event) => setItem(item.id, (current) => ({ ...current, groupId: event.target.value }))}><option value="">なし</option>{selectableGroups.map((group) => <option value={group.id} key={group.id}>{group.name}{group.status === "archived" ? "（アーカイブ済み・実行時はなし）" : ""}</option>)}</select></label>
                <label className="field"><span className="field-label">カテゴリ（任意）</span><select className="select-input" value={item.categoryId} aria-label={`明細${index + 1}のカテゴリ`} disabled={busy} onChange={(event) => setItem(item.id, (current) => ({ ...current, categoryId: event.target.value }))}><option value="">未分類</option>{selectableCategories.map((category) => <option value={category.id} key={category.id}>{category.name}{!category.isActive || category.deletedAt ? "（アーカイブ済み・実行時は未分類）" : ""}</option>)}</select></label>
              </div>
              <div className="preset-item-actions">
                <label className="secret-option"><input type="checkbox" checked={item.isSecret} disabled={busy} onChange={(event) => setItem(item.id, (current) => ({ ...current, isSecret: event.target.checked }))} />シークレット</label>
                <button className="small-button" type="button" disabled={busy || index === 0} onClick={() => moveItem(item.id, -1)}>↑</button>
                <button className="small-button" type="button" disabled={busy || index === draft.items.length - 1} onClick={() => moveItem(item.id, 1)}>↓</button>
                <button className="small-button ghost" type="button" disabled={busy || draft.items.length === 1} onClick={() => setDraft((current) => ({ ...current, items: current.items.filter((candidate) => candidate.id !== item.id) }))}>削除</button>
              </div>
            </fieldset>;
          })}
        </div>
        <div className="form-actions">
          <button className="secondary-button" type="button" disabled={busy || draft.items.length >= MAX_PRESET_ITEMS} onClick={() => setDraft((current) => ({ ...current, items: [...current.items, blankItem(methods.find((method) => method.isActive && !method.deletedAt)?.id ?? "")] }))}>＋ 明細を追加</button>
          <button className="primary-button" type="submit" disabled={busy}>{busy ? "保存中…" : editingId ? "プリセットを更新" : "プリセットを追加"}</button>
        </div>
        <p className="helper-text">アーカイブ済みのグループ・カテゴリは実行時に「グループなし・未分類」へ安全に置き換えます。支払い方法が利用できない明細は、実行前に選び直してください。</p>
      </form>
    </section>

    <section className="panel preset-section" aria-labelledby="preset-active-heading">
      <div className="panel-heading"><h2 id="preset-active-heading">利用中のプリセット</h2><span className="helper-text">{activePresets.length}件</span></div>
      {activePresets.length === 0 ? <div className="empty-state">プリセットはまだありません。</div> : <div className="preset-card-list">{activePresets.map(presetCard)}</div>}
    </section>
    {archivedPresets.length > 0 ? <section className="panel preset-section" aria-labelledby="preset-archived-heading"><div className="panel-heading"><h2 id="preset-archived-heading">アーカイブ済み</h2></div><div className="preset-card-list">{archivedPresets.map(presetCard)}</div></section> : null}
  </div>;
}
