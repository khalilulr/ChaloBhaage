#!/bin/sh
set -eu

run_migrate() {
  svc="$1"
  url="$2"
  echo "[db-migrate] Deploying Prisma migrations for ${svc}..."
  DATABASE_URL="$url" ./node_modules/.bin/prisma migrate deploy --schema="./${svc}/prisma/schema.prisma"
}

run_migrate "identity-service"     "${IDENTITY_DATABASE_URL}"
run_migrate "activity-service"     "${ACTIVITY_DATABASE_URL}"
run_migrate "verification-service" "${VERIFICATION_DATABASE_URL}"
run_migrate "wallet-service"       "${WALLET_DATABASE_URL}"
run_migrate "progression-service"  "${PROGRESSION_DATABASE_URL}"
run_migrate "room-service"         "${ROOM_DATABASE_URL}"
run_migrate "share-service"        "${SHARE_DATABASE_URL}"
run_migrate "subscription-service" "${SUBSCRIPTION_DATABASE_URL}"
run_migrate "config-service"       "${CONFIG_DATABASE_URL}"
run_migrate "notification-service" "${NOTIFICATION_DATABASE_URL}"
run_migrate "admin-service"        "${ADMIN_DATABASE_URL}"

echo "[db-migrate] All 11 service schemas are up to date."
