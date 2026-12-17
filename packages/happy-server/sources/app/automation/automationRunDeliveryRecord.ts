import { type Prisma as PrismaTypes } from '@prisma/client';

type Tx = PrismaTypes.TransactionClient;

/**
 * Records why the run's result could not be sent to the messenger
 * (Saycode specs/automation-result-delivery-shared-pc R4).
 *
 * The delivery happens after the run's report, on the machine that claimed it, so
 * only that machine (account and machine id) may write it. The last value wins: a
 * retry that went through sends `null` and clears an earlier refusal. Writing the
 * value already stored changes nothing, so a resend is harmless.
 */
export async function automationRunDeliveryRecord(
    tx: Tx,
    accountId: string,
    machineId: string,
    input: { runId: string; code: string | null },
): Promise<{ ok: true; value: { projectId: string; automationId: string; changed: boolean } } | { ok: false; error: 'run-not-found' }> {
    const run = await tx.automationRun.findFirst({
        where: { id: input.runId, machineAccountId: accountId, machineId },
        select: { id: true, automationId: true, deliveryCode: true, automation: { select: { projectId: true } } },
    });
    if (!run) return { ok: false, error: 'run-not-found' };
    const changed = run.deliveryCode !== input.code;
    if (changed) {
        await tx.automationRun.update({ where: { id: run.id }, data: { deliveryCode: input.code } });
    }
    return { ok: true, value: { projectId: run.automation.projectId, automationId: run.automationId, changed } };
}
