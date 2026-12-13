import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";

async function openHome(page: Page) {
  await page.goto("/");
  await expect(page.getByLabel("金額", { exact: true })).toBeVisible();
  await expect(page.getByText("Quick capture", { exact: true })).toHaveCount(0);
}

async function registerPayment(page: Page, amount: string, title: string, method = "現金") {
  await page.getByLabel("金額").fill(amount);
  await page.getByLabel("名目（任意）").fill(title);
  await page.getByRole("button", { name: method, exact: true }).click();
  await page.getByRole("button", { name: "支払い登録", exact: true }).click();
  // The submission is async: wait for the form reset before starting another entry.
  await expect(page.getByLabel("金額", { exact: true })).toHaveValue("");
  await expect(page.getByRole("status")).toContainText("登録しました");
}

async function signInForSync(page: Page) {
  await openHome(page);
  await expect(page.locator(".network-status")).toHaveText("ログイン待ち", { timeout: 15_000 });
  await page.getByRole("button", { name: "E2Eテストユーザーでログイン", exact: true }).click();
  await expect(page.getByRole("button", { name: "ログアウト", exact: true })).toBeVisible({ timeout: 15_000 });
  await page.reload();
  await expect(page.getByRole("button", { name: "このアカウントで同期を開始", exact: true })).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "このアカウントで同期を開始", exact: true }).click();
  await expect(page.getByText("このアカウントで同期を開始", { exact: true })).toHaveCount(0);
}

async function outboxCount(page: Page) {
  return page.evaluate(() => new Promise<number>((resolve, reject) => {
    const open = indexedDB.open("payment-manager-local");
    open.onerror = () => reject(open.error ?? new Error("IndexedDB could not be opened"));
    open.onsuccess = () => {
      const db = open.result;
      const transaction = db.transaction("outbox", "readonly");
      const count = transaction.objectStore("outbox").count();
      count.onsuccess = () => {
        db.close();
        resolve(count.result);
      };
      count.onerror = () => {
        db.close();
        reject(count.error ?? new Error("Outbox could not be read"));
      };
    };
  }));
}

test("supports payment registration, editing, and logical deletion", async ({ page }) => {
  await openHome(page);
  await registerPayment(page, "1280", "E2Eランチ", "Visa");

  await page.getByRole("link", { name: "履歴", exact: true }).click();
  await expect(page.getByRole("heading", { name: "支払い履歴" })).toBeVisible();
  await page.locator(".payment-row").filter({ hasText: "E2Eランチ" }).click();
  await expect(page.getByRole("heading", { name: "支払いを編集" })).toBeVisible();
  await page.locator("#edit-title").fill("E2Eランチ編集");
  await page.getByRole("button", { name: "変更を保存", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("変更を保存しました");

  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "削除", exact: true }).click();
  await expect(page).toHaveURL(/\/payments$/);
  await expect(page.locator(".payment-row").filter({ hasText: "E2Eランチ編集" })).toHaveCount(0);
});

test("formats amounts while keeping caret edits and saved values numeric", async ({ page }) => {
  await openHome(page);
  const amountInput = page.getByLabel("金額", { exact: true });
  await expect(amountInput).toHaveAttribute("inputmode", "numeric");
  await amountInput.fill("1234567");
  await expect(amountInput).toHaveValue("1,234,567");
  await expect.poll(() => amountInput.evaluate((input) => getComputedStyle(input).textAlign)).toBe("right");

  await amountInput.evaluate((input) => (input as HTMLInputElement).setSelectionRange(2, 2));
  await amountInput.press("9");
  await expect(amountInput).toHaveValue("19,234,567");
  await expect.poll(() => amountInput.evaluate((input) => (input as HTMLInputElement).selectionStart)).toBe(2);
  await amountInput.press("Delete");
  await expect(amountInput).toHaveValue("1,934,567");
  await amountInput.evaluate((input) => (input as HTMLInputElement).setSelectionRange(2, 2));
  await amountInput.press("Backspace");
  await expect(amountInput).toHaveValue("934,567");

  await amountInput.fill("");
  await expect(amountInput).toHaveValue("");
  await registerPayment(page, "1000", "E2E金額フォーマット");

  await page.goto("/payments");
  const paymentRow = page.locator(".payment-row").filter({ hasText: "E2E金額フォーマット" });
  await expect(paymentRow).toContainText("￥1,000");
  await paymentRow.click();
  const editedAmount = page.locator("#edit-amount");
  await expect(editedAmount).toHaveValue("1,000");
  await expect(editedAmount).toHaveAttribute("inputmode", "numeric");
  await expect.poll(() => editedAmount.evaluate((input) => getComputedStyle(input).textAlign)).toBe("right");
  // Pasting a value with separators must never persist those separators.
  await editedAmount.fill("12,345,678");
  await expect(editedAmount).toHaveValue("12,345,678");
  await page.getByRole("button", { name: "変更を保存", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("変更を保存しました");
  await page.getByRole("link", { name: "履歴に戻る" }).click();
  await expect(page.locator(".payment-row").filter({ hasText: "E2E金額フォーマット" })).toContainText("￥12,345,678");
});

test("keeps long amounts fully visible in the top input on narrow and wide screens", async ({ page }) => {
  await openHome(page);
  const amountInput = page.getByLabel("金額", { exact: true });

  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await amountInput.fill("123456789012345");
    await expect(amountInput).toHaveValue("123,456,789,012,345");

    // An input's scrollWidth does not reflect its internal text overflow,
    // so measure the actual rendered glyph width with matching font styles.
    await expect.poll(() => amountInput.evaluate((element) => {
      const input = element as HTMLInputElement;
      const style = getComputedStyle(input);
      const mirror = document.createElement("span");
      mirror.textContent = input.value;
      mirror.style.position = "fixed";
      mirror.style.visibility = "hidden";
      mirror.style.whiteSpace = "nowrap";
      mirror.style.fontFamily = style.fontFamily;
      mirror.style.fontWeight = style.fontWeight;
      mirror.style.fontSize = style.fontSize;
      mirror.style.letterSpacing = style.letterSpacing;
      mirror.style.fontVariantNumeric = style.fontVariantNumeric;
      document.body.appendChild(mirror);
      const contentWidth = mirror.getBoundingClientRect().width;
      mirror.remove();
      const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      return contentWidth + padding + 4 <= input.clientWidth;
    })).toBe(true);

    const fittedSize = await amountInput.evaluate((input) => parseFloat(getComputedStyle(input).fontSize));
    await amountInput.fill("1234");
    await expect(amountInput).toHaveValue("1,234");
    await expect.poll(() => amountInput.evaluate((input) => parseFloat(getComputedStyle(input).fontSize))).toBeGreaterThan(fittedSize);
  }
});

test("avoids clipping the ones-place digit in the top amount input", async ({ page }) => {
  await openHome(page);
  const amountInput = page.getByLabel("金額", { exact: true });

  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await amountInput.fill("4747479");
    await expect(amountInput).toHaveValue("4,747,479");

    // Native text inputs can clip the final glyph if negative tracking is
    // combined with text-align: right. Padding alone does not prevent it.
    const style = await amountInput.evaluate((element) => {
      const computed = getComputedStyle(element);
      return {
        tracking: computed.letterSpacing,
        inset: Number.parseFloat(computed.paddingRight),
        align: computed.textAlign,
      };
    });
    expect(style.tracking === "normal" || Number.parseFloat(style.tracking) >= 0).toBe(true);
    expect(style.inset).toBeGreaterThanOrEqual(8);
    expect(style.align).toBe("right");
  }
});

