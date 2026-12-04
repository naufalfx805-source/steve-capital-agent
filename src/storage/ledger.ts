import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

export const auditEntrySchema = z.object({
  runId: z.string(),
  timestampIso: z.string(),
  epochSeconds: z.number(),
  utcDay: z.string(),
  network: z.enum(["devnet", "mainnet-beta"]),
  dryRun: z.boolean(),
  status: z.enum([
    "rejected_by_mandate",
    "dry_run_simulated",
    "broadcast_settled",
    "broadcast_recoverable",
    "failed",
  ]),
  sourceWallet: z.string(),
  tokenMint: z.string(),
  amountUsdc: z.number(),
  destinations: z.array(
    z.object({
      wallet: z.string(),
      amountUsdc: z.number(),
    }),
  ),
  hops: z.number(),
  estimatedFeeBps: z.number().optional(),
  requiredSolUpFrontLamports: z.number().optional(),
  transferId: z.string().optional(),
  externalId: z.string().optional(),
  explorerTxUrls: z.array(z.string()).default([]),
  violations: z
    .array(z.object({ code: z.string(), message: z.string() }))
    .default([]),
  sapReachable: z.boolean().default(false),
  sapToolCount: z.number().default(0),
  notes: z.string().optional(),
});

export type AuditEntry = z.infer<typeof auditEntrySchema>;

export const ledgerStateSchema = z.object({
  version: z.literal(1).default(1),
  entries: z.array(auditEntrySchema).default([]),
});

export type LedgerState = z.infer<typeof ledgerStateSchema>;

export function getUtcDayString(epochSeconds: number): string {
  return new Date(epochSeconds * 1000).toISOString().slice(0, 10);
}

/**
 * Load ledger state from disk cleanly; returns an empty ledger if file does not exist yet.
 */
export async function loadLedger(filePath: string): Promise<LedgerState> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return ledgerStateSchema.parse(JSON.parse(raw));
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      (err as { code?: string }).code === "ENOENT"
    ) {
      return { version: 1, entries: [] };
    }
    throw err;
  }
}

/**
 * Atomically persist ledger state to disk by writing a temp file and renaming.
 */
export async function saveLedger(
  filePath: string,
  state: LedgerState,
): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(state, null, 2) + "\n", "utf8");
  await fs.rename(tmpPath, filePath);
}

/**
 * Compute daily USDC spent (only live broadcast_settled / broadcast_recoverable count toward live budget,
 * unless includeDryRun is explicitly enabled) and last execution timestamp.
 */
export function summarizeDailyHistory(
  state: LedgerState,
  nowEpochSeconds: number,
  options: { countDryRunsTowardBudget?: boolean } = {},
): { dailySpentUsdc: number; lastExecutionEpochSeconds: number | null } {
  const today = getUtcDayString(nowEpochSeconds);
  let dailySpentUsdc = 0;
  let lastExecutionEpochSeconds: number | null = null;

  for (const entry of state.entries) {
    const isCountedStatus =
      entry.status === "broadcast_settled" ||
      entry.status === "broadcast_recoverable" ||
      (options.countDryRunsTowardBudget &&
        entry.status === "dry_run_simulated");

    if (!isCountedStatus) continue;

    if (entry.utcDay === today) {
      dailySpentUsdc += entry.amountUsdc;
    }
    if (
      lastExecutionEpochSeconds === null ||
      entry.epochSeconds > lastExecutionEpochSeconds
    ) {
      lastExecutionEpochSeconds = entry.epochSeconds;
    }
  }

  return { dailySpentUsdc, lastExecutionEpochSeconds };
}
