export function tenantSlugFromPath(pathname: string): string | null {
  const match = /^\/empresa\/([a-z0-9]+(?:-[a-z0-9]+)*)(?:\/|$)/.exec(pathname);
  return match && match[1].length <= 63 ? match[1] : null;
}

export function tenantHeaders(pathname = window.location.pathname): Record<string, string> {
  const slug = tenantSlugFromPath(pathname);
  return slug ? { "x-tenant-slug": slug } : {};
}
