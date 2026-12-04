#!/usr/bin/env bash
set -euo pipefail

npm ci
npm run check
npm test
npm run build

npm ci --prefix canva-app
npm --prefix canva-app run lint:check
npm --prefix canva-app test -- --ci --runInBand
npm --prefix canva-app run build

npx playwright install --with-deps chromium
npm run test:e2e