test("keeps the history row padding even and separates secret controls on desktop and mobile", async ({ page }) => {
  await openHome(page);
  await registerPayment(page, "1000", "E2E履歴行1");
  await registerPayment(page, "2500", "E2E履歴行2");

  const category = page.locator(".entry-category-field");
  const secret = page.locator(".entry-card .secret-option");
  const homePadding = await page.locator(".side-stack .payment-row").first().evaluate((row) => getComputedStyle(row).paddingTop);
  expect(homePadding).toBe("0px"); // The history-only fix must not affect other lists.

  for (const width of [390, 768, 1024, 1280, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const categoryBounds = await category.boundingBox();
    const secretBounds = await secret.boundingBox();
    expect(categoryBounds).not.toBeNull();
    expect(secretBounds).not.toBeNull();
    expect(secretBounds!.y - (categoryBounds!.y + categoryBounds!.height)).toBeGreaterThanOrEqual(16);
  }

  await page.goto("/payments");
  for (const width of [390, 768, 1024, 1280, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const rows = page.locator(".history-section").first().locator(".payment-row");
    await expect(rows).toHaveCount(2);
    const paddings = await rows.evaluateAll((elements) => elements.map((row) => getComputedStyle(row).paddingTop));
    expect(paddings).toEqual(["14px", "14px"]);
    expect(await rows.first().evaluate((row) => getComputedStyle(row).borderTopWidth)).toBe("0px");
  }

  await page.locator(".payment-row").filter({ hasText: "E2E履歴行1" }).click();
  const formBounds = await page.locator(".detail-card .form-grid").boundingBox();
  const detailSecretBounds = await page.locator(".detail-card .secret-option").boundingBox();
  expect(formBounds).not.toBeNull();
  expect(detailSecretBounds).not.toBeNull();
  expect(detailSecretBounds!.y - (formBounds!.y + formBounds!.height)).toBeGreaterThanOrEqual(16);
});

test("keeps categories independent from groups across recording, search, bulk edit and archival", async ({ page }) => {
  // This checks a complete multi-screen workflow and exceeds the default 30s on CI.
  test.setTimeout(120_000);
  await page.goto("/settings");
  await page.getByRole("link", { name: "カテゴリ" }).click();
  await expect(page.getByRole("heading", { name: "カテゴリの管理" })).toBeVisible();
  await page.getByLabel("新しいカテゴリ名").fill("E2E交通費");
  await page.getByRole("button", { name: "＋ 追加", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("カテゴリを追加しました");
  await page.getByLabel("新しいカテゴリ名").fill("E2E食費");
  await page.getByRole("button", { name: "＋ 追加", exact: true }).click();
  const foodRow = page.locator(".category-row").filter({ has: page.getByRole("textbox", { name: "E2E食費の名前", exact: true }) });
  await foodRow.getByRole("textbox").fill("E2Eランチ");
  await foodRow.getByRole("button", { name: "名前を保存", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "E2Eランチの名前", exact: true })).toHaveValue("E2Eランチ");

  await page.goto("/groups");
  await page.getByLabel("グループ名").fill("E2Eカテゴリ旅行");
  await page.getByRole("button", { name: "＋ 作成", exact: true }).click();
  await page.getByRole("button", { name: "現在のグループにする", exact: true }).click();
  await page.getByRole("link", { name: "記録", exact: true }).click();
  await expect(page.getByLabel("Current Group")).toHaveValue(/.+/);
  await page.getByLabel("カテゴリ（任意・グループとは別）").selectOption({ label: "E2E交通費" });
  await registerPayment(page, "1200", "E2E交通の支払い");
  await page.getByLabel("カテゴリ（任意・グループとは別）").selectOption({ label: "E2Eランチ" });
  await registerPayment(page, "800", "E2E昼食の支払い");
  await page.getByLabel("カテゴリ（任意・グループとは別）").selectOption({ label: "未分類" });
  await registerPayment(page, "500", "E2E分類なし");

  await page.getByRole("link", { name: "履歴", exact: true }).click();
  await expect(page.locator(".summary-metric-primary")).toContainText("￥2,500");
  await expect(page.locator(".summary-breakdowns")).toContainText("E2E交通費");
  await expect(page.locator(".summary-breakdowns")).toContainText("E2Eランチ");
  await expect(page.locator(".summary-breakdowns")).toContainText("未分類");
  await page.locator("#payment-search-category").selectOption({ label: "E2E交通費" });
  await expect(page.locator(".payment-row").filter({ hasText: "E2E交通の支払い" })).toHaveCount(1);
  await expect(page.locator(".payment-row").filter({ hasText: "E2E昼食の支払い" })).toHaveCount(0);
  await page.getByLabel("表示中を全選択").check();
  await page.getByLabel("カテゴリを一括変更").selectOption({ label: "E2Eランチ" });
  await expect(page.getByText("1件の支払いを更新しました。", { exact: true })).toBeVisible();
  await expect(page.locator(".search-result strong")).toHaveText("0");
  await page.locator("#payment-search-category").selectOption({ label: "E2Eランチ" });
  await expect(page.locator(".payment-row").filter({ hasText: "E2E交通の支払い" })).toHaveCount(1);
  await expect(page.locator(".payment-row").filter({ hasText: "E2E昼食の支払い" })).toHaveCount(1);
  await expect(page.locator(".payment-row").filter({ hasText: "E2E交通の支払い" })).toContainText("E2Eカテゴリ旅行");

  await page.goto("/settings/categories");
  const lunchRow = page.locator(".category-row").filter({ has: page.getByRole("textbox", { name: "E2Eランチの名前", exact: true }) });
  await lunchRow.getByRole("button", { name: "アーカイブ" }).click();
  await expect(page.getByRole("status")).toContainText("アーカイブしました");
  await page.goto("/");
  await expect(page.locator('#new-payment-category option[value]:not([value=""])').filter({ hasText: "E2Eランチ" })).toHaveCount(0);
  await page.goto("/payments");
  await expect(page.locator(".category-tag").filter({ hasText: "E2Eランチ" }).first()).toContainText("アーカイブ済み");
  await expect(page.locator(".summary-breakdowns")).toContainText("E2Eランチ");
  await page.locator(".payment-row").filter({ hasText: "E2E昼食の支払い" }).click();
  await expect(page.locator("#edit-category")).toHaveValue(/.+/);
  await expect(page.locator("#edit-category option:checked")).toContainText("アーカイブ済み");
  await page.goto("/settings/categories");
  const archivedRow = page.locator(".category-row").filter({ has: page.getByRole("textbox", { name: "E2Eランチの名前", exact: true }) });
  await archivedRow.getByRole("button", { name: "再表示" }).click();
  await expect(page.getByRole("status")).toContainText("再表示しました");
  await page.goto("/");
  await expect(page.locator("#new-payment-category")).toContainText("E2Eランチ");
});

test("records variable recurring payments only after amount confirmation and never recreates deleted occurrences", async ({ page }) => {
  test.setTimeout(90_000);
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  await page.goto("/settings/categories");
  await page.getByLabel("新しいカテゴリ名").fill("E2E定期費");
  await page.getByRole("button", { name: "＋ 追加", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("追加しました");

  await page.goto("/settings");
  await page.getByRole("link", { name: "定期支払い" }).click();
  await expect(page.getByRole("heading", { name: "定期支払い", exact: true })).toBeVisible();
  await page.locator("#recurring-name").fill("E2E通信費");
  await page.locator("#recurring-amount-type").selectOption("variable");
  await page.locator("#recurring-amount").fill("1000");
  await page.locator("#recurring-payment-method").selectOption({ label: "Visa" });
  await page.locator("#recurring-frequency").selectOption("monthly");
  await page.locator("#recurring-category").selectOption({ label: "E2E定期費" });
  await page.locator("#recurring-start-date").fill(today);
  await page.getByRole("button", { name: "ルールを追加", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("ルールを追加しました");
  await expect(page.locator(".recurring-rule").filter({ hasText: "E2E通信費" })).toContainText("変動額");
  await expect(page.locator(".recurring-rule").filter({ hasText: "E2E通信費" })).toContainText("確認して記録");
  await expect(page.locator(".recurring-occurrence").filter({ hasText: "E2E通信費" })).toHaveCount(1);
  await expect(page.locator(".recurring-recorded")).toHaveCount(0);

  await page.getByRole("textbox", { name: `E2E通信費 ${today} の実額` }).fill("730");
  await page.getByRole("button", { name: "金額を確認して記録" }).click();
  await expect(page.getByRole("status")).toContainText("730");
  await expect(page.locator(".recurring-occurrence").filter({ hasText: "E2E通信費" })).toHaveCount(0);
  await page.getByRole("link", { name: "履歴", exact: true }).click();
  const paymentRow = page.locator(".payment-row").filter({ hasText: "E2E通信費" });
  await expect(paymentRow).toContainText("￥730");
  await expect(paymentRow).toContainText("E2E定期費");
  await paymentRow.getByRole("link").click();
  await expect(page.getByRole("heading", { name: "支払いを編集" })).toBeVisible();
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "削除", exact: true }).click();

  await page.goto("/recurring");
  await expect(page.locator(".recurring-occurrence").filter({ hasText: "E2E通信費" })).toHaveCount(0);
  const rule = page.locator(".recurring-rule").filter({ hasText: "E2E通信費" });
  await rule.getByRole("button", { name: "停止する" }).click();
  await expect(page.getByRole("status")).toContainText("停止しました");
  await rule.getByRole("button", { name: "再開する" }).click();
  await expect(page.getByRole("status")).toContainText("再開しました");
  await expect(page.locator(".recurring-occurrence").filter({ hasText: "E2E通信費" })).toHaveCount(0);
});

test("hides secret payments from recent history, search and group lists while retaining totals", async ({ page }) => {
  await page.goto("/groups");
  await page.getByLabel("グループ名").fill("E2Eシークレットグループ");
  await page.getByRole("button", { name: "＋ 作成", exact: true }).click();
  await page.getByRole("button", { name: "現在のグループにする", exact: true }).click();

  await page.getByRole("link", { name: "記録", exact: true }).click();
  await registerPayment(page, "1000", "E2E通常支払い");
  await page.getByLabel("シークレット支払いとして登録").check();
  await registerPayment(page, "3300", "E2E秘密支払い");
  await expect(page.getByLabel("シークレット支払いとして登録")).not.toBeChecked();
  await expect(page.locator(".side-stack .payment-row").filter({ hasText: "E2E通常支払い" })).toHaveCount(1);
  await expect(page.locator(".side-stack .payment-row").filter({ hasText: "E2E秘密支払い" })).toHaveCount(0);

  await page.getByRole("link", { name: "グループ", exact: true }).click();
  await page.locator('a[href^="/groups/"]').filter({ hasText: "E2Eシークレットグループ" }).click();
  await expect(page.locator(".total-card")).toContainText("￥4,300");
  await expect(page.locator(".total-count")).toHaveText("2件");
  await expect(page.locator(".payment-list .payment-row").filter({ hasText: "E2E秘密支払い" })).toHaveCount(0);

  await page.getByRole("link", { name: "履歴", exact: true }).click();
  await expect(page.locator(".summary-metric-primary")).toContainText("￥4,300");
  await expect(page.getByText("支払い件数", { exact: true })).toBeVisible();
  await expect(page.locator(".search-result")).toContainText("集計対象は2件");
  await expect(page.locator(".payment-row").filter({ hasText: "E2E秘密支払い" })).toHaveCount(0);
  await page.getByLabel("名目で検索").fill("E2E秘密支払い");
  await expect(page.locator(".search-result strong")).toHaveText("0");

  await page.getByLabel("シークレットを表示").check();
  await expect(page.locator(".payment-row").filter({ hasText: "E2E秘密支払い" })).toContainText("シークレット");
  await expect(page.locator(".search-result strong")).toHaveText("1");
  await page.getByRole("button", { name: "条件をクリア" }).click();
  await page.getByLabel("表示中を全選択").check();
  await expect(page.locator(".bulk-count")).toHaveText("2件選択");
  await page.getByLabel("シークレットを表示").uncheck();
  await expect(page.locator(".bulk-count")).toHaveText("1件選択");
  await page.getByRole("link", { name: "設定", exact: true }).click();
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.getByRole("heading", { name: "設定", exact: true })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/payments$/);
  await expect(page.getByLabel("シークレットを表示")).not.toBeChecked();
  await page.reload();
  await expect(page.getByLabel("シークレットを表示")).not.toBeChecked();

  await page.getByLabel("シークレットを表示").check();
  await page.locator(".payment-row").filter({ hasText: "E2E秘密支払い" }).click();
  await expect(page.getByLabel("シークレット支払い", { exact: true })).toBeChecked();
  await page.getByLabel("シークレット支払い", { exact: true }).uncheck();
  await page.getByRole("button", { name: "変更を保存", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("変更を保存しました");
  await page.getByRole("link", { name: "履歴に戻る" }).click();
  await expect(page.getByLabel("シークレットを表示")).not.toBeChecked();
  await expect(page.locator(".payment-row").filter({ hasText: "E2E秘密支払い" })).toHaveCount(1);
});

test("exports secret payments to JSON, but CSV only when separately opted in", async ({ page }) => {
  await openHome(page);
  await registerPayment(page, "600", "E2E一般CSV");
  await page.getByLabel("シークレット支払いとして登録").check();
  await registerPayment(page, "700", "E2E秘密CSV");
  await page.getByRole("link", { name: "設定", exact: true }).click();
  await expect(page.getByLabel("CSVにシークレットを含める")).not.toBeChecked();

  const csvDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "CSVをダウンロード", exact: true }).click();
  const csv = await readFile(await (await csvDownload).path(), "utf8");
  expect(csv).toContain("E2E一般CSV");
  expect(csv).not.toContain("E2E秘密CSV");

  const jsonDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "JSONをダウンロード", exact: true }).click();
  const json = JSON.parse(await readFile(await (await jsonDownload).path(), "utf8"));
  expect(json.payments).toEqual(expect.arrayContaining([expect.objectContaining({ title: "E2E秘密CSV", isSecret: true })]));

  await page.getByLabel("CSVにシークレットを含める").check();
  const optedInDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "CSVをダウンロード", exact: true }).click();
  const optedInCsv = await readFile(await (await optedInDownload).path(), "utf8");
  expect(optedInCsv).toContain("E2E秘密CSV");
  expect(optedInCsv).toContain('"isSecret"');
});

