import { Keypair } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_ALLOWED_PROGRAMS,
  DEVNET_USDC_MINT,
  MAINNET_USDC_MINT,
  loadAgentConfig,
} from "../src/config/env.js";
import {
  type RiskMandate,
  type TransferProposal,
  evaluateTransferMandate,
} from "../src/policy/mandate.js";

const SOURCE = Keypair.generate().publicKey.toBase58();
const DEST_A = Keypair.generate().publicKey.toBase58();
const DEST_B = Keypair.generate().publicKey.toBase58();

function baseMandate(overrides: Partial<RiskMandate> = {}): RiskMandate {
  return {
    maxPerTxUsdc: 10,
    maxDailySpendUsdc: 20,
    maxSlippageBps: 100,
    minReserveSolLamports: 50_000_000,
    cooldownSeconds: 300,
    allowMainnetExecution: false,
    allowedPrograms: [...DEFAULT_ALLOWED_PROGRAMS],
    allowedMints: [DEVNET_USDC_MINT, MAINNET_USDC_MINT],
    ...overrides,
  };
}

function baseProposal(
  overrides: Partial<TransferProposal> = {},
): TransferProposal {
  return {
    network: "devnet",
    dryRun: false,
    sourceWallet: SOURCE,
    tokenMint: DEVNET_USDC_MINT,
    totalAmountUsdc: 5,
    slippageBps: 50,
    estimatedFeeBps: 50,
    requiredSolUpFrontLamports: 15_000_000,
    currentSolBalanceLamports: 500_000_000,
    destinations: [{ wallet: DEST_A, amountUsdc: 5 }],
    nowEpochSeconds: 1_700_000_500,
    ...overrides,
  };
}

describe("loadAgentConfig", () => {
  it("defaults safely to DRY_RUN=true and devnet without secrets", () => {
    const cfg = loadAgentConfig({}, { skipDotenv: true });
    expect(cfg.dryRun).toBe(true);
    expect(cfg.network).toBe("devnet");
    expect(cfg.allowMainnetExecution).toBe(false);
    expect(cfg.mandate.maxPerTxUsdc).toBe(10);
    expect(cfg.mandate.maxDailySpendUsdc).toBe(20);
  });

  it("fails closed when DRY_RUN=false on mainnet-beta without ALLOW_MAINNET_EXECUTION=true", () => {
    expect(() =>
      loadAgentConfig(
        {
          DRY_RUN: "false",
          NETWORK: "mainnet-beta",
          AGENT_WALLET_PUBLIC_KEY: SOURCE,
          TARGET_TREASURY_WALLET: DEST_A,
          AGENT_KEYPAIR_PATH: "/tmp/dummy.json",
          MULTIHOPPER_API_KEY: "mh_live_example_1234",
          ALLOW_MAINNET_EXECUTION: "false",
        },
        { skipDotenv: true },
      ),
    ).toThrow(/ALLOW_MAINNET_EXECUTION=true/);
  });

  it("fails closed when DRY_RUN=false without keypair path or API key", () => {
    expect(() =>
      loadAgentConfig(
        {
          DRY_RUN: "false",
          NETWORK: "devnet",
          AGENT_WALLET_PUBLIC_KEY: SOURCE,
          TARGET_TREASURY_WALLET: DEST_A,
        },
        { skipDotenv: true },
      ),
    ).toThrow(/AGENT_KEYPAIR_PATH/);
  });
});

