// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// Nightvault shielded pool v5. v5 adds `exchange`: two proofs bound together that trade notes with an
// immutable module (the perpetuals engine), which can never pull notes it was not given.
// Nightvault shielded pool v4. v3.1 = v3 with token calls moved after state changes.
// v4 adds a per-token deposit cap (limits how much the vault can hold while it is new) and an admin
// that can be handed to a multisig (two steps) or given up for good. The admin can only list tokens,
// create pairs and set caps; a cap never blocks withdrawals and the admin can never move funds.
// Notes are Poseidon commitments in one Merkle tree. A Groth16 proof shows that
// spent notes exist, belong to the prover and balance against new notes plus the
// public amount. No admin can move pooled funds.
// v2 adds two-token liquidity pools (x*y=k, 0.30% fee to liquidity providers) and a
// private swap: one proof takes token A out of the sender's notes into the pool,
// a second proof creates a sealed token B note out of the pool. Both proofs carry
// the same extDataHash, so neither can be reused without the other.
// v3 adds private liquidity positions: pool shares can be held as sealed notes of a
// per-pool share id (lpToken). Adding or removing them uses three proofs bound by one
// extDataHash. The pool, the amounts and the share count are public; whose notes paid,
// who holds the shares and who receives the tokens are hidden. Share notes can be sent
// privately like any other note but never leave the vault as a token.

interface IHasher { function poseidon(uint256[2] calldata input) external pure returns (uint256); }
interface IVerifier {
    function verifyProof(uint256[2] calldata a, uint256[2][2] calldata b, uint256[2] calldata c, uint256[8] calldata pub) external view returns (bool);
}
interface IModule {
    function isNoteToken(address t) external view returns (bool);
    function onExchange(address tokenIn, uint256 amountIn, address tokenOut, uint256 amountOut, bytes calldata data) external;
}
interface IERC20 {
    function transfer(address to, uint256 v) external returns (bool);
    function transferFrom(address f, address to, uint256 v) external returns (bool);
    function balanceOf(address a) external view returns (uint256);
}

