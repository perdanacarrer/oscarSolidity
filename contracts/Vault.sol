// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title Skill Test — Vault
/// @notice A simple ETH vault. Users deposit and withdraw their own funds;
///         the contract owner can perform a couple of administrative actions.
contract Vault {
    // ───────────────────────────── Storage ─────────────────────────────
    address public owner;
    address public pendingOwner;

    mapping(address => uint256) public balances;

    /// @notice Sum of all user balances (what the vault owes depositors).
    uint256 public totalDeposits;

    /// @notice Per-transaction withdrawal cap. Defaults to "no limit".
    uint256 public maxWithdrawal = type(uint256).max;

    bool public paused;

    uint256 private _status; // 1 = not entered, 2 = entered

    // ───────────────────────────── Events ──────────────────────────────
    event Deposited(address indexed user, uint256 amount, uint256 newBalance);
    event Withdrawn(address indexed user, uint256 amount, uint256 newBalance);
    event MaxWithdrawalUpdated(uint256 oldLimit, uint256 newLimit);
    event Paused(address indexed by);
    event Unpaused(address indexed by);
    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event SurplusSwept(address indexed to, uint256 amount);

    // ───────────────────────────── Errors ──────────────────────────────
    error NotOwner();
    error NotPendingOwner();
    error ZeroAddress();
    error ZeroAmount();
    error InsufficientBalance(uint256 requested, uint256 available);
    error ExceedsWithdrawalLimit(uint256 requested, uint256 limit);
    error EnforcedPause();
    error ExpectedPause();
    error Reentrancy();
    error TransferFailed();
    error NothingToSweep();

    // ──────────────────────────── Modifiers ────────────────────────────
    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier whenNotPaused() {
        if (paused) revert EnforcedPause();
        _;
    }

    modifier nonReentrant() {
        if (_status == 2) revert Reentrancy();
        _status = 2;
        _;
        _status = 1;
    }

    constructor() {
        owner = msg.sender;
        _status = 1;
        emit OwnershipTransferred(address(0), msg.sender);
    }

    // ─────────────────────────── User actions ──────────────────────────

    /// @notice Deposit ETH into the caller's balance.
    function deposit() external payable whenNotPaused {
        if (msg.value == 0) revert ZeroAmount();
        uint256 newBalance = balances[msg.sender] + msg.value;
        balances[msg.sender] = newBalance;
        totalDeposits += msg.value;
        emit Deposited(msg.sender, msg.value, newBalance);
    }

    /// @notice Withdraw `amount` ETH from the caller's balance.
    /// @dev Checks-effects-interactions: all state is updated before the
    ///      external call, and `nonReentrant` backs that up.
    function withdraw(uint256 amount) external nonReentrant whenNotPaused {
        if (amount == 0) revert ZeroAmount();
        if (amount > maxWithdrawal) revert ExceedsWithdrawalLimit(amount, maxWithdrawal);

        uint256 currentBalance = balances[msg.sender];
        if (amount > currentBalance) revert InsufficientBalance(amount, currentBalance);

        // Effects (checked arithmetic is safe: amount <= currentBalance <= totalDeposits)
        uint256 newBalance = currentBalance - amount;
        balances[msg.sender] = newBalance;
        totalDeposits -= amount;

        emit Withdrawn(msg.sender, amount, newBalance);

        // Interaction
        (bool success, ) = msg.sender.call{value: amount}("");
        if (!success) revert TransferFailed();
    }

    // ───────────────────────────── Admin ───────────────────────────────

    function setMaxWithdrawal(uint256 newLimit) external onlyOwner {
        emit MaxWithdrawalUpdated(maxWithdrawal, newLimit);
        maxWithdrawal = newLimit;
    }

    function pause() external onlyOwner {
        if (paused) revert EnforcedPause();
        paused = true;
        emit Paused(msg.sender);
    }

    function unpause() external onlyOwner {
        if (!paused) revert ExpectedPause();
        paused = false;
        emit Unpaused(msg.sender);
    }

    /// @notice Step 1: current owner nominates a new owner.
    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    /// @notice Step 2: the nominated address accepts, proving it can transact.
    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        address previous = owner;
        owner = msg.sender;
        pendingOwner = address(0);
        emit OwnershipTransferred(previous, msg.sender);
    }

    /// @notice Break-glass recovery of ETH that is NOT owed to any depositor
    ///         (e.g. force-sent via selfdestruct/coinbase). User funds are never
    ///         touched, so `address(this).balance >= totalDeposits` always holds.
    function emergencyWithdraw() external onlyOwner nonReentrant {
        uint256 bal = address(this).balance;
        uint256 surplus = bal > totalDeposits ? bal - totalDeposits : 0;
        if (surplus == 0) revert NothingToSweep();

        emit SurplusSwept(owner, surplus);
        (bool success, ) = payable(owner).call{value: surplus}("");
        if (!success) revert TransferFailed();
    }
}
