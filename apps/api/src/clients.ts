import { Client } from "@elastic/elasticsearch";
import { createClient } from "@supabase/supabase-js";
import { Redis } from "ioredis";
import { config } from "./config.js";

export const elastic = new Client({
  node: config.ELASTICSEARCH_URL,
  ...(config.ELASTICSEARCH_API_KEY
    ? { auth: { apiKey: config.ELASTICSEARCH_API_KEY } }
    : {})
});

export const redis = new Redis(config.REDIS_URL, {
  maxRetriesPerRequest: null
});

export const adminSupabase = createClient(
  config.SUPABASE_URL,
  config.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { autoRefreshToken: false, persistSession: false } }
);

export function userSupabase(accessToken: string) {
  return createClient(config.SUPABASE_URL, config.SUPABASE_ANON_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { headers: { Authorization: `Bearer ${accessToken}` } }
  });
}
