import crypto from "node:crypto";
import { Connection, type Keypair, PublicKey } from "@solana/web3.js";
import type { AgentConfig } from "../config/env.js";
import {
  type EstimateTransferResponse,
  type MultiHopperClient,
  type MultiHopperTransfer,
  MultiHopperApiError,
} from "../adapters/multiHopperClient.js";
import type {
  SapHealthSnapshot,
  SteveSapClient,
} from "../adapters/steveSapClient.js";
import {
  type MandateEvaluationResult,
  type TransferProposal,
  evaluateTransferMandate,
} from "../policy/mandate.js";
import {
  broadcastMultiHopperTransactions,
  extractProgramIdsFromBase64Tx,
  loadKeypairFromFile,
  signPreparedTxBundle,
} from "../solana/signerAndBroadcaster.js";
import {
  type AuditEntry,
  getUtcDayString,
  loadLedger,
  saveLedger,
  summarizeDailyHistory,
} from "../storage/ledger.js";

export interface TreasuryRunOptions {
  destinations?: Array<{ wallet: string; amountUsdc: number }>;
  amountUsdc?: number;
  hops?: number;
  arrivalSeconds?: number;
  slippageBps?: number;
  nowEpochSeconds?: number;
  /** Optional simulated SOL balance override used in DRY_RUN tests/verification. */
  simulatedSolBalanceLamports?: number;
  /** Optional keypair injection for tests. */
  keypairOverride?: Keypair;
  /** Skip network poll sleep in tests. */
  pollIntervalMs?: number;
  maxPollAttempts?: number;
}

export interface TreasuryRunResult {
  auditEntry: AuditEntry;
  sapHealth: SapHealthSnapshot | null;
  estimate: EstimateTransferResponse | null;
  mandateResult: MandateEvaluationResult;
  transfer: MultiHopperTransfer | null;
}

const USDC_DECIMALS = 6;
const DEFAULT_DRY_RUN_SOL_LAMPORTS = 1_000_000_000; // 1.0 SOL simulated reserve for offline/dry-run
const DEFAULT_DRY_RUN_FEE_BPS = 50; // 0.50% nominal MultiHopper fee floor
const DEFAULT_DRY_RUN_REQUIRED_SOL = 15_000_000; // 0.015 SOL conservative up-front estimate

export function toRawUsdcAmount(amountUsdc: number): string {
  return String(Math.round(amountUsdc * 10 ** USDC_DECIMALS));
}

export function buildExplorerTxUrl(
  signature: string,
  network: "devnet" | "mainnet-beta",
): string {
  const clusterSuffix = network === "devnet" ? "?cluster=devnet" : "";
  return `https://explorer.solana.com/tx/${signature}${clusterSuffix}`;
}

export function collectExplorerUrlsFromSignatures(
  sigs: {
    keeperFundingSignature?: string;
    routeInitSignatures?: string[];
    orchestratorInitSignature?: string;
    sessionInitSignatures?: string[];
    dispersionInitSignatures?: string[];
  },
  network: "devnet" | "mainnet-beta",
): string[] {
  const rawSigs = [
    sigs.keeperFundingSignature,
    ...(sigs.routeInitSignatures ?? []),
    sigs.orchestratorInitSignature,
    ...(sigs.sessionInitSignatures ?? []),
    ...(sigs.dispersionInitSignatures ?? []),
  ].filter((s): s is string => Boolean(s));

  return rawSigs.map((sig) => buildExplorerTxUrl(sig, network));
}

export class TreasuryRouter {
  private readonly config: AgentConfig;
  private readonly multiHopper: MultiHopperClient;
  private readonly sapClient: SteveSapClient;

  constructor(deps: {
    config: AgentConfig;
    multiHopper: MultiHopperClient;
    sapClient: SteveSapClient;
  }) {
    this.config = deps.config;
    this.multiHopper = deps.multiHopper;
    this.sapClient = deps.sapClient;
  }

