import { config as loadDotenv } from "dotenv";
import { PublicKey } from "@solana/web3.js";
import { z } from "zod";
import type { RiskMandate } from "../policy/mandate.js";

const solanaPubkeySchema = z
  .string()
  .trim()
  .refine(
    (val) => {
      try {
        new PublicKey(val);
        return true;
      } catch {
        return false;
      }
    },
    { message: "Invalid Solana base58 public key" },
  );

const booleanStringSchema = z
  .enum(["true", "false"])
  .transform((v) => v === "true");

const rawEnvSchema = z.object({
  DRY_RUN: booleanStringSchema.default("true"),
  NETWORK: z.enum(["devnet", "mainnet-beta"]).default("devnet"),
  SOLANA_RPC_URL: z.string().url().default("https://api.devnet.solana.com"),
  AGENT_WALLET_PUBLIC_KEY: solanaPubkeySchema.optional().or(z.literal("")),
  AGENT_KEYPAIR_PATH: z.string().trim().optional().default(""),
  MULTIHOPPER_API_KEY: z.string().trim().optional().default(""),
  MULTIHOPPER_API_BASE_URL: z
    .string()
    .url()
    .default("https://devnet.multihopper.com/api/v1"),
  MULTIHOPPER_MCP_URL: z
    .string()
    .url()
    .default("https://multihopper.com/api/mcp"),
  SAP_MCP_URL: z.string().url().default("https://mcp.sap.oobeprotocol.ai/mcp"),
  SAP_AGENT_CARD_URL: z
    .string()
    .url()
    .default("https://mcp.sap.oobeprotocol.ai/.well-known/agent-card.json"),
  TARGET_TREASURY_WALLET: solanaPubkeySchema.optional().or(z.literal("")),
  USDC_MINT: solanaPubkeySchema.default(
    "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
  ),
  TRANSFER_AMOUNT_USDC: z.coerce.number().positive().default(5),
  MULTIHOPPER_HOPS: z.coerce.number().int().min(3).max(10).default(3),
  MULTIHOPPER_ARRIVAL_SECONDS: z.coerce
    .number()
    .int()
    .min(60)
    .max(2592000)
    .default(60),
  MAX_PER_TX_USDC: z.coerce.number().positive().default(10),
  MAX_DAILY_SPEND_USDC: z.coerce.number().positive().default(20),
  MAX_SLIPPAGE_BPS: z.coerce.number().int().min(1).max(1000).default(100),
  MIN_RESERVE_SOL: z.coerce.number().nonnegative().default(0.05),
  COOLDOWN_SECONDS: z.coerce.number().int().nonnegative().default(300),
  ALLOW_MAINNET_EXECUTION: booleanStringSchema.default("false"),
  STATE_LEDGER_PATH: z.string().trim().default("./state/ledger.json"),
  EVIDENCE_OUTPUT_DIR: z.string().trim().default("./evidence"),
});

export interface AgentConfig {
  dryRun: boolean;
  network: "devnet" | "mainnet-beta";
  solanaRpcUrl: string;
  agentWalletPublicKey: string;
  agentKeypairPath: string;
  multiHopperApiKey: string;
  multiHopperApiBaseUrl: string;
  multiHopperMcpUrl: string;
  sapMcpUrl: string;
  sapAgentCardUrl: string;
  targetTreasuryWallet: string;
  usdcMint: string;
  transferAmountUsdc: number;
  multiHopperHops: number;
  multiHopperArrivalSeconds: number;
  allowMainnetExecution: boolean;
  stateLedgerPath: string;
  evidenceOutputDir: string;
  mandate: RiskMandate;
}

/** Standard Solana system/SPL/ComputeBudget/Memo/SAP baseline allowlist. */
export const DEFAULT_ALLOWED_PROGRAMS = [
  "11111111111111111111111111111111", // System Program
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", // SPL Token
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", // Token-2022
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", // Associated Token Account
  "ComputeBudget111111111111111111111111111111", // Compute Budget
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", // Memo v2
  "SAPpUhsWLJG1FfkGRcXagEDMrMsWGjbky7AyhGpFETZ", // Synapse Agent Protocol (SAP)
] as const;

export const MAINNET_USDC_MINT =
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const DEVNET_USDC_MINT =
  "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";

