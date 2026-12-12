"use client";

import { FormEvent, useEffect, useMemo, useState } from "react";
import {
  getSettings,
  listCategories,
  listAllGroups,
  listPaymentMethods,
  listPayments,
  now,
  removePayment,
  savePayment,
  saveSettings,
  seedDefaultData,
  subscribeToLocalDataChanges,
  uuid,
} from "@/lib/db";
import { formatYen } from "@/lib/format";
import type { Category, Group, Payment, PaymentMethod, UserSettings } from "@/lib/types";
import { PaymentList } from "@/components/payment-list";
import { AmountInput } from "@/components/amount-input";
import { OfflineAwareLink } from "@/components/offline-aware-link";
import { Toast } from "@/components/toast";
import { warmOfflineRoutes } from "@/lib/pwa";
import { createPayment } from "@/lib/payment";
import { isPaymentVisible } from "@/lib/payment-search";

export default function HomePage() {
  const [methods, setMethods] = useState<PaymentMethod[]>([]);
  const [displayMethods, setDisplayMethods] = useState<PaymentMethod[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [settings, setSettings] = useState<UserSettings | null>(null);
  const [recent, setRecent] = useState<Payment[]>([]);
  const [amount, setAmount] = useState("");
  const [title, setTitle] = useState("");
  const [isSecret, setIsSecret] = useState(false);
  const [selectedMethodId, setSelectedMethodId] = useState("");
  const [selectedCategoryId, setSelectedCategoryId] = useState("");
  const [toast, setToast] = useState<{ message: string; payment?: Payment } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const currentGroup = useMemo(
    () => groups.find((group) => group.status === "active" && group.id === settings?.currentGroupId),
    [groups, settings?.currentGroupId],
  );

  async function refresh() {
    try {
      await seedDefaultData();
      const [nextMethods, nextDisplayMethods, nextGroups, nextCategories, nextSettings, nextPayments] = await Promise.all([
        listPaymentMethods(),
        listPaymentMethods(true),
        listAllGroups(),
        listCategories(true),
        getSettings(),
        listPayments(),
      ]);
      setMethods(nextMethods);
      setDisplayMethods(nextDisplayMethods);
      setGroups(nextGroups);
      setCategories(nextCategories);
      setSelectedCategoryId((current) => nextCategories.some((category) => category.id === current && category.isActive && !category.deletedAt) ? current : "");
      setSettings(nextSettings ?? null);
      setRecent(nextPayments.filter((payment) => isPaymentVisible(payment)).slice(0, 4));
      if (!selectedMethodId) {
        const remembered = window.localStorage.getItem("payment-log:last-method");
        setSelectedMethodId(remembered && nextMethods.some((method) => method.id === remembered) ? remembered : nextMethods[0]?.id ?? "");
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "データを読み込めませんでした。");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
    return subscribeToLocalDataChanges(() => void refresh());
  }, []);

  useEffect(() => {
    const clearToast = () => setToast(null);
    if (toast) {
      const timer = window.setTimeout(clearToast, 4500);
      return () => window.clearTimeout(timer);
    }
  }, [toast]);

  async function changeCurrentGroup(value: string) {
    if (!settings) return;
    const nextSettings = { ...settings, currentGroupId: value || null, updatedAt: now() };
    await saveSettings(nextSettings);
    setSettings(nextSettings);
    setToast({ message: value ? "Current Groupを変更しました" : "Current Groupを解除しました" });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const numericAmount = Number(amount);
    if (!Number.isSafeInteger(numericAmount) || numericAmount <= 0 || !selectedMethodId) {
      setToast({ message: "金額と支払い方法を入力してください" });
      return;
    }
    const timestamp = now();
    const payment = createPayment({
      id: uuid(),
      amount: numericAmount,
      paymentMethodId: selectedMethodId,
      title,
      currentGroupId: currentGroup?.id,
      categoryId: selectedCategoryId || null,
      timestamp,
      isSecret,
    });
    await savePayment(payment);
    window.localStorage.setItem("payment-log:last-method", selectedMethodId);
    if (!payment.isSecret) setRecent((items) => [payment, ...items].slice(0, 4));
    setAmount("");
    setTitle("");
    setIsSecret(false);
    setToast({ message: `${formatYen(numericAmount)}を登録しました`, payment });
    void warmOfflineRoutes([`/payments/${payment.id}`]);
  }

  async function undo() {
    if (!toast?.payment) return;
    await removePayment(toast.payment.id);
    setRecent((items) => items.filter((item) => item.id !== toast.payment?.id));
    setToast({ message: "登録を取り消しました" });
  }

  if (loading) return <div className="loading-state">準備しています…</div>;

  return (
    <div>
      <h1 className="visually-hidden">支払いを記録</h1>
      {error ? <div className="error-banner">{error}</div> : null}

      <div className="home-grid">
        <form className="entry-card" onSubmit={submit}>
          <div className="current-group-row">
            <span className="current-group-label">CURRENT GROUP</span>
            <select
              className="group-select"
              value={currentGroup?.id ?? ""}
              onChange={(event) => void changeCurrentGroup(event.target.value)}
              aria-label="Current Group"
            >
              <option value="">なし</option>
              {groups.filter((group) => group.status === "active").map((group) => <option value={group.id} key={group.id}>{group.name}</option>)}
            </select>
          </div>

          <div className="amount-wrap">
            <span className="currency">¥</span>
            <AmountInput
              className="amount-input"
              fitToWidth
              value={amount}
              onValueChange={setAmount}
              placeholder="0"
              aria-label="金額"
            />
          </div>

          <div className="field title-field">
            <label className="field-label" htmlFor="payment-title">名目（任意）</label>
            <input
              id="payment-title"
              className="text-input"
              value={title}
              onChange={(event) => setTitle(event.target.value.slice(0, 200))}
              placeholder="昼食、コンビニ、ホテル宿泊費…"
              maxLength={200}
            />
          </div>

          <div className="method-block">
            <p className="field-label">支払い方法</p>
            <div className="method-grid">
              {methods.map((method) => (
                <button
                  type="button"
                  key={method.id}
                  className={selectedMethodId === method.id ? "method-button selected" : "method-button"}
                  aria-pressed={selectedMethodId === method.id}
                  onClick={() => setSelectedMethodId(method.id)}
                >
                  {method.name}
                </button>
              ))}
            </div>
          </div>
          <label className="field entry-category-field" htmlFor="new-payment-category">
            <span className="field-label">カテゴリ（任意・グループとは別）</span>
            <select id="new-payment-category" className="select-input" value={selectedCategoryId} onChange={(event) => setSelectedCategoryId(event.target.value)}>
              <option value="">未分類</option>
              {categories.filter((category) => category.isActive && !category.deletedAt).map((category) => <option value={category.id} key={category.id}>{category.name}</option>)}
            </select>
          </label>
          <label className="secret-option" htmlFor="new-payment-secret">
            <input id="new-payment-secret" type="checkbox" checked={isSecret} onChange={(event) => setIsSecret(event.target.checked)} />
            <span>シークレット支払いとして登録</span>
          </label>
          <p className="helper-text secret-help">履歴では非表示。集計・同期・バックアップには含まれ、暗号化されません。</p>
          <button className="primary-button" type="submit" disabled={!amount || !selectedMethodId}>
            支払い登録
          </button>
          <p className="quick-hint">保存先はこの端末。オフラインでも記録できます。</p>
        </form>

        <aside className="side-stack">
          <section className="panel">
            <div className="panel-heading">
              <h2>最近の支払い</h2>
              <OfflineAwareLink className="text-link" href="/payments">すべて見る →</OfflineAwareLink>
            </div>
            <PaymentList payments={recent} paymentMethods={displayMethods} groups={groups} categories={categories} />
          </section>
          <section className="panel">
            <div className="panel-heading"><h2>整理するなら</h2></div>
            <p className="helper-text">旅行やイベントごとにCurrent Groupを設定すると、次の支払いに自動で付与されます。</p>
            <OfflineAwareLink className="secondary-button" href="/groups">グループを管理</OfflineAwareLink>
          </section>
          {currentGroup ? <div className="sync-note"><strong>{currentGroup.name}</strong> に支払いを記録中です。</div> : null}
        </aside>
      </div>
      {toast ? <Toast message={toast.message} action={toast.payment ? "元に戻す" : undefined} onAction={toast.payment ? () => void undo() : undefined} /> : null}
    </div>
  );
}
