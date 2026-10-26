import type { Response } from "express";
import { requestTenant } from "../middlewares/tenant.middleware.js";
import type { Request } from "express";

import {
  createUser,
  listUsers,
  getUserById,
  updateUser,
  deleteUser,
  countAdmins,
  INTERNAL_USER_ROLES,
  primaryAdminDeleteError,
  primaryAdminUpdateError,
  IdentityEmailConflictError,
} from "../services/user.service.js";

import { createUserSchema, updateUserSchema } from "../schemas/user.schema.js";
import { mapPrismaError } from "../lib/prisma-errors.js";
import type { AuthenticatedRequest } from "../middlewares/auth.middleware.js";

export async function createUserController(
  req: Request,
  res: Response
) {
  const result = createUserSchema.safeParse(req.body);

  if (!result.success) {
    res.status(400).json({
      error: "Dados inválidos",
      details: result.error.flatten()
    });

    return;
  }

  try {
    const user = await createUser(result.data, requestTenant(req).id);

    res.status(201).json(user);
  } catch (error) {
    if (error instanceof IdentityEmailConflictError) {
      res.status(409).json({ error: "Este e-mail já pertence a outra identidade" });
      return;
    }
    const known = mapPrismaError(error);

    if (known) {
      res.status(known.status).json(known.body);
      return;
    }

    console.error(error);

    res.status(500).json({
      error: "Erro ao criar usuário"
    });
  }
}

export async function listUsersController(
  req: Request,
  res: Response
) {
  try {
    const role = req.query.role;
    if (
      role !== undefined &&
      (typeof role !== "string" || !INTERNAL_USER_ROLES.includes(role as (typeof INTERNAL_USER_ROLES)[number]))
    ) {
      res.status(400).json({ error: "Papel de usuário interno inválido" });
      return;
    }

    const roleFilter = INTERNAL_USER_ROLES.includes(role as (typeof INTERNAL_USER_ROLES)[number])
      ? (role as (typeof INTERNAL_USER_ROLES)[number])
      : undefined;

    const users = await listUsers({ role: roleFilter }, requestTenant(req).id);

    res.json(users);
  } catch (error) {
    console.error(error);

    res.status(500).json({
      error: "Erro ao buscar usuários"
    });
  }
}

export async function getUserByIdController(
  req: Request<{ id: string }>,
  res: Response
) {
  try {
    const user = await getUserById(req.params.id, requestTenant(req).id);

    if (!user) {
      res.status(404).json({ error: "Usuário não encontrado" });
      return;
    }

    res.json(user);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Erro ao buscar usuário" });
  }
}

export async function updateUserController(
  req: AuthenticatedRequest & Request<{ id: string }>,
  res: Response
) {
  const result = updateUserSchema.safeParse(req.body);

  if (!result.success) {
    res.status(400).json({
      error: "Dados inválidos",
      details: result.error.flatten(),
    });

    return;
  }

  try {
    const existing = await getUserById(req.params.id, requestTenant(req).id);

    if (!existing) {
      res.status(404).json({ error: "Usuário não encontrado" });
      return;
    }

    const primaryAdminError = primaryAdminUpdateError(req.userId, existing, result.data.role);
    if (primaryAdminError) {
      res.status(403).json({ error: primaryAdminError });
      return;
    }

    // Prevent demoting/deleting the last ADMIN account, which would lock
    // every admin-only feature (including this one) with no way back in
    // short of direct database access.
    if (
      existing.role === "ADMIN" &&
      result.data.role &&
      result.data.role !== "ADMIN"
    ) {
      const remainingAdmins = await countAdmins(existing.id, requestTenant(req).id);

      if (remainingAdmins === 0) {
        res.status(409).json({
          error: "Não é possível remover o último administrador do sistema",
        });

        return;
      }
    }

    const user = await updateUser(req.params.id, result.data, requestTenant(req).id);

    res.json(user);
  } catch (error) {
    if (error instanceof IdentityEmailConflictError) {
      res.status(409).json({ error: "Este e-mail já pertence a outra identidade" });
      return;
    }
    const known = mapPrismaError(error);

    if (known) {
      res.status(known.status).json(known.body);
      return;
    }

    console.error(error);
    res.status(500).json({ error: "Erro ao atualizar usuário" });
  }
}

export async function deleteUserController(
  req: AuthenticatedRequest & Request<{ id: string }>,
  res: Response
) {
  try {
    if (req.userId === req.params.id) {
      res.status(400).json({
        error: "Você não pode excluir sua própria conta",
      });

      return;
    }

    const existing = await getUserById(req.params.id, requestTenant(req).id);

    if (!existing) {
      res.status(404).json({ error: "Usuário não encontrado" });
      return;
    }

    const primaryAdminError = primaryAdminDeleteError(existing);
    if (primaryAdminError) {
      res.status(403).json({ error: primaryAdminError });
      return;
    }

    if (existing.role === "ADMIN") {
      const remainingAdmins = await countAdmins(existing.id, requestTenant(req).id);

      if (remainingAdmins === 0) {
        res.status(409).json({
          error: "Não é possível excluir o último administrador do sistema",
        });

        return;
      }
    }

    await deleteUser(req.params.id, requestTenant(req).id);

    res.status(204).send();
  } catch (error) {
    const known = mapPrismaError(error);

    if (known) {
      res.status(known.status).json(known.body);
      return;
    }

    console.error(error);
    res.status(500).json({ error: "Erro ao excluir usuário" });
  }
}
