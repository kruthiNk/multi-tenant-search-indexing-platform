import { config as loadDotenv } from 'dotenv';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

let workerClient: SupabaseClient | undefined;

/** Worker credentials are kept in .env.worker and never used by HTTP handlers. */
export function getWorkerClient(): SupabaseClient {
  if (workerClient) return workerClient;
  loadDotenv({ path: process.env.WORKER_ENV_FILE?.trim() || '.env.worker' });
  const url = process.env.SUPABASE_URL?.trim();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !serviceKey) {
    throw new Error('Workers require SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.worker');
  }
  workerClient = createClient(url, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
  });
  return workerClient;
}
