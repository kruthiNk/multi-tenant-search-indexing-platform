import type { NextFunction, Response } from "express";
import type { AuthenticatedRequest } from "./types.js";
import { userSupabase } from "./clients.js";

export async function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  const authorization = req.header("authorization");
  const match = authorization?.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }

  try {
    const accessToken = match[1];
    const supabase = userSupabase(accessToken);
    const { data, error } = await supabase.auth.getUser(accessToken);
    if (error || !data.user) {
      res.status(401).json({ error: "Invalid or expired access token" });
      return;
    }

    req.user = data.user;
    req.accessToken = accessToken;
    req.supabase = supabase;
    next();
  } catch (error) {
    next(error);
  }
}

export function authenticated(req: AuthenticatedRequest) {
  if (!req.user || !req.supabase) {
    throw new Error("Authentication middleware was not applied");
  }
  return { user: req.user, supabase: req.supabase };
}
