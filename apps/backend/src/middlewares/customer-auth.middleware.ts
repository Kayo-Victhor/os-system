import type { NextFunction, Response } from "express";

import { CUSTOMER_ACCESS_TOKEN_COOKIE } from "../lib/cookies.js";
import { prisma } from "../lib/prisma.js";
import { verifyCustomerAccessToken } from "../lib/tokens.js";
import { tenantMiddleware, requestTenant, type TenantRequest } from "./tenant.middleware.js";

export interface CustomerAuthenticatedRequest extends TenantRequest {
  customerAccountId?: string;
  customerId?: string;
  customerSessionId?: string;
  principalType?: "CUSTOMER_ACCOUNT";
}

export async function customerAuthMiddleware(
  req: CustomerAuthenticatedRequest,
  res: Response,
  next: NextFunction,
) {
  const token = req.cookies?.[CUSTOMER_ACCESS_TOKEN_COOKIE] as
    | string
    | undefined;
  if (!token) {
    res.status(401).json({ error: "Não autenticado" });
    return;
  }

  try {
    if (!req.tenant) {
      await tenantMiddleware(req, res, (error) => {
        if (error) next(error);
        else void customerAuthMiddleware(req, res, next);
      });
      return;
    }
    const payload = verifyCustomerAccessToken(token);
    const tenant = requestTenant(req);
    if (payload.tenantId !== tenant.id) {
      res.status(401).json({ error: "Sessão inválida ou expirada" }); return;
    }
    const session = await prisma.customerSession.findFirst({
      where: {
        id: payload.sid,
        customerAccountId: payload.sub,
        revokedAt: null,
        expiresAt: { gt: new Date() },
        customerAccount: {
          tenantId: tenant.id,
          tenant: { status: "ACTIVE" },
          customer: { tenantId: tenant.id },
          status: "ACTIVE",
          emailVerifiedAt: { not: null },
        },
      },
      select: {
        id: true,
        customerAccountId: true,
        customerAccount: { select: { customerId: true } },
      },
    });

    if (!session) {
      res.status(401).json({ error: "Sessão inválida ou expirada" });
      return;
    }

    req.customerAccountId = session.customerAccountId;
    req.customerId = session.customerAccount.customerId;
    req.customerSessionId = session.id;
    req.principalType = "CUSTOMER_ACCOUNT";
    next();
  } catch {
    res.status(401).json({ error: "Sessão inválida ou expirada" });
  }
}
