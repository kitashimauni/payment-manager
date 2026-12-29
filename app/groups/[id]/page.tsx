"use client";

import { useParams, useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { getGroup, getSettings, listCategories, listPaymentMethods, listPayments, now, removeGroup, saveGroup, saveSettings, seedDefaultData, setGroupStatus, subscribeToLocalDataChanges, type LocalDataChange } from "@/lib/db";
import { formatYen } from "@/lib/format";
import { sumPaymentAmounts } from "@/lib/payment-amount";
import type { Category, Group, Payment, PaymentMethod, UserSettings } from "@/lib/types";
import { PaymentList } from "@/components/payment-list";
import { Toast } from "@/components/toast";
import { OfflineAwareLink } from "@/components/offline-aware-link";
import { warmOfflineRoutes } from "@/lib/pwa";
import { isPaymentVisible } from "@/lib/payment-search";

export default function GroupDetailPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const [group, setGroup] = useState<Group | null>(null);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [methods, setMethods] = useState<PaymentMethod[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [settings, setSettings] = useState<UserSettings | null>(null);
  const [groupName, setGroupName] = useState("");
  const [toast, setToast] = useState("");
  const [loading, setLoading] = useState(true);
  const groupNameDirtyRef = useRef(false);

  groupNameDirtyRef.current = group ? groupName !== group.name : false;

  async function refresh(keepName = false) {
    await seedDefaultData();
    const [nextGroup, nextPayments, nextMethods, nextCategories, nextSettings] = await Promise.all([getGroup(params.id), listPayments(), listPaymentMethods(true), listCategories(true), getSettings()]);
    setGroup(nextGroup && !nextGroup.deletedAt ? nextGroup : null);
    if (!keepName) setGroupName(nextGroup?.name ?? "");
    setPayments(nextPayments.filter((payment) => payment.groupId === params.id));
    setMethods(nextMethods);
    setCategories(nextCategories);
    setSettings(nextSettings ?? null);
    setLoading(false);
  }

  async function refreshSupportingData() {
    await seedDefaultData();
    const [nextPayments, nextMethods, nextCategories, nextSettings] = await Promise.all([listPayments(), listPaymentMethods(true), listCategories(true), getSettings()]);
    setPayments(nextPayments.filter((payment) => payment.groupId === params.id));
    setMethods(nextMethods);
    setCategories(nextCategories);
    setSettings(nextSettings ?? null);
  }

  useEffect(() => {
    void warmOfflineRoutes([`/groups/${params.id}`]);
    void refresh();
    return subscribeToLocalDataChanges((change: LocalDataChange) => {
      if (change.kind === "groups" && change.entityId === params.id) {
        if (change.source === "remote" && groupNameDirtyRef.current) {
          setToast("サーバー側でこのグループが変更されました。入力内容を確認して保存してください。");
        }
        void refresh(groupNameDirtyRef.current);
        return;
      }
      if (change.kind === "payments" || change.kind === "paymentMethods" || change.kind === "categories" || change.kind === "settings") {
        void refreshSupportingData();
      }
    });
  }, [params.id]);

  const total = useMemo(() => sumPaymentAmounts(payments), [payments]);
  const visiblePayments = useMemo(() => payments.filter((payment) => isPaymentVisible(payment)), [payments]);

  async function toggleCurrent() {
    if (!settings) return;
    const updated = { ...settings, currentGroupId: settings.currentGroupId === params.id ? null : params.id, updatedAt: now() };
    await saveSettings(updated);
    setSettings(updated);
  }

  async function rename() {
    const cleanName = groupName.trim();
    if (!group || !cleanName || cleanName === group.name) return;
    const updated = { ...group, name: cleanName, updatedAt: now() };
    await saveGroup(updated);
    setGroup(updated);
    setGroupName(cleanName);
    setToast("グループ名を変更しました");
    window.setTimeout(() => setToast(""), 3000);
  }

  async function toggleArchive() {
    if (!group) return;
    const archive = group.status === "active";
    if (archive && !window.confirm(`「${group.name}」をアーカイブしますか？\n過去の支払いと合計は残ります。新しい支払いでは選択できず、このグループの定期支払いはグループなしで記録されます。\n後から再表示できます。`)) return;
    try {
      await setGroupStatus(group.id, archive ? "archived" : "active");
    } catch {
      setToast("グループの状態を変更できませんでした。");
    }
  }

  async function remove() {
    if (!group || !window.confirm(`「${group.name}」を削除しますか？\n支払いは削除されず、グループなしになります。`)) return;
    await removeGroup(group.id);
    router.push("/groups");
  }

  if (loading) return <div className="loading-state">グループを読み込んでいます…</div>;
  if (!group) return <div className="page-narrow"><OfflineAwareLink href="/groups" className="back-link">← グループ一覧に戻る</OfflineAwareLink><div className="panel"><div className="empty-state">グループが見つかりません。</div></div></div>;

  return <div className="page-narrow">
    <OfflineAwareLink href="/groups" className="back-link">← グループ一覧に戻る</OfflineAwareLink>
    <div className="page-header">
      <div>
        <div className="eyebrow">Group detail</div>
        <h1>{group.name}</h1>
        <p className="lede">{group.status === "archived" ? "アーカイブ済みです。再表示すると、新しい支払いで選択できます。" : "このグループに所属する支払いです。"}</p>
      </div>
      {group.status === "active" ?
        <button className="secondary-button" type="button" onClick={() => void toggleCurrent()}>{settings?.currentGroupId === group.id ? "Current Groupを解除" : "Current Groupに設定"}</button> :
        <button className="secondary-button" type="button" onClick={() => void toggleArchive()}>再表示</button>}
    </div>
    <div className="panel" style={{ marginBottom: 16 }}><div className="group-add" style={{ marginBottom: 0 }}><input className="text-input" value={groupName} onChange={(event) => setGroupName(event.target.value.slice(0, 80))} maxLength={80} aria-label="グループ名" /><button className="secondary-button" type="button" onClick={() => void rename()}>名前を変更</button></div></div>
    <div className="total-card"><div><div className="eyebrow">Total</div><p className="total-amount">{formatYen(total)}</p></div><span className="total-count">{payments.length}件</span></div>
    <p className="helper-text secret-help">合計額・件数にはシークレット支払いも含まれます。下の一覧は通常の支払い{visiblePayments.length}件のみ表示しています。</p>
    <PaymentList payments={visiblePayments} paymentMethods={methods} groups={[group]} categories={categories} emptyMessage="表示できる支払いはありません。" />
    <div className="form-actions" style={{ marginTop: 24 }}>
      {group.status === "active" ? <button className="small-button" type="button" onClick={() => void toggleArchive()}>アーカイブ</button> : null}
      <button className="small-button ghost" type="button" onClick={() => void remove()}>グループを削除</button>
    </div>
    {toast ? <Toast message={toast} /> : null}
  </div>;
}
