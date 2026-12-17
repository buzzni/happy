CREATE TABLE "RelayMachineSession" (
  "sessionId" TEXT NOT NULL,
  "accountId" TEXT NOT NULL,
  "machineId" TEXT NOT NULL,
  CONSTRAINT "RelayMachineSession_pkey" PRIMARY KEY ("sessionId")
);
CREATE INDEX "RelayMachineSession_accountId_machineId_idx" ON "RelayMachineSession"("accountId", "machineId");
ALTER TABLE "RelayMachineSession" ADD CONSTRAINT "RelayMachineSession_sessionId_fkey"
  FOREIGN KEY ("sessionId") REFERENCES "Session"("id") ON DELETE CASCADE ON UPDATE CASCADE;
