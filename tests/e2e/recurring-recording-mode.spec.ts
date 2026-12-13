import { expect, test } from "@playwright/test";

function japanDate(offsetDays = 0) {
  const date = new Date(Date.now() + offsetDays * 86_400_000);
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

test("fixed-amount confirmation rules record or skip only after explicit action", async ({ page }) => {
  const name = "E2E通勤定期";
  await page.goto("/recurring");
  await page.locator("#recurring-name").fill(name);
  await page.locator("#recurring-amount").fill("500");
  await page.locator("#recurring-payment-method").selectOption({ label: "現金" });
  await page.locator("#recurring-amount-type").selectOption("fixed");
  await page.locator("#recurring-recording-mode").selectOption("confirm");
  await page.locator("#recurring-frequency").selectOption("weekly");
  await page.locator("#recurring-start-date").fill(japanDate(-14));
  await page.getByRole("button", { name: "ルールを追加" }).click();
  await expect(page.getByRole("status")).toContainText("ルールを追加しました");
  await expect(page.locator(".recurring-rule").filter({ hasText: name })).toContainText("確認して記録");

  const pending = page.getByRole("region", { name: "確認待ちの予定" });
  await expect(pending.locator(".recurring-occurrence")).toHaveCount(3);
  await page.goto("/payments");
  await expect(page.locator(".payment-row").filter({ hasText: name })).toHaveCount(0);

  await page.goto("/recurring");
  const confirmPending = page.getByRole("region", { name: "確認待ちの予定" });
  await confirmPending.locator(".recurring-occurrence").first().getByRole("button", { name: "記録する" }).click();
  await expect(page.getByRole("status")).toContainText("記録しました");
  await expect(confirmPending.locator(".recurring-occurrence")).toHaveCount(2);

  await page.goto("/payments");
  await expect(page.locator(".payment-row").filter({ hasText: name })).toHaveCount(1);

  const recordedRow = page.locator(".payment-row").filter({ hasText: name });
  await recordedRow.getByRole("link").click();
  await page.getByLabel("シークレット支払い", { exact: true }).check();
  await page.getByRole("button", { name: "変更を保存" }).click();
  await expect(page.getByRole("status")).toContainText("変更を保存しました");
  await page.goto("/recurring");
  await expect(page.getByRole("region", { name: "最近記録した予定回" })).toHaveCount(0);

  await page.goto("/recurring");
  const remaining = page.getByRole("region", { name: "確認待ちの予定" });
  await remaining.locator(".recurring-occurrence").first().getByRole("button", { name: "スキップ" }).click();
  await expect(page.getByRole("status")).toContainText("スキップしました");
  await expect(remaining.locator(".recurring-occurrence")).toHaveCount(1);
  const skipped = page.getByRole("region", { name: "スキップ済み" });
  await expect(skipped).toContainText(name);
  await page.goto("/payments");
  // The recorded occurrence was made secret above, so history hides it by default.
  await expect(page.locator(".payment-row").filter({ hasText: name })).toHaveCount(0);

  await page.goto("/recurring");
  await page.getByRole("region", { name: "スキップ済み" }).getByRole("button", { name: "スキップを取り消す" }).click();
  await expect(page.getByRole("status")).toContainText("スキップを取り消しました");
  await expect(page.getByRole("region", { name: "確認待ちの予定" }).locator(".recurring-occurrence")).toHaveCount(2);
});

test("variable amounts force confirmation mode and remain recordable after skipping", async ({ page }) => {
  const name = "E2E変動定期";
  await page.goto("/recurring");
  await page.locator("#recurring-name").fill(name);
  await page.locator("#recurring-amount-type").selectOption("variable");
  await expect(page.locator("#recurring-recording-mode")).toHaveValue("confirm");
  await expect(page.locator("#recurring-recording-mode option[value=automatic]")).toHaveAttribute("disabled", "");
  await page.locator("#recurring-payment-method").selectOption({ label: "現金" });
  await page.locator("#recurring-frequency").selectOption("monthly");
  await page.locator("#recurring-start-date").fill(japanDate());
  await page.getByRole("button", { name: "ルールを追加" }).click();
  await expect(page.getByRole("status")).toContainText("ルールを追加しました");

  const pending = page.getByRole("region", { name: "確認待ちの予定" });
  await expect(pending.locator(".recurring-occurrence")).toHaveCount(1);
  await pending.locator(".recurring-occurrence").first().getByRole("button", { name: "スキップ" }).click();
  await expect(page.getByRole("region", { name: "スキップ済み" })).toContainText(name);
  await page.getByRole("region", { name: "スキップ済み" }).getByRole("button", { name: "スキップを取り消す" }).click();
  await expect(pending.locator(".recurring-occurrence")).toHaveCount(1);
  await pending.getByLabel(`${name} ${japanDate()} の実額`).fill("1234");
  await pending.getByRole("button", { name: "金額を確認して記録" }).click();
  await expect(page.getByRole("status")).toContainText("記録しました");

  await page.goto("/payments");
  await expect(page.locator(".payment-row").filter({ hasText: name })).toContainText("￥1,234");
});
