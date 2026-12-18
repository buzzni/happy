-- aplus-dev-studio-desktop specs/org-ip-access-control R18: an organization may allow remote work.
-- Existing rules keep blocking it.
ALTER TABLE "AccountIpAccessRule" ADD COLUMN "remoteWorkBlocked" BOOLEAN NOT NULL DEFAULT true;
