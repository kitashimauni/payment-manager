import { expect, test, type Page } from "@playwright/test";

function japanDate(offsetDays = 0) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(Date.now() + offsetDays * 86_400_000)).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

async function registerPayment(page: Page, amount: string, title: string) {
  await page.getByLabel("金額", { exact: true }).fill(amount);
  await page.getByLabel("名目（任意）").fill(title);
  await page.getByRole("button", { name: "現金", exact: true }).click();
  await page.getByRole("button", { name: "支払い登録", exact: true }).click();
  await expect(page.getByLabel("金額", { exact: true })).toHaveValue("");
}

test("records, edits, searches and bulk-updates explicit zero payments", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "現金", exact: true }).click();
  const amount = page.getByLabel("金額", { exact: true });
  const register = page.getByRole("button", { name: "支払い登録", exact: true });
  await expect(amount).toHaveValue("");
  await expect(register).toBeDisabled();
  for (const invalid of ["-1", "0.5", "NaN", "Infinity", "9007199254740992"]) {
    await amount.fill(invalid);
    await expect(register).toBeDisabled();
  }
  await amount.fill("0");
  await expect(register).toBeEnabled();
  await registerPayment(page, "0", "全額ポイント充当");
  await registerPayment(page, "500", "有料購入");

  await page.goto("/payments");
  const rows = page.locator(".payment-row");
  const zero = rows.filter({ hasText: "全額ポイント充当" });
  await expect(zero.locator(".payment-amount")).toHaveText("￥0");
  await expect(page.locator(".date-heading .date-total")).toHaveText("合計 ￥500");
  await expect(page.locator(".summary-metric-primary")).toContainText("￥500");
  await expect(page.locator(".summary-metrics")).toContainText("2件");
  await page.getByLabel("最小金額（円）").fill("0");
  await expect(rows).toHaveCount(2);
  await page.getByLabel("最大金額（円）").fill("0");
  await expect(rows).toHaveCount(1);
  await expect(zero.locator(".payment-amount")).toHaveText("￥0");
  await expect(page.locator(".date-heading .date-total")).toHaveText("合計 ￥0");

  await page.getByLabel("全額ポイント充当を選択").check();
  await page.getByLabel("支払い方法を一括変更").selectOption({ label: "Visa" });
  await expect(zero).toContainText("Visa");
  await expect(zero.locator(".payment-amount")).toHaveText("￥0");

  await zero.getByRole("link").click();
  const editAmount = page.getByLabel("金額（円）", { exact: true });
  const save = page.getByRole("button", { name: "変更を保存", exact: true });
  await expect(editAmount).toHaveValue("0");
  await editAmount.fill("");
  await expect(save).toBeDisabled();
  await editAmount.fill("-1.5");
  await expect(save).toBeDisabled();
  await editAmount.fill("12");
  await save.click();
  await expect(page.getByRole("status")).toContainText("変更を保存しました");
  await page.reload();
  await expect(editAmount).toHaveValue("12");
  await editAmount.fill("0");
  await save.click();
  await expect(page.getByRole("status")).toContainText("変更を保存しました");
  await page.reload();
  await expect(editAmount).toHaveValue("0");
  await page.goto("/payments");
  await expect(zero.locator(".payment-amount")).toHaveText("￥0");
  await expect(page.locator(".summary-metric-primary")).toContainText("￥500");
  await expect(page.locator(".summary-metrics")).toContainText("2件");
  const methodBreakdown = page.locator(".summary-breakdown").filter({ hasText: "支払い方法別" });
  await expect(methodBreakdown.locator(".summary-row").filter({ hasText: "Visa" })).toContainText("1件");
  await expect(methodBreakdown.locator(".summary-row").filter({ hasText: "Visa" })).toContainText("￥0");
});

