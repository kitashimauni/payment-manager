"use client";

import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  getPayment,
  executeRecurringPresetOccurrence,
  listPaymentPresets,
  listCategories,
  listAllGroups,
  listPaymentMethods,
  listPayments,
  listRecurringOccurrenceSkips,
  listRecurringPayments,
  now,
  savePayment,
  saveRecurringPayment,
  seedDefaultData,
  setRecurringOccurrenceSkipped,
  subscribeToLocalDataChanges,
  uuid,
} from "@/lib/db";
import { formatDateTimeInput, formatYen, parseJapanDateTimeInput } from "@/lib/format";
import { isSamePresetRevision, presetExecutionError, resolvePresetItems } from "@/lib/payment-preset";
import { isCivilDate, nextOccurrenceDate, occurrencesThrough, recurringPaymentId, todayInJapan } from "@/lib/recurring";
import { isPaymentVisible } from "@/lib/payment-search";
import { isPaymentAmount, parsePaymentAmount } from "@/lib/payment-amount";
import type { Category, Group, Payment, PaymentMethod, PaymentPreset, RecurringOccurrenceSkip, RecurringPayment, RecurringSchedule } from "@/lib/types";
import { OfflineAwareLink } from "@/components/offline-aware-link";
import { useSyncIdentity } from "@/components/sync-identity-provider";

type RuleDraft = {
  name: string;
  amount: string;
  amountType: RecurringPayment["amountType"];
  recordingMode: RecurringPayment["recordingMode"];
  presetId: string;
  paymentMethodId: string;
  groupId: string;
  categoryId: string;
  frequency: RecurringPayment["frequency"];
  interval: string;
  weekdays: number[];
  monthDay: string;
  startDate: string;
  endDate: string;
};

type DueOccurrence = { rule: RecurringPayment; date: string; paymentId: string };
type PresetOccurrenceConfirmation = DueOccurrence & { preset: PaymentPreset };

const frequencyNames: Record<RecurringPayment["frequency"], string> = {
  daily: "日",
  weekly: "週",
  monthly: "か月",
  yearly: "年",
};
const weekOrder = [1, 2, 3, 4, 5, 6, 0];
const dayNames = ["日", "月", "火", "水", "木", "金", "土"];

function draftSchedule(draft: RuleDraft): RecurringSchedule | null {
  const interval = Number(draft.interval);
  if (!Number.isInteger(interval) || interval < 1 || interval > 9999) return null;
  if (draft.frequency === "weekly" && draft.weekdays.length) {
    return { interval, weekdays: weekOrder.filter((day) => draft.weekdays.includes(day)) };
  }
  if (draft.frequency === "monthly" && draft.monthDay) {
    return { interval, monthDay: draft.monthDay === "last" ? "last" : Number(draft.monthDay) };
  }
  return { interval };
}

function scheduleLabel({ frequency, startDate, schedule }: Pick<RecurringPayment, "frequency" | "startDate" | "schedule">) {
  const interval = schedule?.interval ?? 1;
  const unit = frequencyNames[frequency];
  const cycle = interval === 1 ? `毎${frequency === "monthly" ? "月" : unit}` : `${interval}${unit}ごと`;
  if (frequency === "weekly") {
    const days = schedule?.weekdays ?? [new Date(startDate).getUTCDay()];
    return `${cycle}（${weekOrder.filter((day) => days.includes(day)).map((day) => dayNames[day]).join("・")}曜）`;
  }
  if (frequency === "monthly") {
    const day = schedule?.monthDay ?? Number(startDate.slice(-2));
    return `${cycle}（${day === "last" ? "月末" : `${day}日`}）`;
  }
  return cycle;
}

function dateBefore(date: string, offsetDays = 1) {
  return new Date(Date.parse(`${date}T00:00:00Z`) - offsetDays * 86_400_000).toISOString().slice(0, 10);
}

function newDraft(): RuleDraft {
  return {
    name: "",
    amount: "",
    amountType: "fixed",
    recordingMode: "automatic",
    presetId: "",
    paymentMethodId: "",
    groupId: "",
    categoryId: "",
    frequency: "monthly",
    interval: "1",
    weekdays: [],
    monthDay: "",
    startDate: todayInJapan(),
    endDate: "",
  };
}

function draftFromRule(rule: RecurringPayment): RuleDraft {
  return {
    name: rule.name,
    amount: rule.amount === null ? "" : String(rule.amount),
    amountType: rule.amountType,
    recordingMode: rule.recordingMode,
    presetId: rule.presetId ?? "",
    paymentMethodId: rule.paymentMethodId,
    groupId: rule.groupId ?? "",
    categoryId: rule.categoryId ?? "",
    frequency: rule.frequency,
    interval: String(rule.schedule?.interval ?? 1),
    weekdays: rule.schedule?.weekdays ?? [],
    monthDay: String(rule.schedule?.monthDay ?? ""),
    startDate: rule.startDate,
    endDate: rule.endDate ?? "",
  };
}

function formatDate(date: string) {
  return `${date.slice(0, 4)}年${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日`;
}

