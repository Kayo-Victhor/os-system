import { prisma } from "../lib/prisma.js";
import { requireTenantId } from "../lib/tenant-scope.js";
import { normalizeEmail, identityEmailFilter } from "../lib/email.js";
import { documentExists, normalizeDocument } from "../lib/document.js";
import { hashPassword } from "../lib/password.js";
import { lockIdentityEmail } from "../lib/identity-email.js";
import {
  generatePendingCustomerRegistrationToken,
  hashPendingCustomerRegistrationToken,
  PENDING_CUSTOMER_REGISTRATION_TOKEN_TTL_SECONDS,
  PENDING_CUSTOMER_REGISTRATION_TTL_SECONDS,
} from "../lib/tokens.js";
import type { RegisterInput } from "../schemas/user.schema.js";
import { enqueueLinkEmail } from "./email-outbox.service.js";
import type { Prisma } from "../generated/prisma/client.js";
import type { TenantContext } from "../middlewares/tenant.middleware.js";

export const CUSTOMER_REGISTRATION_MESSAGE =
  "Se os dados forem válidos, enviaremos um e-mail para confirmação.";

export type CustomerRegistrationConfirmationResult = "CONFIRMED" | "INVALID";

interface LockedPendingRegistration {
  id: string;
  tenantId: string | null;
  name: string;
  email: string;
  passwordHash: string;
  phone: string | null;
  document: string | null;
  address: string | null;
  pendingExpiresAt: Date;
  tokenExpiresAt: Date;
}

interface LockedPendingRegistrationForResend {
  id: string;
  email: string;
}

async function hasIdentityConflict(email: string, tenantId: string, document?: string, db: Prisma.TransactionClient = prisma) {
  const [user, customerAccount, customerWithDocument] = await Promise.all([
    db.user.findFirst({
      where: { tenantId, email: identityEmailFilter(email) },
      select: { id: true },
    }),
    db.customerAccount.findFirst({
      where: { tenantId, email: identityEmailFilter(email) },
      select: { id: true },
    }),
    document
      ? documentExists(db, tenantId, document)
      : Promise.resolve(null),
  ]);

  return Boolean(user || customerAccount || customerWithDocument);
}

/** Prevent suspension from racing a registration commit. All three flows lock
 * tenant → identity e-mail → pending/token, avoiding inverted row/advisory locks. */
