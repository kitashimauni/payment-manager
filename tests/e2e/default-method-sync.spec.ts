import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import type { PaymentMethod } from "../../src/lib/types";

const defaults = ["現金", "Suica", "PayPay", "Visa", "Mastercard", "QUICPay"];

async function readMethods(page: Page) {
  return page.evaluate(() => new Promise<PaymentMethod[]>((resolve, reject) => {
    const open = indexedDB.open("payment-manager-local");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const transaction = db.transaction("paymentMethods", "readonly");
      const request = transaction.objectStore("paymentMethods").getAll();
      request.onsuccess = () => resolve(request.result as PaymentMethod[]);
      request.onerror = () => reject(request.error);
      transaction.oncomplete = () => db.close();
      transaction.onabort = () => db.close();
    };
  }));
}

const activeButtons = (page: Page) => page.locator(".method-grid button");

async function signInAndConfirm(page: Page) {
  await expect(page.locator(".network-status")).toHaveText("ログイン待ち", { timeout: 15_000 });
  await page.getByRole("button", { name: "E2Eテストユーザーでログイン", exact: true }).click();
  await expect(page.getByRole("button", { name: "ログアウト", exact: true })).toBeVisible({ timeout: 15_000 });
  await page.reload();
  const begin = page.getByRole("button", { name: "このアカウントで同期を開始", exact: true });
  await expect(begin).toBeVisible({ timeout: 15_000 });
  await begin.click();
  await expect(begin).toHaveCount(0);
}

/** Start from a different screen so this waits for a new manual sync result. */
async function syncNow(page: Page) {
  await page.getByRole("link", { name: "設定", exact: true }).click();
  const panel = page.locator("section").filter({ has: page.getByRole("heading", { name: "同期ステータス", exact: true }) });
  await panel.getByRole("button", { name: "今すぐ確認", exact: true }).click();
  await expect(panel).toContainText("同期が完了しました", { timeout: 30_000 });
  await expect(panel).toContainText("同期待ちの変更はありません");
}

async function returnHome(page: Page) {
  await page.getByRole("link", { name: "記録", exact: true }).click();
  await expect(page.getByLabel("金額", { exact: true })).toBeVisible();
}

async function openMethodEditor(page: Page) {
  await page.getByRole("link", { name: "支払い方法", exact: false }).click();
  await expect(page.getByRole("heading", { name: "支払い方法", exact: true })).toBeVisible();
}

/** Real authenticated Push, for test fixtures unavailable in the current UI. */
async function pushMethods(page: Page, methods: PaymentMethod[]) {
  const operations = methods.map((method) => ({
    id: randomUUID(),
    type: "PAYMENT_METHOD_UPSERT",
    entityId: method.id,
    payload: method,
    createdAt: method.updatedAt,
  }));
  const response = await page.request.post("/api/sync/push", {
    headers: { "X-Payment-Manager-Expected-User": process.env.E2E_AUTH_USER_ID! },
    data: { operations, cursor: null },
  });
  expect(response.ok(), await response.text()).toBe(true);
  const result = await response.json();
  expect(result.accepted).toEqual(operations.map((operation) => operation.id));
  expect(result.changes).toEqual([]);
}

function nextTimestamp(methods: PaymentMethod[]) {
  return new Date(Math.max(Date.now(), ...methods.map((method) => Date.parse(method.updatedAt) + 1))).toISOString();
}

function comparableMethods(methods: PaymentMethod[]) {
  // Include all user-visible server fields, not client-only seed provenance.
  return methods.map(({ id, name, sortOrder, isActive, deletedAt, createdAt, updatedAt }) => ({
    id, name, sortOrder, isActive, deletedAt,
    // Cash may be created by the concurrent offline-payment E2E or may still
    // be a local seed. All other fixtures have definite server timestamps.
    ...(id === "default-method-0" ? {} : { createdAt, updatedAt }),
  })).sort((a, b) => a.id.localeCompare(b.id));
}

