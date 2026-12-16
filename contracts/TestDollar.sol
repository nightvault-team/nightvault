// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// TESTNET ONLY. A test dollar that stands in for a stablecoin when trying Nightvault perpetuals.
// Anyone can mint up to 1,000 at a time. It has no value.
contract TestDollar {
    string public constant name = "Nightvault test dollar";
    string public constant symbol = "tUSDG";
    uint8 public immutable decimals;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(uint8 _decimals) { decimals = _decimals; }
    function mint(uint256 v) external {
        require(v <= 1000 * 10 ** decimals, "max 1000 per mint");
        totalSupply += v; balanceOf[msg.sender] += v; emit Transfer(address(0), msg.sender, v);
    }
    function approve(address s, uint256 v) external returns (bool) { allowance[msg.sender][s] = v; emit Approval(msg.sender, s, v); return true; }
    function transfer(address to, uint256 v) external returns (bool) { _move(msg.sender, to, v); return true; }
    function transferFrom(address f, address to, uint256 v) external returns (bool) {
        uint256 a = allowance[f][msg.sender];
        if (a != type(uint256).max) { require(a >= v, "allowance"); allowance[f][msg.sender] = a - v; }
        _move(f, to, v); return true;
    }
    function _move(address f, address to, uint256 v) internal {
        require(balanceOf[f] >= v, "balance"); balanceOf[f] -= v; balanceOf[to] += v; emit Transfer(f, to, v);
    }
}
