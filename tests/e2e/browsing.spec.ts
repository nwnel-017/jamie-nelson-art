import { test, expect } from "@playwright/test";
const id = "550e8400-e29b-41d4-a716-446655440000";
test("visitor opens an artwork from the portfolio", async ({ page }) => {
  await page.goto("/artworks/gallery");
  await expect(page.getByRole("heading", { name: "Portfolio" })).toBeVisible();
  const image = page.getByRole("img", { name: "CI Flowers" });
  await expect(image).toBeVisible();
  await expect
    .poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBeGreaterThan(0);
  await page.locator(`a[href="/artworks/${id}"]`).click();
  await expect(page).toHaveURL(`/artworks/${id}`);
  await expect(page.getByRole("heading", { name: "CI Flowers" })).toBeVisible();
  await expect(page.getByText("Original flower painting")).toBeVisible();
});
test("visitor can load an artwork directly and view its image", async ({
  page,
}) => {
  await page.goto(`/artworks/${id}`);
  await expect(page.getByRole("heading", { name: "CI Flowers" })).toBeVisible();
  const image = page.getByRole("img", { name: "CI Flowers", exact: true });
  await expect
    .poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBeGreaterThan(0);
});

test("visitor can browse a collection and its artwork", async ({ page }) => {
  await page.goto("/collections/collections");
  await expect(page.getByText("CI Botanicals")).toBeVisible();
  await page.getByText("CI Botanicals").click();
  await expect(page).toHaveURL(
    "/collections/660e8400-e29b-41d4-a716-446655440000",
  );
  await expect(
    page.getByRole("heading", { name: "CI Botanicals" }),
  ).toBeVisible();
  await expect(page.getByText("CI Flowers")).toBeVisible();
  const image = page.locator("img.artwork").first();
  await expect
    .poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBeGreaterThan(0);
});

test("the artist can dismiss feedback and retry without losing their text", async ({ page }) => {
  const requests: string[] = [];
  await page.route("**/api/agent/preview-feedback", async (route) => {
    const { feedback } = route.request().postDataJSON();
    if (feedback === undefined) return route.fulfill({ json: { state: "available" } });
    requests.push(feedback);
    return requests.length === 1
      ? route.fulfill({ status: 503, json: { statusMessage: "Could not send feedback. Please retry." } })
      : route.fulfill({ json: { state: "received" } });
  });
  await page.goto("/artworks/gallery");
  const open = page.getByRole("button", { name: "This doesn’t look right" });
  const dialog = page.getByRole("dialog");
  const feedback = dialog.getByRole("textbox");
  const send = dialog.getByRole("button", { name: "Send feedback" });

  await open.click();
  await feedback.fill("   ");
  await expect(send).toBeDisabled();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  expect(requests).toEqual([]);

  await open.click();
  await feedback.fill("Make the blue lighter.");
  await send.click();
  await expect(dialog.getByRole("alert")).toContainText("Please retry.");
  await expect(feedback).toHaveValue("Make the blue lighter.");
  await send.click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("Feedback received.")).toBeVisible();
  expect(requests).toEqual(["Make the blue lighter.", "Make the blue lighter."]);
});

test("the artist can keep browsing a preview after feedback goes to developer review", async ({ page }) => {
  await page.route("**/api/agent/preview-feedback", (route) => route.fulfill({
    json: { state: route.request().postDataJSON().feedback ? "manual_review" : "available" },
  }));
  await page.goto("/artworks/gallery");
  await page.getByRole("button", { name: "This doesn’t look right" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox").fill("Move the gallery to a new page.");
  await dialog.getByRole("button", { name: "Send feedback" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("Feedback received. Developer review is needed.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Portfolio" })).toBeVisible();
});