test("keeps the amount field unfocused until explicitly selected on the record tab", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openHome(page);
  const amount = page.getByLabel("金額", { exact: true });
  await expect(amount).not.toBeFocused();

  await page.getByRole("link", { name: "履歴", exact: true }).click();
  await expect(page.getByRole("heading", { name: "支払い履歴" })).toBeVisible();
  await page.getByRole("link", { name: "記録", exact: true }).click();
  await expect(amount).toBeVisible();
  await expect(amount).not.toBeFocused();

  await amount.click();
  await expect(amount).toBeFocused();
  await amount.fill("430");
  const cash = page.getByRole("button", { name: "現金", exact: true });
  await cash.click();
  await expect(cash).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "支払い登録" }).click();
  await expect(page.getByRole("status")).toContainText("登録しました");
});

test("shows an app-colored focus indicator during keyboard navigation", async ({ page }) => {
  await openHome(page);
  await page.keyboard.press("Tab");
  await expect(page.locator(":focus-visible")).toHaveCount(1);
  expect(await page.locator(":focus-visible").evaluate((element) => getComputedStyle(element).outlineStyle)).toBe("solid");
  expect(await page.locator(":focus-visible").evaluate((element) => getComputedStyle(element).outlineColor)).toBe("rgb(184, 62, 50)");
});

