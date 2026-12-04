import fs from "node:fs/promises";
import path from "node:path";
import type { AgentConfig } from "../config/env.js";
import { SAP_PROGRAM_ID } from "../adapters/steveSapClient.js";
import type { AuditEntry, LedgerState } from "../storage/ledger.js";

export interface SubmissionEvidenceReport {
  generatedAtIso: string;
  agentWalletPublicKey: string;
  targetTreasuryWallet: string;
  network: "devnet" | "mainnet-beta";
  sapProgramId: string;
  mandateSummary: {
    maxPerTxUsdc: number;
    maxDailySpendUsdc: number;
    maxSlippageBps: number;
    minReserveSol: number;
    cooldownSeconds: number;
    allowMainnetExecution: boolean;
  };
  totals: {
    totalRuns: number;
    dryRunSimulations: number;
    liveSettledCount: number;
    mandateRejectionsCount: number;
    liveUsdcRouted: number;
  };
  explorerLinks: string[];
  recentEntries: AuditEntry[];
  xPostDraftMainTrack: string;
  xPostDraftMultiHopperTrack: string;
}

const SENSITIVE_PATTERNS = [
  /mh_(?:live|test)_[A-Za-z0-9_-]{8,}/g,
  /sk-[A-Za-z0-9_-]{12,}/g,
  /\[\s*\d+\s*(?:,\s*\d+\s*){31,}\]/g,
];

/**
 * Scrub accidental API keys or raw 64-byte Solana secret key JSON arrays before writing artifacts.
 */
export function sanitizeEvidenceText(input: string, extraSecrets: string[] = []): string {
  let cleaned = input;
  for (const pattern of SENSITIVE_PATTERNS) {
    cleaned = cleaned.replace(pattern, "[REDACTED]");
  }
  for (const secret of extraSecrets) {
    const trimmed = secret.trim();
    if (trimmed.length >= 6) {
      cleaned = cleaned.split(trimmed).join("[REDACTED]");
    }
  }
  return cleaned;
}

export function buildSubmissionReport(
  config: AgentConfig,
  ledger: LedgerState,
): SubmissionEvidenceReport {
  const dryRunSimulations = ledger.entries.filter(
    (e) => e.status === "dry_run_simulated",
  ).length;
  const liveSettled = ledger.entries.filter(
    (e) =>
      e.status === "broadcast_settled" ||
      e.status === "broadcast_recoverable",
  );
  const mandateRejectionsCount = ledger.entries.filter(
    (e) => e.status === "rejected_by_mandate",
  ).length;
  const liveUsdcRouted = liveSettled.reduce((sum, e) => sum + e.amountUsdc, 0);

  const explorerLinks = [
    ...new Set(ledger.entries.flatMap((e) => e.explorerTxUrls)),
  ];

  const primaryLink =
    explorerLinks[0] ??
    `https://explorer.solana.com/address/${config.agentWalletPublicKey}${
      config.network === "devnet" ? "?cluster=devnet" : ""
    }`;

  const xPostDraftMainTrack = [
    "Built an autonomous, fail-closed Solana Capital Agent using @OOBEonSol SAP MCP & @SteveCapitalOS guardrails.",
    `Non-custodial wallet: ${config.agentWalletPublicKey}`,
    `Mandate caps: <= ${config.mandate.maxPerTxUsdc} USDC/tx, <= ${config.mandate.maxDailySpendUsdc} USDC/day, anti-wash rules active.`,
    `Proof: ${primaryLink}`,
  ].join("\n");

  const xPostDraftMultiHopperTrack = [
    "Autonomous Solana treasury distribution powered by @Multihopper + @SteveCapitalOS (@OOBEonSol) SAP MCP.",
    `Multi-hop privacy/scheduled USDC routing (${config.multiHopperHops} hops) with two-phase confirm-broadcast safety & fail-closed mandate guards.`,
    `Proof: ${primaryLink}`,
  ].join("\n");

  return {
    generatedAtIso: new Date().toISOString(),
    agentWalletPublicKey: config.agentWalletPublicKey,
    targetTreasuryWallet: config.targetTreasuryWallet,
    network: config.network,
    sapProgramId: SAP_PROGRAM_ID,
    mandateSummary: {
      maxPerTxUsdc: config.mandate.maxPerTxUsdc,
      maxDailySpendUsdc: config.mandate.maxDailySpendUsdc,
      maxSlippageBps: config.mandate.maxSlippageBps,
      minReserveSol: config.mandate.minReserveSolLamports / 1_000_000_000,
      cooldownSeconds: config.mandate.cooldownSeconds,
      allowMainnetExecution: config.mandate.allowMainnetExecution,
    },
    totals: {
      totalRuns: ledger.entries.length,
      dryRunSimulations,
      liveSettledCount: liveSettled.length,
      mandateRejectionsCount,
      liveUsdcRouted,
    },
    explorerLinks,
    recentEntries: ledger.entries.slice(-10),
    xPostDraftMainTrack,
    xPostDraftMultiHopperTrack,
  };
}

