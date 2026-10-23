import { test, expect } from "../support/fixtures.js";
import { gotoCompany } from "../support/navigation.js";

test("rotas antigas informam a ausência de empresa sem tentar autenticar", async ({ page }) => {
  const authenticationRequests: string[] = [];
  page.on("request", request => {
    if (new URL(request.url()).pathname.startsWith("/auth/")) authenticationRequests.push(request.url());
  });
  for (const path of ["/login", "/customer/login", "/esqueci-senha", "/"]) {
    await page.goto(path);
    await expect(page.getByRole("heading", { name: "Empresa não informada" })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe(path);
  }
  expect(authenticationRequests).toEqual([]);
});

test("login utiliza o slug da URL e mantém a navegação da empresa", async ({ page, admin }, testInfo) => {
  await gotoCompany(page, "/login");
  await expect(page).toHaveTitle(/OS System/i);
  const loginResponse = page.waitForResponse(response => new URL(response.url()).pathname === "/auth/login");
  await page.getByLabel("E-mail *").fill(admin.email);
  await page.getByLabel("Senha *").fill(admin.password);
  await page.getByRole("button", { name: "Entrar", exact: true }).click();
  const response = await loginResponse;
  expect(response.status()).toBe(200);
  expect(response.request().headers()["x-tenant-slug"]).toBe("os-system");
  await expect(page).toHaveURL(/\/empresa\/os-system\/?$/);
  await page.getByRole("link", { name: "Ordens de serviço", exact: true }).click();
  await expect(page).toHaveURL(/\/empresa\/os-system\/service-orders$/);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("tenant-orders.png"), fullPage: false });
});