export default function RecurringPage() {
  const identity = useSyncIdentity();
  const [rules, setRules] = useState<RecurringPayment[]>([]);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [methods, setMethods] = useState<PaymentMethod[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [skips, setSkips] = useState<RecurringOccurrenceSkip[]>([]);
  const [presets, setPresets] = useState<PaymentPreset[]>([]);
  const [presetOccurrence, setPresetOccurrence] = useState<PresetOccurrenceConfirmation | null>(null);
  const [presetRunDateTime, setPresetRunDateTime] = useState("");
  const [presetRunIncluded, setPresetRunIncluded] = useState<Record<string, boolean>>({});
  const [presetRunAmounts, setPresetRunAmounts] = useState<Record<string, string>>({});
  const [handledOccurrenceIds, setHandledOccurrenceIds] = useState<Set<string>>(() => new Set());
  const [draft, setDraft] = useState<RuleDraft>(newDraft);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingUpdatedAt, setEditingUpdatedAt] = useState<string | null>(null);
  const [actualAmounts, setActualAmounts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const today = todayInJapan();

  useEffect(() => {
    if (!presetOccurrence) return;
    const frame = window.requestAnimationFrame(() =>
      document.getElementById("recurring-preset-run-heading")?.scrollIntoView({ behavior: "smooth", block: "start" }));
    return () => window.cancelAnimationFrame(frame);
  }, [presetOccurrence]);

  async function refresh() {
    try {
      await seedDefaultData();
      const [nextRules, nextPayments, nextMethods, nextGroups, nextCategories, nextSkips, nextPresets] = await Promise.all([
        listRecurringPayments(true),
        listPayments(true),
        listPaymentMethods(true),
        listAllGroups(),
        listCategories(true),
        listRecurringOccurrenceSkips(true),
        listPaymentPresets(true),
      ]);
      // Count tombstones as processed without a separate IndexedDB request per due date.
      const handled = new Set<string>();
      for (const payment of nextPayments) {
        if (payment.recurringPaymentId && payment.recurringOccurrenceDate) {
          // An imported or older Payment may have a different ID. Its
          // (rule, date) pair still identifies the processed occurrence.
          handled.add(`recurring:${payment.recurringPaymentId}:${payment.recurringOccurrenceDate}`);
        }
      }
      setHandledOccurrenceIds(handled);
      setRules(nextRules);
      setPayments(nextPayments.filter((payment) => !payment.deletedAt));
      setMethods(nextMethods);
      setGroups(nextGroups);
      setCategories(nextCategories);
      setSkips(nextSkips);
      setPresets(nextPresets);
      setDraft((current) => current.paymentMethodId ? current : { ...current, paymentMethodId: nextMethods.find((method) => method.isActive && !method.deletedAt)?.id ?? "" });
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "定期支払いを読み込めませんでした。");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
    return subscribeToLocalDataChanges((change) => {
      if (change.kind === "recurringPayments" || change.kind === "recurringOccurrenceSkips" || change.kind === "payments" || change.kind === "paymentMethods" || change.kind === "categories" || change.kind === "groups" || change.kind === "paymentPresets") {
        void refresh();
      }
    });
  }, []);

  const skippedKeys = useMemo(
    () => new Set(skips.filter((skip) => skip.isSkipped).map((skip) => `${skip.recurringPaymentId}:${skip.occurrenceDate}`)),
    [skips],
  );
  const due = useMemo<DueOccurrence[]>(() => {
    // Match the scheduler's 366-day window, including today.
    const cutoff = dateBefore(today, 365);
    return rules
      .filter((rule) => rule.isActive && !rule.deletedAt)
      .flatMap((rule) =>
        occurrencesThrough(rule, cutoff, today).map((date) => ({ rule, date, paymentId: recurringPaymentId(rule.id, date) })),
      )
      .filter((item) => !handledOccurrenceIds.has(item.paymentId) && !skippedKeys.has(`${item.rule.id}:${item.date}`))
      .sort((left, right) => left.date.localeCompare(right.date) || left.rule.name.localeCompare(right.rule.name, "ja"));
  }, [handledOccurrenceIds, rules, skippedKeys, today]);

  const existing = rules.find((rule) => rule.id === editingId);
  function previewAfter(ruleId?: string) {
    const processed = ruleId && (handledOccurrenceIds.has(recurringPaymentId(ruleId, today)) || skippedKeys.has(`${ruleId}:${today}`));
    return processed ? today : dateBefore(today);
  }

  const schedule = draftSchedule(draft);
  const validDates = isCivilDate(draft.startDate) && (!draft.endDate || (isCivilDate(draft.endDate) && draft.endDate >= draft.startDate));
  const preview = schedule && validDates ? {
    frequency: draft.frequency,
    startDate: draft.startDate,
    endDate: draft.endDate || null,
    schedule,
    isActive: true,
    deletedAt: null,
  } : null;
  const previewDate = preview && nextOccurrenceDate(preview, previewAfter(editingId ?? undefined));
  const selectableGroups = groups.filter((group) => group.status === "active" || group.id === existing?.groupId);
  const pendingConfirm = due.filter((item) => item.rule.recordingMode === "confirm");
  const pendingAutomatic = due.filter((item) => item.rule.recordingMode === "automatic");
  const skippedOccurrences = skips
    .filter((skip) => skip.isSkipped && !skip.recordedPaymentIds?.length && rules.some((rule) => rule.id === skip.recurringPaymentId && !rule.deletedAt))
    .sort((left, right) => right.occurrenceDate.localeCompare(left.occurrenceDate));
  const skippedVisible = skippedOccurrences.slice(0, 30);
  // Keep the exact preset shown when confirmation began. A sync refresh must never
  // silently add or replace lines in a confirmation already in progress.
  const selectedPreset = presetOccurrence?.preset;
  const currentPreset = presets.find((preset) => preset.id === selectedPreset?.id);
  const currentRule = rules.find((rule) => rule.id === presetOccurrence?.rule.id);
  const resolvedPresetItems = useMemo(() => selectedPreset ? resolvePresetItems(selectedPreset, {
    paymentMethods: methods, groups, categories,
  }, Object.fromEntries(selectedPreset.items.map((item) => [item.id, {
    included: presetRunIncluded[item.id] === true,
    amount: parsePaymentAmount(presetRunAmounts[item.id] ?? "") ?? Number.NaN,
  }]))) : [], [selectedPreset, methods, groups, categories, presetRunIncluded, presetRunAmounts]);
  const presetRunPaidAt = parseJapanDateTimeInput(presetRunDateTime);
  const presetRunError = !selectedPreset || !currentPreset || !currentPreset.isActive || currentPreset.deletedAt ||
    !isSamePresetRevision(currentPreset, selectedPreset)
    ? "プリセットが変更・停止されました。確認画面を閉じて、明細を確認し直してください。"
    : !currentRule || !currentRule.isActive || currentRule.deletedAt || currentRule.presetId !== selectedPreset.id ||
      currentRule.recordingMode !== "confirm" || currentRule.updatedAt !== presetOccurrence?.rule.updatedAt
      ? "定期ルールが変更されました。確認画面を閉じて、予定を確認し直してください。"
      : !presetRunPaidAt ? "登録日時を日本時間で指定してください。" : presetExecutionError(resolvedPresetItems);
  const recentRecorded = payments
    .filter((payment) => payment.recurringPaymentId && rules.some((rule) => rule.id === payment.recurringPaymentId) && isPaymentVisible(payment))
    .sort((left, right) => right.paidAt.localeCompare(left.paidAt))
    .slice(0, 8);

  function setField<K extends keyof RuleDraft>(key: K, value: RuleDraft[K]) {
    setDraft((current) => ({ ...current, [key]: value }));
  }

  function resetEditor() {
    setEditingId(null);
    setEditingUpdatedAt(null);
    setDraft({ ...newDraft(), paymentMethodId: methods.find((method) => method.isActive && !method.deletedAt)?.id ?? "" });
    setError("");
  }

  function startEditing(rule: RecurringPayment) {
    setEditingId(rule.id);
    setEditingUpdatedAt(rule.updatedAt);
    setDraft(draftFromRule(rule));
    setMessage("");
    setError("");
    document.getElementById("recurring-rule-editor")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const name = draft.name.trim();
    const amount = parsePaymentAmount(draft.amount);
    if (!name || name.length > 80) return setError("ルール名は1〜80文字で入力してください。");
    if (draft.amount !== "" && amount === null) return setError("金額は0円以上の有効な整数で入力してください。");
    if (draft.amountType === "fixed" && amount === null && !draft.presetId) return setError("固定額のルールには金額が必要です。");
    if (draft.presetId && (!presets.some((preset) => preset.id === draft.presetId && preset.isActive && !preset.deletedAt) || draft.recordingMode !== "confirm")) {
      return setError("利用可能なプリセットを選び、確認して記録にしてください。");
    }
    if (draft.amountType === "variable" && draft.recordingMode === "automatic") return setError("変動額は「確認して記録」を選んでください。");
    if (!draft.paymentMethodId || !methods.some((method) => method.id === draft.paymentMethodId)) return setError("支払い方法を選択してください。");
    if (!schedule) return setError("間隔は1〜9999の整数で入力してください。");
    if (!validDates) {
      return setError("開始日・終了日の指定を確認してください。");
    }
    if (draft.groupId && !selectableGroups.some((group) => group.id === draft.groupId)) {
      return setError("このグループは利用できません。グループを選び直してください。");
    }
    if (draft.categoryId && !categories.some((category) => category.id === draft.categoryId)) {
      return setError("カテゴリが見つかりません。");
    }
    if (existing?.recordingMode === "confirm" && draft.recordingMode === "automatic" &&
      !window.confirm("このルールを自動記録に変更しますか？\n未記録の過去予定回はschedulerが最大366日分まとめて記録する可能性があります。")) {
      return;
    }
    const timestamp = now();
    const rule: RecurringPayment = {
      id: existing?.id ?? uuid(),
      name,
      amount: draft.presetId ? null : amount,
      amountType: draft.presetId ? "variable" : draft.amountType,
      recordingMode: draft.presetId ? "confirm" : draft.recordingMode,
      presetId: draft.presetId || null,
      paymentMethodId: draft.paymentMethodId,
      groupId: draft.groupId || null,
      categoryId: draft.categoryId || null,
      frequency: draft.frequency,
      schedule,
      startDate: draft.startDate,
      endDate: draft.endDate || null,
      isActive: existing?.isActive ?? true,
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
      deletedAt: null,
    };
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await saveRecurringPayment(rule, existing ? editingUpdatedAt ?? existing.updatedAt : undefined);
      await refresh();
      resetEditor();
      setMessage(existing ? "定期支払いルールを更新しました。" : "定期支払いルールを追加しました。");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "ルールを保存できませんでした。");
    } finally {
      setBusy(false);
    }
  }

  async function toggleRule(rule: RecurringPayment) {
    if (busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await saveRecurringPayment({ ...rule, isActive: !rule.isActive, updatedAt: now() }, rule.updatedAt);
      await refresh();
      if (editingId === rule.id) resetEditor();
      setMessage(rule.isActive ? "ルールを停止しました。過去の支払いは残ります。" : "ルールを再開しました。");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "ルールの状態を変更できませんでした。");
    } finally {
      setBusy(false);
    }
  }

  async function recordOccurrence(item: DueOccurrence, actualAmount?: string) {
    if (busy) return;
    const amount = item.rule.amountType === "fixed" ? item.rule.amount : parsePaymentAmount(actualAmount ?? "");
    if (!isPaymentAmount(amount)) {
      return setError("今回の実際の支払金額を0円以上の有効な整数で入力してください。");
    }
    if (!item.rule.isActive || item.rule.deletedAt) return setError("停止中のルールからは記録できません。");
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const existing = await getPayment(item.paymentId);
      if (existing) throw new Error("この予定回は記録済みです。削除済みの履歴も再作成できません。");
      const timestamp = now();
      await savePayment({
        id: item.paymentId,
        amount,
        paymentMethodId: item.rule.paymentMethodId,
        title: item.rule.name,
        groupId: groups.find((group) => group.id === item.rule.groupId && group.status === "active")?.id ?? null,
        categoryId: item.rule.categoryId,
        isSecret: false,
        paidAt: new Date(`${item.date}T00:00:00.000+09:00`).toISOString(),
        recurringPaymentId: item.rule.id,
        recurringOccurrenceDate: item.date,
        createdAt: timestamp,
        updatedAt: timestamp,
        deletedAt: null,
      });
      setActualAmounts((current) => {
        const next = { ...current };
        delete next[item.paymentId];
        return next;
      });
      await refresh();
      setMessage(`${formatDate(item.date)}の「${item.rule.name}」を${formatYen(amount)}で記録しました。`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "支払いを記録できませんでした。");
    } finally {
      setBusy(false);
    }
  }

  function openPresetOccurrence(item: DueOccurrence) {
    const preset = presets.find((candidate) => candidate.id === item.rule.presetId);
    if (!preset || !preset.isActive || preset.deletedAt) {
      setError("このルールのプリセットは利用できません。ルールを編集してください。");
      return;
    }
    setPresetOccurrence({ ...item, preset });
    setPresetRunDateTime(`${item.date}T${formatDateTimeInput(now()).slice(11)}`);
    setPresetRunIncluded(Object.fromEntries(preset.items.map((entry) => [entry.id, true])));
    setPresetRunAmounts(Object.fromEntries(preset.items.map((entry) => [entry.id, String(entry.amount)])));
    setError("");
    setMessage("");
  }

  async function recordPresetOccurrence() {
    if (busy || !presetOccurrence || !selectedPreset || presetRunError || !presetRunPaidAt) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const saved = await executeRecurringPresetOccurrence({
        rule: presetOccurrence.rule, preset: selectedPreset,
        items: resolvedPresetItems, occurrenceDate: presetOccurrence.date,
        paidAt: presetRunPaidAt, timestamp: now(),
      });
      setPresetOccurrence(null);
      await refresh();
      setMessage(`${formatDate(presetOccurrence.date)}の「${presetOccurrence.rule.name}」を${saved.length}明細で記録しました。`);
    } catch (cause) {
      // Another tab can update IndexedDB without notifying this page. The
      // transaction checks the captured revision; reload it after a rejection.
      await refresh();
      setError(cause instanceof Error ? cause.message : "プリセットの予定回を記録できませんでした。");
    } finally {
      setBusy(false);
    }
  }

  async function toggleOccurrenceSkip(item: DueOccurrence, skipped: boolean) {
    if (busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await setRecurringOccurrenceSkipped(item.rule.id, item.date, skipped);
      await refresh();
      setMessage(skipped
        ? `${formatDate(item.date)}の「${item.rule.name}」をスキップしました。`
        : `${formatDate(item.date)}の「${item.rule.name}」のスキップを取り消しました。`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "予定回の状態を変更できませんでした。");
    } finally {
      setBusy(false);
    }
  }

  function ruleCards(items: RecurringPayment[]) {
    return items.map((rule) => {
      const next = nextOccurrenceDate(rule, previewAfter(rule.id));
      const method = methods.find((item) => item.id === rule.paymentMethodId);
      const group = groups.find((item) => item.id === rule.groupId);
      const category = categories.find((item) => item.id === rule.categoryId);
      return <article className={rule.isActive && !rule.deletedAt ? "recurring-rule" : "recurring-rule recurring-rule-archived"} key={rule.id}>
        <div className="recurring-rule-main">
          <div className="recurring-rule-titles">
            <h3>{rule.name}</h3>
            <span className={rule.amountType === "fixed" ? "tag" : "tag recurring-variable-tag"}>{rule.presetId ? "プリセット" : rule.amountType === "fixed" ? "固定額" : "変動額"}</span>
            <span className={rule.recordingMode === "automatic" ? "tag" : "tag recurring-confirm-tag"}>{rule.recordingMode === "automatic" ? "自動記録" : "確認して記録"}</span>
            {!rule.isActive || rule.deletedAt ? <span className="tag recurring-stopped-tag">{rule.deletedAt ? "削除済み" : "停止中"}</span> : null}
          </div>
          <strong className="recurring-rule-price">{rule.presetId ? `プリセット：${presets.find((preset) => preset.id === rule.presetId)?.name ?? "利用不可"}` : rule.amountType === "fixed" ? formatYen(rule.amount ?? 0) : rule.amount !== null ? `見込み ${formatYen(rule.amount)}` : "金額は都度入力"}</strong>
        </div>
        <dl className="recurring-rule-details">
          <div><dt>周期</dt><dd>{scheduleLabel(rule)}</dd></div>
          <div><dt>次回予定</dt><dd>{next ? formatDate(next) : rule.isActive && !rule.deletedAt ? "予定なし" : "停止中"}</dd></div>
          <div><dt>支払い方法</dt><dd>{rule.presetId ? "各プリセット明細で指定" : <>{method?.name ?? "不明"}{method && (!method.isActive || method.deletedAt) ? "（アーカイブ済み）" : ""}</>}</dd></div>
          <div><dt>グループ</dt><dd>{rule.presetId ? "各プリセット明細で指定" : rule.groupId ? group?.name ?? "削除済み・新規記録はグループなし" : "なし"}{group?.status === "archived" ? "（アーカイブ済み・新規記録はグループなし）" : ""}</dd></div>
          <div><dt>カテゴリ</dt><dd>{rule.presetId ? "各プリセット明細で指定" : rule.categoryId ? category?.name ?? "不明" : "未分類"}</dd></div>
          <div><dt>開始・終了</dt><dd>{formatDate(rule.startDate)}〜{rule.endDate ? formatDate(rule.endDate) : "終了なし"}</dd></div>
        </dl>
        <div className="recurring-rule-actions">
          <button className="small-button" type="button" disabled={busy || Boolean(rule.deletedAt)} onClick={() => startEditing(rule)}>編集</button>
          {rule.deletedAt ? <span className="helper-text">削除済みルールは再開できません。</span> : <button className="small-button ghost" type="button" disabled={busy} onClick={() => void toggleRule(rule)}>{rule.isActive ? "停止する" : "再開する"}</button>}
        </div>
      </article>;
    });
  }

  return <div className="page-narrow recurring-page">
    <OfflineAwareLink className="back-link" href="/settings">← 設定に戻る</OfflineAwareLink>
    <div className="page-header"><div><div className="eyebrow">Recurring payments</div><h1>定期支払い</h1><p className="lede">日・週・月・年ごとに支払い予定を管理します。固定額は自動記録も選べます。変動額は実額を確認して記録します。</p></div></div>

    {identity.status !== "authenticated" ? <div className="recurring-connection-note" role="note">
      <strong>{identity.status === "local-only" ? "ローカル専用モードでは自動記録されません。" : "サーバー同期が未接続です。"}</strong>
      <p>固定額の自動記録にはサーバー同期とschedulerが必要です。ここでルールを作成・保存することはでき、未記録の予定は下から手動で記録できます。</p>
    </div> : <p className="recurring-connection-note recurring-connection-ready">固定額はサーバー側で予定日に通常の支払いとして記録されます。これは決済完了の確認ではありません。</p>}

    {error ? <div className="error-banner" role="alert">{error}</div> : null}
    {message ? <p className="method-success" role="status">{message}</p> : null}

    <section className="panel recurring-editor-panel" aria-labelledby="recurring-rule-editor">
      <div className="panel-heading"><h2 id="recurring-rule-editor">{editingId ? "定期支払いルールを編集" : "定期支払いルールを追加"}</h2>{editingId ? <button className="small-button" type="button" onClick={resetEditor}>編集をやめる</button> : null}</div>
      <form className="recurring-form" onSubmit={(event) => void submit(event)}>
        <label className="field" htmlFor="recurring-name"><span className="field-label">名称</span><input id="recurring-name" className="text-input" value={draft.name} onChange={(event) => setField("name", event.target.value.slice(0, 80))} maxLength={80} placeholder="例：家賃、携帯料金" required disabled={busy} /></label>
        <label className="field" htmlFor="recurring-preset"><span className="field-label">支払いプリセット（任意）</span>
          <select id="recurring-preset" className="select-input" value={draft.presetId} disabled={busy}
            onChange={(event) => setDraft((current) => ({
              ...current, presetId: event.target.value, amount: "",
              amountType: event.target.value ? "variable" : "fixed", recordingMode: "confirm",
            }))}>
            <option value="">使用しない（単一の支払い）</option>
            {presets.filter((preset) => (preset.isActive && !preset.deletedAt) || preset.id === draft.presetId)
              .map((preset) => <option key={preset.id} value={preset.id}>{preset.name}{!preset.isActive || preset.deletedAt ? "（停止中）" : ""}</option>)}
          </select>
        </label>
        {draft.presetId ? <p className="helper-text">プリセットの明細ごとに金額・支払い方法を設定します。定期予定では確認後にまとめて記録します。</p> : null}
        {!draft.presetId ? <div className="recurring-form-grid">
          <label className="field" htmlFor="recurring-amount-type"><span className="field-label">金額の区分</span><select id="recurring-amount-type" className="select-input" value={draft.amountType} onChange={(event) => { const amountType = event.target.value as RuleDraft["amountType"]; setDraft((current) => ({ ...current, amountType, recordingMode: amountType === "variable" ? "confirm" : current.recordingMode })); }} disabled={busy}><option value="fixed">固定額</option><option value="variable">変動額</option></select></label>
          <label className="field" htmlFor="recurring-amount"><span className="field-label">{draft.amountType === "fixed" ? "毎回の金額（円）" : "見込み額（円・任意）"}</span><input id="recurring-amount" className="text-input" type="text" inputMode="numeric" pattern="[0-9]*" value={draft.amount} onChange={(event) => setField("amount", event.target.value)} placeholder={draft.amountType === "fixed" ? "例：980" : "変動する場合は空欄でも可"} required={draft.amountType === "fixed"} disabled={busy} /></label>
        </div> : null}
        <p className="helper-text recurring-mode-help">{draft.presetId ? "選んだプリセットの明細を予定日に確認して記録します。記録しない日はスキップできます。" : draft.recordingMode === "automatic" ? "固定額を予定日にサーバーで自動記録します。実際の決済の有無は確認しません。" : "予定日に候補を表示し、記録またはスキップするまでPaymentは作成しません。変動額は実額を入力して記録します。"}</p>
        <div className="recurring-form-grid">
          {!draft.presetId ? <label className="field" htmlFor="recurring-payment-method"><span className="field-label">支払い方法</span><select id="recurring-payment-method" className="select-input" value={draft.paymentMethodId} onChange={(event) => setField("paymentMethodId", event.target.value)} required disabled={busy}><option value="">選択してください</option>{methods.filter((method) => method.isActive && !method.deletedAt || method.id === draft.paymentMethodId).map((method) => <option value={method.id} key={method.id}>{method.name}{!method.isActive || method.deletedAt ? "（アーカイブ済み）" : ""}</option>)}</select></label> : null}
          <label className="field" htmlFor="recurring-recording-mode"><span className="field-label">記録方式</span><select id="recurring-recording-mode" className="select-input" value={draft.recordingMode} onChange={(event) => setField("recordingMode", event.target.value as RuleDraft["recordingMode"])} disabled={busy || Boolean(draft.presetId)}><option value="automatic" disabled={draft.amountType === "variable" || Boolean(draft.presetId)}>自動記録</option><option value="confirm">確認して記録</option></select></label>
        </div>
        {!draft.presetId ? <div className="recurring-form-grid">
          <label className="field" htmlFor="recurring-group"><span className="field-label">グループ（任意）</span><select id="recurring-group" className="select-input" value={draft.groupId} onChange={(event) => setField("groupId", event.target.value)} disabled={busy}><option value="">なし</option>{selectableGroups.map((group) => <option value={group.id} key={group.id}>{group.name}{group.status === "archived" ? "（アーカイブ済み・新規記録はグループなし）" : ""}</option>)}{draft.groupId && !selectableGroups.some((group) => group.id === draft.groupId) ? <option value={draft.groupId}>利用不可（グループを選び直してください）</option> : null}</select></label>
          <label className="field" htmlFor="recurring-category"><span className="field-label">カテゴリ（任意）</span><select id="recurring-category" className="select-input" value={draft.categoryId} onChange={(event) => setField("categoryId", event.target.value)} disabled={busy}><option value="">未分類</option>{categories.filter((category) => category.isActive && !category.deletedAt || category.id === draft.categoryId).map((category) => <option value={category.id} key={category.id}>{category.name}{!category.isActive || category.deletedAt ? "（アーカイブ済み）" : ""}</option>)}</select></label>
        </div> : null}
        <div className="recurring-form-grid">
          <label className="field" htmlFor="recurring-start-date"><span className="field-label">開始日</span><input id="recurring-start-date" className="text-input" type="date" value={draft.startDate} onChange={(event) => setField("startDate", event.target.value)} required disabled={busy} /></label>
          <label className="field" htmlFor="recurring-end-date"><span className="field-label">終了日（任意）</span><input id="recurring-end-date" className="text-input" type="date" min={draft.startDate} value={draft.endDate} onChange={(event) => setField("endDate", event.target.value)} disabled={busy} /></label>
        </div>
        <div className="recurring-cycle">
          <label className="field" htmlFor="recurring-interval">
            <span className="field-label">繰り返し間隔</span>
            <input id="recurring-interval" className="text-input" type="number" inputMode="numeric" min="1" max="9999" step="1"
              value={draft.interval} onChange={(event) => setField("interval", event.target.value)} required disabled={busy} />
          </label>
          <label className="field" htmlFor="recurring-frequency">
            <span className="field-label">周期</span>
            <select id="recurring-frequency" className="select-input" value={draft.frequency}
              onChange={(event) => setField("frequency", event.target.value as RuleDraft["frequency"])} disabled={busy}>
              {Object.entries(frequencyNames).map(([value, unit]) => <option key={value} value={value}>{unit}ごと</option>)}
            </select>
          </label>
        </div>
        {draft.frequency === "weekly" ? <>
          <div className="field" role="group" aria-labelledby="recurring-weekdays">
            <span className="field-label" id="recurring-weekdays">曜日（複数選択可）</span>
            <div className="recurring-weekdays">
              {weekOrder.map((day) => {
                const selected = draft.weekdays.includes(day);
                return <button key={day} type="button" disabled={busy} aria-label={`${dayNames[day]}曜日`} aria-pressed={selected}
                  onClick={() => setField("weekdays", selected ? draft.weekdays.filter((item) => item !== day) : [...draft.weekdays, day])}>
                  {dayNames[day]}
                </button>;
              })}
            </div>
          </div>
          <p className="helper-text recurring-mode-help">未選択の場合は開始日と同じ曜日です。月曜始まりで、開始日を含む週から数えます。</p>
        </> : null}
        {draft.frequency === "monthly" ? <label className="field" htmlFor="recurring-month-day">
          <span className="field-label">月の予定日</span>
          <select id="recurring-month-day" className="select-input" value={draft.monthDay}
            onChange={(event) => setField("monthDay", event.target.value)} disabled={busy}>
            <option value="">開始日と同じ日</option>
            <option value="last">月末</option>
            {Array.from({ length: 31 }, (_, index) => <option key={index} value={index + 1}>{index + 1}日</option>)}
          </select>
        </label> : null}
        {draft.frequency === "monthly" || draft.frequency === "yearly" ? <p className="helper-text recurring-mode-help">
          {draft.frequency === "monthly" ? "指定日がない月だけ末日に繰り上げます。月末を選ぶと常にその月の最終日です。" : "開始日と同じ月日です。2月29日は平年のみ2月28日になります。"}
        </p> : null}
        <div className="recurring-preview" aria-live="polite">
          {loading ? "予定を確認しています…" : preview ? <>
            <span>{scheduleLabel(preview)}</span>
            <strong>{existing?.isActive === false ? "再開時の次回予定" : "次回予定"}（日本時間）　{previewDate ? formatDate(previewDate) : "予定なし"}</strong>
          </> : schedule ? "開始日・終了日の指定を確認してください。" : "間隔は1〜9999の整数で入力してください。"}
        </div>
        {editingId || (draft.startDate < today && draft.recordingMode === "automatic") ? <p className="helper-text recurring-mode-help">
          {editingId ? "変更後の条件で過去の未処理分も再計算します。記録済み・スキップ済みの日付はそのままです。" : null}
          {draft.startDate < today && draft.recordingMode === "automatic" ? "直近366日分の未処理の予定が自動で記録される場合があります。" : null}
        </p> : null}
        <button className="primary-button recurring-save" type="submit" disabled={busy}>{busy ? "保存中…" : editingId ? "ルールを更新" : "ルールを追加"}</button>
      </form>
    </section>

    <section className="panel recurring-section" aria-labelledby="recurring-active-heading">
      <div className="panel-heading"><h2 id="recurring-active-heading">利用中のルール</h2><span className="helper-text">{rules.filter((rule) => rule.isActive && !rule.deletedAt).length}件</span></div>
      {loading ? <div className="loading-state">ルールを読み込んでいます…</div> : rules.some((rule) => rule.isActive && !rule.deletedAt) ? <div className="recurring-rule-list">{ruleCards(rules.filter((rule) => rule.isActive && !rule.deletedAt))}</div> : <div className="empty-state">定期支払いルールはまだありません。</div>}
    </section>
    {rules.some((rule) => !rule.isActive || rule.deletedAt) ? <section className="panel recurring-section" aria-labelledby="recurring-stopped-heading"><div className="panel-heading"><h2 id="recurring-stopped-heading">停止中のルール</h2></div><div className="recurring-rule-list">{ruleCards(rules.filter((rule) => !rule.isActive || rule.deletedAt))}</div></section> : null}

    <section className="panel recurring-section" aria-labelledby="recurring-pending-heading">
      <div className="panel-heading"><h2 id="recurring-pending-heading">確認待ちの予定</h2><span className="helper-text">{pendingConfirm.length}件</span></div>
      <p className="helper-text">記録するまでPaymentは作成されません。スキップした回は未確認に戻らず、schedulerも記録しません。</p>
      {pendingConfirm.length === 0 ? <div className="empty-state">確認待ちの予定はありません。</div> : <div className="recurring-occurrence-list">{pendingConfirm.slice(0, 30).map((item) => <article className="recurring-occurrence" key={item.paymentId}>
        <div><strong>{item.rule.name}</strong><span className="helper-text">{formatDate(item.date)}　{scheduleLabel(item.rule)}{item.rule.amountType === "fixed" ? ` · ${formatYen(item.rule.amount ?? 0)}` : item.rule.amount !== null ? ` · 見込み ${formatYen(item.rule.amount)}` : ""}</span></div>
        <div className="recurring-occurrence-actions">
          {item.rule.presetId ? <button className="secondary-button" type="button" disabled={busy} onClick={() => openPresetOccurrence(item)}>明細を確認して記録</button> : item.rule.amountType === "variable" ? <form className="recurring-record-form" onSubmit={(event) => { event.preventDefault(); void recordOccurrence(item, actualAmounts[item.paymentId]); }}>
            <input className="text-input" aria-label={`${item.rule.name} ${item.date} の実額`} inputMode="numeric" type="text" pattern="[0-9]*" placeholder="実際の金額（円）" required disabled={busy} value={actualAmounts[item.paymentId] ?? ""} onChange={(event) => setActualAmounts((current) => ({ ...current, [item.paymentId]: event.target.value }))} />
            <button className="secondary-button" disabled={busy || parsePaymentAmount(actualAmounts[item.paymentId] ?? "") === null} type="submit">金額を確認して記録</button>
          </form> : <button type="button" className="secondary-button" disabled={busy} onClick={() => void recordOccurrence(item)}>記録する</button>}
          <button type="button" className="small-button ghost" disabled={busy} onClick={() => void toggleOccurrenceSkip(item, true)}>スキップ</button>
        </div>
      </article>)}</div>}
      {pendingConfirm.length > 30 ? <p className="helper-text recurring-more">古い予定から30件を表示しています。</p> : null}
    </section>

    {presetOccurrence ? <section className="panel recurring-section" aria-labelledby="recurring-preset-run-heading">
      <div className="panel-heading"><h2 id="recurring-preset-run-heading">{presetOccurrence.rule.name} の明細を確認</h2>
        <button type="button" className="small-button" disabled={busy} onClick={() => setPresetOccurrence(null)}>閉じる</button>
      </div>
      <label className="field" htmlFor="recurring-preset-paid-at"><span className="field-label">支払い日時（日本時間）</span>
        <input id="recurring-preset-paid-at" className="text-input" type="datetime-local" value={presetRunDateTime}
          onChange={(event) => setPresetRunDateTime(event.target.value)} disabled={busy} required />
      </label>
      <p className="helper-text">予定日：{formatDate(presetOccurrence.date)}。同じ予定回は1度だけ記録できます。臨時実行は記録画面のプリセットから行えます。</p>
      {selectedPreset ? <ul className="preset-run-items">
        {resolvedPresetItems.map((item) => <li className="preset-run-item" key={item.itemId}>
          <label className="preset-run-toggle"><input type="checkbox" checked={item.included} disabled={busy}
            onChange={(event) => setPresetRunIncluded((previous) => ({ ...previous, [item.itemId]: event.target.checked }))} />
            <strong>{item.title}</strong></label>
          <input className="text-input" inputMode="numeric" type="text" pattern="[0-9]*"
            aria-label={`${item.title} の今回の金額`} value={presetRunAmounts[item.itemId] ?? ""}
            disabled={busy || !item.included} onChange={(event) => setPresetRunAmounts((previous) => ({
              ...previous, [item.itemId]: event.target.value,
            }))} />
          {item.error ? <span className="error-text">{item.error}</span> : null}
          {item.warnings.map((warning) => <span className="helper-text" key={warning}>{warning}</span>)}
        </li>)}
      </ul> : null}
      {presetRunError ? <p role="alert" className="error-text">{presetRunError}</p> : null}
      <button type="button" className="primary-button" disabled={busy || Boolean(presetRunError)}
        onClick={() => void recordPresetOccurrence()}>{busy ? "登録中…" : "この明細で予定回を記録"}</button>
    </section> : null}

    <section className="panel recurring-section" aria-labelledby="recurring-fixed-heading">
      <div className="panel-heading"><h2 id="recurring-fixed-heading">自動記録の未反映</h2><span className="helper-text">{pendingAutomatic.length}件</span></div>
      <p className="helper-text">自動記録の固定額はサーバーが予定日に記録します。未反映があるときは同期を確認してください。ローカル専用・オフラインでは手動記録もできます。</p>
      {pendingAutomatic.length > 15 ? <p className="helper-text recurring-more">古い予定から15件を表示しています。</p> : null}
      {pendingAutomatic.length > 0 ? <div className="recurring-occurrence-list">{pendingAutomatic.slice(0, 15).map((item) => <div className="recurring-occurrence" key={item.paymentId}><div><strong>{item.rule.name}</strong><span className="helper-text">{formatDate(item.date)}　{formatYen(item.rule.amount ?? 0)}</span></div><button type="button" className="small-button" disabled={busy} onClick={() => void recordOccurrence(item)}>手動で記録</button></div>)}</div> : <div className="empty-state">未反映の自動記録予定はありません。</div>}
    </section>

    {skippedOccurrences.length > 0 ? <section className="panel recurring-section" aria-labelledby="recurring-skipped-heading">
      <div className="panel-heading"><h2 id="recurring-skipped-heading">スキップ済み</h2><span className="helper-text">{skippedOccurrences.length}件</span></div>
      <p className="helper-text">スキップした回は支払いを作成しません。取り消した場合は現在のルールに該当する回だけが再び記録対象になります。</p>
      <div className="recurring-occurrence-list">{skippedVisible.map((skip) => {
        const rule = rules.find((candidate) => candidate.id === skip.recurringPaymentId);
        if (!rule) return null;
        return <div className="recurring-occurrence" key={skip.id}><div><strong>{rule.name}</strong><span className="helper-text">{formatDate(skip.occurrenceDate)}　スキップ済み</span></div><button type="button" className="small-button ghost" disabled={busy} onClick={() => void toggleOccurrenceSkip({ rule, date: skip.occurrenceDate, paymentId: recurringPaymentId(rule.id, skip.occurrenceDate) }, false)}>スキップを取り消す</button></div>;
      })}</div>
      {skippedOccurrences.length > 30 ? <p className="helper-text recurring-more">直近の30件を表示しています。</p> : null}
    </section> : null}

    {recentRecorded.length > 0 ? <section className="panel recurring-section" aria-labelledby="recurring-recorded-heading">
      <div className="panel-heading"><h2 id="recurring-recorded-heading">最近記録した予定回</h2></div>
      <div className="recurring-recorded">{recentRecorded.map((payment) => <div className="recurring-recorded-row" key={payment.id}><OfflineAwareLink className="text-link" href={`/payments/${payment.id}`}>{payment.title || "支払い"}</OfflineAwareLink><span>{payment.recurringOccurrenceDate ? formatDate(payment.recurringOccurrenceDate) : ""}</span><strong>{formatYen(payment.amount)}</strong></div>)}</div>
    </section> : null}
    <p className="helper-text recurring-footer">予定の補完は直近366日が対象です。一度記録・スキップした予定回は、支払いを編集・削除しても自動再生成しません。</p>
  </div>;
}
