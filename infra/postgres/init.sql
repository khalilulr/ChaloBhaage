-- ChaloBhaage local development PostgreSQL initialization
-- One database and one user per service; no shared tables, no cross-database access.

CREATE USER identity WITH PASSWORD 'identity_pass';
CREATE DATABASE identity_db OWNER identity;
REVOKE ALL ON DATABASE identity_db FROM PUBLIC;
GRANT ALL PRIVILEGES ON DATABASE identity_db TO identity;

CREATE USER activity WITH PASSWORD 'activity_pass';
CREATE DATABASE activity_db OWNER activity;
REVOKE ALL ON DATABASE activity_db FROM PUBLIC;
GRANT ALL PRIVILEGES ON DATABASE activity_db TO activity;

CREATE USER verification WITH PASSWORD 'verification_pass';
CREATE DATABASE verification_db OWNER verification;
REVOKE ALL ON DATABASE verification_db FROM PUBLIC;
GRANT ALL PRIVILEGES ON DATABASE verification_db TO verification;

CREATE USER wallet WITH PASSWORD 'wallet_pass';
CREATE DATABASE wallet_db OWNER wallet;
REVOKE ALL ON DATABASE wallet_db FROM PUBLIC;
GRANT ALL PRIVILEGES ON DATABASE wallet_db TO wallet;

CREATE USER progression WITH PASSWORD 'progression_pass';
CREATE DATABASE progression_db OWNER progression;
REVOKE ALL ON DATABASE progression_db FROM PUBLIC;
GRANT ALL PRIVILEGES ON DATABASE progression_db TO progression;

CREATE USER room WITH PASSWORD 'room_pass';
CREATE DATABASE room_db OWNER room;
REVOKE ALL ON DATABASE room_db FROM PUBLIC;
GRANT ALL PRIVILEGES ON DATABASE room_db TO room;

CREATE USER share WITH PASSWORD 'share_pass';
CREATE DATABASE share_db OWNER share;
REVOKE ALL ON DATABASE share_db FROM PUBLIC;
GRANT ALL PRIVILEGES ON DATABASE share_db TO share;

CREATE USER subscription WITH PASSWORD 'subscription_pass';
CREATE DATABASE subscription_db OWNER subscription;
REVOKE ALL ON DATABASE subscription_db FROM PUBLIC;
GRANT ALL PRIVILEGES ON DATABASE subscription_db TO subscription;

CREATE USER config WITH PASSWORD 'config_pass';
CREATE DATABASE config_db OWNER config;
REVOKE ALL ON DATABASE config_db FROM PUBLIC;
GRANT ALL PRIVILEGES ON DATABASE config_db TO config;

CREATE USER notification WITH PASSWORD 'notification_pass';
CREATE DATABASE notification_db OWNER notification;
REVOKE ALL ON DATABASE notification_db FROM PUBLIC;
GRANT ALL PRIVILEGES ON DATABASE notification_db TO notification;

CREATE USER admin WITH PASSWORD 'admin_pass';
CREATE DATABASE admin_db OWNER admin;
REVOKE ALL ON DATABASE admin_db FROM PUBLIC;
GRANT ALL PRIVILEGES ON DATABASE admin_db TO admin;
