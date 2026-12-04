import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Keypair } from "@solana/web3.js";
import { afterEach, describe, expect, it } from "vitest";
import { loadAgentConfig } from "../src/config/env.js";
import {
  sanitizeEvidenceText,
  writeSubmissionEvidence,
} from "../src/evidence/exporter.js";
import type { LedgerState } from "../src/storage/ledger.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe("Submission Evidence Exporter", () => {
  it("redacts API keys and Solana JSON keypair arrays cleanly", () => {
    const sampleSecretArray = `[${Array.from({ length: 64 }, (_, i) => i + 1).join(",")}]`;
    const dirty = `key=mh_live_supersecret12345 kp=${sampleSecretArray} custom=my_secret_token`;
    const clean = sanitizeEvidenceText(dirty, ["my_secret_token"]);

    expect(clean).not.toContain("mh_live_supersecret12345");
    expect(clean).not.toContain("my_secret_token");
    expect(clean).not.toContain(",63,64]");
    expect(clean).toContain("[REDACTED]");
  });

  it("writes sanitized submission Markdown & JSON with Superteam X handles and Explorer links", async () => {
    const outDir = await fs.mkdtemp(path.join(os.tmpdir(), "steve-evidence-"));
    tempDirs.push(outDir);

    const source = Keypair.generate().publicKey.toBase58();
    const target = Keypair.generate().publicKey.toBase58();
    const secretApiKey = "mh_test_leak_guard_998877";

    const cfg = loadAgentConfig(
      {
        DRY_RUN: "true",
        NETWORK: "devnet",
        AGENT_WALLET_PUBLIC_KEY: source,
        TARGET_TREASURY_WALLET: target,
        MULTIHOPPER_API_KEY: secretApiKey,
        EVIDENCE_OUTPUT_DIR: outDir,
      },
      { skipDotenv: true },
    );

    const ledger: LedgerState = {
      version: 1,
      entries: [
        {
          runId: "run-1",
          timestampIso: "2026-11-29T10:00:00.000Z",
          epochSeconds: 1_795_946_400,
          utcDay: "2026-11-29",
          network: "devnet",
          dryRun: false,
          status: "broadcast_settled",
          sourceWallet: source,
          tokenMint: cfg.usdcMint,
          amountUsdc: 5,
          destinations: [{ wallet: target, amountUsdc: 5 }],
          hops: 3,
          explorerTxUrls: [
            "https://explorer.solana.com/tx/5abcExampleSig?cluster=devnet",
          ],
          violations: [],
          sapReachable: true,
          sapToolCount: 453,
          notes: `Executed cleanly with ${secretApiKey}`,
        },
      ],
    };

    const written = await writeSubmissionEvidence(cfg, ledger);
    const md = await fs.readFile(written.markdownPath, "utf8");
    const json = await fs.readFile(written.jsonPath, "utf8");

    expect(md).toContain("@OOBEonSol");
    expect(md).toContain("@SteveCapitalOS");
    expect(md).toContain("@Multihopper");
    expect(md).toContain(
      "https://explorer.solana.com/tx/5abcExampleSig?cluster=devnet",
    );
    expect(md).not.toContain(secretApiKey);
    expect(json).not.toContain(secretApiKey);
    expect(written.report.totals.liveSettledCount).toBe(1);
    expect(written.report.totals.liveUsdcRouted).toBe(5);
  });
});
