import solc from "solc"; import fs from "node:fs";
const files = ["NightvaultPool.sol", "Verifier.sol", "TestToken.sol", "PerpEngine.sol", "TestFeed.sol", "TestDollar.sol"];
const input = { language: "Solidity", sources: Object.fromEntries(files.map((f) => [f, { content: fs.readFileSync("contracts/" + f, "utf8") }])),
  settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: "cancun", outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } } };
const out = JSON.parse(solc.compile(JSON.stringify(input)));
const errs = (out.errors || []).filter((e) => e.severity === "error");
for (const e of out.errors || []) console.log(e.severity, e.severity==="error"?e.formattedMessage:e.formattedMessage.split("\n")[0]);
if (errs.length) process.exit(1);
const art = {};
for (const [f, cs] of Object.entries(out.contracts)) for (const [n, c] of Object.entries(cs)) art[n] = { abi: c.abi, bytecode: "0x" + c.evm.bytecode.object };
fs.mkdirSync("build", { recursive: true }); fs.writeFileSync("build/artifacts.json", JSON.stringify(art));
console.log("compiled", Object.keys(art).join(","));
