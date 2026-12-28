"use client";

import { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import {
  executePaymentPreset,
  getSettings,
  listCategories,
  listAllGroups,
  listPaymentMethods,
  listPaymentPresets,
  listPayments,
  now,
  removePayment,
  savePayment,
  saveSettings,
  seedDefaultData,
  subscribeToLocalDataChanges,
  uuid,
} from "@/lib/db";
import { formatDateTimeInput, formatYen, parseJapanDateTimeInput } from "@/lib/format";
import type { Category, Group, Payment, PaymentMethod, PaymentPreset, UserSettings } from "@/lib/types";
import { PaymentList } from "@/components/payment-list";
import { AmountInput } from "@/components/amount-input";
import { OfflineAwareLink } from "@/components/offline-aware-link";
import { Toast } from "@/components/toast";
import { warmOfflineRoutes } from "@/lib/pwa";
import { comparePayments, createPayment } from "@/lib/payment";
import { resolveSelectedPaymentMethodId } from "@/lib/payment-method-selection";
import { createLatestRefresh } from "@/lib/latest-refresh";
import { presetExecutionError, resolvePresetItems } from "@/lib/payment-preset";
import { isPaymentVisible } from "@/lib/payment-search";
import { parsePaymentAmount } from "@/lib/payment-amount";

const PRESET_RUN_TOKEN_PREFIX = "payment-manager:preset-run:";

function presetRunToken(presetId: string) {
  try {
    const stored = window.sessionStorage.getItem(`${PRESET_RUN_TOKEN_PREFIX}${presetId}`);
    if (stored) return stored;
    const token = uuid();
    window.sessionStorage.setItem(`${PRESET_RUN_TOKEN_PREFIX}${presetId}`, token);
    return token;
  } catch {
    return uuid();
  }
}

function clearPresetRunToken(presetId: string) {
  try {
    window.sessionStorage.removeItem(`${PRESET_RUN_TOKEN_PREFIX}${presetId}`);
  } catch {
    // The in-memory execution guard still prevents double submission.
  }
}

export default function HomePage() {
  const [methods, setMethods] = useState<PaymentMethod[]>([]);
  const [displayMethods, setDisplayMethods] = useState<PaymentMethod[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [presets, setPresets] = useState<PaymentPreset[]>([]);
  const [settings, setSettings] = useState<UserSettings | null>(null);
  const [recent, setRecent] = useState<Payment[]>([]);
  const [amount, setAmount] = useState("");
  const [title, setTitle] = useState("");
  const [isSecret, setIsSecret] = useState(false);
  const [selectedMethodId, setSelectedMethodId] = useState("");
  const [selectedCategoryId, setSelectedCategoryId] = useState("");
  const [runPreset, setRunPreset] = useState<PaymentPreset | null>(null);
  const [runDateTime, setRunDateTime] = useState("");
  const [runAmounts, setRunAmounts] = useState<Record<string, string>>({});
  const [runIncluded, setRunIncluded] = useState<Record<string, boolean>>({});
  const [runExecutionId, setRunExecutionId] = useState("");
  const [runPanelSeq, setRunPanelSeq] = useState(0);
  const [presetBusy, setPresetBusy] = useState(false);
  const presetInFlight = useRef(false);
  const runPanelRef = useRef<HTMLElement | null>(null);
  const [toast, setToast] = useState<{ message: string; payment?: Payment } | null>(null);
  const [latestRefresh] = useState(createLatestRefresh);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const currentGroup = useMemo(
    () => groups.find((group) => group.status === "active" && group.id === settings?.currentGroupId),
    [groups, settings?.currentGroupId],
  );
  const numericAmount = parsePaymentAmount(amount);
  const runOverrides = useMemo(() => Object.fromEntries((runPreset?.items ?? []).map((item) => [
    item.id,
    {
      included: runIncluded[item.id] ?? true,
      amount: parsePaymentAmount(runAmounts[item.id] ?? "") ?? Number.NaN,
    },
  ])), [runPreset, runIncluded, runAmounts]);
  const resolvedRunItems = useMemo(
    () => runPreset ? resolvePresetItems(runPreset, { paymentMethods: displayMethods, groups, categories }, runOverrides) : [],
    [runPreset, displayMethods, groups, categories, runOverrides],
  );
  const runPaidAt = parseJapanDateTimeInput(runDateTime);
  const runValidationError = runPreset
    ? (!runPaidAt ? "登録日時を日本時間で入力してください。" : presetExecutionError(resolvedRunItems))
    : null;

  function refresh() {
    return latestRefresh.run(async () => {
      await seedDefaultData();
      return Promise.all([
        listPaymentMethods(),
        listPaymentMethods(true),
        listAllGroups(),
        listCategories(true),
        listPaymentPresets(),
        getSettings(),
        listPayments(),
      ]);
    }, ([nextMethods, nextDisplayMethods, nextGroups, nextCategories, nextPresets, nextSettings, nextPayments]) => {
      let remembered: string | null = null;
      try {
        remembered = window.localStorage.getItem("payment-log:last-method");
      } catch {
        // Storage is optional; the current or first active method still works.
      }
      setMethods(nextMethods);
      setDisplayMethods(nextDisplayMethods);
      setGroups(nextGroups);
      setCategories(nextCategories);
      setPresets(nextPresets);
      setRunPreset((current) => current ? nextPresets.find((preset) => preset.id === current.id) ?? null : null);
      setSelectedCategoryId((current) => nextCategories.some((category) => category.id === current && category.isActive && !category.deletedAt) ? current : "");
      setSettings(nextSettings ?? null);
      setRecent(nextPayments.filter((payment) => isPaymentVisible(payment)).slice(0, 4));
      setSelectedMethodId((current) => resolveSelectedPaymentMethodId(current, remembered, nextMethods));
    }, (cause) => {
      setError(cause instanceof Error ? cause.message : "データを読み込めませんでした。");
    }, () => setLoading(false));
  }

  useEffect(() => {
    void refresh();
    const unsubscribe = subscribeToLocalDataChanges(() => void refresh());
    return () => {
      unsubscribe();
      // Invalidate unfinished reads on unmount (including effect replays).
      latestRefresh.invalidate();
    };
  }, []);

  useEffect(() => {
    const clearToast = () => setToast(null);
    if (toast) {
      const timer = window.setTimeout(clearToast, 4500);
      return () => window.clearTimeout(timer);
    }
  }, [toast]);

  useEffect(() => {
    if (runPanelSeq === 0) return;
    const frame = window.requestAnimationFrame(() => {
      const panel = runPanelRef.current;
      panel?.scrollIntoView({ behavior: "smooth", block: "center" });
      panel?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [runPanelSeq]);

  async function changeCurrentGroup(value: string) {
    if (!settings) return;
    const nextSettings = { ...settings, currentGroupId: value || null, updatedAt: now() };
    await saveSettings(nextSettings);
    setSettings(nextSettings);
    setToast({ message: value ? "Current Groupを変更しました" : "Current Groupを解除しました" });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (numericAmount === null || !selectedMethodId) {
      setToast({ message: "0円以上の整数の金額と支払い方法を入力してください" });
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
    if (!payment.isSecret) setRecent((items) => [payment, ...items.filter((item) => item.id !== payment.id)].sort(comparePayments).slice(0, 4));
    setAmount("");
    setTitle("");
    setIsSecret(false);
    setToast({ message: `${formatYen(numericAmount)}を登録しました`, payment });
    void warmOfflineRoutes([`/payments/${payment.id}`]);
  }

  function openPresetRun(preset: PaymentPreset) {
    setRunPreset(preset);
    setRunDateTime(formatDateTimeInput(now()));
    setRunAmounts(Object.fromEntries(preset.items.map((item) => [item.id, String(item.amount)])));
    setRunIncluded(Object.fromEntries(preset.items.map((item) => [item.id, true])));
    setRunExecutionId(presetRunToken(preset.id));
    setRunPanelSeq((current) => current + 1);
    setError("");
  }

  async function performPresetRun(preset: PaymentPreset, items: typeof resolvedRunItems, executionId: string, paidAt?: string) {
    if (presetInFlight.current) return;
    presetInFlight.current = true;
    setPresetBusy(true);
    setError("");
    try {
      const timestamp = now();
      const payments = await executePaymentPreset({
        preset,
        items,
        executionId,
        paidAt: paidAt ?? timestamp,
        timestamp,
      });
      clearPresetRunToken(preset.id);
      await refresh();
      const total = payments.reduce((sum, payment) => sum + payment.amount, 0);
      payments.forEach((payment) => void warmOfflineRoutes([`/payments/${payment.id}`]));
      setToast({ message: `${preset.name}を${payments.length}件・${formatYen(total)}で登録しました` });
      setRunPreset(null);
      setRunExecutionId("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "プリセットを登録できませんでした。");
    } finally {
      presetInFlight.current = false;
      setPresetBusy(false);
    }
  }

  function quickRunPreset(preset: PaymentPreset) {
    if (presetInFlight.current) return;
    const items = resolvePresetItems(preset, { paymentMethods: displayMethods, groups, categories });
    const validation = presetExecutionError(items);
    if (validation || items.some((item) => item.included && item.warnings.length > 0)) {
      openPresetRun(preset);
      if (validation) setError(validation);
      return;
    }
    void performPresetRun(preset, items, presetRunToken(preset.id));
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

          <div className="preset-quick-block">
            <div className="preset-quick-heading">
              <span className="field-label">プリセット</span>
              <OfflineAwareLink className="text-link" href="/presets">{presets.length > 0 ? "管理" : "作成"} →</OfflineAwareLink>
            </div>
            {presets.length === 0 ? <p className="helper-text">複数明細をまとめて登録するプリセットを作成できます。</p> : <div className="preset-quick-list">
              {presets.map((preset) => <div className="preset-quick-row" key={preset.id}>
                <button className="preset-quick-button" type="button" disabled={presetBusy} onClick={() => quickRunPreset(preset)}>
                  <strong>{preset.name}</strong>
                  <span>{preset.items.length}件 · {formatYen(preset.items.reduce((sum, item) => sum + item.amount, 0))}</span>
                </button>
                <button className="small-button ghost" type="button" disabled={presetBusy} onClick={() => openPresetRun(preset)}>確認</button>
              </div>)}
            </div>}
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
              aria-invalid={amount !== "" && numericAmount === null}
            />
          </div>

          {amount !== "" && numericAmount === null ? <p className="field-error">金額は0円以上の有効な整数で入力してください。</p> : null}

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
          <button className="primary-button" type="submit" disabled={numericAmount === null || !selectedMethodId}>
            支払い登録
          </button>
          <p className="quick-hint">保存先はこの端末。オフラインでも記録できます。</p>
        </form>

        <aside className="side-stack">
          {runPreset ? <section className="panel preset-run-panel" ref={runPanelRef} tabIndex={-1} aria-labelledby="preset-run-heading">
            <div className="panel-heading"><h2 id="preset-run-heading">{runPreset.name}を登録</h2><button className="small-button" type="button" disabled={presetBusy} onClick={() => setRunPreset(null)}>閉じる</button></div>
            <label className="field" htmlFor="preset-run-date"><span className="field-label">登録日時（日本時間）</span><input id="preset-run-date" className="text-input" type="datetime-local" required value={runDateTime} disabled={presetBusy} onChange={(event) => setRunDateTime(event.target.value)} /></label>
            <ul className="preset-run-items">
              {resolvedRunItems.map((item) => <li className={item.included ? "preset-run-item" : "preset-run-item excluded"} key={item.itemId}>
                <label className="preset-run-toggle"><input type="checkbox" checked={item.included} disabled={presetBusy} onChange={(event) => setRunIncluded((current) => ({ ...current, [item.itemId]: event.target.checked }))} /><strong>{item.title || "名称未設定"}</strong></label>
                <input className="text-input preset-run-amount" inputMode="numeric" pattern="[0-9]*" aria-label={`${item.title}の今回の金額`} value={runAmounts[item.itemId] ?? ""} disabled={presetBusy || !item.included} onChange={(event) => setRunAmounts((current) => ({ ...current, [item.itemId]: event.target.value }))} />
                {item.warnings.map((warning) => <p className="helper-text preset-run-warning" key={warning}>{warning}</p>)}
                {item.error ? <p className="error-text preset-run-error">{item.error}</p> : null}
              </li>)}
            </ul>
            {runValidationError ? <p className="error-text" role="alert">{runValidationError}</p> : null}
            <p className="helper-text">保存済みのプリセット定義は変更されません。チェックを外した明細は登録されません。</p>
            <button className="primary-button" type="button" disabled={presetBusy || Boolean(runValidationError)} onClick={() => { if (runPaidAt) void performPresetRun(runPreset, resolvedRunItems, runExecutionId, runPaidAt); }}>{presetBusy ? "登録中…" : "この内容で登録"}</button>
          </section> : null}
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
