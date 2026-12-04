import { PublicKey } from "@solana/web3.js";
import { z } from "zod";

export const riskMandateSchema = z.object({
  maxPerTxUsdc: z.number().positive(),
  maxDailySpendUsdc: z.number().positive(),
  maxSlippageBps: z.number().int().min(1).max(1000),
  minReserveSolLamports: z.number().int().nonnegative(),
  cooldownSeconds: z.number().int().nonnegative(),
  allowMainnetExecution: z.boolean(),
  allowedPrograms: z.array(z.string().min(32)).min(1),
  allowedMints: z.array(z.string().min(32)).min(1),
});

export type RiskMandate = z.infer<typeof riskMandateSchema>;

export interface MandateDestination {
  wallet: string;
  amountUsdc: number;
}

export interface TransferProposal {
  network: "devnet" | "mainnet-beta";
  dryRun: boolean;
  sourceWallet: string;
  tokenMint: string;
  totalAmountUsdc: number;
  slippageBps: number;
  estimatedFeeBps?: number;
  requiredSolUpFrontLamports: number;
  currentSolBalanceLamports: number;
  destinations: MandateDestination[];
  hopWallets?: string[];
  programIds?: string[];
  nowEpochSeconds?: number;
}

export interface LedgerHistory {
  dailySpentUsdc: number;
  lastExecutionEpochSeconds: number | null;
}

export interface MandateViolation {
  code:
    | "INVALID_PROPOSAL"
    | "MAINNET_OPT_IN_REQUIRED"
    | "MINT_NOT_ALLOWLISTED"
    | "PROGRAM_NOT_ALLOWLISTED"
    | "EXCEEDS_PER_TX_CAP"
    | "EXCEEDS_DAILY_BUDGET"
    | "EXCEEDS_SLIPPAGE_CAP"
    | "INSUFFICIENT_SOL_RESERVE"
    | "COOLDOWN_ACTIVE"
    | "CIRCULAR_WASH_REJECTED"
    | "DUPLICATE_DESTINATION_REJECTED"
    | "DESTINATION_SUM_MISMATCH";
  message: string;
}

export interface MandateEvaluationResult {
  approved: boolean;
  violations: MandateViolation[];
  projectedDailySpendUsdc: number;
  postActionSolBalanceLamports: number;
}