test("keeps tabs aligned and free of horizontal overflow at mobile and desktop widths", async ({ page }) => {
  for (const width of [390, 768, 1024, 1280, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await openHome(page);

    const measureLayout = () => page.evaluate(() => {
      const header = document.querySelector<HTMLElement>(".topbar-inner");
      const main = document.querySelector<HTMLElement>(".page-container");
      const nav = document.querySelector<HTMLElement>(".bottom-nav");
      const actions = document.querySelector<HTMLElement>(".topbar-actions");
      if (!header || !main || !nav || !actions) throw new Error("App shell is missing");

      const navRect = nav.getBoundingClientRect();
      const actionsRect = actions.getBoundingClientRect();
      const overlapping = navRect.left < actionsRect.right && navRect.right > actionsRect.left
        && navRect.top < actionsRect.bottom && navRect.bottom > actionsRect.top;

      return {
        headerLeft: header.getBoundingClientRect().left,
        mainLeft: main.getBoundingClientRect().left,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        overlapping,
        scrollbarGutter: getComputedStyle(document.documentElement).scrollbarGutter,
      };
    });

    const baseline = await measureLayout();
    expect(baseline.scrollbarGutter).toBe("stable");

    for (const [label, heading] of [
      ["履歴", "支払い履歴"],
      ["グループ", "グループ"],
      ["設定", "設定"],
      ["記録", null],
    ] as const) {
      await page.getByRole("link", { name: label, exact: true }).click();
      if (heading) await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
      else await expect(page.getByLabel("金額", { exact: true })).toBeVisible();

      const current = await measureLayout();
      expect(current.overflow, `${width}px / ${label}: unexpected horizontal scroll`).toBeLessThanOrEqual(1);
      expect(current.overlapping, `${width}px / ${label}: navigation overlaps account status`).toBe(false);
      expect(Math.abs(current.headerLeft - baseline.headerLeft)).toBeLessThanOrEqual(1);
      expect(Math.abs(current.mainLeft - baseline.mainLeft)).toBeLessThanOrEqual(1);
    }
  }
});

test("wraps unusually long payment titles without expanding the desktop page", async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 900 });
  await openHome(page);
  await registerPayment(page, "1500", "長い名目".repeat(50));

  for (const route of ["/", "/payments"]) {
    await page.goto(route);
    await expect(page.getByText("長い名目".repeat(50))).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `${route}: long title caused horizontal scrolling`).toBeLessThanOrEqual(1);
  }
});