async function lockActiveTenant(tx: Prisma.TransactionClient, tenant: TenantContext) {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "Tenant"
    WHERE "id" = ${tenant.id} AND "slug" = ${tenant.slug} AND "status" = 'ACTIVE'
    FOR SHARE
  `;
  return rows.length === 1;
}

export async function requestCustomerRegistration(data: RegisterInput, tenant: TenantContext): Promise<boolean> {
  requireTenantId(tenant.id);
  const email = normalizeEmail(data.email);
  const [identityConflict, passwordHash] = await Promise.all([
    hasIdentityConflict(email, tenant.id, data.document),
    hashPassword(data.password),
  ]);
  if (identityConflict) return false;
  const { token, tokenHash } = generatePendingCustomerRegistrationToken();
  const now = Date.now();
  const pendingExpiresAt = new Date(
    now + PENDING_CUSTOMER_REGISTRATION_TTL_SECONDS * 1000,
  );
  const tokenExpiresAt = new Date(
    now + PENDING_CUSTOMER_REGISTRATION_TOKEN_TTL_SECONDS * 1000,
  );

  return prisma.$transaction(async (tx) => {
    if (!await lockActiveTenant(tx, tenant)) return false;
    await lockIdentityEmail(tx, email, tenant.id);
    const existing = await tx.pendingCustomerRegistration.findFirst({
      where: { tenantId: tenant.id, email: identityEmailFilter(email) }, select: { id: true },
    });
    if (await hasIdentityConflict(email, tenant.id, data.document, tx)) return false;
    const pendingData = {
      name: data.name,
      passwordHash,
      phone: data.phone,
      document: data.document ? normalizeDocument(data.document) : undefined,
      address: data.address,
      expiresAt: pendingExpiresAt,
    };
    const registration = existing
      ? await tx.pendingCustomerRegistration.update({ where: { id: existing.id, tenantId: tenant.id }, data: pendingData, select: { id: true, email: true } })
      : await tx.pendingCustomerRegistration.create({ data: { ...pendingData, tenantId: tenant.id, email }, select: { id: true, email: true } });

    const verificationToken = await tx.pendingCustomerRegistrationToken.upsert({
      where: { pendingRegistrationId: registration.id },
      update: { tokenHash, expiresAt: tokenExpiresAt, createdAt: new Date() },
      create: {
        pendingRegistrationId: registration.id,
        tokenHash,
        expiresAt: tokenExpiresAt,
      },
      select: { id: true },
    });

    await enqueueLinkEmail({
      tx,
      type: "CUSTOMER_REGISTRATION_VERIFICATION",
      recipient: registration.email,
      token,
      tokenHash,
      relatedEntityId: verificationToken.id,
      tenant,
    });
    return true;
  });
}

export async function resendCustomerRegistration(emailInput: string, tenant: TenantContext): Promise<boolean> {
  requireTenantId(tenant.id);
  const email = normalizeEmail(emailInput);
  if (await hasIdentityConflict(email, tenant.id)) return false;

  const { token, tokenHash } = generatePendingCustomerRegistrationToken();
  const tokenExpiresAt = new Date(
    Date.now() + PENDING_CUSTOMER_REGISTRATION_TOKEN_TTL_SECONDS * 1000,
  );

  return prisma.$transaction(async (tx) => {
    if (!await lockActiveTenant(tx, tenant)) return false;
    await lockIdentityEmail(tx, email, tenant.id);
    const [pending] = await tx.$queryRaw<LockedPendingRegistrationForResend[]>`
      SELECT "id", "email"
      FROM "PendingCustomerRegistration"
      WHERE lower("email") = ${email} AND "tenantId" = ${tenant.id} AND "expiresAt" > NOW()
      FOR UPDATE
    `;
    if (!pending) return false;

    const verificationToken = await tx.pendingCustomerRegistrationToken.upsert({
      where: { pendingRegistrationId: pending.id },
      update: { tokenHash, expiresAt: tokenExpiresAt, createdAt: new Date() },
      create: {
        pendingRegistrationId: pending.id,
        tokenHash,
        expiresAt: tokenExpiresAt,
      },
      select: { id: true },
    });

    await enqueueLinkEmail({
      tx,
      type: "CUSTOMER_REGISTRATION_VERIFICATION",
      recipient: pending.email,
      token,
      tokenHash,
      relatedEntityId: verificationToken.id,
      tenant,
    });
    return true;
  });
}

export async function isPendingCustomerRegistrationTokenValid(token: string) {
  const tokenHash = hashPendingCustomerRegistrationToken(token);
  const now = new Date();
  const stored = await prisma.pendingCustomerRegistrationToken.findUnique({
    where: { tokenHash },
    include: { pendingRegistration: { select: { expiresAt: true, tenant: { select: { status: true } } } } },
  });

  return Boolean(
    stored &&
      stored.expiresAt > now &&
      stored.pendingRegistration.tenant?.status === "ACTIVE" &&
      stored.pendingRegistration.expiresAt > now,
  );
}

/**
 * Converts one pending registration into exactly one Customer identity.
 *
 * PostgreSQL locks both the token and its pending row before validating them.
 * A concurrent request for the same HMAC therefore waits for the first one;
 * after that transaction deletes the pending row, the waiting query observes
 * no row and cannot create a second identity. Database unique constraints are
 * the second line of defence for account e-mail, document and customerId.
 */
export async function confirmCustomerRegistration(
  token: string,
  tenant: TenantContext,
): Promise<CustomerRegistrationConfirmationResult> {
  requireTenantId(tenant.id);
  const tokenHash = hashPendingCustomerRegistrationToken(token);

  return prisma.$transaction(async (tx) => {
    // Read identity first, then lock in the same order as request/resend.
    // The token and pending row are read again under lock before consuming.
    const candidate = await tx.pendingCustomerRegistrationToken.findUnique({
      where: { tokenHash },
      select: { pendingRegistration: { select: { email: true, tenantId: true } } },
    });
    if (!candidate || candidate.pendingRegistration.tenantId !== tenant.id) return "INVALID";
    if (!await lockActiveTenant(tx, tenant)) return "INVALID";
    const email = await lockIdentityEmail(tx, candidate.pendingRegistration.email, tenant.id);
    const [pending] = await tx.$queryRaw<LockedPendingRegistration[]>`
      SELECT
        pending."id",
        pending."tenantId",
        pending."name",
        pending."email",
        pending."passwordHash",
        pending."phone",
        pending."document",
        pending."address",
        pending."expiresAt" AS "pendingExpiresAt",
        registration_token."expiresAt" AS "tokenExpiresAt"
      FROM "PendingCustomerRegistrationToken" AS registration_token
      INNER JOIN "PendingCustomerRegistration" AS pending
        ON pending."id" = registration_token."pendingRegistrationId"
      WHERE registration_token."tokenHash" = ${tokenHash}
      FOR UPDATE OF registration_token, pending
    `;

    const now = new Date();
    if (
      !pending ||
      !pending.tenantId ||
      pending.tenantId !== tenant.id ||
      pending.tokenExpiresAt <= now ||
      pending.pendingExpiresAt <= now
    ) {
      return "INVALID";
    }

    const [userConflict, accountConflict, documentConflict] = await Promise.all([
      tx.user.findFirst({
        where: { tenantId: tenant.id, email: identityEmailFilter(email) },
        select: { id: true },
      }),
      tx.customerAccount.findFirst({
        where: { tenantId: tenant.id, email: identityEmailFilter(email) },
        select: { id: true },
      }),
      pending.document
        ? documentExists(tx, tenant.id, pending.document)
        : Promise.resolve(null),
    ]);
    if (userConflict || accountConflict || documentConflict) return "INVALID";

    const customer = await tx.customer.create({
      data: {
        tenantId: pending.tenantId,
        name: pending.name,
        email: pending.email,
        phone: pending.phone,
        document: pending.document,
        address: pending.address,
      },
      select: { id: true },
    });

    await tx.customerAccount.create({
      data: {
        tenantId: pending.tenantId,
        customerId: customer.id,
        email: pending.email,
        passwordHash: pending.passwordHash,
        emailVerifiedAt: now,
        status: "ACTIVE",
      },
    });

    // The FK uses ON DELETE CASCADE, so consuming the pending registration
    // removes its only current token in the same atomic transaction.
    await tx.pendingCustomerRegistration.delete({ where: { id: pending.id } });

    return "CONFIRMED";
  });
}
