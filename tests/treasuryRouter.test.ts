import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Keypair } from "@solana/web3.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MultiHopperClient } from "../src/adapters/multiHopperClient.js";
import { SteveSapClient } from "../src/adapters/steveSapClient.js";
import {
  DEVNET_USDC_MINT,
  loadAgentConfig,
} from "../src/config/env.js";
import { loadLedger } from "../src/storage/ledger.js";
import { TreasuryRouter } from "../src/workflows/treasuryRouter.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "steve-cap-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe("TreasuryRouter", () => {
  it("completes DRY_RUN cycle cleanly without side-effects and persists sanitized audit entry", async () => {
    const tmpDir = await makeTempDir();
    const ledgerPath = path.join(tmpDir, "ledger.json");

    const source = Keypair.generate().publicKey.toBase58();
    const dest = Keypair.generate().publicKey.toBase58();

    const cfg = loadAgentConfig(
      {
        DRY_RUN: "true",
        NETWORK: "devnet",
        AGENT_WALLET_PUBLIC_KEY: source,
        TARGET_TREASURY_WALLET: dest,
        USDC_MINT: DEVNET_USDC_MINT,
        STATE_LEDGER_PATH: ledgerPath,
      },
      { skipDotenv: true },
    );

    const sapClient = {
      inspectHealth: vi.fn(async () => ({
        reachable: true,
        agentCard: { name: "SAP MCP" },
        serverInfo: { name: "sap-mcp-server", version: "0.9.86" },
        sessionId: "s-1",
        toolCount: 453,
        sampleToolNames: ["sap_protocol_invariants"],
        invariants: null,
        identityPlan: null,
        x402ProbeChallenge: null,
      })),
    } as unknown as SteveSapClient;

    const multiHopper = {
      estimateTransfer: vi.fn(async () => ({
        percentFeeBps: 50,
        sol: { requiredSolUpFrontLamports: 15_000_000 },
      })),
      createTransfer: vi.fn(),
    } as unknown as MultiHopperClient;

    const router = new TreasuryRouter({ config: cfg, multiHopper, sapClient });
    const res = await router.executeOnce({
      simulatedSolBalanceLamports: 500_000_000,
    });

    expect(res.mandateResult.approved).toBe(true);
    expect(res.auditEntry.status).toBe("dry_run_simulated");
    expect(res.auditEntry.sapReachable).toBe(true);
    expect(res.auditEntry.sapToolCount).toBe(453);
    expect(multiHopper.createTransfer).not.toHaveBeenCalled();

    const persisted = await loadLedger(ledgerPath);
    expect(persisted.entries).toHaveLength(1);
    expect(persisted.entries[0]?.status).toBe("dry_run_simulated");
  });

  it("blocks overspend transfers BEFORE calling MultiHopper createTransfer", async () => {
    const tmpDir = await makeTempDir();
    const ledgerPath = path.join(tmpDir, "ledger.json");

    const source = Keypair.generate().publicKey.toBase58();
    const dest = Keypair.generate().publicKey.toBase58();

    const cfg = loadAgentConfig(
      {
        DRY_RUN: "true",
        NETWORK: "devnet",
        AGENT_WALLET_PUBLIC_KEY: source,
        TARGET_TREASURY_WALLET: dest,
        TRANSFER_AMOUNT_USDC: "25", // exceeds default MAX_PER_TX_USDC=10
        MAX_PER_TX_USDC: "10",
        STATE_LEDGER_PATH: ledgerPath,
      },
      { skipDotenv: true },
    );

    const sapClient = {
      inspectHealth: vi.fn(async () => ({
        reachable: false,
        agentCard: null,
        serverInfo: null,
        sessionId: null,
        toolCount: 0,
        sampleToolNames: [],
        invariants: null,
        identityPlan: null,
        x402ProbeChallenge: null,
      })),
    } as unknown as SteveSapClient;

    const multiHopper = {
      estimateTransfer: vi.fn(),
      createTransfer: vi.fn(),
    } as unknown as MultiHopperClient;

    const router = new TreasuryRouter({ config: cfg, multiHopper, sapClient });
    const res = await router.executeOnce({
      simulatedSolBalanceLamports: 500_000_000,
    });

    expect(res.mandateResult.approved).toBe(false);
    expect(res.auditEntry.status).toBe("rejected_by_mandate");
    expect(res.auditEntry.violations.map((v) => v.code)).toContain(
      "EXCEEDS_PER_TX_CAP",
    );
    expect(multiHopper.createTransfer).not.toHaveBeenCalled();
  });

  it("refuses live execution when keypair public key mismatches AGENT_WALLET_PUBLIC_KEY", async () => {
    const tmpDir = await makeTempDir();
    const ledgerPath = path.join(tmpDir, "ledger.json");
    const configuredWallet = Keypair.generate();
    const wrongKeypair = Keypair.generate();
    const dest = Keypair.generate().publicKey.toBase58();

    const cfg = loadAgentConfig(
      {
        DRY_RUN: "false",
        NETWORK: "devnet",
        AGENT_WALLET_PUBLIC_KEY: configuredWallet.publicKey.toBase58(),
        AGENT_KEYPAIR_PATH: "/tmp/unused-because-overridden.json",
        TARGET_TREASURY_WALLET: dest,
        MULTIHOPPER_API_KEY: "mh_test_valid_1234",
        STATE_LEDGER_PATH: ledgerPath,
      },
      { skipDotenv: true },
    );

    const sapClient = {
      inspectHealth: vi.fn(async () => ({
        reachable: true,
        agentCard: null,
        serverInfo: null,
        sessionId: null,
        toolCount: 1,
        sampleToolNames: [],
        invariants: null,
        identityPlan: null,
        x402ProbeChallenge: null,
      })),
    } as unknown as SteveSapClient;

    const multiHopper = {
      estimateTransfer: vi.fn(async () => ({
        percentFeeBps: 50,
        sol: { requiredSolUpFrontLamports: 10_000_000 },
      })),
      createTransfer: vi.fn(),
    } as unknown as MultiHopperClient;

    const router = new TreasuryRouter({ config: cfg, multiHopper, sapClient });
    await expect(
      router.executeOnce({
        simulatedSolBalanceLamports: 500_000_000,
        keypairOverride: wrongKeypair,
      }),
    ).rejects.toThrow(/does not match AGENT_WALLET_PUBLIC_KEY/);
    expect(multiHopper.createTransfer).not.toHaveBeenCalled();
  });
});
