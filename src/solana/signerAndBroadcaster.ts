import crypto from "node:crypto";
import fs from "node:fs/promises";
import {
  Connection,
  Keypair,
  Transaction,
  VersionedTransaction,
} from "@solana/web3.js";
import bs58 from "bs58";
import type {
  ConfirmBroadcastRequest,
  PreparedTxBundle,
} from "../adapters/multiHopperClient.js";

export interface SignedPreparedTxs {
  routeInitTxs?: Array<{ base64: string }>;
  orchestratorInitTx?: string;
  sessionInitTxs?: string[];
  keeperFundingTx?: string;
  dispersionInitTxs?: string[];
}

export interface BroadcastCallbacks {
  confirmBroadcast: (payload: ConfirmBroadcastRequest) => Promise<unknown>;
  sendRawBase64Tx?: (base64Tx: string, label: string) => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
}

export interface BroadcastExecutionResult {
  dryRun: boolean;
  signatures: ConfirmBroadcastRequest;
  txLabelsBroadcast: string[];
}

const DEFAULT_PROPAGATION_DELAY_MS = 3_000;

/**
 * Load a non-custodial Solana Keypair from a standard Solana CLI JSON byte array file (`[1,2,...]`)
 * or single JSON-wrapped base58 secret. Never logs keypair bytes.
 */
export async function loadKeypairFromFile(
  filePath: string,
): Promise<Keypair> {
  const raw = (await fs.readFile(filePath, "utf8")).trim();
  const parsed = JSON.parse(raw) as unknown;
  if (Array.isArray(parsed)) {
    return Keypair.fromSecretKey(Uint8Array.from(parsed as number[]));
  }
  if (typeof parsed === "string") {
    return Keypair.fromSecretKey(bs58.decode(parsed));
  }
  throw new Error(
    "Unsupported keypair file format; expected JSON byte array (Solana CLI format).",
  );
}

/**
 * Add the sourceOwner's signature to a v0 VersionedTransaction while preserving existing
 * ephemeral server signatures already placed in other signature slots.
 */
export function signVersionedBase64Tx(
  base64Tx: string,
  keypair: Keypair,
): string {
  const tx = VersionedTransaction.deserialize(Buffer.from(base64Tx, "base64"));
  tx.sign([keypair]);
  return Buffer.from(tx.serialize()).toString("base64");
}

/**
 * Partially sign a legacy Solana Transaction without requiring all signers yet.
 */
export function signLegacyBase64Tx(
  base64Tx: string,
  keypair: Keypair,
): string {
  const tx = Transaction.from(Buffer.from(base64Tx, "base64"));
  tx.partialSign(keypair);
  return Buffer.from(
    tx.serialize({ requireAllSignatures: false, verifySignatures: false }),
  ).toString("base64");
}

/**
 * Sign every non-null group in a MultiHopper PreparedTxBundle using the non-custodial local keypair.
 */
export function signPreparedTxBundle(
  bundle: PreparedTxBundle,
  keypair: Keypair,
): SignedPreparedTxs {
  const signed: SignedPreparedTxs = {};

  if (bundle.keeperFundingTx) {
    signed.keeperFundingTx = signVersionedBase64Tx(
      bundle.keeperFundingTx,
      keypair,
    );
  }
  if (bundle.routeInitTxs && bundle.routeInitTxs.length > 0) {
    signed.routeInitTxs = bundle.routeInitTxs.map((item) => ({
      base64: signVersionedBase64Tx(item.base64, keypair),
    }));
  }
  if (bundle.orchestratorInitTx) {
    signed.orchestratorInitTx = signLegacyBase64Tx(
      bundle.orchestratorInitTx,
      keypair,
    );
  }
  if (bundle.sessionInitTxs && bundle.sessionInitTxs.length > 0) {
    signed.sessionInitTxs = bundle.sessionInitTxs.map((tx) =>
      signVersionedBase64Tx(tx, keypair),
    );
  }
  if (bundle.dispersionInitTxs && bundle.dispersionInitTxs.length > 0) {
    signed.dispersionInitTxs = bundle.dispersionInitTxs.map((tx) =>
      signVersionedBase64Tx(tx, keypair),
    );
  }

  return signed;
}

/**
 * Extract unique Solana program IDs referenced by any VersionedTransaction or Legacy Transaction
 * serialized in base64, so mandate allowlists can inspect unsigned bundles before signing.
 */
export function extractProgramIdsFromBase64Tx(base64Tx: string): string[] {
  const bytes = Buffer.from(base64Tx, "base64");
  try {
    const vtx = VersionedTransaction.deserialize(bytes);
    const keys = vtx.message.staticAccountKeys;
    const programIds = new Set<string>();
    for (const ix of vtx.message.compiledInstructions) {
      const key = keys[ix.programIdIndex];
      if (key) programIds.add(key.toBase58());
    }
    return [...programIds];
  } catch {
    const ltx = Transaction.from(bytes);
    return [...new Set(ltx.instructions.map((ix) => ix.programId.toBase58()))];
  }
}