/** Parse and validate environment variables into a fail-closed AgentConfig. */
export function loadAgentConfig(
  envInput: Record<string, string | undefined> = process.env,
  options: { skipDotenv?: boolean } = {},
): AgentConfig {
  if (!options.skipDotenv) {
    loadDotenv({ quiet: true } as Parameters<typeof loadDotenv>[0]);
  }

  const parsed = rawEnvSchema.parse(envInput);

  // Deterministic placeholder public keys ONLY used when DRY_RUN=true and user has not configured wallets yet.
  const dryRunPlaceholderSource = "11111111111111111111111111111111";
  const dryRunPlaceholderTarget =
    "So11111111111111111111111111111111111111112";

  const agentWalletPublicKey =
    parsed.AGENT_WALLET_PUBLIC_KEY || (parsed.DRY_RUN ? dryRunPlaceholderSource : "");
  const targetTreasuryWallet =
    parsed.TARGET_TREASURY_WALLET || (parsed.DRY_RUN ? dryRunPlaceholderTarget : "");

  if (!parsed.DRY_RUN) {
    if (!agentWalletPublicKey) {
      throw new Error(
        "FAIL-CLOSED: AGENT_WALLET_PUBLIC_KEY is required when DRY_RUN=false.",
      );
    }
    if (!targetTreasuryWallet) {
      throw new Error(
        "FAIL-CLOSED: TARGET_TREASURY_WALLET is required when DRY_RUN=false.",
      );
    }
    if (!parsed.AGENT_KEYPAIR_PATH) {
      throw new Error(
        "FAIL-CLOSED: AGENT_KEYPAIR_PATH is required when DRY_RUN=false.",
      );
    }
    if (!parsed.MULTIHOPPER_API_KEY) {
      throw new Error(
        "FAIL-CLOSED: MULTIHOPPER_API_KEY is required when DRY_RUN=false.",
      );
    }
    if (parsed.NETWORK === "mainnet-beta" && !parsed.ALLOW_MAINNET_EXECUTION) {
      throw new Error(
        "FAIL-CLOSED: NETWORK=mainnet-beta with DRY_RUN=false requires ALLOW_MAINNET_EXECUTION=true.",
      );
    }
  }

  return {
    dryRun: parsed.DRY_RUN,
    network: parsed.NETWORK,
    solanaRpcUrl: parsed.SOLANA_RPC_URL,
    agentWalletPublicKey,
    agentKeypairPath: parsed.AGENT_KEYPAIR_PATH,
    multiHopperApiKey: parsed.MULTIHOPPER_API_KEY,
    multiHopperApiBaseUrl: parsed.MULTIHOPPER_API_BASE_URL,
    multiHopperMcpUrl: parsed.MULTIHOPPER_MCP_URL,
    sapMcpUrl: parsed.SAP_MCP_URL,
    sapAgentCardUrl: parsed.SAP_AGENT_CARD_URL,
    targetTreasuryWallet,
    usdcMint: parsed.USDC_MINT,
    transferAmountUsdc: parsed.TRANSFER_AMOUNT_USDC,
    multiHopperHops: parsed.MULTIHOPPER_HOPS,
    multiHopperArrivalSeconds: parsed.MULTIHOPPER_ARRIVAL_SECONDS,
    allowMainnetExecution: parsed.ALLOW_MAINNET_EXECUTION,
    stateLedgerPath: parsed.STATE_LEDGER_PATH,
    evidenceOutputDir: parsed.EVIDENCE_OUTPUT_DIR,
    mandate: {
      maxPerTxUsdc: parsed.MAX_PER_TX_USDC,
      maxDailySpendUsdc: parsed.MAX_DAILY_SPEND_USDC,
      maxSlippageBps: parsed.MAX_SLIPPAGE_BPS,
      minReserveSolLamports: Math.round(parsed.MIN_RESERVE_SOL * 1_000_000_000),
      cooldownSeconds: parsed.COOLDOWN_SECONDS,
      allowMainnetExecution: parsed.ALLOW_MAINNET_EXECUTION,
      allowedPrograms: [...DEFAULT_ALLOWED_PROGRAMS],
      allowedMints: [MAINNET_USDC_MINT, DEVNET_USDC_MINT, parsed.USDC_MINT].filter(
        (v, idx, arr) => arr.indexOf(v) === idx,
      ),
    },
  };
}
