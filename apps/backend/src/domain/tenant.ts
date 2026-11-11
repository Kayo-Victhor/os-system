import { z } from "zod";

import { normalizeEmail } from "../lib/email.js";
import { passwordSchema } from "../schemas/user.schema.js";

export const INITIAL_TENANT = Object.freeze({
  id: "00000000-0000-4000-8000-000000000001",
  name: "OS System",
  slug: "os-system",
} as const);

export const RESERVED_TENANT_SLUGS = Object.freeze([
  "admin",
  "api",
  "app",
  "auth",
  "login",
  "os-system",
  "register",
  "root",
  "system",
  "www",
] as const);

const tenantNameSchema = z.string({ error: "Informe o nome da empresa" })
  .trim()
  .min(2, "O nome da empresa deve ter pelo menos 2 caracteres")
  .max(120, "O nome da empresa deve ter no máximo 120 caracteres");

export const tenantSlugSchema = z.string({ error: "Informe o slug da empresa" })
  .trim()
  .toLowerCase()
  .min(3, "O slug deve ter pelo menos 3 caracteres")
  .max(63, "O slug deve ter no máximo 63 caracteres")
  .regex(
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
    "O slug deve conter apenas letras minúsculas, números e hífens entre segmentos",
  )
  .refine(
    (slug) => !(RESERVED_TENANT_SLUGS as readonly string[]).includes(slug),
    "Este slug é reservado pelo sistema",
  );

export const tenantProvisioningSchema = z.object({
  name: tenantNameSchema,
  slug: tenantSlugSchema,
  adminEmail: z.string({ error: "Informe o e-mail do administrador" })
    .transform(normalizeEmail)
    .pipe(z.string().email("Informe um e-mail de administrador válido")),
  adminPassword: passwordSchema,
});

export type TenantProvisioningInput = z.infer<typeof tenantProvisioningSchema>;
