import { expect, test } from "@playwright/test";

test("archiving preserves group history but excludes new payments until restored", async ({ page }) => {
  const name = "E2E京都旅行";
  await page.goto("/groups");
  await page.getByLabel("グループ名").fill(name);
  await page.getByRole("button", { name: "＋ 作成" }).click();
  const active = page.getByRole("region", { name: "利用中" });
  await active.getByRole("button", { name: "現在のグループにする" }).click();
  await expect(active.getByText("CURRENT GROUP")).toBeVisible();

  await page.goto("/");
  const current = page.getByLabel("Current Group", { exact: true });
  await expect(current.locator("option:checked")).toHaveText(name);
  const id = await current.inputValue();
  await page.getByLabel("金額", { exact: true }).fill("1200");
  await page.getByLabel("名目（任意）").fill("拝観料");
  await page.getByRole("button", { name: "支払い登録" }).click();
  await expect(page.getByRole("status")).toContainText("登録しました");

  await page.goto("/recurring");
  await page.locator("#recurring-name").fill("宿泊費");
  await page.locator("#recurring-amount").fill("5000");
  const ruleGroup = page.locator("#recurring-group");
  await ruleGroup.selectOption(id);
  await page.getByRole("button", { name: "ルールを追加" }).click();
  await expect(page.locator(".recurring-rule")).toContainText(name);

  await page.goto(`/groups/${id}`);
  const archive = page.getByRole("button", { name: "アーカイブ", exact: true });
  page.once("dialog", (dialog) => dialog.dismiss());
  await archive.click();
  await expect(page.getByRole("button", { name: "Current Groupを解除" })).toBeVisible();
  page.once("dialog", (dialog) => dialog.accept());
  await archive.click();
  const restore = page.getByRole("button", { name: "再表示", exact: true });
  await expect(restore).toBeVisible();
  await expect(page.locator(".total-amount")).toHaveText("￥1,200");
  await expect(page.locator(".payment-row")).toContainText("拝観料");

  await page.goto("/");
  await expect(current).toHaveValue("");
  await expect(current).not.toContainText(name);
  await expect(page.locator(".payment-row")).toContainText(name);

  await page.goto("/recurring");
  await expect(page.locator(".recurring-rule")).toContainText("アーカイブ済み");
  await expect(ruleGroup).not.toContainText(name);
  await page.locator(".recurring-rule").getByRole("button", { name: "編集" }).click();
  await expect(ruleGroup.locator("option:checked")).toContainText(name + "（アーカイブ済み");
  await page.getByRole("button", { name: "手動で記録" }).click();
  await expect(page.locator(".recurring-recorded")).toContainText("宿泊費");

  await page.goto("/payments");
  const rows = page.locator(".payment-row");
  await expect(rows.filter({ hasText: "宿泊費" })).toBeVisible();
  await expect(rows.filter({ hasText: "宿泊費" })).not.toContainText(name);
  await expect(page.getByLabel("グループを一括変更")).not.toContainText(name);
  await page.locator("#payment-search-group").selectOption(id);
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText(name);
  await rows.getByRole("link").click();
  await expect(page.locator("#edit-group option:checked")).toHaveText(name + "（アーカイブ済み）");
  await page.locator("#edit-title").fill("拝観料（変更）");
  await page.getByRole("button", { name: "変更を保存" }).click();
  await expect(page.getByRole("status")).toContainText("変更を保存しました");

  await page.goto("/groups");
  const archived = page.getByRole("region", { name: "アーカイブ済み" });
  await expect(archived).toContainText("￥1,200");
  await archived.getByRole("link", { name: /京都旅行/ }).click();
  await expect(page.locator(".payment-row")).toContainText("拝観料（変更）");
  await restore.click();
  await expect(archive).toBeVisible();
  await page.goto("/");
  await expect(current).toContainText(name);
  await expect(current).toHaveValue("");
});
