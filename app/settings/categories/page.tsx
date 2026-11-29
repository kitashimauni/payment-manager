"use client";

import { FormEvent, useEffect, useState } from "react";
import { listCategories, now, saveCategory, subscribeToLocalDataChanges, uuid } from "@/lib/db";
import type { Category } from "@/lib/types";
import { OfflineAwareLink } from "@/components/offline-aware-link";

export default function CategoriesPage() {
  const [categories, setCategories] = useState<Category[]>([]);
  const [newName, setNewName] = useState("");
  const [draftNames, setDraftNames] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  async function refresh() {
    try {
      setCategories(await listCategories(true));
      setLoading(false);
    } catch {
      setError("カテゴリを読み込めませんでした。");
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
    return subscribeToLocalDataChanges((change) => {
      if (change.kind === "categories") void refresh();
    });
  }, []);

  function validName(name: string, exceptId?: string) {
    const normalized = name.trim().toLocaleLowerCase("ja-JP");
    if (!normalized) return "カテゴリ名を入力してください。";
    if (categories.some((item) => item.id !== exceptId && !item.deletedAt && item.name.toLocaleLowerCase("ja-JP") === normalized)) {
      return "同じ名前のカテゴリがすでにあります。";
    }
    return "";
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const validationError = validName(newName);
    if (validationError) return setError(validationError);
    setBusy(true);
    setError("");
    setMessage("");
    const timestamp = now();
    try {
      await saveCategory({ id: uuid(), name: newName.trim(), isActive: true, createdAt: timestamp, updatedAt: timestamp, deletedAt: null });
      setNewName("");
      setMessage("カテゴリを追加しました。");
      await refresh();
    } catch {
      setError("カテゴリの追加に失敗しました。");
    } finally {
      setBusy(false);
    }
  }

  async function rename(category: Category) {
    if (busy) return;
    const name = (draftNames[category.id] ?? category.name).trim();
    const validationError = validName(name, category.id);
    if (validationError) return setError(validationError);
    if (name === category.name) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await saveCategory({ ...category, name, updatedAt: now() });
      setDraftNames((current) => {
        const next = { ...current };
        delete next[category.id];
        return next;
      });
      setMessage("カテゴリ名を変更しました。");
      await refresh();
    } catch {
      setError("カテゴリ名の保存に失敗しました。");
    } finally {
      setBusy(false);
    }
  }

  async function toggleActive(category: Category) {
    if (busy || category.deletedAt) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await saveCategory({ ...category, isActive: !category.isActive, updatedAt: now() });
      setMessage(category.isActive ? "カテゴリをアーカイブしました。過去の支払いとの関連は維持されます。" : "カテゴリを再表示しました。");
      await refresh();
    } catch {
      setError("カテゴリの状態を変更できませんでした。");
    } finally {
      setBusy(false);
    }
  }

  const active = categories.filter((category) => category.isActive && !category.deletedAt);
  const archived = categories.filter((category) => !category.isActive || category.deletedAt);

  function rows(items: Category[]) {
    return items.map((category) => {
      const editedName = draftNames[category.id] ?? category.name;
      const changed = editedName.trim() !== category.name;
      return <div className="category-row" key={category.id}>
        <label className="field" htmlFor={`category-name-${category.id}`}>
          <span className="field-label">カテゴリ名{!category.isActive || category.deletedAt ? "（アーカイブ済み）" : ""}</span>
          <input className="text-input" id={`category-name-${category.id}`} aria-label={`${category.name}の名前`} value={editedName} maxLength={80} disabled={busy || Boolean(category.deletedAt)} onChange={(event) => setDraftNames((current) => ({ ...current, [category.id]: event.target.value }))} />
        </label>
        <div className="category-actions">
          <button className="small-button" type="button" disabled={busy || !changed || !editedName.trim()} onClick={() => void rename(category)}>名前を保存</button>
          <button className="small-button" type="button" disabled={busy || Boolean(category.deletedAt)} onClick={() => void toggleActive(category)}>{category.isActive ? "アーカイブ" : "再表示"}</button>
        </div>
      </div>;
    });
  }

  return <div className="page-narrow">
    <OfflineAwareLink className="back-link" href="/settings">← 設定に戻る</OfflineAwareLink>
    <div className="page-header"><div><div className="eyebrow">Categories</div><h1>カテゴリの管理</h1><p className="lede">食費・交通費など、支出の種類を自由に作成できます。旅行などをまとめるグループとは別の分類です。</p></div></div>
    <section className="panel" aria-labelledby="new-category-heading">
      <h2 id="new-category-heading">カテゴリを追加</h2>
      <form className="group-add category-add" onSubmit={(event) => void create(event)}>
        <input className="text-input" aria-label="新しいカテゴリ名" placeholder="例：食費、交通費、日用品" value={newName} onChange={(event) => setNewName(event.target.value)} maxLength={80} disabled={busy} />
        <button className="secondary-button" type="submit" disabled={busy || !newName.trim()}>＋ 追加</button>
      </form>
      <p className="helper-text">分類は任意です。カテゴリを設定しない支払いは「未分類」として扱います。</p>
    </section>
    {error ? <p className="error-banner" role="alert">{error}</p> : null}
    {message ? <p className="method-success" role="status">{message}</p> : null}
    <section className="panel category-panel" aria-labelledby="active-category-heading">
      <div className="panel-heading"><h2 id="active-category-heading">利用中のカテゴリ</h2><span className="helper-text">{active.length}件</span></div>
      {loading ? <div className="loading-state">読み込んでいます…</div> : active.length ? <div className="category-list">{rows(active)}</div> : <div className="empty-state">カテゴリはまだありません。</div>}
    </section>
    {archived.length > 0 ? <section className="panel category-panel" aria-labelledby="archived-category-heading"><div className="panel-heading"><h2 id="archived-category-heading">アーカイブ済み</h2><span className="helper-text">{archived.length}件</span></div><div className="category-list">{rows(archived)}</div></section> : null}
    <p className="helper-text category-archive-note">アーカイブしても過去の支払い・検索・集計にはカテゴリ名が残ります。新しい支払いの選択候補からだけ外れ、いつでも再表示できます。</p>
  </div>;
}