function isValidSolanaKey(value: string): boolean {
  try {
    new PublicKey(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Evaluate a proposed capital routing / treasury transfer against strict fail-closed mandate rules.
 * Rejects mainnet execution without opt-in, reserve breaches, budget overruns, unapproved programs/mints,
 * cooldown violations, and circular/self-wash routing patterns.
 */
export function evaluateTransferMandate(
  proposal: TransferProposal,
  mandateInput: RiskMandate,
  history: LedgerHistory,
): MandateEvaluationResult {
  const mandate = riskMandateSchema.parse(mandateInput);
  const violations: MandateViolation[] = [];

  if (
    !isValidSolanaKey(proposal.sourceWallet) ||
    !isValidSolanaKey(proposal.tokenMint) ||
    proposal.totalAmountUsdc <= 0 ||
    !Number.isFinite(proposal.totalAmountUsdc) ||
    proposal.destinations.length === 0
  ) {
    violations.push({
      code: "INVALID_PROPOSAL",
      message:
        "Proposal requires valid Solana addresses, positive amount, and >= 1 destination.",
    });
  }

  if (
    proposal.network === "mainnet-beta" &&
    !proposal.dryRun &&
    !mandate.allowMainnetExecution
  ) {
    violations.push({
      code: "MAINNET_OPT_IN_REQUIRED",
      message:
        "Live mainnet-beta execution is blocked unless allowMainnetExecution=true.",
    });
  }

  if (!mandate.allowedMints.includes(proposal.tokenMint)) {
    violations.push({
      code: "MINT_NOT_ALLOWLISTED",
      message: `Mint ${proposal.tokenMint} is not in mandate.allowedMints.`,
    });
  }

  if (proposal.programIds && proposal.programIds.length > 0) {
    const unauthorized = proposal.programIds.filter(
      (id) => !mandate.allowedPrograms.includes(id),
    );
    if (unauthorized.length > 0) {
      violations.push({
        code: "PROGRAM_NOT_ALLOWLISTED",
        message: `Unauthorized Solana program(s): ${unauthorized.join(", ")}`,
      });
    }
  }

  if (proposal.totalAmountUsdc > mandate.maxPerTxUsdc) {
    violations.push({
      code: "EXCEEDS_PER_TX_CAP",
      message: `Transfer ${proposal.totalAmountUsdc} USDC exceeds maxPerTxUsdc (${mandate.maxPerTxUsdc} USDC).`,
    });
  }

  const projectedDailySpendUsdc =
    history.dailySpentUsdc + proposal.totalAmountUsdc;
  if (projectedDailySpendUsdc > mandate.maxDailySpendUsdc + 1e-9) {
    violations.push({
      code: "EXCEEDS_DAILY_BUDGET",
      message: `Projected daily spend ${projectedDailySpendUsdc.toFixed(4)} USDC exceeds maxDailySpendUsdc (${mandate.maxDailySpendUsdc} USDC).`,
    });
  }

  const effectiveBps = Math.max(
    proposal.slippageBps,
    proposal.estimatedFeeBps ?? 0,
  );
  if (effectiveBps > mandate.maxSlippageBps) {
    violations.push({
      code: "EXCEEDS_SLIPPAGE_CAP",
      message: `Effective slippage/fee (${effectiveBps} bps) exceeds maxSlippageBps (${mandate.maxSlippageBps} bps).`,
    });
  }

  const postActionSolBalanceLamports =
    proposal.currentSolBalanceLamports - proposal.requiredSolUpFrontLamports;
  if (postActionSolBalanceLamports < mandate.minReserveSolLamports) {
    violations.push({
      code: "INSUFFICIENT_SOL_RESERVE",
      message: `Remaining SOL (${postActionSolBalanceLamports} lamports) would drop below minReserveSolLamports (${mandate.minReserveSolLamports}).`,
    });
  }

  const nowSec = proposal.nowEpochSeconds ?? Math.floor(Date.now() / 1000);
  if (
    history.lastExecutionEpochSeconds !== null &&
    nowSec - history.lastExecutionEpochSeconds < mandate.cooldownSeconds
  ) {
    const remaining =
      mandate.cooldownSeconds - (nowSec - history.lastExecutionEpochSeconds);
    violations.push({
      code: "COOLDOWN_ACTIVE",
      message: `Cooldown window active; wait ${remaining}s before next transfer.`,
    });
  }

  // Anti-circular / anti-wash check (OOBE / Steve Capital policy compliance)
  const seenDestinations = new Set<string>();
  let destinationSumUsdc = 0;
  for (const dest of proposal.destinations) {
    if (!isValidSolanaKey(dest.wallet) || dest.amountUsdc <= 0) {
      violations.push({
        code: "INVALID_PROPOSAL",
        message: `Invalid destination entry for ${dest.wallet}.`,
      });
      continue;
    }
    destinationSumUsdc += dest.amountUsdc;
    if (dest.wallet === proposal.sourceWallet) {
      violations.push({
        code: "CIRCULAR_WASH_REJECTED",
        message: `Destination wallet ${dest.wallet} matches sourceWallet (circular self-transfer forbidden).`,
      });
    }
    if (seenDestinations.has(dest.wallet)) {
      violations.push({
        code: "DUPLICATE_DESTINATION_REJECTED",
        message: `Duplicate destination wallet ${dest.wallet} in split payout.`,
      });
    }
    seenDestinations.add(dest.wallet);
  }

  if (proposal.hopWallets?.some((hop) => hop === proposal.sourceWallet)) {
    violations.push({
      code: "CIRCULAR_WASH_REJECTED",
      message:
        "Custom hop route contains sourceWallet (circular hop path forbidden).",
    });
  }

  if (Math.abs(destinationSumUsdc - proposal.totalAmountUsdc) > 1e-6) {
    violations.push({
      code: "DESTINATION_SUM_MISMATCH",
      message: `Destination amounts sum to ${destinationSumUsdc}, expected ${proposal.totalAmountUsdc}.`,
    });
  }

  return {
    approved: violations.length === 0,
    violations,
    projectedDailySpendUsdc,
    postActionSolBalanceLamports,
  };
}
