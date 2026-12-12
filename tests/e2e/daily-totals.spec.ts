import { expect, test } from "@playwright/test";

test("daily totals follow visible history while the monthly total includes every payment", async ({ page }) => {
  await page.goto("/");
  for (const [title, amount, secret] of [
    ["朝食", "430", false],
    ["昼食", "1200", false],
    ["書籍", "3000", true],
  ] as const) {
    const input = page.getByLabel("金額", { exact: true });
    await input.fill(amount);
    await page.getByLabel("名目（任意）").fill(title);
    await page.getByRole("button", { name: "現金", exact: true }).click();
    if (secret) await page.getByLabel("シークレット支払いとして登録").check();
    await page.getByRole("button", { name: "支払い登録", exact: true }).click();
    await expect(input).toHaveValue("");
  }

  await page.goto("/payments");
  const daily = page.locator(".date-heading .date-total");
  const monthly = page.locator(".summary-metric-primary strong");
  await expect(daily).toHaveText("合計 ￥1,630");
  await expect(monthly).toHaveText("￥4,630");
  await page.getByLabel("名目で検索").fill("昼食");
  await expect(daily).toHaveText("合計 ￥1,200");
  await expect(monthly).toHaveText("￥4,630");
  await page.getByLabel("名目で検索").fill("書籍");
  await expect(page.locator(".date-heading")).toHaveCount(0);
  await page.getByLabel("シークレットを表示").check();
  await expect(daily).toHaveText("合計 ￥3,000");
  await page.getByRole("button", { name: "条件をクリア" }).click();
  await expect(daily).toHaveText("合計 ￥4,630");
  await page.getByLabel("シークレットを表示").uncheck();
  await expect(daily).toHaveText("合計 ￥1,630");
  await expect(monthly).toHaveText("￥4,630");

  await page.getByRole("link", { name: /昼食/ }).click();
  await page.locator("#edit-amount").fill("12345678");
  await page.getByRole("button", { name: "変更を保存", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("変更を保存しました");
  await page.getByRole("link", { name: "履歴に戻る" }).click();
  await expect(daily).toHaveText("合計 ￥12,346,108");
  for (const width of [320, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    expect(await page.locator(".date-heading").evaluate((heading) => {
      const [date, total] = Array.from(heading.children);
      return document.documentElement.scrollWidth <= window.innerWidth &&
        date.scrollWidth <= date.clientWidth && total.scrollWidth <= total.clientWidth &&
        Math.abs(total.getBoundingClientRect().right - heading.getBoundingClientRect().right) < 1;
    })).toBe(true);
  }

  await page.getByLabel("昼食を選択").check();
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "選択を削除" }).click();
  await expect(daily).toHaveText("合計 ￥430");
  await expect(monthly).toHaveText("￥3,430");
});
