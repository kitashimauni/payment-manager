"use client";

import { FormEvent, useEffect, useMemo, useState } from "react";
import { listAllGroups, listPayments, getSettings, now, saveGroup, saveSettings, seedDefaultData, subscribeToLocalDataChanges, uuid } from "@/lib/db";
import { formatYen } from "@/lib/format";
import { sumPaymentAmounts } from "@/lib/payment-amount";
import type { Group, Payment, UserSettings } from "@/lib/types";
import { OfflineAwareLink } from "@/components/offline-aware-link";

export default function GroupsPage() {
  const [groups, setGroups] = useState<Group[]>([]);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [settings, setSettings] = useState<UserSettings | null>(null);
  const [name, setName] = useState("");
  const [loading, setLoading] = useState(true);

  async function refresh() {
    await seedDefaultData();
    const [nextGroups, nextPayments, nextSettings] = await Promise.all([listAllGroups(), listPayments(), getSettings()]);
    setGroups(nextGroups);
    setPayments(nextPayments);
    setSettings(nextSettings ?? null);
    setLoading(false);
  }

  useEffect(() => {
    void refresh();
    return subscribeToLocalDataChanges(() => void refresh());
  }, []);

  const stats = useMemo(() => new Map(groups.map((group) => {
    const items = payments.filter((payment) => payment.groupId === group.id);
    return [group.id, { count: items.length, total: sumPaymentAmounts(items) }];
  })), [groups, payments]);

  async function addGroup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const cleanName = name.trim();
    if (!cleanName) return;
    const timestamp = now();
    await saveGroup({ id: uuid(), name: cleanName, status: "active", statusUpdatedAt: timestamp, createdAt: timestamp, updatedAt: timestamp, deletedAt: null });
    setName("");
    await refresh();
  }

  async function setCurrentGroup(groupId: string | null) {
    if (!settings) return;
    const updated = { ...settings, currentGroupId: groupId, updatedAt: now() };
    await saveSettings(updated);
    setSettings(updated);
  }

  if (loading) return <div className="loading-state">グループを読み込んでいます…</div>;

  return (
    <div className="page-narrow">
      <div className="page-header"><div><div className="eyebrow">Groups</div><h1>グループ</h1><p className="lede">旅行やイベントの支払いだけ、まとめて管理できます。</p><p className="helper-text secret-help">各グループの件数・合計額にはシークレット支払いも含まれます。金額や件数からその存在が推測される場合があります。</p></div></div>
      <form className="group-add" onSubmit={addGroup}><input className="text-input" value={name} onChange={(event) => setName(event.target.value.slice(0, 80))} placeholder="例：京都旅行 2026" maxLength={80} aria-label="グループ名" /><button className="secondary-button" type="submit">＋ 作成</button></form>
      {groups.length === 0 ? <div className="panel"><div className="empty-state">グループはまだありません。必要なときだけ作成できます。</div></div> : (["active", "archived"] as const).map((status) => {
        const items = groups.filter((group) => group.status === status);
        if (!items.length) return null;
        return <section key={status} aria-labelledby={`group-${status}`} style={{ marginTop: 18 }}>
          <h2 className="section-label" id={`group-${status}`}>{status === "active" ? "利用中" : "アーカイブ済み"}</h2>
          <div className="group-list">
            {items.map((group) => {
              const stat = stats.get(group.id) ?? { count: 0, total: BigInt(0) };
              const current = status === "active" && settings?.currentGroupId === group.id;
              return <div className={current ? "group-card current" : "group-card"} key={group.id}>
                {current ? <span className="current-badge">CURRENT GROUP</span> : null}
                <OfflineAwareLink href={`/groups/${group.id}`}><h3>{group.name}</h3><div className="group-card-meta"><span>{stat.count}件</span><span>{formatYen(stat.total)}</span></div></OfflineAwareLink>
                {status === "active" ? <button className="small-button ghost" type="button" onClick={() => void setCurrentGroup(current ? null : group.id)}>{current ? "解除する" : "現在のグループにする"}</button> : null}
              </div>;
            })}
          </div>
        </section>;
      })}
      <div className="panel" style={{ marginTop: 18 }}><p className="helper-text">Current Groupを設定すると、ホームで登録する支払いに自動でグループが付きます。「なし」に戻せば通常の支払いログに戻ります。</p><OfflineAwareLink href="/" className="text-link">ホームで支払いを記録 →</OfflineAwareLink></div>
    </div>
  );
}