contract NightvaultPool {
    uint256 public constant FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    uint256 public constant MAX_EXT = 2 ** 248;
    uint32 public constant LEVELS = 20;
    uint32 public constant ROOT_HISTORY = 100;

    IHasher public immutable hasher;
    IVerifier public immutable verifier;
    IModule public immutable module;  // perpetuals engine; address(0) = none
    mapping(address => uint256) public moduleHeld; // tokens in the vault that belong to the module (margins, perp liquidity)
    address public listAdmin;        // lists tokens, creates pairs, sets caps; address(0) once renounced
    address public pendingAdmin;
    mapping(address => uint256) public depositCap; // max vault balance per token; 0 = no cap

    mapping(address => bool) public tokenAllowed;
    mapping(bytes32 => bool) public nullifierSpent;
    mapping(uint256 => bytes32) public filledSubtrees;
    mapping(uint256 => bytes32) public roots;
    mapping(uint256 => bytes32) public zeroAt;
    uint32 public currentRootIndex;
    uint32 public nextIndex;
    uint256 private locked = 1;

    struct ExtData {
        address recipient;
        int256 extAmount;
        address token;
        bytes encryptedOutput1;
        bytes encryptedOutput2;
    }
    struct ExchangeExt {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint256 amountOut;
        bytes data;
        bytes encryptedOutput1;
        bytes encryptedOutput2;
        bytes encryptedOutput3;
        bytes encryptedOutput4;
    }

    struct SwapExt {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint256 amountOut;
        bytes encryptedOutput1;
        bytes encryptedOutput2;
        bytes encryptedOutput3;
        bytes encryptedOutput4;
    }
    struct Pair {
        address token0;
        address token1;
        uint256 reserve0;
        uint256 reserve1;
        uint256 totalShares;
    }
    uint256 public constant FEE_BPS = 30;            // 0.30% to liquidity providers
    uint256 public constant MIN_SHARES = 1000;       // locked forever on first deposit
    mapping(bytes32 => Pair) public pairs;
    mapping(bytes32 => mapping(address => uint256)) public sharesOf;
    bytes32[] public pairIds;
    mapping(address => bytes32) public lpPairOf;      // share id -> pair
    mapping(bytes32 => uint256) public privateShares; // shares held as sealed notes
    struct LpExt {
        bytes32 id;
        uint256 amount0;
        uint256 amount1;
        uint256 shares;
        bytes encryptedOutput1;
        bytes encryptedOutput2;
        bytes encryptedOutput3;
        bytes encryptedOutput4;
        bytes encryptedOutput5;
        bytes encryptedOutput6;
    }
    struct Proof {
        uint256[2] a;
        uint256[2][2] b;
        uint256[2] c;
        bytes32 root;
        bytes32[2] inputNullifiers;
        bytes32[2] outputCommitments;
        uint256 publicAmount;
        bytes32 extDataHash;
    }

    event NewCommitment(bytes32 commitment, uint256 index, bytes encryptedOutput);
    event NewNullifier(bytes32 nullifier);
    event TokenAllowed(address token);
    event PairCreated(bytes32 indexed id, address token0, address token1);
    event Liquidity(bytes32 indexed id, address indexed provider, int256 amount0, int256 amount1, int256 shares);
    event PrivateLiquidity(bytes32 indexed id, int256 amount0, int256 amount1, int256 shares);
    event AdminChanged(address indexed admin);
    event AdminProposed(address indexed admin);
    event DepositCap(address indexed token, uint256 cap);
    event PrivateExchange(address tokenIn, address tokenOut, uint256 amountIn, uint256 amountOut);
    event PrivateSwap(bytes32 indexed id, address tokenIn, address tokenOut, uint256 amountIn, uint256 amountOut);

    constructor(IHasher _hasher, IVerifier _verifier, address[] memory tokens, IModule _module) {
        module = _module;
        hasher = _hasher;
        verifier = _verifier;
        listAdmin = msg.sender;
        bytes32 z = zeros(0);
        for (uint32 i = 0; i < LEVELS; i++) {
            zeroAt[i] = z;
            filledSubtrees[i] = z;
            z = hashLeftRight(z, z);
        }
        roots[0] = z;
        for (uint256 i = 0; i < tokens.length; i++) { tokenAllowed[tokens[i]] = true; emit TokenAllowed(tokens[i]); }
    }

    modifier nonReentrant() { require(locked == 1, "reentrant"); locked = 2; _; locked = 1; }

    modifier onlyAdmin() { require(msg.sender == listAdmin, "not admin"); _; }

    // The admin may add tokens. It can never remove a token or move funds.
    function allowToken(address token) external onlyAdmin {
        tokenAllowed[token] = true;
        emit TokenAllowed(token);
    }

    // A cap only limits deposits. Withdrawals, sends and removing liquidity always work.
    function setDepositCap(address token, uint256 cap) external onlyAdmin {
        depositCap[token] = cap;
        emit DepositCap(token, cap);
    }

    // Two steps, so a typo cannot lose the admin role.
    function transferAdmin(address next) external onlyAdmin {
        pendingAdmin = next;
        emit AdminProposed(next);
    }

    function acceptAdmin() external {
        require(msg.sender == pendingAdmin && msg.sender != address(0), "not pending admin");
        listAdmin = msg.sender;
        pendingAdmin = address(0);
        emit AdminChanged(msg.sender);
    }

    // Gives up the role for good: no new tokens, pairs or cap changes after this.
    function renounceAdmin() external onlyAdmin {
        listAdmin = address(0);
        pendingAdmin = address(0);
        emit AdminChanged(address(0));
    }

    function zeros(uint256) public pure returns (bytes32) {
        return bytes32(uint256(keccak256("nightvault")) % FIELD);
    }

    function hashLeftRight(bytes32 l, bytes32 r) public view returns (bytes32) {
        require(uint256(l) < FIELD && uint256(r) < FIELD, "not in field");
        return bytes32(hasher.poseidon([uint256(l), uint256(r)]));
    }

    function isKnownRoot(bytes32 root) public view returns (bool) {
        if (root == 0) return false;
        uint32 i = currentRootIndex;
        do {
            if (root == roots[i]) return true;
            if (i == 0) i = ROOT_HISTORY;
            i--;
        } while (i != currentRootIndex);
        return false;
    }

    function getLastRoot() public view returns (bytes32) { return roots[currentRootIndex]; }

    function _insert(bytes32 l1, bytes32 l2) internal returns (uint32 index) {
        uint32 n = nextIndex;
        require(n != uint32(2) ** LEVELS, "tree full");
        uint32 cur = n / 2;
        bytes32 h = hashLeftRight(l1, l2);
        for (uint32 i = 1; i < LEVELS; i++) {
            bytes32 left; bytes32 right;
            if (cur % 2 == 0) { left = h; right = zeroAt[i]; filledSubtrees[i] = h; }
            else { left = filledSubtrees[i]; right = h; }
            h = hashLeftRight(left, right);
            cur /= 2;
        }
        uint32 ri = (currentRootIndex + 1) % ROOT_HISTORY;
        currentRootIndex = ri;
        roots[ri] = h;
        nextIndex = n + 2;
        return n;
    }

    function hashExtData(ExtData calldata e) public pure returns (bytes32) {
        return bytes32(uint256(keccak256(abi.encode(e))) % FIELD);
    }

    function publicAmountOf(int256 extAmount) public pure returns (uint256) {
        require(extAmount > -int256(MAX_EXT) && extAmount < int256(MAX_EXT), "amount too large");
        return extAmount >= 0 ? uint256(extAmount) : FIELD - uint256(-extAmount);
    }

    function _verify(Proof calldata p, address token, bytes32 extHash, uint256 publicAmount) internal view {
        require(tokenAllowed[token] || lpPairOf[token] != bytes32(0) || _isNote(token), "token not allowed");
        require(isKnownRoot(p.root), "unknown root");
        require(p.extDataHash == extHash, "bad ext data");
        require(p.publicAmount == publicAmount, "bad public amount");
        require(uint256(p.outputCommitments[0]) < FIELD && uint256(p.outputCommitments[1]) < FIELD, "not in field");
        uint256[8] memory pub = [
            uint256(p.root), p.publicAmount, uint256(p.extDataHash), uint256(uint160(token)),
            uint256(p.inputNullifiers[0]), uint256(p.inputNullifiers[1]),
            uint256(p.outputCommitments[0]), uint256(p.outputCommitments[1])
        ];
        require(verifier.verifyProof(p.a, p.b, p.c, pub), "invalid proof");
    }

    function _isNote(address t) internal view returns (bool) {
        return address(module) != address(0) && module.isNoteToken(t);
    }

    function _spend(Proof calldata p) internal {
        for (uint256 i = 0; i < 2; i++) {
            require(!nullifierSpent[p.inputNullifiers[i]], "note already spent");
            nullifierSpent[p.inputNullifiers[i]] = true;
            emit NewNullifier(p.inputNullifiers[i]);
        }
    }

    function _outputs(Proof calldata p, bytes calldata enc1, bytes calldata enc2) internal {
        uint32 idx = _insert(p.outputCommitments[0], p.outputCommitments[1]);
        emit NewCommitment(p.outputCommitments[0], idx, enc1);
        emit NewCommitment(p.outputCommitments[1], idx + 1, enc2);
    }

    function _pull(address token, uint256 amount) internal {
        IERC20 t = IERC20(token);
        uint256 before = t.balanceOf(address(this));
        require(t.transferFrom(msg.sender, address(this), amount), "transferFrom failed");
        uint256 nowBal = t.balanceOf(address(this));
        require(nowBal - before == amount, "fee token not supported");
        uint256 cap = depositCap[token];
        require(cap == 0 || nowBal <= cap, "deposit cap");
    }

    function transact(Proof calldata p, ExtData calldata e) external nonReentrant {
        require(e.extAmount == 0 || (lpPairOf[e.token] == bytes32(0) && !_isNote(e.token)), "shares stay in the vault");
        _verify(p, e.token, hashExtData(e), publicAmountOf(e.extAmount));
        _spend(p);
        _outputs(p, e.encryptedOutput1, e.encryptedOutput2);   // state first, token calls last
        if (e.extAmount > 0) {
            _pull(e.token, uint256(e.extAmount));
        } else if (e.extAmount < 0) {
            require(e.recipient != address(0), "no recipient");
            require(IERC20(e.token).transfer(e.recipient, uint256(-e.extAmount)), "transfer failed");
        }
    }

    // ---------------- pools ----------------
    function pairId(address a, address b) public pure returns (bytes32) {
        (address t0, address t1) = a < b ? (a, b) : (b, a);
        return keccak256(abi.encode(t0, t1));
    }
    // A share id is not a real token: it only names share notes inside the vault.
    function lpToken(bytes32 id) public pure returns (address) {
        return address(uint160(uint256(keccak256(abi.encode("nightvault-lp", id)))));
    }
    function pairCount() external view returns (uint256) { return pairIds.length; }

    // Testnet only: the deployer picks which pairs exist. It cannot touch reserves or shares.
    function createPair(address a, address b) external onlyAdmin {
        require(a != b && tokenAllowed[a] && tokenAllowed[b], "bad pair");
        bytes32 id = pairId(a, b);
        require(pairs[id].token0 == address(0), "pair exists");
        (address t0, address t1) = a < b ? (a, b) : (b, a);
        pairs[id].token0 = t0; pairs[id].token1 = t1;
        pairIds.push(id);
        address lp = lpToken(id);
        require(!tokenAllowed[lp] && lpPairOf[lp] == bytes32(0), "share id taken");
        lpPairOf[lp] = id;
        emit PairCreated(id, t0, t1);
    }

    function quote(address tokenIn, address tokenOut, uint256 amountIn) public view returns (uint256) {
        Pair storage pr = pairs[pairId(tokenIn, tokenOut)];
        require(pr.token0 != address(0), "no pair");
        (uint256 rIn, uint256 rOut) = tokenIn == pr.token0 ? (pr.reserve0, pr.reserve1) : (pr.reserve1, pr.reserve0);
        require(rIn > 0 && rOut > 0, "empty pool");
        uint256 inFee = amountIn * (10000 - FEE_BPS);
        return (inFee * rOut) / (rIn * 10000 + inFee);
    }

    // amount0/amount1 are the most you want to add, in token0/token1 order.
    function addLiquidity(bytes32 id, uint256 amount0, uint256 amount1, uint256 minShares) external nonReentrant returns (uint256 shares) {
        Pair storage pr = pairs[id];
        require(pr.token0 != address(0), "no pair");
        if (pr.totalShares == 0) {
            shares = _sqrt(amount0 * amount1);
            require(shares > MIN_SHARES, "too small");
            shares -= MIN_SHARES;
            pr.totalShares = MIN_SHARES;
        } else {
            uint256 need1 = (amount0 * pr.reserve1) / pr.reserve0;
            if (need1 <= amount1) amount1 = need1;
            else amount0 = (amount1 * pr.reserve0) / pr.reserve1;
            uint256 s0 = (amount0 * pr.totalShares) / pr.reserve0;
            uint256 s1 = (amount1 * pr.totalShares) / pr.reserve1;
            shares = s0 < s1 ? s0 : s1;
        }
        require(shares > 0 && shares >= minShares, "slippage");
        pr.reserve0 += amount0; pr.reserve1 += amount1;
        pr.totalShares += shares;
        sharesOf[id][msg.sender] += shares;
        emit Liquidity(id, msg.sender, int256(amount0), int256(amount1), int256(shares));
        _pull(pr.token0, amount0);   // state first, token calls last
        _pull(pr.token1, amount1);
    }

    function removeLiquidity(bytes32 id, uint256 shares, uint256 min0, uint256 min1) external nonReentrant {
        Pair storage pr = pairs[id];
        require(shares > 0 && sharesOf[id][msg.sender] >= shares, "not enough shares");
        uint256 out0 = (shares * pr.reserve0) / pr.totalShares;
        uint256 out1 = (shares * pr.reserve1) / pr.totalShares;
        require(out0 >= min0 && out1 >= min1, "slippage");
        sharesOf[id][msg.sender] -= shares;
        pr.totalShares -= shares;
        pr.reserve0 -= out0; pr.reserve1 -= out1;
        require(IERC20(pr.token0).transfer(msg.sender, out0), "transfer failed");
        require(IERC20(pr.token1).transfer(msg.sender, out1), "transfer failed");
        emit Liquidity(id, msg.sender, -int256(out0), -int256(out1), -int256(shares));
    }

    // ---------------- private swap ----------------
    function hashSwapExt(SwapExt calldata e) public pure returns (bytes32) {
        return bytes32(uint256(keccak256(abi.encode(e))) % FIELD);
    }

    // pIn spends tokenIn notes and releases amountIn into the pool (change stays sealed).
    // pOut creates a sealed tokenOut note of amountOut from the pool.
    // amountOut is the least the sender accepts; if the pool would give more, the extra
    // stays in the pool for liquidity providers.
    function swap(Proof calldata pIn, Proof calldata pOut, SwapExt calldata e) external nonReentrant {
        require(lpPairOf[e.tokenIn] == bytes32(0) && lpPairOf[e.tokenOut] == bytes32(0), "not a token");
        require(e.amountIn > 0 && e.amountIn < MAX_EXT && e.amountOut > 0 && e.amountOut < MAX_EXT, "bad amount");
        bytes32 h = hashSwapExt(e);
        _verify(pIn, e.tokenIn, h, FIELD - e.amountIn);
        _verify(pOut, e.tokenOut, h, e.amountOut);
        _spend(pIn);
        _spend(pOut);

        bytes32 id = pairId(e.tokenIn, e.tokenOut);
        require(quote(e.tokenIn, e.tokenOut, e.amountIn) >= e.amountOut, "price moved");
        Pair storage pr = pairs[id];
        if (e.tokenIn == pr.token0) { pr.reserve0 += e.amountIn; pr.reserve1 -= e.amountOut; }
        else { pr.reserve1 += e.amountIn; pr.reserve0 -= e.amountOut; }

        _outputs(pIn, e.encryptedOutput1, e.encryptedOutput2);
        _outputs(pOut, e.encryptedOutput3, e.encryptedOutput4);
        emit PrivateSwap(id, e.tokenIn, e.tokenOut, e.amountIn, e.amountOut);
    }

    // ---------------- private liquidity ----------------
    function hashLpExt(LpExt calldata e) public pure returns (bytes32) {
        return bytes32(uint256(keccak256(abi.encode(e))) % FIELD);
    }

    function sharesFor(bytes32 id, uint256 amount0, uint256 amount1) public view returns (uint256) {
        Pair storage pr = pairs[id];
        require(pr.token0 != address(0), "no pair");
        if (pr.totalShares == 0) {
            uint256 s = _sqrt(amount0 * amount1);
            return s > MIN_SHARES ? s - MIN_SHARES : 0;
        }
        uint256 s0 = (amount0 * pr.totalShares) / pr.reserve0;
        uint256 s1 = (amount1 * pr.totalShares) / pr.reserve1;
        return s0 < s1 ? s0 : s1;
    }

    // p0/p1 release amount0/amount1 from the sender's sealed notes into the pool.
    // pS creates a sealed share note of `shares`. If the amounts are worth more than
    // `shares`, the extra stays in the pool.
    function addLiquidityPrivate(Proof calldata p0, Proof calldata p1, Proof calldata pS, LpExt calldata e) external nonReentrant {
        Pair storage pr = pairs[e.id];
        require(pr.token0 != address(0), "no pair");
        require(e.amount0 > 0 && e.amount0 < MAX_EXT && e.amount1 > 0 && e.amount1 < MAX_EXT && e.shares > 0 && e.shares < MAX_EXT, "bad amount");
        bytes32 h = hashLpExt(e);
        _verify(p0, pr.token0, h, FIELD - e.amount0);
        _verify(p1, pr.token1, h, FIELD - e.amount1);
        _verify(pS, lpToken(e.id), h, e.shares);
        _spend(p0); _spend(p1); _spend(pS);
        require(sharesFor(e.id, e.amount0, e.amount1) >= e.shares, "slippage");
        if (pr.totalShares == 0) pr.totalShares = MIN_SHARES;
        pr.reserve0 += e.amount0; pr.reserve1 += e.amount1;
        pr.totalShares += e.shares;
        privateShares[e.id] += e.shares;
        _outputs(p0, e.encryptedOutput1, e.encryptedOutput2);
        _outputs(p1, e.encryptedOutput3, e.encryptedOutput4);
        _outputs(pS, e.encryptedOutput5, e.encryptedOutput6);
        emit PrivateLiquidity(e.id, int256(e.amount0), int256(e.amount1), int256(e.shares));
    }

    // pS burns `shares` from the sender's share notes. p0/p1 create sealed token notes
    // of amount0/amount1 (at most the shares' worth; any extra stays in the pool).
    function removeLiquidityPrivate(Proof calldata pS, Proof calldata p0, Proof calldata p1, LpExt calldata e) external nonReentrant {
        Pair storage pr = pairs[e.id];
        require(pr.token0 != address(0), "no pair");
        require(e.shares > 0 && e.shares < MAX_EXT && e.amount0 < MAX_EXT && e.amount1 < MAX_EXT, "bad amount");
        bytes32 h = hashLpExt(e);
        _verify(pS, lpToken(e.id), h, FIELD - e.shares);
        _verify(p0, pr.token0, h, e.amount0);
        _verify(p1, pr.token1, h, e.amount1);
        _spend(pS); _spend(p0); _spend(p1);
        require(e.amount0 <= (e.shares * pr.reserve0) / pr.totalShares && e.amount1 <= (e.shares * pr.reserve1) / pr.totalShares, "slippage");
        pr.totalShares -= e.shares;
        privateShares[e.id] -= e.shares;
        pr.reserve0 -= e.amount0; pr.reserve1 -= e.amount1;
        _outputs(pS, e.encryptedOutput1, e.encryptedOutput2);
        _outputs(p0, e.encryptedOutput3, e.encryptedOutput4);
        _outputs(p1, e.encryptedOutput5, e.encryptedOutput6);
        emit PrivateLiquidity(e.id, -int256(e.amount0), -int256(e.amount1), -int256(e.shares));
    }

    function _sqrt(uint256 y) internal pure returns (uint256 z) {
        if (y > 3) { z = y; uint256 x = y / 2 + 1; while (x < z) { z = x; x = (y / x + x) / 2; } }
        else if (y != 0) z = 1;
    }

    // ---------------- module exchange (v5) ----------------
    function hashExchangeExt(ExchangeExt calldata e) public pure returns (bytes32) {
        return bytes32(uint256(keccak256(abi.encode(e))) % FIELD);
    }

    // pIn takes amountIn of tokenIn out of the caller's notes and gives it to the module.
    // pOut creates a note of amountOut of tokenOut from what the module holds (or a module note id).
    // The module checks the trade in onExchange and reverts if it does not agree.
    function exchange(Proof calldata pIn, Proof calldata pOut, ExchangeExt calldata e) external nonReentrant {
        require(address(module) != address(0), "no module");
        require(e.tokenIn != e.tokenOut, "same token");
        require(e.amountIn > 0 && e.amountIn < MAX_EXT && e.amountOut > 0 && e.amountOut < MAX_EXT, "bad amount");
        module.onExchange(e.tokenIn, e.amountIn, e.tokenOut, e.amountOut, e.data);
        bool realIn = tokenAllowed[e.tokenIn];
        bool realOut = tokenAllowed[e.tokenOut];
        require(realIn || module.isNoteToken(e.tokenIn), "not a module token");
        require(realOut || module.isNoteToken(e.tokenOut), "not a module token");
        bytes32 h = hashExchangeExt(e);
        _verify(pIn, e.tokenIn, h, FIELD - e.amountIn);
        _verify(pOut, e.tokenOut, h, e.amountOut);
        _spend(pIn);
        _spend(pOut);
        if (realIn) moduleHeld[e.tokenIn] += e.amountIn;
        if (realOut) {
            require(moduleHeld[e.tokenOut] >= e.amountOut, "module short");
            moduleHeld[e.tokenOut] -= e.amountOut;
        }
        _outputs(pIn, e.encryptedOutput1, e.encryptedOutput2);
        _outputs(pOut, e.encryptedOutput3, e.encryptedOutput4);
        emit PrivateExchange(e.tokenIn, e.tokenOut, e.amountIn, e.amountOut);
    }

    // The module pays from what it holds (liquidation reward). It can never touch pools or notes.
    function modulePay(address token, address to, uint256 amount) external nonReentrant {
        require(msg.sender == address(module), "not module");
        require(moduleHeld[token] >= amount, "module short");
        moduleHeld[token] -= amount;
        require(IERC20(token).transfer(to, amount), "transfer failed");
    }
}
