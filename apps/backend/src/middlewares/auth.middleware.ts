import type { NextFunction, Response } from "express";
import type { UserRole } from "../generated/prisma/client.js";
import { verifyAccessToken } from "../lib/tokens.js";
import { ACCESS_TOKEN_COOKIE } from "../lib/cookies.js";
import { prisma } from "../lib/prisma.js";
import { tenantMiddleware, requestTenant, type TenantRequest } from "./tenant.middleware.js";

export interface AuthenticatedRequest extends TenantRequest {
  userId?: string;
  userRole?: UserRole;
}

export async function authMiddleware(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
) {
  const token = req.cookies?.[ACCESS_TOKEN_COOKIE] as string | undefined;

  if (!token) {
    res.status(401).json({
      error: "Não autenticado",
    });

    return;
  }

  try {
    const payload = verifyAccessToken(token);
    const authorize = async () => {
      const tenant = requestTenant(req);
      if (payload.tenantId !== tenant.id || !await prisma.user.count({
        where: { id: payload.sub, role: payload.role, tenantId: tenant.id, tenant: { status: "ACTIVE" } },
      })) {
        res.status(401).json({ error: "Sessão inválida ou expirada" }); return;
      }
      req.userId = payload.sub;
      req.userRole = payload.role;
      next();
    };
    if (req.tenant) await authorize();
    else await tenantMiddleware(req, res, (error) => {
      if (error) next(error);
      else void authorize().catch(next);
    });
  } catch {
    res.status(401).json({
      error: "Sessão inválida ou expirada",
    });
  }
}
