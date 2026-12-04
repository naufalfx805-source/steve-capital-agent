import { loadAgentConfig } from "./config/env.js";
import { MultiHopperClient } from "./adapters/multiHopperClient.js";
import { SteveSapClient } from "./adapters/steveSapClient.js";
import { writeSubmissionEvidence } from "./evidence/exporter.js";
import { loadLedger } from "./storage/ledger.js";
import { TreasuryRouter } from "./workflows/treasuryRouter.js";

async function main(): Promise<void> {
  const command = process.argv[2] ?? "run";
  const config = loadAgentConfig();

  const sapClient = new SteveSapClient({
    mcpUrl: config.sapMcpUrl,
    agentCardUrl: config.sapAgentCardUrl,
  });

  const multiHopper = new MultiHopperClient({
    apiBaseUrl: config.multiHopperApiBaseUrl,
    mcpUrl: config.multiHopperMcpUrl,
    apiKey: config.multiHopperApiKey,
  });

  if (command === "check-mcp") {
    const sapHealth = await sapClient.inspectHealth({
      name: "Steve Capital MultiHopper Router",
      description: "Autonomous fail-closed Solana treasury agent",
      capabilities: ["treasury-routing", "multihopper-distribution"],
      protocols: ["sap-mcp", "multihopper-v1"],
    });

    const mhInit = await multiHopper.initializeMcp();
    const mhTools = await multiHopper.listMcpTools();

    console.log(
      JSON.stringify(
        {
          sap: {
            reachable: sapHealth.reachable,
            server: sapHealth.serverInfo?.name,
            version: sapHealth.serverInfo?.version,
            programId: sapHealth.invariants?.protocol.programId,
            toolCount: sapHealth.toolCount,
            sampleTools: sapHealth.sampleToolNames,
            x402ProbeAmountBaseUnits:
              sapHealth.x402ProbeChallenge?.paymentRequirements[0]?.amount ??
              null,
          },
          multihopperMcp: {
            server: mhInit.serverInfo.name,
            version: mhInit.serverInfo.version,
            toolCount: mhTools.length,
            tools: mhTools.map((t) => t.name),
          },
        },
        null,
        2,
      ),
    );
    return;
  }

  if (command === "run") {
    const router = new TreasuryRouter({
      config,
      multiHopper,
      sapClient,
    });
    const result = await router.executeOnce();
    const ledger = await loadLedger(config.stateLedgerPath);
    const evidence = await writeSubmissionEvidence(config, ledger);

    console.log(
      JSON.stringify(
        {
          runId: result.auditEntry.runId,
          status: result.auditEntry.status,
          network: result.auditEntry.network,
          dryRun: result.auditEntry.dryRun,
          amountUsdc: result.auditEntry.amountUsdc,
          approved: result.mandateResult.approved,
          violations: result.mandateResult.violations,
          sapReachable: result.auditEntry.sapReachable,
          sapToolCount: result.auditEntry.sapToolCount,
          notes: result.auditEntry.notes,
          evidenceMarkdownPath: evidence.markdownPath,
          evidenceJsonPath: evidence.jsonPath,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (command === "export-submission") {
    const ledger = await loadLedger(config.stateLedgerPath);
    const evidence = await writeSubmissionEvidence(config, ledger);
    console.log(
      JSON.stringify(
        {
          exported: true,
          markdownPath: evidence.markdownPath,
          jsonPath: evidence.jsonPath,
          totals: evidence.report.totals,
        },
        null,
        2,
      ),
    );
    return;
  }

  throw new Error(
    `Unknown command '${command}'. Supported: run | check-mcp | export-submission`,
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
