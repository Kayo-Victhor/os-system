import "dotenv/config";

import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { provisionTenant } from "../src/services/tenant-provisioning.service.js";

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});

async function main() {
  const name = process.env.PROVISION_TENANT_NAME;
  const slug = process.env.PROVISION_TENANT_SLUG;
  const adminEmail = process.env.PROVISION_ADMIN_EMAIL;
  const adminPassword = process.env.PROVISION_ADMIN_PASSWORD;

  if (!name || !slug || !adminEmail || !adminPassword) {
    throw new Error(
      "PROVISION_TENANT_NAME, PROVISION_TENANT_SLUG, PROVISION_ADMIN_EMAIL e "
      + "PROVISION_ADMIN_PASSWORD precisam estar configurados.",
    );
  }

  const result = await provisionTenant(prisma, {
    name,
    slug,
    adminEmail,
    adminPassword,
  });
  console.log(`Empresa provisionada com sucesso: ${result.tenant.slug}.`);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : "Falha ao provisionar empresa.");
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
