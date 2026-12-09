import { createSupabaseClient } from './_lib/supabase.mjs';
import { createYggdrasilHandler } from './_lib/yggdrasil_handler.mjs';

const supabase = createSupabaseClient({
    url: process.env.SUPABASE_URL,
    anonKey: process.env.SUPABASE_ANON_KEY,
    serviceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY,
});

const handler = createYggdrasilHandler({
    supabase,
    env: process.env,
});

export default handler;
