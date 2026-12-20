# Cauldron Contract & Custom Unlockers

The Cauldron constant-product pool contract is written in raw Bitcoin Cash Script rather than CashScript. Its 68-byte P2SH32 redeemScript embeds the pool owner's 20-byte `<withdraw_pkh>` in the middle of the bytecode and dispatches between its two spend paths using `OP_DEPTH` instead of a CashScript function selector:

- **`swap` (empty stack, `OP_DEPTH == 0`)**: takes the `OP_ELSE` branch, which checks that the pool UTXO continues at the same input/output index with the same token category and locking bytecode, and enforces the constant-product invariant with a 0.3% swap fee.
- **`managePool` (non-empty stack `[sig, pubkey]`)**: takes the `OP_IF` branch, which runs `OP_DUP OP_HASH160 <withdraw_pkh> OP_EQUALVERIFY OP_CHECKSIG`.

## How the SDK unlocks it

Rather than faking CashScript JSON artifacts, [src/contract.ts](../src/contract.ts) constructs the 68-byte redeemScript directly from `@bitauth/libauth` opcodes, derives its P2SH32 `lockingBytecode` and token address via `hash256`, and implements CashScript `0.14.1`'s `Unlocker` interface directly:

- `createCauldronSwapUnlocker(ownerPkh)` returns an unlocker whose unlocking bytecode is simply the pushed redeemScript (leaving the stack empty for `OP_DEPTH`).
- `createCauldronManagePoolUnlocker(ownerPkh, ownerTemplate)` signs the BCH sighash preimage over `redeemScript` and pushes `[signature, publicKey, redeemScript]`, returning `ownerTemplate.generatePlaceholderSignature()` when `usePlaceholderSignatures` is set for fee estimation in `addBchChangeOutputIfNeeded()`.

Both custom unlockers are natively evaluated by CashScript `0.14.1`'s `TransactionBuilder.debug()` and `MockNetworkProvider` VM validation.

## Note on CashScript `getBitauthUri()`

CashScript `0.14.1` currently throws if `getBitauthUri()` or `getLibauthTemplate()` is called on a transaction containing custom unlockers, while `build()`, `debug()`, `getVmResourceUsage()`, and `send()` all work normally.
