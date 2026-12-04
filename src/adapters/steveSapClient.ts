import { z } from "zod";
import {
  McpPaymentRequiredError,
  type McpInitializeResult,
  type McpToolDescriptor,
  StreamableHttpMcpClient,
  type X402PaymentChallenge,
} from "../mcp/streamableHttpClient.js";

export const SAP_PROGRAM_ID = "SAPpUhsWLJG1FfkGRcXagEDMrMsWGjbky7AyhGpFETZ";

export const sapAgentCardSchema = z
  .object({
    name: z.string(),
    description: z.string().optional(),
    version: z.string().optional(),
    url: z.string().url().optional(),
    capabilities: z.record(z.unknown()).optional(),
    skills: z.array(z.unknown()).optional(),
  })
  .passthrough();

export type SapAgentCard = z.infer<typeof sapAgentCardSchema>;

export interface SapProtocolInvariants {
  success: boolean;
  hostedPricing?: string;
  protocol: {
    name: string;
    programId: string;
    network: string;
    custodyModel: string;
  };
  registrationFee?: {
    treasury: string;
    lamports: string;
    sol: number;
  };
  localSignerRoutes?: Record<string, string>;
  identityPipeline?: string[];
  forbiddenActions?: string[];
}

export interface SapIdentityPlan {
  success: boolean;
  hostedPricing?: string;
  intendedAction?: string;
  missingRegisterFields?: string[];
  verificationChecklist?: string[];
  forbiddenActions?: string[];
}

export interface SapHealthSnapshot {
  reachable: boolean;
  agentCard: SapAgentCard | null;
  serverInfo: McpInitializeResult["serverInfo"] | null;
  sessionId: string | null;
  toolCount: number;
  sampleToolNames: string[];
  invariants: SapProtocolInvariants | null;
  identityPlan: SapIdentityPlan | null;
  x402ProbeChallenge: X402PaymentChallenge | null;
  error?: string;
}

export interface SteveSapClientOptions {
  mcpUrl: string;
  agentCardUrl: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Adapter for OOBE Protocol / Steve Capital Synapse Agent Protocol (SAP) MCP.
 * Connects over Streamable HTTP JSON-RPC 2.0, verifies non-custodial protocol invariants,
 * plans agent identity setup, and cleanly reports any x402 micro-payment challenges.
 */
export class SteveSapClient {
  private readonly mcpClient: StreamableHttpMcpClient;
  private readonly agentCardUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: SteveSapClientOptions) {
    this.agentCardUrl = options.agentCardUrl;
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.mcpClient = new StreamableHttpMcpClient({
      endpointUrl: options.mcpUrl,
      fetchFn: this.fetchFn,
      timeoutMs: this.timeoutMs,
      clientName: "steve-capital-agent",
      clientVersion: "0.1.0",
    });
  }

  async fetchAgentCard(): Promise<SapAgentCard> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchFn(this.agentCardUrl, {
        headers: { accept: "application/json" },
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`SAP agent-card HTTP ${res.status}`);
      }
      const data = await res.json();
      return sapAgentCardSchema.parse(data);
    } finally {
      clearTimeout(timer);
    }
  }

  async initialize(): Promise<McpInitializeResult> {
    return this.mcpClient.initialize();
  }

  async listTools(): Promise<McpToolDescriptor[]> {
    return this.mcpClient.listTools();
  }

  async getProtocolInvariants(): Promise<SapProtocolInvariants> {
    const res = await this.mcpClient.callTool<SapProtocolInvariants>(
      "sap_protocol_invariants",
      {},
    );
    if (!res.parsedJson) {
      throw new Error(
        `Unexpected non-JSON response from sap_protocol_invariants: ${res.text}`,
      );
    }
    return res.parsedJson;
  }

  async planAgentIdentity(params: {
    name?: string;
    description?: string;
    capabilities?: string[];
    protocols?: string[];
  } = {}): Promise<SapIdentityPlan> {
    const res = await this.mcpClient.callTool<SapIdentityPlan>(
      "sap_agent_identity_plan",
      params,
    );
    if (!res.parsedJson) {
      throw new Error(
        `Unexpected non-JSON response from sap_agent_identity_plan: ${res.text}`,
      );
    }
    return res.parsedJson;
  }

  /**
   * Checks a paid/x402-protected SAP read tool (`sap_agent_context` or `sap_get_agent_profile`).
   * If the hosted server requires an x402 USDC payment signature, returns the structured
   * challenge instead of failing ungracefully.
   */
  async probeAgentContext(): Promise<
    | { ok: true; data: unknown }
    | { ok: false; paymentChallenge: X402PaymentChallenge }
  > {
    try {
      const res = await this.mcpClient.callTool("sap_agent_context", {});
      return { ok: true, data: res.parsedJson ?? res.text };
    } catch (err) {
      if (err instanceof McpPaymentRequiredError) {
        return { ok: false, paymentChallenge: err.challenge };
      }
      throw err;
    }
  }

  /**
   * Perform a full read-only health & compliance orientation check against Steve / SAP MCP.
   */
  async inspectHealth(agentMetadata?: {
    name?: string;
    description?: string;
    capabilities?: string[];
    protocols?: string[];
  }): Promise<SapHealthSnapshot> {
    let agentCard: SapAgentCard | null = null;
    let initResult: McpInitializeResult | null = null;
    let tools: McpToolDescriptor[] = [];
    let invariants: SapProtocolInvariants | null = null;
    let identityPlan: SapIdentityPlan | null = null;
    let x402ProbeChallenge: X402PaymentChallenge | null = null;

    try {
      agentCard = await this.fetchAgentCard();
    } catch (err) {
      return {
        reachable: false,
        agentCard: null,
        serverInfo: null,
        sessionId: null,
        toolCount: 0,
        sampleToolNames: [],
        invariants: null,
        identityPlan: null,
        x402ProbeChallenge: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    try {
      initResult = await this.initialize();
      tools = await this.listTools();
      invariants = await this.getProtocolInvariants();
      identityPlan = await this.planAgentIdentity(agentMetadata);
      const probe = await this.probeAgentContext();
      if (!probe.ok) {
        x402ProbeChallenge = probe.paymentChallenge;
      }

      return {
        reachable: true,
        agentCard,
        serverInfo: initResult.serverInfo,
        sessionId: initResult.sessionId,
        toolCount: tools.length,
        sampleToolNames: tools.slice(0, 12).map((t) => t.name),
        invariants,
        identityPlan,
        x402ProbeChallenge,
      };
    } catch (err) {
      return {
        reachable: false,
        agentCard,
        serverInfo: initResult?.serverInfo ?? null,
        sessionId: initResult?.sessionId ?? null,
        toolCount: tools.length,
        sampleToolNames: tools.slice(0, 12).map((t) => t.name),
        invariants,
        identityPlan,
        x402ProbeChallenge,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
