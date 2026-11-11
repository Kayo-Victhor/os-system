export function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

/** Prisma's PostgreSQL insensitive equals uses ILIKE. E-mail addresses must
 * be literals: '_' and '%' are valid local-part characters, not wildcards. */
export function identityEmailFilter(value: string) {
  return {
    equals: normalizeEmail(value).replace(/[\\%_]/g, "\\$&"),
    mode: "insensitive" as const,
  };
}