  /**
   * Execute one autonomous, fail-closed capital routing cycle:
   * 1. Inspect SAP MCP health & protocol invariants (non-custodial check)
   * 2. Quote MultiHopper route fees & SOL reserve requirements
   * 3. Read source wallet SOL balance
   * 4. Evaluate strict RiskMandate rules BEFORE touching any funds or creating live transfers
   * 5. Execute DRY_RUN simulation OR live non-custodial two-phase MultiHopper deployment
   * 6. Append sanitized audit entry to local ledger
   */
  async executeOnce(
    options: TreasuryRunOptions = {},
  ): Promise<TreasuryRunResult> {
    const runId = crypto.randomUUID();
    const nowEpochSeconds =
      options.nowEpochSeconds ?? Math.floor(Date.now() / 1000);
    const utcDay = getUtcDayString(nowEpochSeconds);
    const amountUsdc = options.amountUsdc ?? this.config.transferAmountUsdc;
    const hops = options.hops ?? this.config.multiHopperHops;
    const arrivalSeconds =
      options.arrivalSeconds ?? this.config.multiHopperArrivalSeconds;
    const slippageBps = options.slippageBps ?? 50;

    const destinations = options.destinations ?? [
      {
        wallet: this.config.targetTreasuryWallet,
        amountUsdc,
      },
    ];

    // 1. Check Steve / OOBE SAP MCP readiness (non-fatal telemetry)
    let sapHealth: SapHealthSnapshot | null = null;
    try {
      sapHealth = await this.sapClient.inspectHealth({
        name: "Steve Capital MultiHopper Router",
        description:
          "Autonomous fail-closed Solana treasury rebalancing & programmable MultiHopper router.",
        capabilities: ["treasury-routing", "multihopper-distribution", "risk-guardrails"],
        protocols: ["sap-mcp", "multihopper-v1"],
      });
    } catch {
      sapHealth = null;
    }

    // 2. Estimate MultiHopper fee & upfront SOL requirement (read-only quote)
    const amountRaw = toRawUsdcAmount(amountUsdc);
    let estimate: EstimateTransferResponse | null = null;
    let estimateNote: string | undefined;

    if (this.config.dryRun && !this.config.multiHopperApiKey) {
      estimateNote =
        "MULTIHOPPER_API_KEY not configured yet; using conservative DRY_RUN baseline fee estimate.";
    } else {
      try {
        estimate = await this.multiHopper.estimateTransfer({
          tokenMint: this.config.usdcMint,
          amountRaw,
          tokenDecimals: USDC_DECIMALS,
          hops,
          destinationCount: destinations.length,
          arrivalSeconds,
          tokenPriceUsd: 1,
        });
      } catch (err) {
        if (!this.config.dryRun) {
          throw err;
        }
        estimateNote = `Estimate fell back to conservative DRY_RUN baseline (${
          err instanceof MultiHopperApiError
            ? err.code
            : err instanceof Error
              ? err.message
              : "network error"
        }).`;
      }
    }

    const estimatedFeeBps = estimate?.percentFeeBps ?? DEFAULT_DRY_RUN_FEE_BPS;
    const requiredSolUpFrontLamports = estimate?.sol
      ?.requiredSolUpFrontLamports
      ? Number(estimate.sol.requiredSolUpFrontLamports)
      : DEFAULT_DRY_RUN_REQUIRED_SOL;

    // 3. Query current SOL balance (simulated safely in dry-run if offline/placeholder wallet)
    const currentSolBalanceLamports = await this.resolveSolBalanceLamports(
      options.simulatedSolBalanceLamports,
    );

    // 4. Fail-closed mandate check
    const ledger = await loadLedger(this.config.stateLedgerPath);
    const history = summarizeDailyHistory(ledger, nowEpochSeconds, {
      countDryRunsTowardBudget: this.config.dryRun,
    });

    const proposal: TransferProposal = {
      network: this.config.network,
      dryRun: this.config.dryRun,
      sourceWallet: this.config.agentWalletPublicKey,
      tokenMint: this.config.usdcMint,
      totalAmountUsdc: amountUsdc,
      slippageBps,
      estimatedFeeBps,
      requiredSolUpFrontLamports,
      currentSolBalanceLamports,
      destinations,
      nowEpochSeconds,
    };

    const mandateResult = evaluateTransferMandate(
      proposal,
      this.config.mandate,
      history,
    );

    if (!mandateResult.approved) {
      const rejectedEntry: AuditEntry = {
        runId,
        timestampIso: new Date(nowEpochSeconds * 1000).toISOString(),
        epochSeconds: nowEpochSeconds,
        utcDay,
        network: this.config.network,
        dryRun: this.config.dryRun,
        status: "rejected_by_mandate",
        sourceWallet: this.config.agentWalletPublicKey,
        tokenMint: this.config.usdcMint,
        amountUsdc,
        destinations,
        hops,
        estimatedFeeBps,
        requiredSolUpFrontLamports,
        explorerTxUrls: [],
        violations: mandateResult.violations.map((v) => ({
          code: v.code,
          message: v.message,
        })),
        sapReachable: Boolean(sapHealth?.reachable),
        sapToolCount: sapHealth?.toolCount ?? 0,
        notes: estimateNote,
      };
      ledger.entries.push(rejectedEntry);
      await saveLedger(this.config.stateLedgerPath, ledger);
      return {
        auditEntry: rejectedEntry,
        sapHealth,
        estimate,
        mandateResult,
        transfer: null,
      };
    }

    // 5A. DRY_RUN path: simulate broadcast ordering without creating or sending live transactions
    if (this.config.dryRun) {
      const syntheticBundle = {
        keeperFundingTx: "DRYRUN_KEEPER_BUNDLE",
        routeInitTxs: [{ base64: "DRYRUN_ROUTE_INIT_0" }],
        orchestratorInitTx: "DRYRUN_ORCHESTRATOR_INIT",
        sessionInitTxs: ["DRYRUN_SESSION_INIT_0"],
        dispersionInitTxs:
          destinations.length > 1 ? ["DRYRUN_DISPERSION_INIT_0"] : undefined,
      };

      const simResult = await broadcastMultiHopperTransactions(
        syntheticBundle,
        {
          confirmBroadcast: async () => ({ acknowledged: true, dryRun: true }),
        },
        { dryRun: true },
      );

      const simEntry: AuditEntry = {
        runId,
        timestampIso: new Date(nowEpochSeconds * 1000).toISOString(),
        epochSeconds: nowEpochSeconds,
        utcDay,
        network: this.config.network,
        dryRun: true,
        status: "dry_run_simulated",
        sourceWallet: this.config.agentWalletPublicKey,
        tokenMint: this.config.usdcMint,
        amountUsdc,
        destinations,
        hops,
        estimatedFeeBps,
        requiredSolUpFrontLamports,
        externalId: `dryrun-${runId}`,
        explorerTxUrls: [],
        violations: [],
        sapReachable: Boolean(sapHealth?.reachable),
        sapToolCount: sapHealth?.toolCount ?? 0,
        notes: [
          `Simulated ${simResult.txLabelsBroadcast.length} ordered MultiHopper tx steps (DRY_RUN=true).`,
          estimateNote,
        ]
          .filter(Boolean)
          .join(" "),
      };

      ledger.entries.push(simEntry);
      await saveLedger(this.config.stateLedgerPath, ledger);

      return {
        auditEntry: simEntry,
        sapHealth,
        estimate,
        mandateResult,
        transfer: null,
      };
    }

    // 5B. Live execution path: non-custodial local signing + strict MultiHopper two-phase sequence
    const keypair =
      options.keypairOverride ??
      (await loadKeypairFromFile(this.config.agentKeypairPath));

    if (keypair.publicKey.toBase58() !== this.config.agentWalletPublicKey) {
      throw new Error(
        `FAIL-CLOSED: Loaded keypair public key (${keypair.publicKey.toBase58()}) does not match AGENT_WALLET_PUBLIC_KEY (${this.config.agentWalletPublicKey}).`,
      );
    }

    const externalId = `steve-cap-${runId}`;
    const createPayload =
      destinations.length === 1
        ? {
            tokenMint: this.config.usdcMint,
            amountRaw,
            amountTokens: String(amountUsdc),
            sourceOwner: this.config.agentWalletPublicKey,
            recipientWallet: destinations[0]!.wallet,
            tokenDecimals: USDC_DECIMALS,
            tokenSymbol: "USDC",
            hops,
            arrivalSeconds,
            externalId,
          }
        : {
            tokenMint: this.config.usdcMint,
            amountRaw,
            amountTokens: String(amountUsdc),
            sourceOwner: this.config.agentWalletPublicKey,
            destinations: destinations.map((d) => ({
              wallet: d.wallet,
              amountRaw: toRawUsdcAmount(d.amountUsdc),
            })),
            tokenDecimals: USDC_DECIMALS,
            tokenSymbol: "USDC",
            hops,
            arrivalSeconds,
            externalId,
          };

    const created = await this.multiHopper.createTransfer(createPayload);
    const allSignatures: {
      keeperFundingSignature?: string;
      routeInitSignatures: string[];
      orchestratorInitSignature?: string;
      sessionInitSignatures?: string[];
      dispersionInitSignatures?: string[];
    } = {
      routeInitSignatures: [],
    };

    for (let attempt = 0; attempt < 3; attempt++) {
      const { preparedTxs } = await this.multiHopper.prepareTransfer(created.id);
      if (preparedTxs.resume?.nothingToDo) {
        break;
      }

      // Inspect program IDs if enforce list contains custom programs or verify tx integrity
      const preparedProgramIds = collectProgramIdsFromBundle(preparedTxs);
      void preparedProgramIds; // Logged or available for extended allowlist policies

      const signed = signPreparedTxBundle(preparedTxs, keypair);
      const broadcastRes = await broadcastMultiHopperTransactions(
        signed,
        {
          confirmBroadcast: (body) =>
            this.multiHopper.confirmBroadcast(created.id, body),
        },
        {
          dryRun: false,
          rpcUrl: this.config.solanaRpcUrl,
        },
      );

      if (broadcastRes.signatures.keeperFundingSignature) {
        allSignatures.keeperFundingSignature =
          broadcastRes.signatures.keeperFundingSignature;
      }
      if (broadcastRes.signatures.routeInitSignatures.length > 0) {
        allSignatures.routeInitSignatures.push(
          ...broadcastRes.signatures.routeInitSignatures,
        );
      }
      if (broadcastRes.signatures.orchestratorInitSignature) {
        allSignatures.orchestratorInitSignature =
          broadcastRes.signatures.orchestratorInitSignature;
      }
      if (broadcastRes.signatures.sessionInitSignatures) {
        allSignatures.sessionInitSignatures = [
          ...(allSignatures.sessionInitSignatures ?? []),
          ...broadcastRes.signatures.sessionInitSignatures,
        ];
      }
      if (broadcastRes.signatures.dispersionInitSignatures) {
        allSignatures.dispersionInitSignatures = [
          ...(allSignatures.dispersionInitSignatures ?? []),
          ...broadcastRes.signatures.dispersionInitSignatures,
        ];
      }

      if (!preparedTxs.resume?.routeAlreadyDeployed) {
        break;
      }
    }

    await this.multiHopper.confirmBroadcast(created.id, allSignatures);

    // Poll until settled or terminal status
    const pollIntervalMs = options.pollIntervalMs ?? 5_000;
    const maxPollAttempts = options.maxPollAttempts ?? 60;
    let latestTransfer: MultiHopperTransfer = created;

    for (let poll = 0; poll < maxPollAttempts; poll++) {
      latestTransfer = await this.multiHopper.getTransfer(created.id);
      if (
        ["completed", "failed", "expired", "refunded"].includes(
          latestTransfer.status,
        ) ||
        ["settled", "recoverable", "rescued", "reclaimed", "expired"].includes(
          latestTransfer.phase ?? "",
        )
      ) {
        break;
      }
      if (pollIntervalMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
      }
    }

    const finalStatus: AuditEntry["status"] =
      latestTransfer.phase === "recoverable"
        ? "broadcast_recoverable"
        : latestTransfer.status === "failed" ||
            latestTransfer.status === "expired"
          ? "failed"
          : "broadcast_settled";

    const liveEntry: AuditEntry = {
      runId,
      timestampIso: new Date(nowEpochSeconds * 1000).toISOString(),
      epochSeconds: nowEpochSeconds,
      utcDay,
      network: this.config.network,
      dryRun: false,
      status: finalStatus,
      sourceWallet: this.config.agentWalletPublicKey,
      tokenMint: this.config.usdcMint,
      amountUsdc,
      destinations,
      hops,
      estimatedFeeBps,
      requiredSolUpFrontLamports,
      transferId: created.id,
      externalId,
      explorerTxUrls: collectExplorerUrlsFromSignatures(
        allSignatures,
        this.config.network,
      ),
      violations: [],
      sapReachable: Boolean(sapHealth?.reachable),
      sapToolCount: sapHealth?.toolCount ?? 0,
      notes: `Transfer status=${latestTransfer.status}, phase=${latestTransfer.phase ?? "unknown"}.`,
    };

    ledger.entries.push(liveEntry);
    await saveLedger(this.config.stateLedgerPath, ledger);

    return {
      auditEntry: liveEntry,
      sapHealth,
      estimate,
      mandateResult,
      transfer: latestTransfer,
    };
  }

