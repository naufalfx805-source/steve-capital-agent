import { z } from "zod";

export const x402RequirementSchema = z.object({
  scheme: z.string(),
  network: z.string(),
  amount: z.string(),
  asset: z.string(),
  payTo: z.string(),
  maxTimeoutSeconds: z.number().optional(),
  extra: z.record(z.unknown()).optional(),
});

export const x402ChallengeSchema = z.object({
  protocol: z.literal("x402"),
  paymentRequirements: z.array(x402RequirementSchema).min(1),
  instructions: z
    .object({
      header: z.string().optional(),
      settlementHeader: z.string().optional(),
      requiredRetryHeaders: z.array(z.string()).optional(),
      paymentSignatureFormat: z.string().optional(),
      steps: z.array(z.string()).optional(),
    })
    .optional(),
});

export type X402PaymentChallenge = z.infer<typeof x402ChallengeSchema>;

export class McpPaymentRequiredError extends Error {
  readonly code = -32001;
  readonly challenge: X402PaymentChallenge;

  constructor(message: string, challenge: X402PaymentChallenge) {
    super(message);
    this.name = "McpPaymentRequiredError";
    this.challenge = challenge;
  }
}

export class McpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(message: string, code: number, data?: unknown) {
    super(message);
    this.name = "McpRpcError";
    this.code = code;
    this.data = data;
  }
}

export interface McpToolDescriptor {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpInitializeResult {
  protocolVersion: string;
  capabilities?: Record<string, unknown>;
  serverInfo: {
    name: string;
    title?: string;
    version: string;
    description?: string;
    websiteUrl?: string;
  };
  instructions?: string;
  sessionId: string | null;
}

export interface McpToolCallResult<T = unknown> {
  rawContent: Array<{ type: string; text?: string; [k: string]: unknown }>;
  parsedJson: T | null;
  text: string;
  isError: boolean;
}

export interface StreamableHttpMcpOptions {
  endpointUrl: string;
  headers?: Record<string, string>;
  clientName?: string;
  clientVersion?: string;
  protocolVersion?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

interface JsonRpcResponseEnvelope {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

/**
 * Shared Streamable HTTP JSON-RPC 2.0 client for MCP servers (MultiHopper MCP & Steve/OOBE SAP MCP).
 * Handles both `application/json` and `text/event-stream` SSE responses, manages optional `mcp-session-id`
 * state, and exposes typed x402 payment-required (`-32001`) challenges cleanly without throwing raw JSON.
 */
export class StreamableHttpMcpClient {
  private readonly endpointUrl: string;
  private readonly baseHeaders: Record<string, string>;
  private readonly clientName: string;
  private readonly clientVersion: string;
  private readonly protocolVersion: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private sessionId: string | null = null;
  private initialized = false;
  private nextRequestId = 1;

