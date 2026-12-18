import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

/**
 * Demo-mode end-to-end scenarios (brief §10):
 *  1. chat streams an answer with citations that open the cited chunk;
 *  2. admin upload → indexed by the worker → searchable in chat;
 *  3. a permission-restricted user cannot see a document (chat, URL, search);
 *  4. a permission revocation by an admin applies to the next question.
 */

async function login(page: Page, email: string) {
  await page.goto("/login");
  await page.getByTestId(`login-${email}`).click();
  await expect(page).toHaveURL(/\/chat/);
  await expect(page.getByTestId("current-user")).toBeVisible();
}

async function ask(page: Page, question: string) {
  await page.goto("/chat");
  await page.getByTestId("chat-input").fill(question);
  await page.getByTestId("chat-submit").click();
  const answer = page.getByTestId("assistant-message").last();
  await expect(answer.getByTestId("validation-badge")).toBeVisible({ timeout: 30_000 });
  // Expand the "sources provided to the model" panel (collapsed by default).
  const details = answer.locator("details");
  if ((await details.count()) > 0 && !(await details.evaluate((d) => (d as HTMLDetailsElement).open)))
    await details.locator("summary").click();
  return answer;
}

test("labels DEMO mode clearly", async ({ page }) => {
  await login(page, "bob@contoso.example");
  await expect(page.getByTestId("demo-banner")).toContainText("DEMO MODE");
  await expect(page.getByTestId("ai-mode")).toHaveText("DEMO");
});

test("chat streams an answer with verified citations that open the source chunk", async ({ page }) => {
  await login(page, "bob@contoso.example");
  const answer = await ask(page, "How many days per week can employees work remotely?");
  await expect(answer.getByTestId("answer-text")).toContainText("three days per week");
  await expect(answer.getByTestId("validation-badge")).toHaveText("citations verified");
  const chip = answer.getByTestId("citation-chip").first();
  await expect(chip).toBeVisible();
  await chip.click();
  const source = answer.getByTestId("source-item").first();
  await expect(source).toContainText("Remote Work Policy");
  // The conversation got a stable URL and appears in the sidebar.
  await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}$/);
  await source.getByRole("link").first().click();
  await expect(page.getByTestId("document-title")).toHaveText("Remote Work Policy");
});

test("admin upload is indexed by the worker and becomes searchable", async ({ page }) => {
  const marker = `ZEPHYR-${Date.now()}`;
  await login(page, "alice@contoso.example");
  await page.goto("/admin/documents");
  await page.getByTestId("upload-input").setInputFiles({
    name: "canteen-policy.md",
    mimeType: "text/markdown",
    buffer: Buffer.from(
      `# Canteen Policy\n\n## Opening hours\n\nThe canteen code is ${marker}. The canteen opens at 11:30 and closes at 14:00 every weekday.\n`,
    ),
  });
  await page.getByTestId("upload-principals").fill("org:all");
  await page.getByTestId("upload-submit").click();
  await expect(page.getByTestId("upload-results")).toContainText("queued for ingestion");

  // Worker picks the job up; poll the jobs page until completed.
  await expect(async () => {
    await page.goto("/admin/jobs");
    await expect(page.getByTestId("job-row").filter({ hasText: "Canteen Policy" }).first().getByTestId("job-status")).toHaveText(
      "completed",
    );
  }).toPass({ timeout: 45_000, intervals: [1_000, 2_000] });

  await page.goto(`/admin/search?q=${marker}&strategy=keyword`);
  await expect(page.getByTestId("search-result").first()).toContainText(marker);

  // Another (viewer) user can now find it in chat.
  await page.context().clearCookies();
  await login(page, "david@contoso.example");
  const answer = await ask(page, `When does the canteen open? (${marker})`);
  await expect(answer.getByTestId("answer-text")).toContainText("11:30");
});

