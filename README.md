# Steve Capital + MultiHopper Autonomous Capital Agent

Fail-closed, non-custodial Solana capital routing agent built for:
- **OOBE Protocol / Steve Capital (SAP MCP)** (`https://mcp.sap.oobeprotocol.ai/mcp`)
- **MultiHopper Programmable Transfers & MCP** (`https://multihopper.com/api/mcp`, REST `devnet.multihopper.com/api/v1` & `multihopper.com/api/v1`)

## Safety-First & Non-Custodial Design
- **`DRY_RUN=true` + `NETWORK=devnet` defaults**: Refuses live mainnet broadcasting unless `ALLOW_MAINNET_EXECUTION=true`, `DRY_RUN=false`, a valid local keypair, and `MULTIHOPPER_API_KEY` are explicitly configured.
- **Fail-Closed Policy Mandate (`src/policy/mandate.ts`)**:
  - Per-transaction USDC cap (`MAX_PER_TX_USDC`)
  - UTC daily spend budget (`MAX_DAILY_SPEND_USDC`)
  - Slippage / fee ceiling (`MAX_SLIPPAGE_BPS`)
  - Minimum SOL reserve floor (`MIN_RESERVE_SOL`)
  - Cooldown window between transfers (`COOLDOWN_SECONDS`)
  - Program & mint allowlists
  - Anti-circular / anti-wash checks (blocks `sourceWallet === destination`, duplicate split recipients, and circular hop paths)
- **Strict MultiHopper Client Signing Order (`src/solana/signerAndBroadcaster.ts`)**:
  - `VersionedTransaction.sign([keypair])` preserves server-signed ephemeral keys.
  - Legacy `orchestratorInitTx` uses `partialSign`.
  - Strict two-phase broadcast sequence:
    1. `keeperFundingTx` broadcast -> confirmed -> immediate `/confirm-broadcast`
    2. `routeInitTxs[0..N]` sequential broadcast + propagation wait
    3. `orchestratorInitTx` + propagation wait
    4. `sessionInitTxs[0..N]` & optional `dispersionInitTxs[0..N]`
    5. Final `/confirm-broadcast` & phase polling (`quoted -> deploying -> executing -> settled`)

## Quickstart (Devnet / Dry-Run)

```bash
npm install
cp .env.example .env
npm run typecheck
npm test
npm run check:mcp
npm run start:once
npm run export:submission
```

## Switching to Live Mainnet / Superteam Earn Qualification
1. Fund your Solana wallet on mainnet with SOL (for fees + MultiHopper upfront/screening reserves + optional 0.1 SOL SAP registration) and **>= 20 USDC** for Steve Capital eligibility.
2. Obtain your `MULTIHOPPER_API_KEY` (`mh_live_...`) and set `AGENT_WALLET_PUBLIC_KEY`, `AGENT_KEYPAIR_PATH`, `TARGET_TREASURY_WALLET`, `USDC_MINT=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`, `NETWORK=mainnet-beta`, `DRY_RUN=false`, and `ALLOW_MAINNET_EXECUTION=true`.
3. Run `npm run start:once` and `npm run export:submission`.
4. Inspect `evidence/submission_report.md` (sanitized of any secret keys/API keys) for Solana Explorer links and ready-to-post X drafts tagging `@OOBEonSol`, `@SteveCapitalOS`, and `@Multihopper`.
5. Submit manually on Superteam Earn (`HUMAN_ONLY` listing).