test("filters history and shows the current-month summary", async ({ page }) => {
  await openHome(page);
  await registerPayment(page, "1200", "E2Eコーヒー");
  await registerPayment(page, "2500", "E2Eホテル", "Suica");

  await page.getByRole("link", { name: "履歴", exact: true }).click();
  await expect(page.getByRole("heading", { name: "支払い集計" })).toBeVisible();
  await expect(page.locator(".summary-metric-primary")).toContainText("￥3,700");
  await expect(page.getByText("支払い件数", { exact: true })).toBeVisible();
  await expect(page.getByText("平均支払額", { exact: true })).toHaveCount(0);
  await page.getByLabel("名目で検索").fill("E2Eコーヒー");
  await expect(page.locator(".search-result strong")).toHaveText("1");
  await expect(page.locator(".payment-row").filter({ hasText: "E2Eコーヒー" })).toHaveCount(1);
  await expect(page.locator(".payment-row").filter({ hasText: "E2Eホテル" })).toHaveCount(0);
});

test("imports a validated JSON backup and exports CSV and JSON", async ({ page }) => {
  await page.goto("/settings");
  await expect(page.getByRole("heading", { name: "設定" })).toBeVisible();
  const timestamp = "2099-01-01T00:00:00.000Z";
  const payload = {
    schemaVersion: 1,
    exportedAt: timestamp,
    payments: [{
      id: "e2e-import-payment",
      amount: 3400,
      paymentMethodId: "e2e-import-method",
      title: "E2Eバックアップ",
      groupId: "e2e-import-group",
      paidAt: "2026-09-09T12:00:00.000Z",
      createdAt: timestamp,
      updatedAt: timestamp,
      deletedAt: null,
      groupName: "E2Eバックアップグループ",
      paymentMethodName: "E2Eバックアップ方法",
    }],
    groups: [{
      id: "e2e-import-group",
      name: "E2Eバックアップグループ",
      status: "active",
      createdAt: timestamp,
      updatedAt: timestamp,
      deletedAt: null,
    }],
    paymentMethods: [{
      id: "e2e-import-method",
      name: "E2Eバックアップ方法",
      sortOrder: 0,
      isActive: false,
      createdAt: timestamp,
      updatedAt: timestamp,
      deletedAt: null,
    }],
    settings: {
      id: "local",
      currentGroupId: "e2e-import-group",
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  };

  await page.locator("#payment-import-file").setInputFiles({
    name: "payment-backup.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(payload)),
  });
  await expect(page.getByText("payment-backup.jsonの内容を確認してください。", { exact: true })).toBeVisible();
  await expect(page.locator(".import-summary")).toContainText("1件");
  await page.getByRole("button", { name: "この内容を取り込む", exact: true }).click();
  await expect(page.getByText("4件を取り込みました。", { exact: true })).toBeVisible();

  const csvDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "CSVをダウンロード", exact: true }).click();
  expect((await csvDownload).suggestedFilename()).toMatch(/\.csv$/);
  const jsonDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "JSONをダウンロード", exact: true }).click();
  expect((await jsonDownload).suggestedFilename()).toMatch(/\.json$/);

  await page.getByRole("link", { name: "履歴", exact: true }).click();
  await expect(page.locator(".payment-row").filter({ hasText: "E2Eバックアップ" })).toHaveCount(1);
});

test("keeps local payment registration available offline and navigates cached PWA routes", async ({ page, context }) => {
  await openHome(page);
  await page.goto("/payments");
  await expect(page.getByRole("heading", { name: "支払い履歴" })).toBeVisible();
  await page.goto("/");
  await expect(page.getByLabel("金額", { exact: true })).toBeVisible();
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });

  await context.setOffline(true);
  await registerPayment(page, "760", "E2Eオフライン");
  await page.getByRole("link", { name: "履歴", exact: true }).click();
  await expect(page.getByRole("heading", { name: "支払い履歴" })).toBeVisible();
  await expect(page.locator(".payment-row").filter({ hasText: "E2Eオフライン" })).toHaveCount(1);
  await context.setOffline(false);
});