test("search playground columns do not overlap (long titles and excerpts wrap inside their cell)", async ({ page }) => {
  await login(page, "alice@contoso.example");
  await page.goto("/admin/search?q=remote%20work%20policy%20equipment%20allowance&strategy=hybrid");
  await expect(page.getByTestId("search-result").first()).toBeVisible();
  // A cell whose content is wider than the cell paints over its neighbours.
  const overflowing = await page
    .getByTestId("search-result")
    .evaluateAll((rows) =>
      rows.flatMap((row, r) =>
        [...row.querySelectorAll("td")]
          .map((td, c) => ({ cell: `${r}:${c}`, overflow: td.scrollWidth - td.clientWidth }))
          .filter((x) => x.overflow > 1),
      ),
    );
  expect(overflowing).toEqual([]);
});

test("rejects an invalid upload with a clear message", async ({ page }) => {
  await login(page, "alice@contoso.example");
  await page.goto("/admin/documents");
  await page
    .getByTestId("upload-input")
    .setInputFiles({ name: "fake.pdf", mimeType: "application/pdf", buffer: Buffer.from("this is not a pdf at all") });
  await page.getByTestId("upload-submit").click();
  await expect(page.getByTestId("upload-results")).toContainText("fake.pdf");
  await expect(page.getByTestId("upload-results")).not.toContainText("queued");
});

test("a document whose ingestion fails is shown as failed with its error, not pending", async ({ page }) => {
  await login(page, "alice@contoso.example");
  await page.goto("/admin/documents");
  await page.getByTestId("upload-input").setInputFiles({
    name: "scanned-invoice.pdf",
    mimeType: "application/pdf",
    buffer: readFileSync(path.resolve("tests/fixtures/extraction/scanned-no-text.pdf")),
  });
  await page.getByTestId("upload-principals").fill("org:all");
  await page.getByTestId("upload-submit").click();
  await expect(page.getByTestId("upload-results")).toContainText("queued for ingestion");

  // The worker fails the job (no text layer, OCR disabled): the row must say so.
  await expect(async () => {
    await page.goto("/admin/documents");
    const row = page.getByTestId("document-row").filter({ hasText: "scanned-invoice" }).first();
    await expect(row.getByTestId("document-status")).toHaveText("failed");
    await expect(row.getByTestId("document-error")).toContainText("no text layer");
  }).toPass({ timeout: 45_000, intervals: [1_000, 2_000] });
});

test("a user outside the hr group cannot see HR-only documents", async ({ page, request }) => {
  // HR can.
  await login(page, "hana@contoso.example");
  const hr = await ask(page, "What is the salary band for a Staff Engineer?");
  await expect(hr.getByTestId("source-item").filter({ hasText: "Engineering Salary Bands 2026" }).first()).toBeVisible();
  const docLink = await hr
    .getByTestId("source-item")
    .filter({ hasText: "Engineering Salary Bands 2026" })
    .first()
    .getByRole("link")
    .first()
    .getAttribute("href");
  expect(docLink).toMatch(/^\/documents\//);

  // A viewer without the group: not in sources, URL is a 404, no admin access.
  await page.context().clearCookies();
  await login(page, "david@contoso.example");
  const viewer = await ask(page, "What is the salary band for a Staff Engineer?");
  await expect(viewer.getByTestId("source-item").filter({ hasText: "Engineering Salary Bands 2026" })).toHaveCount(0);
  const res = await page.goto(docLink!.split("?")[0]!);
  expect(res?.status()).toBe(404);
  const admin = await page.goto("/admin");
  expect(admin?.status()).toBe(404);
  // Unauthenticated API access is refused.
  const anon = await request.post("/api/chat", { data: { question: "salary bands" }, headers: { cookie: "" } });
  expect(anon.status()).toBe(401);
});

test("an admin revokes access and the next answer no longer uses the document", async ({ page }) => {
  await login(page, "alice@contoso.example");
  await page.goto("/admin/documents");
  const row = page.getByTestId("document-row").filter({ hasText: "Travel and Expense Policy" });
  await row.getByRole("textbox").fill("group:finance");
  await row.getByRole("button", { name: "Save" }).click();
  await expect(row.getByRole("textbox")).toHaveValue("group:finance");

  await page.context().clearCookies();
  await login(page, "bob@contoso.example");
  const answer = await ask(page, "What is the hotel cap in Paris?");
  await expect(answer.getByTestId("source-item").filter({ hasText: "Travel and Expense Policy" })).toHaveCount(0);
  await expect(answer.getByTestId("answer-text")).not.toContainText("EUR 160");
});
