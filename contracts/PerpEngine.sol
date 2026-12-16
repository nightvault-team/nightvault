// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// Nightvault private perpetuals engine.
// Positions are opened and closed through the vault's `exchange`: the trader's margin notes go in,
// a sealed position note comes out (and back). Who holds a position is hidden. The market, side,
// size, margin and entry price are public, so anyone can check solvency and liquidate.
// Traders trade against a liquidity pool per collateral token. Every position reserves its largest
// possible profit (100% of its size) from that pool when it opens, so the pool can always pay.
// Prices come from Chainlink feeds with staleness, sequencer and issuer-pause checks.

interface IFeed {
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
    function decimals() external view returns (uint8);
}
interface IStockToken { function oraclePaused() external view returns (bool); }
interface IDecimals { function decimals() external view returns (uint8); }
interface IVaultPay { function modulePay(address token, address to, uint256 amount) external; }

contract PerpEngine {
    uint256 public constant MAX_LEVERAGE = 5;
    uint256 public constant OPEN_FEE_BPS = 10;          // 0.10% of size
    uint256 public constant CLOSE_FEE_BPS = 10;         // 0.10% of size
    uint256 public constant MAINT_BPS = 500;            // liquidate when equity < 5% of size
    uint256 public constant KEEPER_BPS = 50;            // liquidator reward: 0.50% of size, at most the margin
    uint256 public constant BORROW_PER_SEC = 2777777777; // 0.001% of size per hour (1e18 scale)
    uint256 public constant MIN_SIZE = 1e18;            // $1
    uint256 public constant SEQ_GRACE = 3600;
    uint256 public constant MIN_LP = 1000;

    uint8 constant OPEN = 1;
    uint8 constant CLOSE = 2;
    uint8 constant LP_IN = 3;
    uint8 constant LP_OUT = 4;

    struct Market { address feed; address token; uint64 maxAge; uint128 maxOI; uint128 oiLong; uint128 oiShort; }
    struct Collateral { address feed; uint64 maxAge; uint16 haircutBps; bool listed; uint8 decimals; }
    struct Position { uint16 market; bool isLong; address col; uint128 size; uint128 margin; uint128 entry; uint128 reserve; uint64 openedAt; }

    address public vault;
    address public admin;
    address public pendingAdmin;
    address public immutable sequencerFeed; // Chainlink L2 sequencer uptime feed; address(0) = none (testnet)

    Market[] public markets;
    mapping(address => Collateral) public collaterals;
    mapping(bytes32 => Position) public positions;
    mapping(bytes32 => bool) public usedId;
    mapping(address => bool) public isNoteToken;
    mapping(address => uint256) public liquidity;   // per collateral token: LP funds (free + reserved)
    mapping(address => uint256) public reserved;    // max profit reserved for open positions
    mapping(address => uint256) public totalMargin; // margin of open positions
    mapping(address => uint256) public lpTotal;     // LP shares (held as sealed notes)

    event MarketListed(uint256 indexed id, address feed, address token);
    event CollateralListed(address indexed token, address feed, uint16 haircutBps);
    event Opened(bytes32 indexed id, uint16 market, bool isLong, address col, uint256 size, uint256 margin, uint256 entry);
    event Closed(bytes32 indexed id, uint256 price, uint256 payout, uint256 paid);
    event Liquidated(bytes32 indexed id, uint256 price, uint256 reward);
    event Lp(address indexed col, int256 amount, int256 shares);
    event AdminChanged(address indexed admin);

    constructor(address _sequencerFeed) { admin = msg.sender; sequencerFeed = _sequencerFeed; }

    modifier onlyAdmin() { require(msg.sender == admin, "not admin"); _; }
    modifier onlyVault() { require(msg.sender == vault, "not vault"); _; }

    // ---------------- admin: listing only, never funds ----------------
    function setVault(address v) external onlyAdmin { require(vault == address(0) && v != address(0), "vault set"); vault = v; }

    function listMarkets(address[] calldata feeds, address[] calldata tokens, uint64 maxAge, uint128 maxOI) external onlyAdmin {
        require(feeds.length == tokens.length, "length");
        for (uint256 i = 0; i < feeds.length; i++) _listMarket(feeds[i], tokens[i], maxAge, maxOI);
    }
    function listMarket(address feed, address token, uint64 maxAge, uint128 maxOI) external onlyAdmin returns (uint256) {
        return _listMarket(feed, token, maxAge, maxOI);
    }
    function _listMarket(address feed, address token, uint64 maxAge, uint128 maxOI) internal returns (uint256 id) {
        require(feed != address(0) && maxAge > 0, "bad market");
        markets.push(Market(feed, token, maxAge, maxOI, 0, 0));
        id = markets.length - 1;
        emit MarketListed(id, feed, token);
    }
    function setMaxOI(uint256 id, uint128 maxOI) external onlyAdmin { markets[id].maxOI = maxOI; }

    // feed = address(0) means the token is a $1 stablecoin.
    function listCollaterals(address[] calldata tokens, address[] calldata feeds, uint64 maxAge, uint16[] calldata haircutBps) external onlyAdmin {
        require(tokens.length == feeds.length && tokens.length == haircutBps.length, "length");
        for (uint256 i = 0; i < tokens.length; i++) _listCollateral(tokens[i], feeds[i], maxAge, haircutBps[i]);
    }
    function listCollateral(address token, address feed, uint64 maxAge, uint16 haircutBps) external onlyAdmin { _listCollateral(token, feed, maxAge, haircutBps); }
    function _listCollateral(address token, address feed, uint64 maxAge, uint16 haircutBps) internal {
        require(!collaterals[token].listed, "listed");
        require(haircutBps > 0 && haircutBps <= 10000 && (feed == address(0) || maxAge > 0), "bad collateral");
        uint8 d = IDecimals(token).decimals();
        require(d <= 18, "bad decimals");
        collaterals[token] = Collateral(feed, maxAge, haircutBps, true, d);
        isNoteToken[lpShareToken(token)] = true;
        emit CollateralListed(token, feed, haircutBps);
    }

    function transferAdmin(address next) external onlyAdmin { pendingAdmin = next; }
    function acceptAdmin() external {
        require(msg.sender == pendingAdmin && msg.sender != address(0), "not pending admin");
        admin = msg.sender; pendingAdmin = address(0); emit AdminChanged(msg.sender);
    }
    function renounceAdmin() external onlyAdmin { admin = address(0); pendingAdmin = address(0); emit AdminChanged(address(0)); }

    // ---------------- ids ----------------
    function positionToken(bytes32 id) public pure returns (address) {
        return address(uint160(uint256(keccak256(abi.encode("nightvault-perp", id)))));
    }
    function lpShareToken(address col) public pure returns (address) {
        return address(uint160(uint256(keccak256(abi.encode("nightvault-perp-lp", col)))));
    }
    function marketCount() external view returns (uint256) { return markets.length; }

    // ---------------- prices ----------------
    function _feedPrice(address feed, uint256 maxAge) internal view returns (uint256) {
        (, int256 answer, , uint256 updatedAt, ) = IFeed(feed).latestRoundData();
        require(answer > 0 && updatedAt > 0 && block.timestamp - updatedAt <= maxAge, "price unavailable");
        uint8 d = IFeed(feed).decimals();
        return d <= 18 ? uint256(answer) * 10 ** (18 - d) : uint256(answer) / 10 ** (d - 18);
    }
    function _sequencerUp() internal view {
        if (sequencerFeed == address(0)) return;
        (, int256 status, uint256 startedAt, , ) = IFeed(sequencerFeed).latestRoundData();
        require(status == 0 && block.timestamp - startedAt > SEQ_GRACE, "sequencer down");
    }
    function _notPaused(address token) internal view {
        if (token == address(0)) return;
        try IStockToken(token).oraclePaused() returns (bool p) { require(!p, "price paused"); } catch {}
    }
    function marketPrice(uint256 id) public view returns (uint256) {
        Market storage m = markets[id];
        _sequencerUp(); _notPaused(m.token);
        return _feedPrice(m.feed, m.maxAge);
    }
    // USD value (18 decimals) of 1e18 base units of the token, so value = amount * price / 1e18 for any token decimals.
    function collateralPrice(address col) public view returns (uint256) {
        Collateral storage c = collaterals[col];
        require(c.listed, "not collateral");
        uint256 scale = 10 ** (18 - c.decimals);
        if (c.feed == address(0)) return 1e18 * scale;
        _notPaused(col);
        return _feedPrice(c.feed, c.maxAge) * scale;
    }

    // ---------------- position math (USD with 18 decimals) ----------------
    function _pnl(Position storage p, uint256 price) internal view returns (int256) {
        int256 diff = int256(price) - int256(uint256(p.entry));
        if (!p.isLong) diff = -diff;
        return (int256(uint256(p.size)) * diff) / int256(uint256(p.entry));
    }
    function _borrow(Position storage p) internal view returns (uint256) {
        return (uint256(p.size) * BORROW_PER_SEC * (block.timestamp - p.openedAt)) / 1e18;
    }
    // Tokens the position would pay out now, before the minimum the trader asked for.
    function payoutNow(bytes32 id) public view returns (uint256 payout, uint256 price) {
        Position storage p = positions[id];
        require(p.size > 0, "no position");
        price = marketPrice(p.market);
        uint256 cp = collateralPrice(p.col);
        int256 net = _pnl(p, price) - int256(_borrow(p) + (uint256(p.size) * CLOSE_FEE_BPS) / 10000);
        int256 out = int256(uint256(p.margin)) + (net * 1e18) / int256(cp);
        if (out < 0) out = 0;
        uint256 cap = uint256(p.margin) + p.reserve;
        payout = uint256(out) > cap ? cap : uint256(out);
    }
    function isLiquidatable(bytes32 id) public view returns (bool) {
        Position storage p = positions[id];
        if (p.size == 0) return false;
        uint256 price = marketPrice(p.market);
        uint256 cp = collateralPrice(p.col);
        int256 equity = int256((uint256(p.margin) * cp) / 1e18) + _pnl(p, price) - int256(_borrow(p));
        return equity < int256((uint256(p.size) * MAINT_BPS) / 10000);
    }

    // ---------------- called by the vault inside `exchange` ----------------
    function onExchange(address tokenIn, uint256 amountIn, address tokenOut, uint256 amountOut, bytes calldata data) external onlyVault {
        (uint8 action, bytes memory args) = abi.decode(data, (uint8, bytes));
        if (action == OPEN) _open(tokenIn, amountIn, tokenOut, amountOut, args);
        else if (action == CLOSE) _close(tokenIn, amountIn, tokenOut, amountOut, args);
        else if (action == LP_IN) _lpIn(tokenIn, amountIn, tokenOut, amountOut);
        else if (action == LP_OUT) _lpOut(tokenIn, amountIn, tokenOut, amountOut);
        else revert("bad action");
    }

    struct OpenArgs { bytes32 id; uint16 mid; bool isLong; uint256 size; uint256 acceptable; }

    function _open(address col, uint256 margin, address posTok, uint256 one, bytes memory args) internal {
        OpenArgs memory o;
        (o.id, o.mid, o.isLong, o.size, o.acceptable) = abi.decode(args, (bytes32, uint16, bool, uint256, uint256));
        require(!usedId[o.id] && posTok == positionToken(o.id) && one == 1, "bad position id");
        require(o.mid < markets.length && o.size >= MIN_SIZE && o.size < type(uint128).max, "bad size");
        uint256 price = marketPrice(o.mid);
        require(o.isLong ? price <= o.acceptable : price >= o.acceptable, "price moved");
        (uint256 m2, uint256 fee, uint256 res) = _marginCheck(col, margin, o.size);
        _addOI(o.mid, o.isLong, o.size);
        usedId[o.id] = true;
        isNoteToken[posTok] = true;
        positions[o.id] = Position(o.mid, o.isLong, col, uint128(o.size), uint128(m2), uint128(price), uint128(res), uint64(block.timestamp));
        reserved[col] += res;
        totalMargin[col] += m2;
        liquidity[col] += fee;
        emit Opened(o.id, o.mid, o.isLong, col, o.size, m2, price);
    }

    function _marginCheck(address col, uint256 margin, uint256 size) internal view returns (uint256 m2, uint256 fee, uint256 res) {
        uint256 cp = collateralPrice(col);
        fee = (((size * OPEN_FEE_BPS) / 10000) * 1e18) / cp;
        require(margin > fee, "margin too small");
        m2 = margin - fee;
        uint256 value = (((m2 * cp) / 1e18) * collaterals[col].haircutBps) / 10000;
        require(size <= value * MAX_LEVERAGE, "too much leverage");
        res = (size * 1e18) / cp;
        require(liquidity[col] - reserved[col] >= res, "pool too small");
    }

    function _addOI(uint16 mid, bool isLong, uint256 size) internal {
        Market storage m = markets[mid];
        if (isLong) { require(uint256(m.oiLong) + size <= m.maxOI, "market full"); m.oiLong += uint128(size); }
        else { require(uint256(m.oiShort) + size <= m.maxOI, "market full"); m.oiShort += uint128(size); }
    }

    function _settle(bytes32 id, Position storage p) internal {
        Market storage m = markets[p.market];
        if (p.isLong) m.oiLong -= p.size; else m.oiShort -= p.size;
        reserved[p.col] -= p.reserve;
        totalMargin[p.col] -= p.margin;
        delete positions[id];
    }

    function _close(address posTok, uint256 one, address col, uint256 minOut, bytes memory args) internal {
        bytes32 id = abi.decode(args, (bytes32));
        Position storage p = positions[id];
        require(p.size > 0 && posTok == positionToken(id) && one == 1 && col == p.col, "bad position");
        (uint256 payout, uint256 price) = payoutNow(id);
        require(payout >= minOut, "price moved");
        uint256 margin = p.margin;
        _settle(id, p);
        liquidity[col] = liquidity[col] + margin - minOut; // anything above minOut stays in the pool
        emit Closed(id, price, payout, minOut);
    }

    // Anyone can liquidate an underwater position and earn the keeper reward. The holder's note becomes worthless.
    function liquidate(bytes32 id) external {
        require(isLiquidatable(id), "not liquidatable");
        Position storage p = positions[id];
        uint256 cp = collateralPrice(p.col);
        uint256 reward = (((uint256(p.size) * KEEPER_BPS) / 10000) * 1e18) / cp;
        if (reward > p.margin) reward = p.margin;
        address col = p.col; uint256 margin = p.margin;
        uint256 price = marketPrice(p.market);
        _settle(id, p);
        liquidity[col] = liquidity[col] + margin - reward;
        emit Liquidated(id, price, reward);
        if (reward > 0) IVaultPay(vault).modulePay(col, msg.sender, reward);
    }

    function _lpIn(address col, uint256 amount, address shareTok, uint256 shares) internal {
        require(collaterals[col].listed && shareTok == lpShareToken(col), "bad pool");
        uint256 got;
        if (lpTotal[col] == 0) { require(amount > MIN_LP, "too small"); got = amount - MIN_LP; lpTotal[col] = MIN_LP; }
        else got = (amount * lpTotal[col]) / liquidity[col];
        require(got >= shares && shares > 0, "slippage");
        lpTotal[col] += shares;
        liquidity[col] += amount;
        emit Lp(col, int256(amount), int256(shares));
    }

    function _lpOut(address shareTok, uint256 shares, address col, uint256 amount) internal {
        require(collaterals[col].listed && shareTok == lpShareToken(col), "bad pool");
        require((shares * liquidity[col]) / lpTotal[col] >= amount, "slippage");
        require(liquidity[col] - reserved[col] >= amount, "liquidity in use");
        lpTotal[col] -= shares;
        liquidity[col] -= amount;
        emit Lp(col, -int256(amount), -int256(shares));
    }

    // What the vault should hold for this engine, for monitoring: equals vault.moduleHeld(col).
    function heldExpected(address col) external view returns (uint256) { return liquidity[col] + totalMargin[col]; }
}