test("flushes an offline payment after authenticated online recovery", async ({ page, context }) => {
  test.skip(!process.env.E2E_AUTH_USER_ID, "requires the CI-only E2E auth provider");

  await signInForSync(page);
  await context.setOffline(true);
  await registerPayment(page, "1120", "E2E同期復帰");

  await page.goto("/settings");
  await expect(page.getByText("1件の変更が同期待ち", { exact: true })).toBeVisible();

  await context.setOffline(false);
  // Playwright restores transport here but does not consistently dispatch the
  // browser event that the application uses to start recovery.
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.reload();
  await expect.poll(() => outboxCount(page), { timeout: 30_000 }).toBe(0);
  await expect(page.getByText("同期待ちの変更はありません", { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.locator(".network-status")).toHaveText("オンライン", { timeout: 30_000 });
});

test("creates a group, applies it to a payment, and unlinks it on deletion", async ({ page }) => {
  await page.goto("/groups");
  await expect(page.getByRole("heading", { name: "グループ" })).toBeVisible();
  await page.getByLabel("グループ名").fill("E2E旅行");
  await page.getByRole("button", { name: "＋ 作成", exact: true }).click();
  await expect(page.getByText("E2E旅行", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "現在のグループにする", exact: true }).click();

  await page.getByRole("link", { name: "記録", exact: true }).click();
  await openHome(page);
  await registerPayment(page, "2100", "E2E旅行支払い");
  await page.getByRole("link", { name: "グループ", exact: true }).click();
  await page.locator('a[href^="/groups/"]').filter({ hasText: "E2E旅行" }).click();
  await expect(page).toHaveURL(/\/groups\/[^/]+$/);
  await expect(page.getByRole("heading", { name: "E2E旅行" })).toBeVisible();
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "グループを削除", exact: true }).click();
  await expect(page).toHaveURL(/\/groups$/);
  await expect(page.getByText("E2E旅行", { exact: true })).toHaveCount(0);

  await page.getByRole("link", { name: "履歴", exact: true }).click();
  await expect(page.locator(".payment-row").filter({ hasText: "E2E旅行支払い" })).toHaveCount(1);
});

test("keeps archived payment methods visible in payment history", async ({ page }) => {
  await page.goto("/settings/payment-methods");
  await expect(page.getByRole("heading", { name: "支払い方法" })).toBeVisible();
  await page.getByLabel("支払い方法名").fill("E2Eアーカイブ方法");
  await page.getByRole("button", { name: "＋ 追加", exact: true }).click();
  await expect(page.getByLabel("E2Eアーカイブ方法の名前", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "変更を保存", exact: true }).click();
  await expect(page.getByText("支払い方法の変更を保存しました。", { exact: true })).toBeVisible();

  await page.getByRole("link", { name: "記録", exact: true }).click();
  await openHome(page);
  await registerPayment(page, "890", "E2Eアーカイブ履歴", "E2Eアーカイブ方法");
  await page.goto("/settings/payment-methods");
  const methodRow = page.locator(".method-item").filter({ has: page.getByLabel("E2Eアーカイブ方法の名前", { exact: true }) });
  await methodRow.getByRole("button", { name: "アーカイブ", exact: true }).click();
  await expect(page.locator(".archive-list").getByText("E2Eアーカイブ方法", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "変更を保存", exact: true }).click();
  await expect(page.getByText("支払い方法の変更を保存しました。", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "変更を保存", exact: true })).toHaveCount(0);

  await page.getByRole("link", { name: "履歴", exact: true }).click();
  await expect(page.locator(".payment-row").filter({ hasText: "E2Eアーカイブ履歴" })).toContainText("E2Eアーカイブ方法");
});

test("saves multiple names, a new method and reordering in a single batch", async ({ page }) => {
  await page.goto("/settings/payment-methods");
  await expect(page.getByRole("heading", { name: "支払い方法" })).toBeVisible();
  const originalOutbox = await outboxCount(page);
  await page.getByLabel("支払い方法名", { exact: true }).fill("E2E並び替え前");
  await page.getByRole("button", { name: "＋ 追加", exact: true }).click();
  const row = page.locator(".method-item").filter({ has: page.getByLabel("E2E並び替え前の名前", { exact: true }) });
  await expect(row).toBeVisible();
  await row.getByRole("textbox", { name: "E2E並び替え前の名前", exact: true }).fill("E2E並び替え後");
  const editedRow = page.locator(".method-item").filter({ has: page.getByLabel("E2E並び替え後の名前", { exact: true }) });
  await expect(editedRow.getByText("未保存", { exact: true })).toBeVisible();
  await editedRow.getByRole("button", { name: "上へ" }).click();
  await page.getByRole("textbox", { name: "現金の名前", exact: true }).fill("現金を改名");
  await expect.poll(() => outboxCount(page)).toBe(originalOutbox);
  await page.getByRole("button", { name: "変更を保存", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "支払い方法の変更を保存しました" })).toBeVisible();

  const currentOrder = await page.locator(".method-panel:not(.archive-list) .method-editor input").evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value));
  expect(currentOrder).toContain("E2E並び替え後");
  expect(currentOrder).toContain("現金を改名");
  expect(currentOrder.at(-1)).not.toBe("E2E並び替え後");
  await page.reload();
  await expect(page.getByRole("heading", { name: "支払い方法" })).toBeVisible();
  const reloadedOrder = await page.locator(".method-panel:not(.archive-list) .method-editor input").evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value));
  expect(reloadedOrder).toEqual(currentOrder);

  await page.getByRole("link", { name: "記録", exact: true }).click();
  await expect(page.getByRole("button", { name: "E2E並び替え後", exact: true })).toBeVisible();
  const homeMethods = await page.locator(".method-grid button").allTextContents();
  expect(homeMethods.indexOf("E2E並び替え後")).toBe(currentOrder.indexOf("E2E並び替え後"));
});

