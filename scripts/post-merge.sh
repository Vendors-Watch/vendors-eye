#!/bin/bash
set -euo pipefail
printf '[post-merge] Installing locked workspace dependencies\n'
pnpm install --frozen-lockfile
printf '[post-merge] Synchronizing development schema after %ss (without force)\n' "$SECONDS"
pnpm --filter @workspace/db run push
printf '[post-merge] Setup completed in %ss\n' "$SECONDS"
