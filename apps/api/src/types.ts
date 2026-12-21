import type { Request } from "express";
import type { SupabaseClient, User } from "@supabase/supabase-js";

export interface AuthenticatedRequest extends Request {
  user?: User;
  accessToken?: string;
  supabase?: SupabaseClient;
}

export type DocumentCategory = "resume" | "business_record" | "general";

export interface SearchDocument {
  id: string;
  tenant_id: string;
  title: string;
  content: string;
  category: DocumentCategory;
  metadata: Record<string, unknown>;
  updated_at: string;
  embedding?: number[];
}
