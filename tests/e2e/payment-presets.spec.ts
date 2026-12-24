import { expect, test } from "@playwright/test";

function previousMonthDate() {
  const date = new Date();
  date.setDate(1);
  date.setMonth(date.getMonth() - 1);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  return `${date.getFullYear()}-${month}-01`;
}

test("creates a four-line preset and records an edited run without changing its definition", async ({ page }) => {
  const name = "E2E出勤";
  await page.goto("/presets");
  await page.getByLabel("プリセット名").fill(name);

  const lines = [
    { title: "行き・電車", amount: "210" },
    { title: "行き・バス", amount: "250" },
    { title: "帰り・バス", amount: "250" },
    { title: "帰り・電車", amount: "210" },
  ];
  for (let index = 0; index < lines.length; index += 1) {
    if (index > 0) await page.getByRole("button", { name: "＋ 明細を追加" }).click();
    await page.getByLabel(`明細${index + 1}の名称`).fill(lines[index].title);
    await page.getByLabel(`明細${index + 1}の金額`).fill(lines[index].amount);
  }
  await page.getByRole("button", { name: "プリセットを追加", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("プリセットを追加しました");
  const card = page.locator(".preset-card").filter({ hasText: name });
  await expect(card).toContainText("4明細");
  await expect(card).toContainText("￥920");

  await page.goto("/");
  const quick = page.locator(".preset-quick-row").filter({ hasText: name });
  await expect(quick).toContainText("4件");
  await quick.getByRole("button", { name: "確認" }).click();
  const run = page.getByRole("region", { name: `${name}を登録` });
  await run.getByLabel("登録日時").fill(`${previousMonthDate()}T08:45`);
  await run.getByLabel("行き・電車の今回の金額").fill("150");
  await run.getByRole("checkbox", { name: "帰り・電車" }).uncheck();
  await run.getByRole("button", { name: "この内容で登録" }).click();
  await expect(page.getByRole("status")).toContainText("3件");
  await expect(page.getByRole("status")).toContainText("￥650");

  await page.goto("/payments");
  const rows = page.locator(".payment-row");
  await expect(rows.filter({ hasText: "行き・電車" })).toContainText("￥150");
  await expect(rows.filter({ hasText: "行き・バス" })).toContainText("￥250");
  await expect(rows.filter({ hasText: "帰り・バス" })).toContainText("￥250");
  await expect(rows.filter({ hasText: "帰り・電車" })).toHaveCount(0);

  await page.goto("/presets");
  const unchanged = page.locator(".preset-card").filter({ hasText: name });
  await expect(unchanged).toContainText("4明細");
  await expect(unchanged).toContainText("￥920");

  await unchanged.getByRole("button", { name: "編集" }).click();
  await page.getByLabel("明細1の名称").fill("行き・特急");
  await page.getByLabel("明細1の金額").fill("300");
  await page.getByRole("button", { name: "プリセットを更新" }).click();
  await expect(page.getByRole("status")).toContainText("プリセットを更新しました");
  const editedCard = page.locator(".preset-card").filter({ hasText: name });
  await expect(editedCard).toContainText("行き・特急");
  await expect(editedCard).toContainText("￥1,010");

  // Editing the preset definition never rewrites already recorded Payments.
  await page.goto("/payments");
  await expect(page.locator(".payment-row").filter({ hasText: "行き・特急" })).toHaveCount(0);
  await expect(page.locator(".payment-row").filter({ hasText: "行き・電車" })).toHaveCount(1);

  // A quick run records all four lines in one operation.
  await page.goto("/");
  await page.locator(".preset-quick-button").filter({ hasText: name }).click();
  await expect(page.getByRole("status")).toContainText("4件・￥1,010");
  await page.goto("/payments");
  await expect(page.locator(".payment-row").filter({ hasText: "行き・特急" })).toHaveCount(1);
  await expect(page.locator(".payment-row").filter({ hasText: "帰り・電車" })).toHaveCount(1);
  await expect(page.locator(".summary-metric-primary")).toContainText("￥1,010");
  await expect(page.locator(".summary-metrics")).toContainText("4件");

  await page.goto("/presets");
  const archive = page.getByRole("button", { name: "アーカイブ", exact: true });
  page.once("dialog", (dialog) => dialog.accept());
  await archive.click();
  await expect(page.getByRole("region", { name: "アーカイブ済み" })).toContainText(name);

  await page.goto("/");
  await expect(page.locator(".preset-quick-row").filter({ hasText: name })).toHaveCount(0);
});

test("brings the preset confirmation into view on a narrow screen", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const name = "E2Eモバイル確認";
  await page.goto("/presets");
  await page.getByLabel("プリセット名").fill(name);
  await page.getByLabel("明細1の名称").fill("往復");
  await page.getByLabel("明細1の金額").fill("500");
  await page.getByRole("button", { name: "プリセットを追加", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("プリセットを追加しました");

  await page.goto("/");
  await page.locator(".preset-quick-row").filter({ hasText: name }).getByRole("button", { name: "確認", exact: true }).click();
  const run = page.getByRole("region", { name: `${name}を登録` });
  await expect(run).toBeInViewport();
  await expect(run.getByLabel("登録日時")).toBeVisible();
});

test("records a preset with one tap and allows the same preset to run again later", async ({ page }) => {
  const name = "E2Eワンタップ";
  await page.goto("/presets");
  await page.getByLabel("プリセット名").fill(name);
  await page.getByLabel("明細1の名称").fill("往路");
  await page.getByLabel("明細1の金額").fill("400");
  await page.getByRole("button", { name: "プリセットを追加", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("プリセットを追加しました");

  await page.goto("/");
  const quick = page.locator(".preset-quick-button").filter({ hasText: name });
  await quick.click();
  await expect(page.getByRole("status")).toContainText("1件・￥400");

  await page.goto("/payments");
  await expect(page.locator(".payment-row").filter({ hasText: "往路" })).toHaveCount(1);

  await page.goto("/");
  await page.locator(".preset-quick-button").filter({ hasText: name }).click();
  await expect(page.getByRole("status")).toContainText("1件・￥400");
  await page.goto("/payments");
  await expect(page.locator(".payment-row").filter({ hasText: "往路" })).toHaveCount(2);
});

test.describe("preset payment times on an overseas device", () => {
  test.use({ timezoneId: "America/Los_Angeles" });

  test("keeps exact quick-run timestamps, original line order and a selected Japan datetime", async ({ page }) => {
    const instant = "2026-12-24T03:34:56.789Z";
    await page.clock.setFixedTime(new Date(instant));
    await page.goto("/presets");
    await page.getByLabel("プリセット名").fill("時刻テスト");
    const titles = ["往路", "復路"];
    for (const [index, title] of titles.entries()) {
      if (index) await page.getByRole("button", { name: "＋ 明細を追加" }).click();
      await page.getByLabel(`明細${index + 1}の名称`).fill(title);
      await page.getByLabel(`明細${index + 1}の金額`).fill("100");
    }
    await page.getByRole("button", { name: "プリセットを追加", exact: true }).click();
    await expect(page.getByRole("status")).toContainText("プリセットを追加しました");

    await page.goto("/");
    await page.locator(".preset-quick-button").click();
    await expect(page.getByRole("status")).toContainText("2件・￥200");
    await expect(page.locator(".payment-title")).toHaveText(titles);
    await expect(page.locator(".payment-row time")).toHaveText(["12:34", "12:34"]);

    await page.locator(".preset-quick-row").getByRole("button", { name: "確認" }).click();
    const field = page.getByLabel("登録日時（日本時間）");
    const submit = page.getByRole("button", { name: "この内容で登録" });
    await expect(field).toHaveValue("2026-12-24T12:34");
    await field.fill("");
    await expect(submit).toBeDisabled();
    await expect(page.locator(".preset-run-panel").getByRole("alert")).toContainText("登録日時");
    await field.fill("2026-12-23T00:01");
    await submit.click();
    await expect(page.locator(".preset-run-panel")).toHaveCount(0);
    await page.goto("/payments");
    await page.reload();
    await expect(page.locator(".payment-title")).toHaveText([...titles, ...titles]);
    await expect(page.locator(".payment-row time")).toHaveText(["12:34", "12:34", "00:01", "00:01"]);
    await expect(page.locator(".date-heading")).toHaveCount(2);
    const past = "2026-12-22T15:01:00.000Z";
    expect(await page.locator(".payment-row time").evaluateAll((elements) => elements.map((item) => item.getAttribute("datetime"))))
      .toEqual([instant, instant, past, past]);
    const created = await page.evaluate(() => new Promise<string[]>((resolve, reject) => {
      const open = indexedDB.open("payment-manager-local");
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const request = db.transaction("payments").objectStore("payments").getAll();
        request.onsuccess = () => resolve(request.result.map((row) => row.createdAt));
        request.onerror = () => reject(request.error);
        db.close();
      };
    }));
    expect(created).toEqual(Array(4).fill(instant));

    await page.locator(".payment-row-link").first().click();
    await expect(page.locator("#edit-paid-at")).toHaveValue("2026-12-24T12:34");
    await page.locator("#edit-title").fill("往路（変更）");
    await page.getByRole("button", { name: "変更を保存" }).click();
    await expect(page.getByRole("status")).toContainText("変更を保存しました");
    await page.getByRole("link", { name: "履歴に戻る" }).click();
    await expect(page.locator(".payment-row time").first()).toHaveAttribute("datetime", instant);
    await expect(page.locator(".payment-title").first()).toHaveText("往路（変更）");
  });
});
