#!/bin/sh
set -eu

# ChaloBhaage production PostgreSQL initialization
# Creates one isolated role and database per microservice with passwords supplied via environment variables.

create_service_db() {
  db_user="$1"
  db_name="$2"
  db_pass="$3"

  if [ -z "$db_pass" ]; then
    echo "ERROR: Missing production database password for user '$db_user'" >&2
    exit 1
  fi

  escaped_pass=$(printf '%s' "$db_pass" | sed "s/'/''/g")
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-EOSQL
    CREATE USER ${db_user} WITH PASSWORD '${escaped_pass}';
    CREATE DATABASE ${db_name} OWNER ${db_user};
    REVOKE ALL ON DATABASE ${db_name} FROM PUBLIC;
    GRANT ALL PRIVILEGES ON DATABASE ${db_name} TO ${db_user};
EOSQL
}

create_service_db "identity"     "identity_db"     "${IDENTITY_DB_PASSWORD:-}"
create_service_db "activity"     "activity_db"     "${ACTIVITY_DB_PASSWORD:-}"
create_service_db "verification" "verification_db" "${VERIFICATION_DB_PASSWORD:-}"
create_service_db "wallet"       "wallet_db"       "${WALLET_DB_PASSWORD:-}"
create_service_db "progression"  "progression_db"  "${PROGRESSION_DB_PASSWORD:-}"
create_service_db "room"         "room_db"         "${ROOM_DB_PASSWORD:-}"
create_service_db "share"        "share_db"        "${SHARE_DB_PASSWORD:-}"
create_service_db "subscription" "subscription_db" "${SUBSCRIPTION_DB_PASSWORD:-}"
create_service_db "config"       "config_db"       "${CONFIG_DB_PASSWORD:-}"
create_service_db "notification" "notification_db" "${NOTIFICATION_DB_PASSWORD:-}"
create_service_db "admin"        "admin_db"        "${ADMIN_DB_PASSWORD:-}"
