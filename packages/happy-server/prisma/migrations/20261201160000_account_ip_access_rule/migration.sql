-- aplus-dev-studio-desktop specs/org-ip-access-control — allowed addresses of an organization's sync account.
-- CreateTable
CREATE TABLE "AccountIpAccessRule" (
    "accountId" TEXT NOT NULL,
    "entries" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AccountIpAccessRule_pkey" PRIMARY KEY ("accountId")
);
