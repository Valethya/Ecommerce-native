import type { Response } from "express";
import { getContext } from "../admin/session.js";

// Capture historical identity, never cookies, session tokens or their hashes.
export function catalogActor(res: Response) {
  const { account, session } = getContext(res);
  return {
    actorId: account._id, actorType: "admin", actorName: account.name, actorEmail: account.email,
    sessionId: session._id, requestId: res.locals.requestId, correlationId: res.locals.requestId,
    module: "catalog", result: "succeeded"
  };
}
