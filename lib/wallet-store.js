const fs = require("fs");
const path = require("path");

class WalletStore {
  constructor(filePath, startingBalance = 10000) {
    this.filePath = filePath;
    this.startingBalance = startingBalance;
    this.data = { users: {}, requests: [] };
    this.load();
    this.save();
  }

  load() {
    try {
      this.data = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
    } catch {
      this.data = { users: {}, requests: [] };
    }
  }

  save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(this.data, null, 2));
    fs.renameSync(temporary, this.filePath);
  }

  ensureUser(id, profile = {}) {
    const key = String(id);
    if (!this.data.users[key]) {
      this.data.users[key] = {
        id: key,
        name: profile.name || "Player",
        username: profile.username || null,
        main: this.startingBalance,
        play: 0,
        history: [],
        startingBalanceAwarded: true,
      };
      this.data.users[key].history.push({
        type: "starting_balance",
        amount: this.startingBalance,
        walletKind: "main",
        balanceAfter: this.startingBalance,
        note: "Welcome bonus",
        at: Date.now(),
      });
      this.save();
    } else if (!this.data.users[key].startingBalanceAwarded) {
      this.data.users[key].main = (this.data.users[key].main || 0) + this.startingBalance;
      this.data.users[key].startingBalanceAwarded = true;
      this.data.users[key].history = this.data.users[key].history || [];
      this.data.users[key].history.unshift({
        type: "starting_balance",
        amount: this.startingBalance,
        walletKind: "main",
        balanceAfter: this.data.users[key].main,
        note: "Welcome bonus",
        at: Date.now(),
      });
      this.save();
    }
    if (profile.name) this.data.users[key].name = profile.name;
    if (profile.username) this.data.users[key].username = profile.username;
    return this.data.users[key];
  }

  balances(id) {
    const user = this.ensureUser(id);
    return { main: user.main, play: user.play };
  }

  post(id, kind, delta, type, note = "") {
    const user = this.ensureUser(id);
    if (!["main", "play"].includes(kind)) throw new Error("Invalid wallet");
    const next = user[kind] + delta;
    if (next < 0) throw new Error("Not enough balance");
    user[kind] = next;
    user.history.unshift({
      type,
      amount: delta,
      walletKind: kind,
      balanceAfter: next,
      note,
      at: Date.now(),
    });
    user.history = user.history.slice(0, 50);
    this.save();
    return next;
  }

  createRequest(id, kind, amount, detail) {
    const user = this.ensureUser(id);
    const pending = this.data.requests.filter((item) => item.userId === String(id) && item.status === "pending").length;
    if (pending >= 5) throw new Error("Wait for your pending requests to be reviewed.");
    if (kind === "withdraw") {
      if (amount > user.main) throw new Error("You can only withdraw from your Main wallet.");
      this.post(id, "main", -amount, "withdraw", "Withdrawal requested");
    }
    const request = {
      id: (this.data.requests.reduce((max, item) => Math.max(max, item.id), 0) + 1),
      userId: String(id),
      kind,
      amount,
      detail: String(detail || "").trim(),
      status: "pending",
      at: Date.now(),
    };
    this.data.requests.unshift(request);
    this.save();
    return request;
  }

  resolveRequest(id, approved) {
    const request = this.data.requests.find((item) => item.id === Number(id));
    if (!request) throw new Error("Request not found");
    if (request.status !== "pending") throw new Error("Request already resolved");
    if (request.kind === "deposit" && approved) {
      this.post(request.userId, "main", request.amount, "deposit", "Deposit approved");
    } else if (request.kind === "withdraw" && !approved) {
      this.post(request.userId, "main", request.amount, "refund", "Withdrawal rejected");
    }
    request.status = approved ? "approved" : "rejected";
    request.resolvedAt = Date.now();
    this.save();
    return request;
  }

  transfer(fromId, toUsername, amount) {
    const sender = this.ensureUser(fromId);
    if (amount > sender.main) throw new Error("You can only transfer from your Main wallet.");
    const clean = String(toUsername).replace(/^@/, "").trim();
    const recipientEntry = Object.values(this.data.users).find((user) => user.username === clean);
    if (!recipientEntry) throw new Error(`User @${clean} not found.`);
    if (recipientEntry.id === String(fromId)) throw new Error("Cannot transfer to yourself.");
    this.post(fromId, "main", -amount, "transfer_out", `To @${clean}`);
    this.post(recipientEntry.id, "play", amount, "transfer_in", `From ${sender.name}`);
    return recipientEntry;
  }
}

module.exports = { WalletStore };