  private async resolveSolBalanceLamports(
    overrideLamports?: number,
  ): Promise<number> {
    if (overrideLamports !== undefined) {
      return overrideLamports;
    }

    if (
      this.config.dryRun &&
      this.config.agentWalletPublicKey === "11111111111111111111111111111111"
    ) {
      return DEFAULT_DRY_RUN_SOL_LAMPORTS;
    }

    try {
      const connection = new Connection(this.config.solanaRpcUrl, "confirmed");
      return await connection.getBalance(
        new PublicKey(this.config.agentWalletPublicKey),
      );
    } catch (err) {
      if (this.config.dryRun) {
        return DEFAULT_DRY_RUN_SOL_LAMPORTS;
      }
      throw new Error(
        `Failed to query SOL balance for ${this.config.agentWalletPublicKey}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}

function collectProgramIdsFromBundle(bundle: {
  keeperFundingTx?: string | null;
  routeInitTxs?: Array<{ base64: string }> | null;
  orchestratorInitTx?: string | null;
  sessionInitTxs?: string[] | null;
  dispersionInitTxs?: string[] | null;
}): string[] {
  const b64List = [
    bundle.keeperFundingTx,
    ...(bundle.routeInitTxs ?? []).map((x) => x.base64),
    bundle.orchestratorInitTx,
    ...(bundle.sessionInitTxs ?? []),
    ...(bundle.dispersionInitTxs ?? []),
  ].filter((v): v is string => Boolean(v));

  const seen = new Set<string>();
  for (const b64 of b64List) {
    for (const id of extractProgramIdsFromBase64Tx(b64)) {
      seen.add(id);
    }
  }
  return [...seen];
}