describe("evaluateTransferMandate", () => {
  it("approves compliant proposals within all policy guardrails", () => {
    const res = evaluateTransferMandate(
      baseProposal(),
      baseMandate(),
      { dailySpentUsdc: 10, lastExecutionEpochSeconds: 1_700_000_000 },
    );
    expect(res.approved).toBe(true);
    expect(res.violations).toHaveLength(0);
    expect(res.projectedDailySpendUsdc).toBe(15);
    expect(res.postActionSolBalanceLamports).toBe(485_000_000);
  });

  it("rejects live mainnet proposals unless allowMainnetExecution=true", () => {
    const res = evaluateTransferMandate(
      baseProposal({ network: "mainnet-beta", dryRun: false, tokenMint: MAINNET_USDC_MINT }),
      baseMandate({ allowMainnetExecution: false }),
      { dailySpentUsdc: 0, lastExecutionEpochSeconds: null },
    );
    expect(res.approved).toBe(false);
    expect(res.violations.map((v) => v.code)).toContain(
      "MAINNET_OPT_IN_REQUIRED",
    );
  });

  it("rejects per-tx cap, daily budget, slippage, fee, cooldown, and SOL reserve breaches", () => {
    const res = evaluateTransferMandate(
      baseProposal({
        totalAmountUsdc: 15,
        slippageBps: 40,
        estimatedFeeBps: 150,
        currentSolBalanceLamports: 60_000_000,
        requiredSolUpFrontLamports: 20_000_000, // 40M left < 50M floor
        nowEpochSeconds: 1_700_000_100,
        destinations: [{ wallet: DEST_A, amountUsdc: 15 }],
      }),
      baseMandate({ maxPerTxUsdc: 10, maxDailySpendUsdc: 20, maxSlippageBps: 100 }),
      { dailySpentUsdc: 10, lastExecutionEpochSeconds: 1_700_000_000 },
    );

    const codes = res.violations.map((v) => v.code);
    expect(res.approved).toBe(false);
    expect(codes).toContain("EXCEEDS_PER_TX_CAP");
    expect(codes).toContain("EXCEEDS_DAILY_BUDGET");
    expect(codes).toContain("EXCEEDS_SLIPPAGE_CAP");
    expect(codes).toContain("INSUFFICIENT_SOL_RESERVE");
    expect(codes).toContain("COOLDOWN_ACTIVE");
  });

  it("enforces mint and program allowlists", () => {
    const fakeMint = Keypair.generate().publicKey.toBase58();
    const fakeProg = Keypair.generate().publicKey.toBase58();
    const res = evaluateTransferMandate(
      baseProposal({ tokenMint: fakeMint, programIds: [fakeProg] }),
      baseMandate(),
      { dailySpentUsdc: 0, lastExecutionEpochSeconds: null },
    );
    const codes = res.violations.map((v) => v.code);
    expect(codes).toContain("MINT_NOT_ALLOWLISTED");
    expect(codes).toContain("PROGRAM_NOT_ALLOWLISTED");
  });

  it("blocks circular self-wash destinations, circular hops, duplicate targets, and split sum mismatch", () => {
    const selfRes = evaluateTransferMandate(
      baseProposal({
        destinations: [{ wallet: SOURCE, amountUsdc: 5 }],
      }),
      baseMandate(),
      { dailySpentUsdc: 0, lastExecutionEpochSeconds: null },
    );
    expect(selfRes.violations.map((v) => v.code)).toContain(
      "CIRCULAR_WASH_REJECTED",
    );

    const hopWashRes = evaluateTransferMandate(
      baseProposal({
        hopWallets: [DEST_B, SOURCE],
      }),
      baseMandate(),
      { dailySpentUsdc: 0, lastExecutionEpochSeconds: null },
    );
    expect(hopWashRes.violations.map((v) => v.code)).toContain(
      "CIRCULAR_WASH_REJECTED",
    );

    const dupAndSumRes = evaluateTransferMandate(
      baseProposal({
        totalAmountUsdc: 6,
        destinations: [
          { wallet: DEST_A, amountUsdc: 2 },
          { wallet: DEST_A, amountUsdc: 3 },
        ],
      }),
      baseMandate(),
      { dailySpentUsdc: 0, lastExecutionEpochSeconds: null },
    );
    const codes = dupAndSumRes.violations.map((v) => v.code);
    expect(codes).toContain("DUPLICATE_DESTINATION_REJECTED");
    expect(codes).toContain("DESTINATION_SUM_MISMATCH");
  });
});