  constructor(options: StreamableHttpMcpOptions) {
    this.endpointUrl = options.endpointUrl;
    this.baseHeaders = { ...(options.headers ?? {}) };
    this.clientName = options.clientName ?? "steve-capital-agent";
    this.clientVersion = options.clientVersion ?? "0.1.0";
    this.protocolVersion = options.protocolVersion ?? "2025-03-26";
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  get currentSessionId(): string | null {
    return this.sessionId;
  }

  async initialize(): Promise<McpInitializeResult> {
    const response = await this.sendJsonRpc("initialize", {
      protocolVersion: this.protocolVersion,
      capabilities: {},
      clientInfo: {
        name: this.clientName,
        version: this.clientVersion,
      },
    });

    const parsed = response as Omit<McpInitializeResult, "sessionId">;
    this.initialized = true;

    // Best-effort MCP notifications/initialized handshake for stateful Streamable HTTP servers.
    await this.sendNotification("notifications/initialized");

    return {
      ...parsed,
      sessionId: this.sessionId,
    };
  }

  async ensureInitialized(): Promise<void> {
    if (!this.initialized) {
      await this.initialize();
    }
  }

  async listTools(): Promise<McpToolDescriptor[]> {
    await this.ensureInitialized();
    const res = (await this.sendJsonRpc("tools/list", {})) as {
      tools?: McpToolDescriptor[];
    };
    return res.tools ?? [];
  }

  async callTool<T = unknown>(
    name: string,
    args: Record<string, unknown> = {},
    extraHeaders?: Record<string, string>,
  ): Promise<McpToolCallResult<T>> {
    await this.ensureInitialized();
    const res = (await this.sendJsonRpc(
      "tools/call",
      {
        name,
        arguments: args,
      },
      extraHeaders,
    )) as {
      content?: Array<{ type: string; text?: string; [k: string]: unknown }>;
      isError?: boolean;
    };

    const rawContent = res.content ?? [];
    const text = rawContent
      .filter((block) => typeof block.text === "string")
      .map((block) => block.text ?? "")
      .join("\n")
      .trim();

    let parsedJson: T | null = null;
    if (text.startsWith("{") || text.startsWith("[")) {
      try {
        parsedJson = JSON.parse(text) as T;
      } catch {
        parsedJson = null;
      }
    }

    return {
      rawContent,
      parsedJson,
      text,
      isError: Boolean(res.isError),
    };
  }

  private buildHeaders(
    extraHeaders?: Record<string, string>,
  ): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...this.baseHeaders,
      ...(extraHeaders ?? {}),
    };
    if (this.sessionId) {
      headers["mcp-session-id"] = this.sessionId;
    }
    return headers;
  }

  private async sendNotification(method: string): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      await this.fetchFn(this.endpointUrl, {
        method: "POST",
        headers: this.buildHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", method }),
        signal: controller.signal,
      });
    } catch {
      // Notifications are fire-and-forget per JSON-RPC 2.0 / MCP spec.
    } finally {
      clearTimeout(timer);
    }
  }

  private async sendJsonRpc(
    method: string,
    params: Record<string, unknown>,
    extraHeaders?: Record<string, string>,
  ): Promise<unknown> {
    const id = this.nextRequestId++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchFn(this.endpointUrl, {
        method: "POST",
        headers: this.buildHeaders(extraHeaders),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method,
          params,
        }),
        signal: controller.signal,
      });

      const responseSessionId = response.headers.get("mcp-session-id");
      if (responseSessionId) {
        this.sessionId = responseSessionId;
      }

      const rawText = await response.text();
      const contentType = response.headers.get("content-type") ?? "";
      const envelope = parseRpcPayload(rawText, contentType);

      if (!response.ok && !envelope.error) {
        throw new McpRpcError(
          `MCP HTTP ${response.status} on ${method}: ${rawText.slice(0, 300)}`,
          response.status,
        );
      }

      if (envelope.error) {
        if (envelope.error.code === -32001) {
          const parsedChallenge = x402ChallengeSchema.safeParse(
            envelope.error.data,
          );
          if (parsedChallenge.success) {
            throw new McpPaymentRequiredError(
              `SAP MCP x402 payment required for ${method}`,
              parsedChallenge.data,
            );
          }
        }
        throw new McpRpcError(
          envelope.error.message,
          envelope.error.code,
          envelope.error.data,
        );
      }

      return envelope.result;
    } finally {
      clearTimeout(timer);
    }
  }
}

export function parseRpcPayload(
  rawText: string,
  contentType: string,
): JsonRpcResponseEnvelope {
  if (contentType.includes("text/event-stream") || rawText.includes("\ndata:")) {
    const messages: JsonRpcResponseEnvelope[] = [];
    for (const line of rawText.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const jsonStr = trimmed.slice(5).trim();
      if (!jsonStr || jsonStr === "[DONE]") continue;
      messages.push(JSON.parse(jsonStr) as JsonRpcResponseEnvelope);
    }
    const last = messages.at(-1);
    if (!last) {
      throw new Error("Empty SSE payload returned from MCP server");
    }
    return last;
  }

  return JSON.parse(rawText) as JsonRpcResponseEnvelope;
}