test("keeps the full method draft after a failed batch save and allows retry", async ({ page }) => {
  await page.goto("/settings/payment-methods");
  await expect(page.getByRole("heading", { name: "支払い方法" })).toBeVisible();
  const method = page.locator(".method-item").filter({ has: page.getByLabel("現金の名前", { exact: true }) });
  await method.getByRole("textbox", { name: "現金の名前", exact: true }).fill("現金保存失敗テスト");
  await page.evaluate(() => {
    const original = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = function (value, key) {
      if (this.name === "outbox") throw new Error("E2E simulated save failure");
      return original.call(this, value, key);
    };
  });
  await page.getByRole("button", { name: "変更を保存", exact: true }).click();
  await expect(page.locator(".error-banner[role='alert']")).toContainText("E2E simulated save failure");
  await expect(method.getByRole("textbox", { name: "現金の名前", exact: true })).toHaveValue("現金保存失敗テスト");
  await expect(method.getByText("未保存", { exact: true })).toBeVisible();
  page.once("dialog", (dialog) => dialog.accept());
  await page.reload();
  await expect(page.getByRole("textbox", { name: "現金の名前", exact: true })).toHaveValue("現金保存失敗テスト");
  await page.getByRole("button", { name: "変更を保存", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "現金保存失敗テストの名前", exact: true })).toBeVisible();
});

test("confirms navigation when payment method edits are unsaved", async ({ page }) => {
  await page.goto("/settings/payment-methods");
  await expect(page.getByRole("heading", { name: "支払い方法" })).toBeVisible();
  await page.getByRole("textbox", { name: "現金の名前", exact: true }).fill("現金の未保存下書き");
  await expect(page.getByText("未保存の変更があります", { exact: false })).toBeVisible();

  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toContain("変更を破棄して移動しますか？");
    await dialog.dismiss();
  });
  await page.getByRole("link", { name: "設定に戻る" }).click();
  await expect(page).toHaveURL(/\/settings\/payment-methods$/);
  await expect(page.getByRole("textbox", { name: "現金の名前", exact: true })).toHaveValue("現金の未保存下書き");

  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("link", { name: "履歴", exact: true }).click();
  await expect(page).toHaveURL(/\/payments$/);
  await page.goto("/settings/payment-methods");
  await expect(page.getByRole("textbox", { name: "現金の名前", exact: true })).toHaveValue("現金");
});

test("warns on navigation and reload while the add-name field is not yet staged", async ({ page }) => {
  await page.goto("/settings/payment-methods");
  await expect(page.getByRole("heading", { name: "支払い方法" })).toBeVisible();
  const originalOutbox = await outboxCount(page);
  const addName = page.getByRole("textbox", { name: "支払い方法名", exact: true });
  await addName.fill("E2E追加欄のみ");
  await expect(page.getByText("入力中の名前はまだ追加されていません", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: "変更を保存", exact: true })).toBeDisabled();

  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toContain("変更を破棄して移動しますか？");
    await dialog.dismiss();
  });
  await page.getByRole("link", { name: "設定に戻る" }).click();
  await expect(page).toHaveURL(/\/settings\/payment-methods$/);
  await expect(addName).toHaveValue("E2E追加欄のみ");

  page.once("dialog", (dialog) => dialog.accept());
  await page.reload();
  await expect(addName).toHaveValue("E2E追加欄のみ");
  expect(await outboxCount(page)).toBe(originalOutbox);

  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("link", { name: "設定に戻る" }).click();
  await expect(page).toHaveURL(/\/settings$/);
  await page.goto("/settings/payment-methods");
  await expect(addName).toHaveValue("");
});

test("cancels individual staged additions while retaining other unsaved edits", async ({ page }) => {
  await page.goto("/settings/payment-methods");
  await expect(page.getByRole("heading", { name: "支払い方法" })).toBeVisible();
  const originalOutbox = await outboxCount(page);
  await page.getByRole("textbox", { name: "現金の名前", exact: true }).fill("E2E既存編集を維持");

  await page.getByLabel("支払い方法名", { exact: true }).fill("E2E仮追加を取消");
  await page.getByRole("button", { name: "＋ 追加", exact: true }).click();
  const added = page.locator(".method-item").filter({ has: page.getByRole("textbox", { name: "E2E仮追加を取消の名前", exact: true }) });
  await added.getByRole("button", { name: "追加を取り消す" }).click();
  await expect(page.getByRole("textbox", { name: "E2E仮追加を取消の名前", exact: true })).toHaveCount(0);

  await page.getByLabel("支払い方法名", { exact: true }).fill("E2E仮追加をアーカイブ");
  await page.getByRole("button", { name: "＋ 追加", exact: true }).click();
  await page.locator(".method-item").filter({ has: page.getByRole("textbox", { name: "E2E仮追加をアーカイブの名前", exact: true }) }).getByRole("button", { name: "アーカイブ" }).click();
  const archived = page.locator(".archive-list .method-item").filter({ hasText: "E2E仮追加をアーカイブ" });
  await archived.getByRole("button", { name: "追加を取り消す" }).click();
  await expect(archived).toHaveCount(0);

  await expect(page.getByRole("textbox", { name: "現金の名前", exact: true })).toHaveValue("E2E既存編集を維持");
  await expect(page.getByRole("button", { name: "変更を保存", exact: true })).toBeEnabled();
  expect(await outboxCount(page)).toBe(originalOutbox);
  await page.getByRole("button", { name: "変更を保存", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "支払い方法の変更を保存しました" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("textbox", { name: "E2E既存編集を維持の名前", exact: true })).toBeVisible();
  await expect(page.getByText("E2E仮追加を取消")).toHaveCount(0);
  await expect(page.getByText("E2E仮追加をアーカイブ")).toHaveCount(0);
});

test("discards staged add, archive and reorder without touching IndexedDB or outbox", async ({ page }) => {
  await page.goto("/settings/payment-methods");
  await expect(page.getByRole("heading", { name: "支払い方法" })).toBeVisible();
  const originalOutbox = await outboxCount(page);
  const originalOrder = await page.locator(".method-panel:not(.archive-list) .method-editor input").evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value));
  await page.getByLabel("支払い方法名", { exact: true }).fill("E2E未確定追加");
  await page.getByRole("button", { name: "＋ 追加", exact: true }).click();
  await page.locator(".method-item").filter({ has: page.getByRole("textbox", { name: "現金の名前", exact: true }) }).getByRole("button", { name: "アーカイブ" }).click();
  await page.locator(".method-item").filter({ has: page.getByRole("textbox", { name: "E2E未確定追加の名前", exact: true }) }).getByRole("button", { name: "上へ" }).click();
  await expect(page.locator(".archive-list").getByText("現金", { exact: true })).toBeVisible();
  await expect.poll(() => outboxCount(page)).toBe(originalOutbox);
  await page.getByRole("button", { name: "変更を破棄", exact: true }).click();
  await expect(page.getByRole("button", { name: "変更を保存", exact: true })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "E2E未確定追加の名前", exact: true })).toHaveCount(0);
  const discardedOrder = await page.locator(".method-panel:not(.archive-list) .method-editor input").evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value));
  expect(discardedOrder).toEqual(originalOrder);
  expect(await outboxCount(page)).toBe(originalOutbox);
});