test("supports zero preset definitions, quick runs and explicit zero overrides", async ({ page }) => {
  await page.goto("/presets");
  await page.getByLabel("プリセット名").fill("割引セット");
  await page.getByLabel("明細1の名称").fill("無料明細");
  const definitionAmount = page.getByLabel("明細1の金額");
  expect(await definitionAmount.evaluate((el) => (el as HTMLInputElement).validity.valueMissing)).toBe(true);
  await definitionAmount.fill("0");
  await page.getByRole("button", { name: "＋ 明細を追加" }).click();
  await page.getByLabel("明細2の名称").fill("有料明細");
  await page.getByLabel("明細2の金額").fill("100");
  await page.getByRole("button", { name: "プリセットを追加", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("プリセットを追加しました");

  const card = page.locator(".preset-card").filter({ hasText: "割引セット" });
  await expect(card).toContainText("￥0");
  await page.goto("/");
  await page.locator(".preset-quick-button").filter({ hasText: "割引セット" }).click();
  await expect(page.getByRole("status")).toContainText("2件・￥100");

  await page.locator(".preset-quick-row").filter({ hasText: "割引セット" }).getByRole("button", { name: "確認" }).click();
  const run = page.getByRole("region", { name: "割引セットを登録" });
  const submit = run.getByRole("button", { name: "この内容で登録" });
  await expect(run.getByLabel("無料明細の今回の金額")).toHaveValue("0");
  await run.getByLabel("有料明細の今回の金額").fill("");
  await expect(submit).toBeDisabled();
  await run.getByLabel("有料明細の今回の金額").fill("0");
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(page.getByRole("status")).toContainText("2件・￥0");
  await page.goto("/payments");
  const rows = page.locator(".payment-row");
  await expect(rows.filter({ hasText: "無料明細" })).toHaveCount(2);
  await expect(rows.filter({ hasText: "有料明細" })).toHaveCount(2);
  await expect(rows.filter({ hasText: "有料明細" }).filter({ hasText: "￥0" })).toHaveCount(1);
  await expect(page.locator(".summary-metrics")).toContainText("4件");
  await expect(page.locator(".summary-metric-primary")).toContainText("￥100");

  await page.goto("/presets");
  await card.getByRole("button", { name: "編集" }).click();
  await page.getByLabel("明細2の金額").fill("0");
  await page.getByRole("button", { name: "プリセットを更新" }).click();
  await expect(page.getByRole("status")).toContainText("プリセットを更新しました");
  await expect(card).toContainText("￥0");
});

test("records zero recurring fixed and variable amounts separately from skipped occurrences", async ({ page }) => {
  await page.goto("/recurring");
  await page.locator("#recurring-name").fill("固定無料");
  await page.locator("#recurring-amount").fill("0");
  await page.locator("#recurring-payment-method").selectOption({ label: "現金" });
  await page.locator("#recurring-amount-type").selectOption("fixed");
  await page.locator("#recurring-recording-mode").selectOption("confirm");
  await page.locator("#recurring-frequency").selectOption("weekly");
  await page.locator("#recurring-start-date").fill(japanDate(-7));
  await page.getByRole("button", { name: "ルールを追加" }).click();
  await expect(page.getByRole("status")).toContainText("ルールを追加しました");
  const pending = page.getByRole("region", { name: "確認待ちの予定" });
  const fixedOccurrences = pending.locator(".recurring-occurrence").filter({ hasText: "固定無料" });
  await expect(fixedOccurrences).toHaveCount(2);
  await fixedOccurrences.first().getByRole("button", { name: "記録する", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("￥0で記録しました");
  await expect(fixedOccurrences).toHaveCount(1);
  await fixedOccurrences.first().getByRole("button", { name: "スキップ", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("スキップしました");
  await expect(fixedOccurrences).toHaveCount(0);
  await expect(page.getByRole("region", { name: "スキップ済み" })).toContainText("固定無料");

  await page.locator("#recurring-name").fill("変動無料");
  await page.locator("#recurring-amount-type").selectOption("variable");
  await page.locator("#recurring-amount").fill("0");
  await page.locator("#recurring-payment-method").selectOption({ label: "現金" });
  await page.locator("#recurring-frequency").selectOption("monthly");
  await page.locator("#recurring-start-date").fill(japanDate());
  await page.getByRole("button", { name: "ルールを追加" }).click();
  const variableRule = page.locator(".recurring-rule").filter({ hasText: "変動無料" });
  await expect(variableRule).toContainText("見込み ￥0");
  const variable = pending.locator(".recurring-occurrence").filter({ hasText: "変動無料" });
  const actual = variable.getByRole("textbox", { name: /実額/ });
  const confirm = variable.getByRole("button", { name: "金額を確認して記録" });
  await expect(actual).toHaveValue("");
  await expect(confirm).toBeDisabled();
  await actual.fill("0");
  await confirm.click();
  await expect(page.getByRole("status")).toContainText("￥0で記録しました");

  await page.reload();
  await expect(pending.locator(".recurring-occurrence")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "スキップ済み" })).toContainText("固定無料");
  await page.goto("/payments");
  const rows = page.locator(".payment-row");
  await expect(rows.filter({ hasText: "固定無料" })).toHaveCount(1);
  await expect(rows.filter({ hasText: "変動無料" })).toHaveCount(1);
  await expect(rows.locator(".payment-amount")).toHaveText(["￥0", "￥0"]);
});

test("records all-zero scheduled preset occurrences once, never as a skip", async ({ page }) => {
  await page.goto("/presets");
  await page.getByLabel("プリセット名").fill("定期無料セット");
  await page.getByLabel("明細1の名称").fill("無料予定明細");
  await page.getByLabel("明細1の金額").fill("0");
  await page.getByRole("button", { name: "プリセットを追加" }).click();
  await expect(page.getByRole("status")).toContainText("プリセットを追加しました");

  await page.goto("/recurring");
  await page.locator("#recurring-name").fill("無料予定");
  await page.locator("#recurring-preset").selectOption({ label: "定期無料セット" });
  await page.locator("#recurring-frequency").selectOption("weekly");
  await page.locator("#recurring-start-date").fill(japanDate());
  await page.getByRole("button", { name: "ルールを追加" }).click();
  const pending = page.getByRole("region", { name: "確認待ちの予定" });
  await pending.getByRole("button", { name: "明細を確認して記録" }).click();
  const run = page.getByRole("region", { name: "無料予定 の明細を確認" });
  const amount = run.getByRole("textbox", { name: "無料予定明細 の今回の金額" });
  const record = run.getByRole("button", { name: "この明細で予定回を記録" });
  await expect(amount).toHaveValue("0");
  await amount.fill("");
  await expect(record).toBeDisabled();
  await amount.fill("0");
  await expect(record).toBeEnabled();
  await record.click();
  await expect(page.getByRole("status")).toContainText("1明細で記録しました");
  await expect(pending.locator(".recurring-occurrence")).toHaveCount(0);
  await page.reload();
  await expect(pending.locator(".recurring-occurrence")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "最近記録した予定回" })).toContainText("￥0");
  await expect(page.getByRole("region", { name: "スキップ済み" })).toHaveCount(0);
  await page.goto("/payments");
  const row = page.locator(".payment-row").filter({ hasText: "無料予定明細" });
  await expect(row).toHaveCount(1);
  await expect(row.locator(".payment-amount")).toHaveText("￥0");
});

test("renders exact daily, period, breakdown and group totals above the safe integer limit", async ({ page }) => {
  const exact = "￥9,007,199,254,740,993";
  await page.goto("/groups");
  await page.getByLabel("グループ名").fill("精度検証");
  await page.getByRole("button", { name: "＋ 作成" }).click();
  const group = page.locator(".group-card").filter({ hasText: "精度検証" });
  await group.getByRole("button", { name: "現在のグループにする" }).click();
  await expect(group).toContainText("CURRENT GROUP");

  await page.goto("/");
  await registerPayment(page, "9007199254740991", "最大金額");
  await registerPayment(page, "2", "追加金額");

  await page.goto("/payments");
  await expect(page.locator(".date-heading .date-total")).toHaveText(`合計 ${exact}`);
  await expect(page.locator(".summary-metric-primary")).toContainText(exact);
  await expect(page.locator(".summary-metrics")).toContainText("2件");
  for (const heading of ["グループ別", "カテゴリ別", "支払い方法別"]) {
    await expect(page.locator(".summary-breakdown").filter({ hasText: heading })).toContainText(exact);
  }

  // Large totals must remain readable in both narrow and wide layouts.
  for (const width of [320, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    for (const selector of [".date-total", ".summary-metric-primary strong", ".summary-row > span:last-child"]) {
      const elements = page.locator(selector);
      for (const element of await elements.all()) {
        expect(await element.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      }
    }
  }

  await page.goto("/groups");
  await expect(group.locator(".group-card-meta")).toContainText(exact);
  await group.getByRole("link").click();
  await expect(page.locator(".total-amount")).toHaveText(exact);
});

test("shows exact large preset definition, quick entry and completion totals", async ({ page }) => {
  const exact = "￥9,007,199,254,740,993";
  await page.goto("/presets");
  await page.getByLabel("プリセット名").fill("大きな合計");
  await page.getByLabel("明細1の名称").fill("最大");
  await page.getByLabel("明細1の金額").fill("9007199254740991");
  await page.getByRole("button", { name: "＋ 明細を追加" }).click();
  await page.getByLabel("明細2の名称").fill("追加");
  await page.getByLabel("明細2の金額").fill("2");
  await page.getByRole("button", { name: "プリセットを追加", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("プリセットを追加しました");
  await expect(page.locator(".preset-card").filter({ hasText: "大きな合計" })).toContainText(`合計 ${exact}`);

  await page.goto("/");
  const quick = page.locator(".preset-quick-button").filter({ hasText: "大きな合計" });
  await expect(quick).toContainText(exact);
  await quick.click();
  await expect(page.getByRole("status")).toContainText(`2件・${exact}`);
  await page.goto("/payments");
  await expect(page.locator(".summary-metric-primary")).toContainText(exact);
});
