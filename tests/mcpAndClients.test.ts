import { Keypair } from "@solana/web3.js";
import { describe, expect, it, vi } from "vitest";
import {
  MultiHopperApiError,
  MultiHopperClient,
} from "../src/adapters/multiHopperClient.js";
import {
  SAP_PROGRAM_ID,
  SteveSapClient,
} from "../src/adapters/steveSapClient.js";
import {
  McpPaymentRequiredError,
  StreamableHttpMcpClient,
} from "../src/mcp/streamableHttpClient.js";

describe("StreamableHttpMcpClient & SteveSapClient", () => {
  it("parses SSE responses, tracks mcp-session-id, and parses x402 -32001 payment_required cleanly", async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const headers = new Headers(init?.headers);

      if (body.method === "initialize") {
        return new Response(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2025-03-26",
              serverInfo: { name: "sap-mcp-server", version: "0.9.86" },
            },
          })}\n\n`,
          {
            status: 200,
            headers: {
              "content-type": "text/event-stream",
              "mcp-session-id": "sess-123",
            },
          },
        );
      }

      if (body.method === "notifications/initialized") {
        expect(headers.get("mcp-session-id")).toBe("sess-123");
        return new Response("", { status: 202 });
      }

      if (body.method === "tools/list") {
        expect(headers.get("mcp-session-id")).toBe("sess-123");
        return new Response(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { tools: [{ name: "sap_protocol_invariants" }] },
          })}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }

      if (body.method === "tools/call" && body.params.name === "sap_agent_context") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            error: {
              code: -32001,
              message: "payment_required",
              data: {
                protocol: "x402",
                paymentRequirements: [
                  {
                    scheme: "exact",
                    network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
                    amount: "5000",
                    asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
                    payTo: "J7PyZAGKvprCz4SQ5DKBLAHstJxgVqZcz6kguUoWpP7P",
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      throw new Error(`Unexpected call: ${body.method}`);
    });

    const client = new StreamableHttpMcpClient({
      endpointUrl: "https://mcp.sap.oobeprotocol.ai/mcp",
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const init = await client.initialize();
    expect(init.sessionId).toBe("sess-123");
    expect((await client.listTools()).map((t) => t.name)).toEqual([
      "sap_protocol_invariants",
    ]);

    await expect(client.callTool("sap_agent_context", {})).rejects.toThrow(
      McpPaymentRequiredError,
    );
  });

  it("inspects SteveSapClient health including free invariants and structured x402 probe", async () => {
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).includes("agent-card.json")) {
        return new Response(
          JSON.stringify({ name: "SAP MCP", version: "0.9.86" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.method === "initialize") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2025-03-26",
              serverInfo: { name: "sap-mcp-server", version: "0.9.86" },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (body.method === "notifications/initialized") {
        return new Response("", { status: 202 });
      }
      if (body.method === "tools/list") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                { name: "sap_protocol_invariants" },
                { name: "sap_agent_identity_plan" },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (body.params?.name === "sap_protocol_invariants") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    success: true,
                    protocol: {
                      name: "Synapse Agent Protocol",
                      programId: SAP_PROGRAM_ID,
                      network: "mainnet-beta",
                      custodyModel: "non-custodial",
                    },
                  }),
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (body.params?.name === "sap_agent_identity_plan") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ success: true }) }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          error: {
            code: -32001,
            message: "payment_required",
            data: {
              protocol: "x402",
              paymentRequirements: [
                {
                  scheme: "exact",
                  network: "solana:mainnet",
                  amount: "5000",
                  asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
                  payTo: "J7PyZAGKvprCz4SQ5DKBLAHstJxgVqZcz6kguUoWpP7P",
                },
              ],
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const sap = new SteveSapClient({
      mcpUrl: "https://mcp.sap.oobeprotocol.ai/mcp",
      agentCardUrl: "https://mcp.sap.oobeprotocol.ai/.well-known/agent-card.json",
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const snap = await sap.inspectHealth({ name: "TestAgent" });
    expect(snap.reachable).toBe(true);
    expect(snap.invariants?.protocol.programId).toBe(SAP_PROGRAM_ID);
    expect(snap.toolCount).toBe(2);
    expect(snap.x402ProbeChallenge?.paymentRequirements[0]?.amount).toBe("5000");
  });
});

describe("MultiHopperClient", () => {
  it("attaches unique Idempotency-Key per POST mutation and decodes MH_* API errors", async () => {
    const idempotencyKeys: string[] = [];
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const key = headers.get("Idempotency-Key");
      if (key) idempotencyKeys.push(key);

      if (String(url).endsWith("/transfers/bad-id/prepare")) {
        return new Response(
          JSON.stringify({
            error: {
              code: "MH_040",
              message: "Fee tier moved since quote",
              requestId: "req-40",
            },
          }),
          { status: 409, headers: { "content-type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          id: "tr_123",
          status: "quote",
          phase: "quoted",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const mh = new MultiHopperClient({
      apiBaseUrl: "https://devnet.multihopper.com/api/v1",
      mcpUrl: "https://multihopper.com/api/mcp",
      apiKey: "mh_test_secret_1234",
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const created = await mh.createTransfer({
      tokenMint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
      amountRaw: "5000000",
      amountTokens: "5",
      sourceOwner: Keypair.generate().publicKey.toBase58(),
      recipientWallet: Keypair.generate().publicKey.toBase58(),
    });
    expect(created.id).toBe("tr_123");

    await expect(mh.prepareTransfer("bad-id")).rejects.toThrowError(
      MultiHopperApiError,
    );

    expect(idempotencyKeys).toHaveLength(2);
    expect(idempotencyKeys[0]).not.toBe(idempotencyKeys[1]);
  });
});