test("restores the full draft after browser history navigation", async ({ page }) => {
  await page.goto("/settings");
  await page.getByRole("link", { name: "支払い方法", exact: false }).click();
  await expect(page.getByRole("heading", { name: "支払い方法" })).toBeVisible();
  await page.getByLabel("支払い方法名", { exact: true }).fill("E2E戻る復元");
  await page.getByRole("button", { name: "＋ 追加", exact: true }).click();
  const originalOutbox = await outboxCount(page);
  await page.evaluate(() => history.back());
  await expect(page).toHaveURL(/\/settings$/);
  await page.evaluate(() => history.forward());
  await expect(page).toHaveURL(/\/settings\/payment-methods$/);
  await expect(page.getByRole("textbox", { name: "E2E戻る復元の名前", exact: true })).toBeVisible();
  expect(await outboxCount(page)).toBe(originalOutbox);
});

test("keeps the mobile save bar above bottom navigation", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/settings/payment-methods");
  await expect(page.getByRole("textbox", { name: "現金の名前", exact: true })).toBeVisible();
  await page.getByRole("textbox", { name: "現金の名前", exact: true }).fill("E2Eスマホ編集");
  const action = page.locator(".method-save-bar");
  const nav = page.locator(".bottom-nav");
  await expect(action).toBeVisible();
  const actionBox = await action.boundingBox();
  const navBox = await nav.boundingBox();
  expect(actionBox).not.toBeNull();
  expect(navBox).not.toBeNull();
  expect(actionBox!.y + actionBox!.height).toBeLessThanOrEqual(navBox!.y);
  await expect(page.getByRole("button", { name: "変更を保存", exact: true })).toBeInViewport();
  await expect(page.getByRole("button", { name: "変更を破棄", exact: true })).toBeInViewport();
});

test("blocks navigation while a payment method save is still pending", async ({ page }) => {
  await page.goto("/settings/payment-methods");
  await expect(page.getByRole("heading", { name: "支払い方法" })).toBeVisible();
  await page.getByRole("textbox", { name: "現金の名前", exact: true }).fill("E2E保存待ち現金");

  // Keep a real IndexedDB write transaction active, so the following rename
  // cannot commit until the test explicitly releases its transaction lock.
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open("payment-manager-local");
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const transaction = db.transaction(["paymentMethods", "outbox"], "readwrite");
    const store = transaction.objectStore("paymentMethods");
    let holding = true;
    (window as Window & { releaseMethodLock?: () => void }).releaseMethodLock = () => { holding = false; };
    const keepAlive = () => {
      const read = store.get("default-method-0");
      read.onsuccess = () => { if (holding) keepAlive(); };
    };
    transaction.oncomplete = () => db.close();
    transaction.onabort = () => db.close();
    keepAlive();
  });

  try {
    await page.getByRole("button", { name: "変更を保存", exact: true }).click();
    await expect(page.getByText("変更の保存中…", { exact: true })).toBeVisible();

    page.once("dialog", async (dialog) => {
      expect(dialog.type()).toBe("alert");
      expect(dialog.message()).toContain("保存処理中");
      expect(dialog.message()).not.toContain("破棄");
      await dialog.accept();
    });
    await page.getByRole("link", { name: "履歴", exact: true }).click();
    await expect(page).toHaveURL(/\/settings\/payment-methods$/);
  } finally {
    await page.evaluate(() => (window as Window & { releaseMethodLock?: () => void }).releaseMethodLock?.());
  }

  await expect(page.getByRole("status").filter({ hasText: "支払い方法の変更を保存しました" })).toBeVisible();
  await page.getByRole("link", { name: "履歴", exact: true }).click();
  await expect(page).toHaveURL(/\/payments$/);
});

test("does not offer restoration for a deleted payment method", async ({ page }) => {
  await page.goto("/settings/payment-methods");
  await expect(page.getByRole("heading", { name: "支払い方法" })).toBeVisible();
  await page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("payment-manager-local");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const timestamp = new Date().toISOString();
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction("paymentMethods", "readwrite");
      transaction.objectStore("paymentMethods").put({
        id: "e2e-deleted-method", name: "E2E削除済み方法", sortOrder: 10000,
        isActive: false, createdAt: timestamp, updatedAt: timestamp, deletedAt: timestamp,
      });
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
      transaction.onerror = () => reject(transaction.error);
    });
    database.close();
    window.dispatchEvent(new CustomEvent("payment-manager:local-data-changed", {
      detail: { kind: "paymentMethods", entityId: "e2e-deleted-method", source: "local" },
    }));
  });
  const row = page.locator(".archive-list .method-item").filter({ hasText: "E2E削除済み方法" });
  await expect(row).toContainText("削除済み（再表示不可）");
  await expect(row.getByRole("button", { name: "再表示" })).toHaveCount(0);
});
