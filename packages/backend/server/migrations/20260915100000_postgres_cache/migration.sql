CREATE TABLE "cache_entries" (
  "namespace" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "value" TEXT NOT NULL,
  "expires_at" TIMESTAMPTZ,
  PRIMARY KEY ("namespace", "key")
);

CREATE INDEX "cache_entries_expires_at_idx"
  ON "cache_entries" ("expires_at")
  WHERE "expires_at" IS NOT NULL;
