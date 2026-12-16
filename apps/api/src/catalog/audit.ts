import type { ErrorRequestHandler, Request, Response } from "express";
import type { ClientSession } from "mongoose";
import { SESSION_IDLE_TTL_MS } from "../admin/config.js";
import { evidence } from "../admin/evidence.js";
import { objectIdText, sendError } from "../admin/http-helpers.js";
import { AdminAccountModel, AdminSessionModel } from "../admin/models.js";
import { hasPermission } from "../admin/permissions.js";
import { getContext } from "../admin/session.js";

class CatalogGuardError extends Error {
  constructor(readonly status: number, code: string) { super(code); }
}

// Keep rejected requests separate from committed domain events. Do not log the payload.
export async function catalogError(res: Response, status: number, code: string) {
  const req = res.req;
  if (["POST", "PATCH", "PUT"].includes(req.method)) {
    const context = getContext(res);
    const targetId = objectIdText(req.params.variantId ?? req.params.productId ?? req.params.collectionId);
    await evidence({
      actor: context.account, sessionId: context.session._id, action: "catalog.write",
      result: "rejected", targetType: "catalog", ...(targetId ? { targetId } : {}),
      metadata: { requestId: res.locals.requestId, reason: code, method: req.method, route: req.route?.path }
    });
  }
  sendError(res, status, code);
}

export const guardErrors: ErrorRequestHandler = (error, _req, res, next) => {
  if (!(error instanceof CatalogGuardError)) return next(error);
  void catalogError(res, error.status, error.message).catch(next);
};

// Recheck in every transaction attempt, including retries after a write conflict.
// Upload decoding may have taken place long after initial authentication.
export async function catalogActor(res: Response, transaction: ClientSession) {
  const context = getContext(res);
  const now = new Date();
  const session = await AdminSessionModel.exists({
    _id: context.session._id, accountId: context.account._id, tokenHash: context.sessionTokenHash,
    csrfHash: context.session.csrfHash, revokedAt: null, absoluteExpiresAt: { $gt: now },
    lastSeenAt: { $gt: new Date(now.getTime() - SESSION_IDLE_TTL_MS) }
  }).session(transaction);
  if (!session) throw new CatalogGuardError(401, "session_invalid");
  const account = await AdminAccountModel.findOne({
    _id: context.account._id, status: "active", mfaEnabledAt: { $ne: null }
  }, { role: 1, permissions: 1, name: 1, email: 1 }).session(transaction).lean();
  if (!account || !hasPermission(account.role, account.permissions, "catalog:manage")) {
    throw new CatalogGuardError(403, "forbidden");
  }
  return {
    actorId: account._id, actorType: "admin", actorName: account.name, actorEmail: account.email,
    sessionId: session._id, requestId: res.locals.requestId, correlationId: res.locals.requestId,
    module: "catalog", result: "succeeded"
  };
}

type Versioned = { _id: unknown; __v: number };
export function productTag(product: Versioned) {
  return '"product-' + String(product._id) + '-' + product.__v + '"';
}

export function checkVersion(req: Request, product: Versioned, required = false) {
  const tag = req.get("If-Match");
  if (tag === undefined) {
    if (required) throw new CatalogGuardError(428, "product_version_required");
    return;
  }
  if (tag !== productTag(product)) throw new CatalogGuardError(412, "stale_product");
}
