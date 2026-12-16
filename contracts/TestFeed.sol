// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// TESTNET ONLY. A test price with the same read interface as a Chainlink feed.
// The deployer sets the price by hand. It says nothing about real market prices.
contract TestFeed {
    address public immutable owner;
    string public description;
    int256 public answer;
    uint256 public updatedAt;
    uint80 public round;
    event PriceSet(int256 answer, uint256 updatedAt);

    constructor(string memory _description, int256 _answer, address _owner) { owner = _owner; description = _description; _set(_answer); }

    function decimals() external pure returns (uint8) { return 8; }
    function setPrice(int256 a) external { require(msg.sender == owner, "not owner"); _set(a); }
    function _set(int256 a) internal { answer = a; updatedAt = block.timestamp; round++; emit PriceSet(a, block.timestamp); }
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (round, answer, updatedAt, updatedAt, round);
    }
}

// TESTNET ONLY. Deploys one test price per stock token in a single transaction, all owned by the deployer.
contract TestFeedSet {
    TestFeed[] public feeds;
    constructor(string[] memory descriptions, int256 startAnswer) {
        for (uint256 i = 0; i < descriptions.length; i++) feeds.push(new TestFeed(descriptions[i], startAnswer, msg.sender));
    }
    function count() external view returns (uint256) { return feeds.length; }
}
