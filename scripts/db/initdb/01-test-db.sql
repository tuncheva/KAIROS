-- Mounted into the db container by docker-compose.yml (/docker-entrypoint-initdb.d).
-- Runs once, as the superuser `kairos`, when the data volume is first created.
--
-- The integration suite (tests/integration/harness.ts) builds a throwaway schema
-- per run and creates `vector` inside it, with search_path pinned to that schema.
-- So this database must not have the extension in `public`: leave it empty. The
-- development database `kairos` gets its extensions from the migrations (0044)
-- and scripts/sql/search-indexes.sql.
CREATE DATABASE kairos_test OWNER kairos;