test("a newly seeded second device adopts the first device's synced payment methods on first and repeated pulls", async ({ page, browser, baseURL }) => {
  test.skip(!process.env.E2E_AUTH_USER_ID, "requires the CI-only E2E auth provider");
  test.setTimeout(120_000);

  await page.goto("/");
  await expect(activeButtons(page)).toHaveText(defaults);
  await signInAndConfirm(page);
  await syncNow(page);

  // The test account is shared with the offline-payment E2E, which uses 現金.
  // Reset only the other default method fixtures to allow retries on the same
  // disposable CI DB. Leave 現金 and all unrelated entities untouched.
  const before = await readMethods(page);
  const baselineTime = nextTimestamp(before);
  await pushMethods(page, defaults.slice(1).map((name, index) => ({
    id: `default-method-${index + 1}`, name, sortOrder: index + 1,
    isActive: true, createdAt: baselineTime, updatedAt: baselineTime, deletedAt: null,
  })));
  await returnHome(page);
  await syncNow(page);

  // Device A makes real edits in the payment-method editor and pushes them.
  await openMethodEditor(page);
  const suffix = randomUUID().slice(0, 8);
  const renamed = `E2E Visa ${suffix}`;
  const added = `E2E追加 ${suffix}`;
  const visaName = page.getByRole("textbox", { name: "Visaの名前", exact: true });
  const visaRow = page.locator(".method-item").filter({ has: visaName });
  await visaName.fill(renamed);
  await visaRow.getByRole("button", { name: "上へ" }).click();
  await visaRow.getByRole("button", { name: "上へ" }).click();
  const mastercardRow = page.locator(".method-item").filter({
    has: page.getByRole("textbox", { name: "Mastercardの名前", exact: true }),
  });
  await mastercardRow.getByRole("button", { name: "アーカイブ", exact: true }).click();
  await page.getByRole("textbox", { name: "支払い方法名", exact: true }).fill(added);
  await page.getByRole("button", { name: "＋ 追加", exact: true }).click();
  await page.getByRole("button", { name: "変更を保存", exact: true }).click();
  await expect(page.getByText("支払い方法の変更を保存しました。", { exact: true })).toBeVisible();
  await syncNow(page);

  // Tombstones may already exist from older clients/imports; they cannot be
  // created in the current UI. Exercise the same real Push and Pull APIs.
  const afterEdits = await readMethods(page);
  const deletedTime = nextTimestamp(afterEdits);
  const { id, name, sortOrder, createdAt } = afterEdits.find((method) => method.id === "default-method-5")!;
  await pushMethods(page, [{ id, name, sortOrder, createdAt, isActive: false, updatedAt: deletedTime, deletedAt: deletedTime }]);
  await returnHome(page);
  await syncNow(page);
  const expected = await readMethods(page);
  expect(expected.find((method) => method.id === "default-method-3")).toMatchObject({ name: renamed, isActive: true });
  expect(expected.find((method) => method.id === "default-method-3")!.sortOrder).toBeLessThan(3);
  expect(expected.find((method) => method.id === "default-method-4")).toMatchObject({ isActive: false, deletedAt: null });
  expect(expected.find((method) => method.id === "default-method-5")).toMatchObject({ isActive: false, deletedAt: deletedTime });
  expect(expected.find((method) => method.name === added)).toMatchObject({ isActive: true });

  await returnHome(page);
  const expectedActive = expected.filter((method) => method.isActive && !method.deletedAt)
    .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .map((method) => method.name);
  await expect(activeButtons(page)).toHaveText(expectedActive);

  // Device B has independent cookies, IndexedDB and localStorage. Fix only its
  // JS clock to a day after the server edits so the regression's newer seed
  // timestamps cannot pass accidentally due to the tests running quickly.
  const other = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
  try {
    const phone = await other.newPage();
    const latestRemoteTime = Math.max(...expected.map((method) => Date.parse(method.updatedAt)));
    await phone.clock.setFixedTime(new Date(latestRemoteTime + 86_400_000));
    await phone.goto("/");
    await expect(activeButtons(phone)).toHaveText(defaults);
    const initial = await readMethods(phone);
    for (const id of ["default-method-3", "default-method-4", "default-method-5"]) {
      expect(Date.parse(initial.find((method) => method.id === id)!.updatedAt))
        .toBeGreaterThan(Date.parse(expected.find((method) => method.id === id)!.updatedAt));
    }

    await signInAndConfirm(phone);
    // Verify the initial automatic Pull before requesting any manual retry.
    await expect.poll(async () => comparableMethods(await readMethods(phone)), { timeout: 30_000 })
      .toEqual(comparableMethods(expected));
    await expect(activeButtons(phone)).toHaveText(expectedActive);

    await phone.getByRole("link", { name: "設定", exact: true }).click();
    await openMethodEditor(phone);
    await expect(phone.getByRole("textbox", { name: `${renamed}の名前`, exact: true })).toHaveValue(renamed);
    const archivedRow = phone.locator(".archive-list .method-item").filter({ hasText: "Mastercard" });
    await expect(archivedRow.getByRole("button", { name: "再表示", exact: true })).toBeVisible();
    const deletedRow = phone.locator(".archive-list .method-item").filter({ hasText: "QUICPay" });
    await expect(deletedRow).toContainText("削除済み（再表示不可）");
    await expect(deletedRow.getByRole("button", { name: "再表示", exact: true })).toHaveCount(0);
    await returnHome(phone);
    await expect(activeButtons(phone)).toHaveText(expectedActive);

    // The second explicit Push/Pull and a reload retain the same server data.
    await syncNow(phone);
    expect(comparableMethods(await readMethods(phone))).toEqual(comparableMethods(expected));
    await returnHome(phone);
    await phone.reload();
    await expect(activeButtons(phone)).toHaveText(expectedActive);
    expect(comparableMethods(await readMethods(phone))).toEqual(comparableMethods(expected));
  } finally {
    await other.close();
  }
});
