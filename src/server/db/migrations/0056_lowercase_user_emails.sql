-- Store every account's email address in lower case.
--
-- Sign-in lower-cases the address it is given and the confirmation link carries
-- the lower-cased address, but signup stored it exactly as typed. An account
-- registered as `Owner@Example.com` could therefore neither be confirmed nor
-- signed into. Signup normalises the address now; this rescues the rows written
-- before it did.
--
-- Only a row whose lower-case form no other row shares is rewritten. If
-- `A@example.com` and `a@example.com` both exist they are two accounts, and
-- merging them is a decision for a person, not for a migration — those rows are
-- left as they are rather than failing on the unique constraint.
UPDATE "user" AS u
SET "email" = lower(u."email")
WHERE u."email" <> lower(u."email")
  AND NOT EXISTS (
    SELECT 1
    FROM "user" AS other
    WHERE other."id" <> u."id"
      AND lower(other."email") = lower(u."email")
  );
