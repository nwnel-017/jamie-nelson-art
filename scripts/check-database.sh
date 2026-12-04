#!/usr/bin/env bash
set -euo pipefail

database_env=$(supabase status -o env "$@")
eval "$database_env"

TEST_SUPABASE_URL="$API_URL" TEST_SUPABASE_ANON_KEY="$ANON_KEY" TEST_SUPABASE_SERVICE_KEY="$SERVICE_ROLE_KEY" npm run test:rls
export SUPABASE_URL="$API_URL" SUPABASE_SERVICE_ROLE_KEY="$SERVICE_ROLE_KEY"
npm run test:integration
npm run test:requirements:e2e
