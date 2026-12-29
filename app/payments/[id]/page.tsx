"use client";

import { useParams, useRouter } from "next/navigation";
import { FormEvent, useEffect, useRef, useState } from "react";
import { formatDateTimeInput, parseJapanDateTimeInput } from "@/lib/format";
import { getPayment, listCategories, listAllGroups, listPaymentMethods, now, removePayment, savePayment, seedDefaultData, subscribeToLocalDataChanges, type LocalDataChange } from "@/lib/db";
import type { Category, Group, Payment, PaymentMethod } from "@/lib/types";
import { Toast } from "@/components/toast";
import { AmountInput } from "@/components/amount-input";
import { OfflineAwareLink } from "@/components/offline-aware-link";
import { warmOfflineRoutes } from "@/lib/pwa";
import { parsePaymentAmount } from "@/lib/payment-amount";

export default function PaymentDetailPage() {
  const params = useParams<{ id: string }>();
  // Composite recurring-payment IDs include reserved URL characters. Resolve
  // the original IndexedDB key even when the router retains URL escaping.
  const paymentId = decodeURIComponent(params.id);
  const router = useRouter();
  const [payment, setPayment] = useState<Payment | null>(null);
  const [methods, setMethods] = useState<PaymentMethod[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [amount, setAmount] = useState("");
  const [title, setTitle] = useState("");
  const [methodId, setMethodId] = useState("");
  const [groupId, setGroupId] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [paidAt, setPaidAt] = useState("");
  const [isSecret, setIsSecret] = useState(false);
  const [toast, setToast] = useState("");
  const [loading, setLoading] = useState(true);
  const formDirtyRef = useRef(false);

  const numericAmount = parsePaymentAmount(amount);
  formDirtyRef.current = payment
    ? numericAmount !== payment.amount ||
      title !== (payment.title ?? "") ||
      methodId !== payment.paymentMethodId ||
      groupId !== (payment.groupId ?? "") ||
      categoryId !== (payment.categoryId ?? "") ||
      paidAt !== formatDateTimeInput(payment.paidAt) ||
      isSecret !== payment.isSecret
    : false;

  async function refresh() {
    await seedDefaultData();
    const [nextPayment, nextMethods, nextGroups, nextCategories] = await Promise.all([getPayment(paymentId), listPaymentMethods(true), listAllGroups(), listCategories(true)]);
    if (nextPayment && !nextPayment.deletedAt) {
      setPayment(nextPayment);
      setAmount(String(nextPayment.amount));
      setTitle(nextPayment.title ?? "");
      setMethodId(nextPayment.paymentMethodId);
      setGroupId(nextPayment.groupId ?? "");
      setCategoryId(nextPayment.categoryId ?? "");
      setPaidAt(formatDateTimeInput(nextPayment.paidAt));
      setIsSecret(nextPayment.isSecret);
    } else {
      setPayment(null);
    }
    setMethods(nextMethods);
    setGroups(nextGroups);
    setCategories(nextCategories);
    setLoading(false);
  }

  async function refreshReferences() {
    await seedDefaultData();
    const [nextMethods, nextGroups, nextCategories] = await Promise.all([listPaymentMethods(true), listAllGroups(), listCategories(true)]);
    setMethods(nextMethods);
    setGroups(nextGroups);
    setCategories(nextCategories);
  }

  useEffect(() => {
    void warmOfflineRoutes([`/payments/${encodeURIComponent(paymentId)}`]);
    void refresh();
    return subscribeToLocalDataChanges((change: LocalDataChange) => {
      if (change.kind === "payments") {
        if (change.entityId !== paymentId) return;
        if (change.source === "remote" && formDirtyRef.current) {
          setToast("サーバー側でこの支払いが変更されました。入力内容を確認して保存してください。");
          return;
        }
        void refresh();
        return;
      }
      if (change.kind === "groups" || change.kind === "paymentMethods" || change.kind === "categories") {
        void refreshReferences();
      }
    });
  }, [paymentId]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!payment || numericAmount === null || !methodId || !paidAt) return;
    if (groupId && groupId !== payment.groupId && !groups.some((group) => group.id === groupId && group.status === "active")) {
      setToast("このグループは利用できません。グループを選び直してください。");
      return;
    }
    // Preserve seconds and milliseconds when editing only the other fields.
    const nextPaidAt = paidAt === formatDateTimeInput(payment.paidAt) ? payment.paidAt : parseJapanDateTimeInput(paidAt);
    if (!nextPaidAt) {
      setToast("支払日時を日本時間で入力してください。");
      return;
    }
    const updated = { ...payment, amount: numericAmount, title: title.trim() || null, paymentMethodId: methodId, groupId: groupId || null, categoryId: categoryId || null, paidAt: nextPaidAt, isSecret, updatedAt: now() };
    await savePayment(updated);
    setPayment(updated);
    setToast("変更を保存しました");
    window.setTimeout(() => setToast(""), 3000);
  }

  async function remove() {
    if (!payment || !window.confirm("この支払いを削除しますか？")) return;
    await removePayment(payment.id);
    router.push("/payments");
  }

  if (loading) return <div className="loading-state">支払いを読み込んでいます…</div>;
  if (!payment) return <div className="page-narrow"><OfflineAwareLink href="/payments" className="back-link">← 履歴に戻る</OfflineAwareLink><div className="panel"><div className="empty-state">支払いが見つかりません。</div></div></div>;

  return (
    <div className="page-narrow">
      <OfflineAwareLink href="/payments" className="back-link">← 履歴に戻る</OfflineAwareLink>
      <div className="page-header"><div><div className="eyebrow">Edit payment</div><h1>支払いを編集</h1><p className="lede">名目・グループ・カテゴリは後から変更できます。</p></div></div>
      <form className="detail-card panel" onSubmit={submit}>
        <div className="form-grid">
          <div className="field"><label className="field-label" htmlFor="edit-amount">金額（円）</label><AmountInput id="edit-amount" className="text-input amount-text-input" value={amount} onValueChange={setAmount} aria-invalid={amount !== "" && numericAmount === null} />{amount !== "" && numericAmount === null ? <span className="field-error">金額は0円以上の有効な整数で入力してください。</span> : null}</div>
          <div className="field"><label className="field-label" htmlFor="edit-method">支払い方法</label><select id="edit-method" className="select-input" value={methodId} onChange={(event) => setMethodId(event.target.value)}>{methods.map((method) => <option value={method.id} key={method.id}>{method.name}{!method.isActive ? "（アーカイブ）" : ""}</option>)}</select></div>
          <div className="field"><label className="field-label" htmlFor="edit-title">名目（任意）</label><input id="edit-title" className="text-input" maxLength={200} value={title} onChange={(event) => setTitle(event.target.value)} placeholder="昼食、コンビニ…" /></div>
          <div className="field"><label className="field-label" htmlFor="edit-group">グループ（任意）</label><select id="edit-group" className="select-input" value={groupId} onChange={(event) => setGroupId(event.target.value)}><option value="">グループなし</option>{groups.filter((group) => group.status === "active" || group.id === payment.groupId).map((group) => <option value={group.id} key={group.id}>{group.name}{group.status === "archived" ? "（アーカイブ済み）" : ""}</option>)}</select></div>
          <div className="field"><label className="field-label" htmlFor="edit-category">カテゴリ（任意・グループとは別）</label><select id="edit-category" className="select-input" value={categoryId} onChange={(event) => setCategoryId(event.target.value)}><option value="">未分類</option>{categories.filter((category) => (category.isActive && !category.deletedAt) || category.id === categoryId).map((category) => <option value={category.id} key={category.id}>{category.name}{!category.isActive || category.deletedAt ? "（アーカイブ済み）" : ""}</option>)}</select></div>
          <div className="field"><label className="field-label" htmlFor="edit-paid-at">支払日時（日本時間）</label><input id="edit-paid-at" className="text-input" type="datetime-local" value={paidAt} onChange={(event) => setPaidAt(event.target.value)} /></div>
        </div>
        <label className="secret-option" htmlFor="edit-payment-secret"><input id="edit-payment-secret" type="checkbox" checked={isSecret} onChange={(event) => setIsSecret(event.target.checked)} />シークレット支払い</label>
        <p className="helper-text secret-help">履歴では非表示。集計・同期・バックアップには含まれ、暗号化されません。</p>
        <div className="form-actions"><button className="danger-button" type="button" onClick={() => void remove()}>削除</button><button className="primary-button" type="submit" disabled={numericAmount === null || !methodId || !paidAt}>変更を保存</button></div>
      </form>
      {toast ? <Toast message={toast} /> : null}
    </div>
  );
}
