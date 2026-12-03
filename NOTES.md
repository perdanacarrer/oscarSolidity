# NOTES

Approach: hand-rolled `nonReentrant`, pause and two-step ownership (no OpenZeppelin dependency), so the contract stays small and every guard is explicit with custom errors. `Ownable2Step` + `ReentrancyGuard` would be equally valid.

## Part 1: Bugs found

1. **Reentrancy / checks-effects-interactions violation in `withdraw`**
   - Wrong: ETH was sent via `call` *before* the balance was updated, and the update used a stale `currentBalance` read before the call.
   - Impact: a contract's `receive()` could re-enter `withdraw` repeatedly while its balance was still unchanged, draining other users' deposits.
   - Fix: update state first, then send ETH (CEI), plus a `nonReentrant` guard (defense in depth).

2. **Unchecked underflow / no balance check in `withdraw`**
   - Wrong: `unchecked { balances[msg.sender] = currentBalance - amount; }` with no `amount <= balance` check. Over-withdrawing wrapped the balance to ~2^256 (given the reentrancy bug, funds were also paid out).
   - Impact: corrupted accounting; an attacker could appear to own a near-infinite balance.
   - Fix: explicit `InsufficientBalance(requested, available)` revert; checked arithmetic (no `unchecked`).

3. **`tx.origin` authorization in `setOwner`**
   - Wrong: `require(tx.origin == owner)`. If the owner interacts with any malicious contract, that contract can call `setOwner` and pass the check.
   - Impact: phishing-style ownership takeover.
   - Fix: `msg.sender`-based `onlyOwner`; `setOwner` replaced by two-step transfer.

4. **`emergencyWithdraw` had no access control**
   - Wrong: anyone could call it. It also used `transfer` (2300 gas stipend), which breaks for contract owners such as multisigs.
   - Impact: anyone could force-sweep the vault's whole balance to the owner, leaving `balances` unbacked; a malicious/compromised owner could take all user funds.
   - Fix: `onlyOwner`, `call` instead of `transfer`, and it only sweeps **surplus** (`address(this).balance - totalDeposits`), e.g. force-sent ETH. This keeps the invariant `balance >= totalDeposits` always true.
   - Design decision to review: this makes "break-glass" non-custodial. If the reviewer wants a full-drain emergency exit, gate it behind `paused` and document the trust assumption. I chose not to, since requirement 4 says balance must stay consistent with what users are owed.

5. **No accounting of total owed funds** (supports the invariant): added `totalDeposits`, updated in `deposit`/`withdraw`.

## Part 2: Features (all four done)

- **Events**: `Deposited` / `Withdrawn(address indexed user, uint256 amount, uint256 newBalance)`; also admin events.
- **Withdrawal limit**: `maxWithdrawal` (default `type(uint256).max` = unlimited), `setMaxWithdrawal` owner-only, reverts `ExceedsWithdrawalLimit(requested, limit)`.
- **Pause**: `pause()` / `unpause()` owner-only; blocks `deposit` and `withdraw`. (Note: pausing also blocks withdrawals, per the spec; users cannot exit while paused.)
- **Ownership**: `transferOwnership` + `acceptOwnership`, zero-address rejected, owner can overwrite a pending nomination.
- **Reentrancy guard** on `withdraw` and `emergencyWithdraw`.
- Small extra: zero-amount deposit/withdraw revert with `ZeroAmount`.

## Tests

`npx hardhat test`: 19 tests covering fixes (reentrancy attacker contract, tx.origin relay, underflow, access control, accounting invariant) and all features. Helper contracts live in `contracts/test/Attackers.sol`.

Not covered: a test running the *original* vulnerable contract to show the exploit succeeding.
