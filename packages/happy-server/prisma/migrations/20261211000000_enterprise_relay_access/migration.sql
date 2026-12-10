ALTER TABLE "Account" ADD COLUMN "relaySubject" TEXT,
  ADD COLUMN "relayDisabledAt" TIMESTAMP(3),
  ADD COLUMN "relayTokenEpoch" INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX "Account_relaySubject_key" ON "Account"("relaySubject");

CREATE TABLE "RelaySubject" (
  "id" TEXT PRIMARY KEY,
  "serviceAccountId" TEXT,
  "relayDisabledAt" TIMESTAMP(3),
  "relayTokenEpoch" INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE "RelayRequestNonce" (
  "keyId" TEXT NOT NULL,
  "nonce" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  PRIMARY KEY ("keyId", "nonce")
);
CREATE INDEX "RelayRequestNonce_expiresAt_idx" ON "RelayRequestNonce"("expiresAt");
