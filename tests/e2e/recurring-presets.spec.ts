import { expect, test } from "@playwright/test";

function japanDate() {
  const pieces = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date()).map((part) => [part.type, part.value]));
  return `${pieces.year}-${pieces.month}-${pieces.day}`;
}

test("links a recurring weekly rule to a four-line preset and records exactly once", async ({ page }) => {
  await page.goto("/presets");
  await page.getByLabel("プリセット名").fill("出勤セット");
  const names = ["往路電車", "往路バス", "復路バス", "復路電車"];
  for (const [index, name] of names.entries()) {
    if (index) await page.getByRole("button", { name: "＋ 明細を追加" }).click();
    await page.getByLabel(`明細${index + 1}の名称`).fill(name);
    await page.getByLabel(`明細${index + 1}の金額`).fill("150");
  }
  await page.getByRole("button", { name: "プリセットを追加", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("プリセットを追加しました");

  await page.goto("/recurring");
  await page.locator("#recurring-name").fill("出勤日");
  await page.locator("#recurring-preset").selectOption({ label: "出勤セット" });
  await expect(page.locator("#recurring-recording-mode")).toHaveValue("confirm");
  await page.locator("#recurring-frequency").selectOption("weekly");
  await page.locator("#recurring-start-date").fill(japanDate());
  await page.getByRole("button", { name: "ルールを追加" }).click();
  await expect(page.getByRole("status")).toContainText("ルールを追加しました");

  const pending = page.getByRole("region", { name: "確認待ちの予定" });
  await pending.getByRole("button", { name: "明細を確認して記録" }).click();
  const run = page.getByRole("region", { name: "出勤日 の明細を確認" });
  await expect(run).toContainText("往路電車");
  await run.getByRole("checkbox", { name: "往路バス" }).uncheck();
  await run.getByRole("textbox", { name: "復路バス の今回の金額" }).fill("360");
  await run.getByRole("button", { name: "この明細で予定回を記録" }).click();
  await expect(page.getByRole("status")).toContainText("3明細で記録しました");
  await expect(pending.locator(".recurring-occurrence")).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("region", { name: "確認待ちの予定" }).locator(".recurring-occurrence")).toHaveCount(0);
  await page.goto("/payments");
  await expect(page.locator(".payment-row").filter({ hasText: "往路電車" })).toHaveCount(1);
  await expect(page.locator(".payment-row").filter({ hasText: "往路バス" })).toHaveCount(0);
  await expect(page.locator(".payment-row").filter({ hasText: "復路バス" })).toContainText("￥360");
  await expect(page.locator(".payment-row").filter({ hasText: "復路電車" })).toHaveCount(1);
  // The same preset remains usable for ad-hoc execution without consuming
  // another scheduled occurrence.
  await page.goto("/");
  await page.locator(".preset-quick-button").filter({ hasText: "出勤セット" }).click();
  await expect(page.getByRole("status")).toContainText("4件");
});

test("requires a fresh confirmation when synchronization changes a pending preset", async ({ page, context }) => {
  await page.goto("/presets");
  await page.getByLabel("プリセット名").fill("通勤セット");
  await page.getByLabel("明細1の名称").fill("電車");
  await page.getByLabel("明細1の金額").fill("100");
  await page.getByRole("button", { name: "プリセットを追加", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("プリセットを追加しました");

  await page.goto("/recurring");
  await page.locator("#recurring-name").fill("通勤日");
  await page.locator("#recurring-preset").selectOption({ label: "通勤セット" });
  const presetId = await page.locator("#recurring-preset").inputValue();
  await page.locator("#recurring-frequency").selectOption("weekly");
  await page.locator("#recurring-start-date").fill(japanDate());
  await page.getByRole("button", { name: "ルールを追加" }).click();
  await expect(page.getByRole("status")).toContainText("ルールを追加しました");

  const pending = page.getByRole("region", { name: "確認待ちの予定" });
  await pending.getByRole("button", { name: "明細を確認して記録" }).click();
  const run = page.getByRole("region", { name: "通勤日 の明細を確認" });
  const record = run.getByRole("button", { name: "この明細で予定回を記録" });
  await expect(run.getByRole("textbox", { name: "電車 の今回の金額" })).toHaveValue("100");
  await expect(record).toBeEnabled();

  // A second tab saves an updated preset in the shared IndexedDB.
  const editor = await context.newPage();
  await editor.goto("/presets");
  await editor.locator(".preset-card").filter({ hasText: "通勤セット" }).getByRole("button", { name: "編集" }).click();
  await editor.getByLabel("明細1の金額").fill("200");
  await editor.getByRole("button", { name: "＋ 明細を追加" }).click();
  await editor.getByLabel("明細2の名称").fill("バス");
  await editor.getByLabel("明細2の金額").fill("300");
  await editor.getByRole("button", { name: "プリセットを更新", exact: true }).click();
  await expect(editor.getByRole("status")).toContainText("プリセットを更新しました");

  // Simulate the notification the recurring page receives after remote sync.
  // The stale confirmation must keep its original lines and reject execution.
  await page.evaluate((entityId) => window.dispatchEvent(new CustomEvent("payment-manager:local-data-changed", {
    detail: { kind: "paymentPresets", entityId, source: "remote" },
  })), presetId);
  await expect(run.getByRole("alert")).toContainText("確認画面を閉じて");
  await expect(record).toBeDisabled();
  await expect(run.getByRole("textbox", { name: "電車 の今回の金額" })).toHaveValue("100");
  await expect(run.getByRole("checkbox", { name: "バス" })).toHaveCount(0);
  await expect(pending.locator(".recurring-occurrence")).toHaveCount(1);

  await run.getByRole("button", { name: "閉じる" }).click();
  await pending.getByRole("button", { name: "明細を確認して記録" }).click();
  await expect(run.getByRole("textbox", { name: "電車 の今回の金額" })).toHaveValue("200");
  await expect(run.getByRole("textbox", { name: "バス の今回の金額" })).toHaveValue("300");
  await run.getByRole("checkbox", { name: "バス" }).uncheck();
  await record.click();
  await expect(page.getByRole("status")).toContainText("1明細で記録しました");
  await expect(pending.locator(".recurring-occurrence")).toHaveCount(0);
  await page.goto("/payments");
  await expect(page.locator(".payment-row").filter({ hasText: "電車" })).toHaveCount(1);
  await expect(page.locator(".payment-row").filter({ hasText: "電車" })).toContainText("￥200");
  await expect(page.locator(".payment-row").filter({ hasText: "バス" })).toHaveCount(0);
});
