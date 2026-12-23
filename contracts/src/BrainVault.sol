// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title BrainVault
/// @notice Permission and audit ledger for encrypted neural-data sessions.
/// The data itself never comes on chain: an owner encrypts a recording off
/// chain and stores only its fingerprint (a hash of the ciphertext) here.
/// The owner grants or revokes read access per app, and every read attempt,
/// allowed or denied, is recorded as an event.
///
/// An owner can also set a price per read: an allowed app must pay it, and
/// the payment is credited to the owner, who withdraws it. Money sent with a
/// denied read is credited back to the app. Credits are pulled with
/// withdraw(), never pushed, so a failing recipient cannot block a read.
///
/// This contract decides and records who may read. It cannot stop someone
/// who already holds a decryption key: releasing keys only to apps this
/// contract allows is the job of the off-chain key holder.
contract BrainVault {
    struct Session {
        bytes32 fingerprint; // hash of the encrypted recording
        uint64 storedAt; // block timestamp
    }

    mapping(address owner => Session[]) private _sessions;
    mapping(address owner => mapping(address app => bool)) public canRead;
    mapping(address owner => uint256) public price; // wei an app pays per allowed read
    mapping(address account => uint256) public credit; // earnings and refunds waiting for withdraw()

    event SessionStored(address indexed owner, uint256 indexed sessionId, bytes32 fingerprint);
    event AccessGranted(address indexed owner, address indexed app);
    event AccessRevoked(address indexed owner, address indexed app);
    event ReadAllowed(address indexed owner, address indexed app, uint256 indexed sessionId);
    event ReadDenied(address indexed owner, address indexed app, uint256 indexed sessionId);
    event PriceSet(address indexed owner, uint256 price);
    event ReadPaid(address indexed owner, address indexed app, uint256 indexed sessionId, uint256 amount);
    event Withdrawn(address indexed account, uint256 amount);

    error ZeroFingerprint();
    error ZeroAddress();
    error NoSuchSession();
    error NothingToWithdraw();
    error TransferFailed();

    /// @notice Record the fingerprint of a new encrypted session for the caller.
    function storeSession(bytes32 fingerprint) external returns (uint256 sessionId) {
        if (fingerprint == bytes32(0)) revert ZeroFingerprint();
        sessionId = _sessions[msg.sender].length;
        _sessions[msg.sender].push(Session(fingerprint, uint64(block.timestamp)));
        emit SessionStored(msg.sender, sessionId, fingerprint);
    }

    /// @notice Let `app` read the caller's sessions.
    function grant(address app) external {
        if (app == address(0)) revert ZeroAddress();
        canRead[msg.sender][app] = true;
        emit AccessGranted(msg.sender, app);
    }

    /// @notice Stop `app` from reading the caller's sessions.
    function revoke(address app) external {
        canRead[msg.sender][app] = false;
        emit AccessRevoked(msg.sender, app);
    }

    /// @notice Set what an app must pay, in wei, for each allowed read of the
    /// caller's sessions. Zero makes reads free.
    function setPrice(uint256 weiPerRead) external {
        price[msg.sender] = weiPerRead;
        emit PriceSet(msg.sender, weiPerRead);
    }

    /// @notice Called by an app that wants to read one of `owner`'s sessions,
    /// sending at least the owner's price. Never reverts on a missing
    /// permission or a short payment, so that a denied attempt is still
    /// recorded on chain; the money sent is then credited back to the app.
    function requestRead(address owner, uint256 sessionId) external payable returns (bool allowed) {
        if (sessionId >= _sessions[owner].length) revert NoSuchSession();
        if (msg.sender == owner) {
            allowed = true; // an owner reads their own data for free
            credit[msg.sender] += msg.value;
        } else {
            allowed = canRead[owner][msg.sender] && msg.value >= price[owner];
            credit[allowed ? owner : msg.sender] += msg.value;
            if (allowed && msg.value > 0) emit ReadPaid(owner, msg.sender, sessionId, msg.value);
        }
        if (allowed) emit ReadAllowed(owner, msg.sender, sessionId);
        else emit ReadDenied(owner, msg.sender, sessionId);
    }

    /// @notice Pay out the caller's earnings and refunds.
    function withdraw() external {
        uint256 amount = credit[msg.sender];
        if (amount == 0) revert NothingToWithdraw();
        credit[msg.sender] = 0;
        (bool ok,) = msg.sender.call{value: amount}("");
        if (!ok) revert TransferFailed();
        emit Withdrawn(msg.sender, amount);
    }

    function sessionCount(address owner) external view returns (uint256) {
        return _sessions[owner].length;
    }

    function session(address owner, uint256 sessionId) external view returns (bytes32 fingerprint, uint64 storedAt) {
        if (sessionId >= _sessions[owner].length) revert NoSuchSession();
        Session storage s = _sessions[owner][sessionId];
        return (s.fingerprint, s.storedAt);
    }
}
