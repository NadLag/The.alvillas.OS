#!/bin/sh
set -eu
# Runs once over a local socket in the private Postgres container.
password="$(cat /run/pg/app)"
case "$password" in ''|*[!a-f0-9]*) exit 1 ;; esac
[ "${#password}" = 64 ]
psql -q -v ON_ERROR_STOP=1 --username postgres --dbname postgres <<SQL
SET password_encryption = 'scram-sha-256';
CREATE ROLE qa_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '$password';
CREATE DATABASE qa OWNER qa_app;
REVOKE ALL ON DATABASE qa FROM PUBLIC;
REVOKE CONNECT ON DATABASE postgres FROM PUBLIC;
SQL