export function renderSubmissionMarkdown(
  report: SubmissionEvidenceReport,
): string {
  const txSection =
    report.explorerLinks.length > 0
      ? report.explorerLinks.map((url) => `- ${url}`).join("\n")
      : "- _No live mainnet/devnet transactions recorded yet (DRY_RUN mode). Fund wallet and run with DRY_RUN=false to populate live links._";

  const runsTable =
    report.recentEntries.length > 0
      ? [
          "| Timestamp (UTC) | Network | Mode | Status | Amount (USDC) | SAP Tools | Notes |",
          "| --- | --- | --- | --- | ---: | ---: | --- |",
          ...report.recentEntries.map(
            (e) =>
              `| ${e.timestampIso} | ${e.network} | ${e.dryRun ? "DRY_RUN" : "LIVE"} | \`${e.status}\` | ${e.amountUsdc} | ${e.sapToolCount} | ${(e.notes ?? (e.violations[0]?.code ? `Rejected: ${e.violations.map((v) => v.code).join(", ")}` : "-")).replace(/\|/g, "/")} |`,
          ),
        ].join("\n")
      : "_No ledger entries recorded yet._";

  return `# Steve Capital + MultiHopper Autonomous Capital Agent — Submission Evidence

Generated: ${report.generatedAtIso}

## 1. Agent & Protocol Identity
- **Agent Wallet Public Key**: \`${report.agentWalletPublicKey}\`
- **Target Treasury Wallet**: \`${report.targetTreasuryWallet}\`
- **Active Network**: \`${report.network}\`
- **SAP Program ID (OOBE / Steve Capital)**: \`${report.sapProgramId}\`

## 2. Fail-Closed Risk Mandate Configuration
- **Max Per-Tx Spend**: ${report.mandateSummary.maxPerTxUsdc} USDC
- **Max Daily Spend**: ${report.mandateSummary.maxDailySpendUsdc} USDC
- **Max Slippage / Fee Cap**: ${report.mandateSummary.maxSlippageBps} bps
- **SOL Reserve Floor**: ${report.mandateSummary.minReserveSol} SOL
- **Cooldown Window**: ${report.mandateSummary.cooldownSeconds} seconds
- **Mainnet Live Execution Enabled**: \`${report.mandateSummary.allowMainnetExecution}\`
- **Anti-Circular / Anti-Wash Rule**: Enabled (rejects self-transfers & duplicate destinations)

## 3. Execution Summary
- **Total Runs Logged**: ${report.totals.totalRuns}
- **Dry-Run Simulations**: ${report.totals.dryRunSimulations}
- **Live Settled Transfers**: ${report.totals.liveSettledCount} (${report.totals.liveUsdcRouted} USDC total)
- **Mandate Guardrail Rejections**: ${report.totals.mandateRejectionsCount}

## 4. Solana Explorer Proof Links
${txSection}

## 5. Recent Ledger Audit Log
${runsTable}

## 6. X / Social Proof Post Drafts (Manual Verification Before Submission)
### Main Track (@OOBEonSol + @SteveCapitalOS)
\`\`\`text
${report.xPostDraftMainTrack}
\`\`\`

### MultiHopper Side-Track (@Multihopper + @SteveCapitalOS + @OOBEonSol)
\`\`\`text
${report.xPostDraftMultiHopperTrack}
\`\`\`
`;
}

/**
 * Write sanitized JSON + Markdown submission artifacts to outputDir.
 */
export async function writeSubmissionEvidence(
  config: AgentConfig,
  ledger: LedgerState,
): Promise<{
  jsonPath: string;
  markdownPath: string;
  report: SubmissionEvidenceReport;
}> {
  const report = buildSubmissionReport(config, ledger);
  const secretsToScrub = [config.multiHopperApiKey].filter(Boolean);

  const sanitizedJson = sanitizeEvidenceText(
    JSON.stringify(report, null, 2) + "\n",
    secretsToScrub,
  );
  const sanitizedMarkdown = sanitizeEvidenceText(
    renderSubmissionMarkdown(report),
    secretsToScrub,
  );

  await fs.mkdir(config.evidenceOutputDir, { recursive: true });
  const jsonPath = path.join(config.evidenceOutputDir, "submission_report.json");
  const markdownPath = path.join(
    config.evidenceOutputDir,
    "submission_report.md",
  );

  await fs.writeFile(jsonPath, sanitizedJson, "utf8");
  await fs.writeFile(markdownPath, sanitizedMarkdown, "utf8");

  return { jsonPath, markdownPath, report };
}
