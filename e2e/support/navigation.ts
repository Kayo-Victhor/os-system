import type { Page } from "@playwright/test";

/** Explicit company fixture, not an application fallback. */
export const COMPANY_PREFIX = "/empresa/os-system";

export function gotoCompany(page: Page, path: string, options?: Parameters<Page["goto"]>[1]) {
  return page.goto(`${COMPANY_PREFIX}${path}`, options);
}
