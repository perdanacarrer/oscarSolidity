// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IVault {
    function deposit() external payable;
    function withdraw(uint256 amount) external;
    function transferOwnership(address) external;
    function emergencyWithdraw() external;
}

/// @dev Test-only: re-enters withdraw() from its receive hook.
contract ReentrantAttacker {
    IVault public vault;
    uint256 public chunk;
    uint256 public reentries;
    bool public lastReentryFailed;

    constructor(address v) { vault = IVault(v); }

    function attack() external payable {
        chunk = msg.value;
        vault.deposit{value: msg.value}();
        vault.withdraw(msg.value);
    }

    receive() external payable {
        if (address(vault).balance >= chunk && reentries < 5) {
            reentries++;
            try vault.withdraw(chunk) {} catch { lastReentryFailed = true; }
        }
    }
}

/// @dev Test-only: tx.origin phishing helper. If the owner is tricked into calling
///      poke(), this contract calls the vault with the owner as tx.origin.
contract PhishingRelay {
    IVault public vault;
    address public attacker;
    constructor(address v, address a) { vault = IVault(v); attacker = a; }
    function poke() external {
        vault.transferOwnership(attacker);
    }
}

/// @dev Test-only: contract that rejects ETH.
contract RejectEther {
    function callDeposit(address v) external payable { IVault(v).deposit{value: msg.value}(); }
    function callWithdraw(address v, uint256 a) external { IVault(v).withdraw(a); }
}

/// @dev Test-only: force-sends ETH via selfdestruct (creates surplus).
contract ForceSend {
    constructor(address payable target) payable { selfdestruct(target); }
}
