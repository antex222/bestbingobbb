const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { WalletStore } = require("../lib/wallet-store");

test("new player receives 100 ETB in the Main wallet", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bestbingo-wallet-"));
  const store = new WalletStore(path.join(dir, "wallets.json"));
  const user = store.ensureUser("123", { name: "Test Player" });
  assert.equal(user.main, 10000);
  assert.equal(store.balances("123").main, 10000);
});

test("existing player receives the starting balance only once", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bestbingo-wallet-"));
  const file = path.join(dir, "wallets.json");
  fs.writeFileSync(file, JSON.stringify({ users: { 123: { id:"123", name:"Test", main:250, play:0, history:[] } }, requests: [] }));
  const store = new WalletStore(file);
  assert.equal(store.balances("123").main, 10250);
  assert.equal(store.ensureUser("123").main, 10250);
});