/**
 * Broadcast signed MultiHopper transactions in the strict protocol order:
 * 1. keeperFundingTx -> immediate confirmBroadcast (prevents double-funding on resume)
 * 2. routeInitTxs[0..N] -> awaited & spaced for RPC state propagation
 * 3. orchestratorInitTx -> awaited + propagation delay
 * 4. sessionInitTxs[0..N] -> awaited
 * 5. dispersionInitTxs[0..N] -> awaited
 * Note: Returns final ConfirmBroadcastRequest payload (caller submits final confirmBroadcast).
 */
export async function broadcastMultiHopperTransactions(
  signed: SignedPreparedTxs,
  callbacks: BroadcastCallbacks,
  options: {
    dryRun: boolean;
    rpcUrl?: string;
    propagationDelayMs?: number;
  },
): Promise<BroadcastExecutionResult> {
  const sleep =
    callbacks.sleep ??
    ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const propagationDelayMs = options.dryRun
    ? 0
    : (options.propagationDelayMs ?? DEFAULT_PROPAGATION_DELAY_MS);

  const sendTx =
    callbacks.sendRawBase64Tx ??
    createRpcSender({
      dryRun: options.dryRun,
      rpcUrl: options.rpcUrl ?? "https://api.devnet.solana.com",
    });

  const txLabelsBroadcast: string[] = [];
  const signatures: ConfirmBroadcastRequest = {
    routeInitSignatures: [],
  };

  // 1. keeperFundingTx MUST go first and confirm immediately to prevent double-funding on retry.
  if (signed.keeperFundingTx) {
    const sig = await sendTx(signed.keeperFundingTx, "keeperFundingTx");
    txLabelsBroadcast.push("keeperFundingTx");
    signatures.keeperFundingSignature = sig;
    await callbacks.confirmBroadcast({
      routeInitSignatures: [],
      keeperFundingSignature: sig,
    });
  }

  // 2. routeInitTxs sequentially with propagation wait.
  if (signed.routeInitTxs && signed.routeInitTxs.length > 0) {
    for (let i = 0; i < signed.routeInitTxs.length; i++) {
      const item = signed.routeInitTxs[i]!;
      const label = `routeInitTxs[${i}]`;
      const sig = await sendTx(item.base64, label);
      txLabelsBroadcast.push(label);
      signatures.routeInitSignatures.push(sig);
      if (i < signed.routeInitTxs.length - 1 && propagationDelayMs > 0) {
        await sleep(propagationDelayMs);
      }
    }
    if (propagationDelayMs > 0) {
      await sleep(propagationDelayMs);
    }
  }

  // 3. orchestratorInitTx
  if (signed.orchestratorInitTx) {
    const sig = await sendTx(signed.orchestratorInitTx, "orchestratorInitTx");
    txLabelsBroadcast.push("orchestratorInitTx");
    signatures.orchestratorInitSignature = sig;
    if (propagationDelayMs > 0) {
      await sleep(propagationDelayMs);
    }
  }

  // 4. sessionInitTxs
  if (signed.sessionInitTxs && signed.sessionInitTxs.length > 0) {
    const sessionSigs: string[] = [];
    for (let i = 0; i < signed.sessionInitTxs.length; i++) {
      const label = `sessionInitTxs[${i}]`;
      const sig = await sendTx(signed.sessionInitTxs[i]!, label);
      txLabelsBroadcast.push(label);
      sessionSigs.push(sig);
    }
    signatures.sessionInitSignatures = sessionSigs;
  }

  // 5. dispersionInitTxs (multi-destination payout binding)
  if (signed.dispersionInitTxs && signed.dispersionInitTxs.length > 0) {
    const dispersionSigs: string[] = [];
    for (let i = 0; i < signed.dispersionInitTxs.length; i++) {
      const label = `dispersionInitTxs[${i}]`;
      const sig = await sendTx(signed.dispersionInitTxs[i]!, label);
      txLabelsBroadcast.push(label);
      dispersionSigs.push(sig);
    }
    signatures.dispersionInitSignatures = dispersionSigs;
  }

  return {
    dryRun: options.dryRun,
    signatures,
    txLabelsBroadcast,
  };
}

function createRpcSender(params: {
  dryRun: boolean;
  rpcUrl: string;
}): (base64Tx: string, label: string) => Promise<string> {
  if (params.dryRun) {
    return async (base64Tx: string, label: string) => {
      const digest = crypto
        .createHash("sha256")
        .update(`${label}:${base64Tx}`)
        .digest();
      // 64-byte synthetic Solana signature encoded as Base58 (valid length, zero chain side-effects)
      const synthetic64 = Buffer.concat([digest, digest]);
      return `DRYRUN_${bs58.encode(synthetic64)}`;
    };
  }

  const connection = new Connection(params.rpcUrl, "confirmed");
  return async (base64Tx: string, label: string) => {
    const rawBytes = Buffer.from(base64Tx, "base64");
    const sig = await connection.sendRawTransaction(rawBytes, {
      skipPreflight: false,
      preflightCommitment: "confirmed",
    });
    const latestBlockhash = await connection.getLatestBlockhash("confirmed");
    const conf = await connection.confirmTransaction(
      {
        signature: sig,
        blockhash: latestBlockhash.blockhash,
        lastValidBlockHeight: latestBlockhash.lastValidBlockHeight,
      },
      "confirmed",
    );
    if (conf.value.err) {
      throw new Error(
        `Transaction ${label} (${sig}) failed on-chain: ${JSON.stringify(conf.value.err)}`,
      );
    }
    return sig;
  };
}
