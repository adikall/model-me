-- Sign-in with Google or GitHub: what must hold for connected methods however requests overlap.
--
-- The session library checks each of these before it writes, but reads and writes separately.

-- An account at a provider belongs to one person here, so it cannot be taken over by connecting it twice at once.
CREATE UNIQUE INDEX "account_provider_account_key" ON model_me_auth."account" ("providerId", "accountId");
-- One method of each kind per person. It also means that an address handed on to somebody else
-- at the provider, which then has another account number there, does not open the first person's library.
CREATE UNIQUE INDEX "account_user_provider_key" ON model_me_auth."account" ("userId", "providerId");

-- The last method cannot be disconnected: the person could not come back in.
CREATE FUNCTION model_me_auth.keep_one_method() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  -- Two disconnects at once wait for each other here. No row means the person is being deleted.
  PERFORM 1 FROM model_me_auth."user" WHERE "id" = OLD."userId" FOR UPDATE;
  IF FOUND AND NOT EXISTS (SELECT 1 FROM model_me_auth."account" WHERE "userId" = OLD."userId" AND "id" <> OLD."id") THEN
    RAISE EXCEPTION 'the last sign-in method cannot be removed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN OLD;
END
$$;
CREATE TRIGGER "account_keep_one" BEFORE DELETE ON model_me_auth."account"
  FOR EACH ROW EXECUTE FUNCTION model_me_auth.keep_one_method();
