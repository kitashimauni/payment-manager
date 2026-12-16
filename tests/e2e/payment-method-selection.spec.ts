import { expect, test, type Page } from "@playwright/test";

type RemoteChange =
  | { kind: "categories"; entityId: string; name: string }
  | { kind: "paymentMethods"; entityId: string; isActive: boolean; deleted?: boolean };

/**
 * Reproduce the boundary of an applied sync batch: commit the incoming
 * entities to IndexedDB, then emit the same per-entity notifications as pull.
 * This keeps the recording page mounted throughout the data update.
 */
async function applyRemoteChanges(page: Page, changes: RemoteChange[]) {
  await page.evaluate(async (changes) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("payment-manager-local");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const timestamp = new Date().toISOString();
      await new Promise<void>((resolve, reject) => {
        const transaction = db.transaction([...new Set(changes.map((change) => change.kind))], "readwrite");
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error ?? new Error("Remote change transaction aborted"));
        transaction.onerror = () => reject(transaction.error);
        for (const change of changes) {
          const store = transaction.objectStore(change.kind);
          if (change.kind === "categories") {
            store.put({
              id: change.entityId, name: change.name, isActive: true,
              createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
            });
          } else {
            const request = store.get(change.entityId);
            request.onsuccess = () => {
              if (!request.result) {
                transaction.abort();
                return;
              }
              store.put({
                ...request.result, isActive: change.isActive, updatedAt: timestamp,
                deletedAt: change.deleted ? timestamp : null,
              });
            };
          }
        }
      });
    } finally {
      db.close();
    }
    for (const { kind, entityId } of changes) {
      window.dispatchEvent(new CustomEvent("payment-manager:local-data-changed", {
        detail: { kind, entityId, source: "remote" },
      }));
    }
  }, changes);
}

const methodButton = (page: Page, name: string) => page.locator(".method-grid").getByRole("button", { name, exact: true });
const selectedMethod = (page: Page) => page.locator('.method-grid button[aria-pressed="true"]');
const rememberedMethod = (page: Page) => page.evaluate(() => localStorage.getItem("payment-log:last-method"));

async function submitSelectedMethod(page: Page, title: string) {
  await page.getByLabel("金額", { exact: true }).fill("1250");
  await page.getByLabel("名目（任意）").fill(title);
  await page.getByRole("button", { name: "支払い登録", exact: true }).click();
  await expect(page.getByLabel("金額", { exact: true })).toHaveValue("");
  await expect(page.getByRole("status")).toContainText("登録しました");
}

test("retains the unsubmitted payment method through local and remote refreshes and records that ID", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/groups");
  await page.getByLabel("グループ名").fill("E2E選択維持");
  await page.getByRole("button", { name: "＋ 作成", exact: true }).click();
  await expect(page.getByRole("heading", { name: "E2E選択維持" })).toBeVisible();

  await page.goto("/");
  await expect(selectedMethod(page)).toHaveText("現金");
  await submitSelectedMethod(page, "E2E前回の現金");
  await page.reload();
  await expect(selectedMethod(page)).toHaveText("現金");
  expect(await rememberedMethod(page)).toBe("default-method-0");

  await methodButton(page, "Visa").click();
  await expect(selectedMethod(page)).toHaveText("Visa");
  // Actual local settings write; the home page remains mounted.
  await page.getByLabel("Current Group", { exact: true }).selectOption({ label: "E2E選択維持" });
  await expect(page.getByRole("status")).toContainText("Current Groupを変更しました");

  // Multiple changes in one pull produce consecutive refresh notifications.
  await applyRemoteChanges(page, [
    { kind: "categories", entityId: "e2e-category-a", name: "E2E同期カテゴリA" },
    { kind: "categories", entityId: "e2e-category-b", name: "E2E同期カテゴリB" },
  ]);
  const category = page.getByLabel("カテゴリ（任意・グループとは別）");
  await expect(category).toContainText("E2E同期カテゴリA");
  await expect(category).toContainText("E2E同期カテゴリB");
  // New category options prove that refresh has completed, not merely started.
  await expect(selectedMethod(page)).toHaveText("Visa");
  expect(await rememberedMethod(page)).toBe("default-method-0");

  const title = "E2E選択どおりに登録";
  // Do not click a method again: the saved payment must use the retained one.
  await submitSelectedMethod(page, title);
  await expect(selectedMethod(page)).toHaveText("Visa");
  expect(await rememberedMethod(page)).toBe("default-method-3");
  await expect(page.locator(".payment-row").filter({ hasText: title })).toContainText("Visa");

  // An unsubmitted selection must not change the last successfully saved ID.
  await methodButton(page, "PayPay").click();
  await page.getByRole("link", { name: "履歴", exact: true }).click();
  await page.locator(".payment-row").filter({ hasText: title }).getByRole("link").click();
  await expect(page.locator("#edit-method")).toHaveValue("default-method-3");
  await page.getByRole("link", { name: "記録", exact: true }).click();
  await expect(selectedMethod(page)).toHaveText("Visa");
});

test("falls back only when the selected method is unavailable, including when no active method remains", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto("/");
  await methodButton(page, "Visa").click();
  await submitSelectedMethod(page, "E2E前回のVisa");
  await page.reload();
  await expect(selectedMethod(page)).toHaveText("Visa");

  await methodButton(page, "Suica").click();
  await applyRemoteChanges(page, [
    { kind: "paymentMethods", entityId: "default-method-4", isActive: false },
  ]);
  await expect(methodButton(page, "Mastercard")).toHaveCount(0);
  await expect(selectedMethod(page)).toHaveText("Suica");

  await applyRemoteChanges(page, [
    { kind: "paymentMethods", entityId: "default-method-1", isActive: false },
  ]);
  await expect(methodButton(page, "Suica")).toHaveCount(0);
  await expect(selectedMethod(page)).toHaveText("Visa"); // remembered ID still active

  await applyRemoteChanges(page, [
    { kind: "paymentMethods", entityId: "default-method-3", isActive: false, deleted: true },
  ]);
  await expect(methodButton(page, "Visa")).toHaveCount(0);
  await expect(selectedMethod(page)).toHaveText("現金"); // first active ID
  expect(await rememberedMethod(page)).toBe("default-method-3");

  await page.getByLabel("金額", { exact: true }).fill("100");
  await applyRemoteChanges(page, [
    { kind: "paymentMethods", entityId: "default-method-0", isActive: false },
    { kind: "paymentMethods", entityId: "default-method-2", isActive: false },
    { kind: "paymentMethods", entityId: "default-method-5", isActive: false },
  ]);
  await expect(page.locator(".method-grid button")).toHaveCount(0);
  const submit = page.getByRole("button", { name: "支払い登録", exact: true });
  await expect(submit).toBeDisabled();

  await applyRemoteChanges(page, [
    { kind: "paymentMethods", entityId: "default-method-1", isActive: true },
  ]);
  await expect(selectedMethod(page)).toHaveText("Suica");
  await expect(submit).toBeEnabled();
});
