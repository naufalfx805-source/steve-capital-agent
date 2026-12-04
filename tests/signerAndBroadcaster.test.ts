import {
  Keypair,
  SystemProgram,
  Transaction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import type { ConfirmBroadcastRequest } from "../src/adapters/multiHopperClient.js";
import {
  broadcastMultiHopperTransactions,
  extractProgramIdsFromBase64Tx,
  signLegacyBase64Tx,
  signPreparedTxBundle,
  signVersionedBase64Tx,
} from "../src/solana/signerAndBroadcaster.js";

describe("Signer & MultiHopper Ordered Broadcaster", () => {
  it("preserves existing ephemeral server signature on v0 VersionedTransaction", () => {
    const serverEphemeral = Keypair.generate();
    const sourceOwner = Keypair.generate();

    const msg = new TransactionMessage({
      payerKey: serverEphemeral.publicKey,
      recentBlockhash: "11111111111111111111111111111111",
      instructions: [
        SystemProgram.transfer({
          fromPubkey: serverEphemeral.publicKey,
          toPubkey: sourceOwner.publicKey,
          lamports: 1000,
        }),
        SystemProgram.transfer({
          fromPubkey: sourceOwner.publicKey,
          toPubkey: serverEphemeral.publicKey,
          lamports: 500,
        }),
      ],
    }).compileToV0Message();

    const vtx = new VersionedTransaction(msg);
    vtx.sign([serverEphemeral]);
    const preSignedB64 = Buffer.from(vtx.serialize()).toString("base64");

    const doublySignedB64 = signVersionedBase64Tx(preSignedB64, sourceOwner);
    const decoded = VersionedTransaction.deserialize(
      Buffer.from(doublySignedB64, "base64"),
    );

    const serverSig = Buffer.from(decoded.signatures[0]!).toString("hex");
    const ownerSig = Buffer.from(decoded.signatures[1]!).toString("hex");
    expect(serverSig).toBe(Buffer.from(vtx.signatures[0]!).toString("hex"));
    expect(serverSig.startsWith("00000000")).toBe(false);
    expect(ownerSig.startsWith("00000000")).toBe(false);

    const programs = extractProgramIdsFromBase64Tx(doublySignedB64);
    expect(programs).toContain(SystemProgram.programId.toBase58());
  });

  it("partially signs legacy orchestratorInitTx and handles null resume groups", () => {
    const serverKey = Keypair.generate();
    const sourceOwner = Keypair.generate();

    const legacy = new Transaction({
      feePayer: serverKey.publicKey,
      recentBlockhash: "11111111111111111111111111111111",
    }).add(
      SystemProgram.transfer({
        fromPubkey: sourceOwner.publicKey,
        toPubkey: serverKey.publicKey,
        lamports: 100,
      }),
    );

    const unsignedB64 = Buffer.from(
      legacy.serialize({ requireAllSignatures: false, verifySignatures: false }),
    ).toString("base64");

    const signedLegacyB64 = signLegacyBase64Tx(unsignedB64, sourceOwner);
    const parsed = Transaction.from(Buffer.from(signedLegacyB64, "base64"));
    const ownerSigEntry = parsed.signatures.find((s) =>
      s.publicKey.equals(sourceOwner.publicKey),
    );
    expect(ownerSigEntry?.signature).toBeTruthy();

    const bundleResult = signPreparedTxBundle(
      {
        keeperFundingTx: null,
        routeInitTxs: null,
        orchestratorInitTx: unsignedB64,
        sessionInitTxs: [],
        dispersionInitTxs: null,
      },
      sourceOwner,
    );
    expect(bundleResult.keeperFundingTx).toBeUndefined();
    expect(bundleResult.routeInitTxs).toBeUndefined();
    expect(bundleResult.orchestratorInitTx).toBeTruthy();
  });

  it("broadcasts transactions in exact MultiHopper order and sends early keeper confirmBroadcast", async () => {
    const events: string[] = [];
    const confirmCalls: ConfirmBroadcastRequest[] = [];

    const result = await broadcastMultiHopperTransactions(
      {
        keeperFundingTx: "tx_keeper",
        routeInitTxs: [{ base64: "tx_route_0" }, { base64: "tx_route_1" }],
        orchestratorInitTx: "tx_orch",
        sessionInitTxs: ["tx_sess_0"],
        dispersionInitTxs: ["tx_disp_0"],
      },
      {
        sendRawBase64Tx: async (_b64, label) => {
          events.push(`send:${label}`);
          return `sig_${label}`;
        },
        confirmBroadcast: async (payload) => {
          events.push(
            `confirm:keeper=${payload.keeperFundingSignature ?? "none"}`,
          );
          confirmCalls.push(payload);
          return { ok: true };
        },
        sleep: async () => undefined,
      },
      { dryRun: false, propagationDelayMs: 0 },
    );

    expect(events).toEqual([
      "send:keeperFundingTx",
      "confirm:keeper=sig_keeperFundingTx",
      "send:routeInitTxs[0]",
      "send:routeInitTxs[1]",
      "send:orchestratorInitTx",
      "send:sessionInitTxs[0]",
      "send:dispersionInitTxs[0]",
    ]);

    expect(confirmCalls).toHaveLength(1);
    expect(result.signatures).toEqual({
      keeperFundingSignature: "sig_keeperFundingTx",
      routeInitSignatures: ["sig_routeInitTxs[0]", "sig_routeInitTxs[1]"],
      orchestratorInitSignature: "sig_orchestratorInitTx",
      sessionInitSignatures: ["sig_sessionInitTxs[0]"],
      dispersionInitSignatures: ["sig_dispersionInitTxs[0]"],
    });
  });
});
