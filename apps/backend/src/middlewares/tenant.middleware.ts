import type { NextFunction, Request, Response } from "express";
import { prisma } from "../lib/prisma.js";

export interface TenantContext { id: string; slug: string; }
export interface TenantRequest extends Request { tenant?: TenantContext; }

export function requestTenant(req: TenantRequest): TenantContext {
  if (!req.tenant) throw new Error("Contexto de empresa não resolvido");
  return req.tenant;
}

/** Slug selects a company; database identity and session still authorize it. */
export async function tenantMiddleware(req: TenantRequest, res: Response, next: NextFunction) {
  const slug = req.get("x-tenant-slug");
  if (!slug || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 63) {
    res.status(400).json({ error: "Informe uma empresa válida na URL." });
    return;
  }
  try {
    const tenant = await prisma.tenant.findUnique({
      where: { slug }, select: { id: true, slug: true, status: true },
    });
    if (!tenant) { res.status(404).json({ error: "Empresa não encontrada." }); return; }
    if (tenant.status !== "ACTIVE") {
      res.status(403).json({ error: "Esta empresa está suspensa." }); return;
    }
    req.tenant = { id: tenant.id, slug: tenant.slug };
    next();
  } catch (error) { next(error); }
}
