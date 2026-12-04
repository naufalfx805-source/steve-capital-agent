import crypto from "node:crypto";
import { z } from "zod";
import {
  type McpInitializeResult,
  type McpToolDescriptor,
  StreamableHttpMcpClient,
} from "../mcp/streamableHttpClient.js";

export const multiHopperErrorPayloadSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    requestId: z.string().optional(),
  }),
});

export class MultiHopperApiError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly requestId?: string;

  constructor(
    message: string,
    statusCode: number,
    code: string,
    requestId?: string,
  ) {
    super(message);
    this.name = "MultiHopperApiError";
    this.statusCode = statusCode;
    this.code = code;
    this.requestId = requestId;
  }
}

export const estimateResponseSchema = z
  .object({
    tier: z.string().optional(),
    tierIndex: z.number().optional(),
    percentFeeBps: z.number().optional(),
    percentFeeRaw: z.string().optional(),
    flatFeeLamportsPerHop: z.union([z.number(), z.string()]).optional(),
    flatFeeLamportsPerRoute: z.union([z.number(), z.string()]).optional(),
    totalFlatFeeLamports: z.union([z.number(), z.string()]).optional(),
    hopAmountRaw: z.string().optional(),
    usdEquivalent: z.number().optional(),
    priceSource: z.string().optional(),
    sol: z
      .object({
        requiredSolUpFrontLamports: z.union([z.number(), z.string()]),
        breakdown: z.record(z.unknown()).optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export type EstimateTransferResponse = z.infer<typeof estimateResponseSchema>;

export const transferDestinationSchema = z.object({
  wallet: z.string(),
  amountRaw: z.string(),
  status: z.string().optional(),
  payoutSignature: z.string().nullable().optional(),
});

export const transferSchema = z
  .object({
    id: z.string(),
    externalId: z.string().nullable().optional(),
    status: z.string(),
    phase: z.string().optional(),
    sourceOwner: z.string().optional(),
    recipientWallet: z.string().nullable().optional(),
    recipientReceivesRaw: z.string().optional(),
    destinations: z.array(transferDestinationSchema).optional(),
    progress: z
      .object({
        hopsCompleted: z.number(),
        hopsTotal: z.number(),
      })
      .optional(),
    lastError: z.unknown().optional(),
  })
  .passthrough();

export type MultiHopperTransfer = z.infer<typeof transferSchema>;

export const preparedTxBundleSchema = z
  .object({
    routeInitTxs: z
      .array(z.object({ base64: z.string() }))
      .nullable()
      .optional(),
    orchestratorInitTx: z.string().nullable().optional(),
    sessionInitTxs: z.array(z.string()).nullable().optional(),
    keeperFundingTx: z.string().nullable().optional(),
    dispersionInitTxs: z.array(z.string()).nullable().optional(),
    recentBlockhash: z.string().optional(),
    lastValidBlockHeight: z.number().optional(),
    resume: z
      .object({
        nothingToDo: z.boolean().optional(),
        routeAlreadyDeployed: z.boolean().optional(),
        existingHopCount: z.number().optional(),
        totalHops: z.number().optional(),
        orchestratorAlreadyInitialized: z.boolean().optional(),
        keeperAlreadyFunded: z.boolean().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export type PreparedTxBundle = z.infer<typeof preparedTxBundleSchema>;

export interface EstimateTransferRequest {
  tokenMint: string;
  amountRaw: string;
  tokenDecimals?: number;
  hops?: number;
  destinationCount?: number;
  arrivalSeconds?: number;
  tokenPriceUsd?: number;
  routeTemplateId?: string;
}

export interface CreateTransferRequest {
  tokenMint: string;
  amountRaw: string;
  amountTokens: string;
  sourceOwner: string;
  recipientWallet?: string;
  destinations?: Array<{ wallet: string; amountRaw: string }>;
  tokenDecimals?: number;
  tokenSymbol?: string;
  hops?: number;
  arrivalSeconds?: number;
  externalId?: string;
  tokenPriceUsd?: number;
  routeTemplateId?: string;
}

export interface ConfirmBroadcastRequest {
  routeInitSignatures: string[];
  orchestratorInitSignature?: string;
  sessionInitSignatures?: string[];
  dispersionInitSignatures?: string[];
  keeperFundingSignature?: string;
}

export interface MultiHopperClientOptions {
  apiBaseUrl: string;
  mcpUrl: string;
  apiKey?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Typed client for MultiHopper REST API (/api/v1) and hosted Streamable HTTP MCP (/api/mcp).
 * Automatically attaches unique Idempotency-Key headers to every POST mutation and decodes
 * structured MultiHopper MH_* error codes.
 */
export class MultiHopperClient {
  private readonly apiBaseUrl: string;
  private readonly apiKey: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly mcpClient: StreamableHttpMcpClient;

  constructor(options: MultiHopperClientOptions) {
    this.apiBaseUrl = options.apiBaseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey ?? "";
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 20_000;

    const mcpHeaders: Record<string, string> = {};
    if (this.apiKey) {
      mcpHeaders["x-api-key"] = this.apiKey;
    }

    this.mcpClient = new StreamableHttpMcpClient({
      endpointUrl: options.mcpUrl,
      headers: mcpHeaders,
      fetchFn: this.fetchFn,
      timeoutMs: this.timeoutMs,
      clientName: "steve-capital-agent",
      clientVersion: "0.1.0",
    });
  }

  async initializeMcp(): Promise<McpInitializeResult> {
    return this.mcpClient.initialize();
  }

  async listMcpTools(): Promise<McpToolDescriptor[]> {
    return this.mcpClient.listTools();
  }

  async estimateTransfer(
    payload: EstimateTransferRequest,
  ): Promise<EstimateTransferResponse> {
    const raw = await this.requestJson("POST", "/transfers/estimate", payload, {
      requireAuth: false,
      idempotent: false,
    });
    return estimateResponseSchema.parse(raw);
  }

  async createTransfer(
    payload: CreateTransferRequest,
  ): Promise<MultiHopperTransfer> {
    const raw = await this.requestJson("POST", "/transfers", payload, {
      requireAuth: true,
      idempotent: true,
    });
    const unwrapped = unwrapTransferPayload(raw);
    return transferSchema.parse(unwrapped);
  }

  async prepareTransfer(transferId: string): Promise<{
    transfer: MultiHopperTransfer | null;
    preparedTxs: PreparedTxBundle;
  }> {
    const raw = (await this.requestJson(
      "POST",
      `/transfers/${encodeURIComponent(transferId)}/prepare`,
      {},
      { requireAuth: true, idempotent: true },
    )) as {
      transfer?: unknown;
      preparedTxs?: unknown;
    };

    const bundleSource = raw.preparedTxs ?? raw;
    return {
      transfer: raw.transfer ? transferSchema.parse(raw.transfer) : null,
      preparedTxs: preparedTxBundleSchema.parse(bundleSource),
    };
  }

  async confirmBroadcast(
    transferId: string,
    payload: ConfirmBroadcastRequest,
  ): Promise<unknown> {
    return this.requestJson(
      "POST",
      `/transfers/${encodeURIComponent(transferId)}/confirm-broadcast`,
      payload,
      { requireAuth: true, idempotent: true },
    );
  }

  async getTransfer(transferId: string): Promise<MultiHopperTransfer> {
    const raw = await this.requestJson(
      "GET",
      `/transfers/${encodeURIComponent(transferId)}`,
      undefined,
      { requireAuth: true, idempotent: false },
    );
    return transferSchema.parse(unwrapTransferPayload(raw));
  }

  async getTransferByExternalId(
    externalId: string,
  ): Promise<MultiHopperTransfer> {
    const raw = await this.requestJson(
      "GET",
      `/transfers/by-external/${encodeURIComponent(externalId)}`,
      undefined,
      { requireAuth: true, idempotent: false },
    );
    return transferSchema.parse(unwrapTransferPayload(raw));
  }

  async listHopLibrary(params?: {
    category?: string;
    bundle?: string;
    canEndRoute?: boolean;
  }): Promise<unknown> {
    const qs = new URLSearchParams();
    if (params?.category) qs.set("category", params.category);
    if (params?.bundle) qs.set("bundle", params.bundle);
    if (params?.canEndRoute !== undefined) {
      qs.set("canEndRoute", String(params.canEndRoute));
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.requestJson("GET", `/hop-library${suffix}`, undefined, {
      requireAuth: false,
      idempotent: false,
    });
  }

  async getUsage(): Promise<unknown> {
    return this.requestJson("GET", "/usage", undefined, {
      requireAuth: true,
      idempotent: false,
    });
  }

  async prepareRescue(transferId: string): Promise<unknown> {
    return this.requestJson(
      "POST",
      `/transfers/${encodeURIComponent(transferId)}/rescue/prepare`,
      {},
      { requireAuth: true, idempotent: true },
    );
  }

  private async requestJson(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    options: { requireAuth: boolean; idempotent: boolean } = {
      requireAuth: true,
      idempotent: false,
    },
  ): Promise<unknown> {
    if (options.requireAuth && !this.apiKey) {
      throw new MultiHopperApiError(
        "MULTIHOPPER_API_KEY is missing for authenticated endpoint.",
        401,
        "MH_AUTH_MISSING",
      );
    }

    const headers: Record<string, string> = {
      accept: "application/json",
    };
    if (this.apiKey) {
      headers["x-api-key"] = this.apiKey;
    }
    if (method === "POST") {
      headers["content-type"] = "application/json";
      if (options.idempotent) {
        headers["Idempotency-Key"] = crypto.randomUUID();
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchFn(`${this.apiBaseUrl}${path}`, {
        method,
        headers,
        body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
        signal: controller.signal,
      });

      const text = await response.text();
      const parsed = text ? (JSON.parse(text) as unknown) : {};

      if (!response.ok) {
        const errEnvelope = multiHopperErrorPayloadSchema.safeParse(parsed);
        if (errEnvelope.success) {
          throw new MultiHopperApiError(
            `${errEnvelope.data.error.code}: ${errEnvelope.data.error.message}`,
            response.status,
            errEnvelope.data.error.code,
            errEnvelope.data.error.requestId,
          );
        }
        throw new MultiHopperApiError(
          `MultiHopper HTTP ${response.status} on ${method} ${path}`,
          response.status,
          `HTTP_${response.status}`,
        );
      }

      return parsed;
    } finally {
      clearTimeout(timer);
    }
  }
}

function unwrapTransferPayload(raw: unknown): unknown {
  if (raw && typeof raw === "object" && "transfer" in raw) {
    return (raw as { transfer: unknown }).transfer;
  }
  return raw;
}
