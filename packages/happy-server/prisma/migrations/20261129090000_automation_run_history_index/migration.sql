-- CreateIndex
CREATE INDEX "AutomationRun_automationId_claimedAt_scheduledFor_idx" ON "AutomationRun"("automationId", "claimedAt", "scheduledFor");
