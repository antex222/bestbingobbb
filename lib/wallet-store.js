const fs = require("fs");
const path = require("path");

class WalletStore {
  constructor(filePath, startingBalance = 10000) {
    this.filePath = filePath;
    this.startingBalance = startingBalance;
    this.data = { users: {}, requests: [], settings: {} };
    this.load();
    this.save();
  }

  load() {
    try {
      this.data = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw new Error(
          `Could not load wallet ledger ${this.filePath}: ${error.message}`,
          { cause: error }
        );
      }

      this.data = { users: {}, requests: [], settings: {} };
    }

    if (
      !this.data ||
      typeof this.data !== "object" ||
      Array.isArray(this.data)
    ) {
      throw new Error(
        `Wallet ledger ${this.filePath} has an invalid structure.`
      );
    }

    this.data.users ||= {};
    this.data.requests ||= [];
    this.data.settings ||= {};

    if (
      typeof this.data.users !== "object" ||
      Array.isArray(this.data.users) ||
      !Array.isArray(this.data.requests) ||
      typeof this.data.settings !== "object" ||
      Array.isArray(this.data.settings)
    ) {
      throw new Error(
        `Wallet ledger ${this.filePath} has an invalid structure.`
      );
    }
  }

  save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });

    const temporary = `${this.filePath}.tmp`;

    fs.writeFileSync(
      temporary,
      JSON.stringify(this.data, null, 2)
    );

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
      this.data.users[key].main =
        (this.data.users[key].main || 0) +
        this.startingBalance;

      this.data.users[key].startingBalanceAwarded = true;
      this.data.users[key].history =
        this.data.users[key].history || [];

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

    if (profile.name) {
      this.data.users[key].name = profile.name;
    }

    if (profile.username) {
      this.data.users[key].username = profile.username;
    }

    return this.data.users[key];
  }

  getUser(id) {
    return this.data.users[String(id)] || null;
  }

  findUser(target) {
    const query = String(target || "").trim();

    if (!query) return null;

    const byId = this.getUser(query);

    if (byId) return byId;

    const username = query
      .replace(/^@/, "")
      .toLower();

    const digits = query.replace(/[^\d+]/g, "");

    return Object.values(this.data.users).find((user) =>
      user.username?.toLowerCase() === username ||
      (
        digits &&
        user.phone &&
        user.phone.replace(/[^\d+]/g, "") === digits
      )
    ) || null;
  }

  register(
    id,
    profile,
    phone,
    {
      signupBonus = 2000,
      referralBonus = 0,
      referrerId = null,
    } = {}
  ) {
    const key = String(id);
    const cleanPhone = String(phone || "").trim();

    if (!cleanPhone) {
      throw new Error("A phone number is required.");
    }

    const existing = Object.values(this.data.users).find(
      (user) =>
        user.id !== key &&
        user.phone &&
        user.phone.replace(/[^\d+]/g, "") ===
          cleanPhone.replace(/[^\d+]/g, "")
    );

    if (existing) {
      throw new Error(
        "That phone number is already registered."
      );
    }

    if (
      !Number.isSafeInteger(signupBonus) ||
      signupBonus < 0 ||
      !Number.isSafeInteger(referralBonus) ||
      referralBonus < 0
    ) {
      throw new Error(
        "Registration reward configuration is invalid."
      );
    }

    const user = this.ensureUser(key, profile);

    if (user.registeredAt) {
      return {
        user,
        created: false,
        referrer: null,
      };
    }

    const referrer =
      referrerId && String(referrerId) !== key
        ? this.getUser(referrerId)
        : null;

    const eligibleReferrer =
      referrer?.registeredAt
        ? referrer
        : null;

    if (
      !Number.isSafeInteger(user.play + signupBonus) ||
      (
        eligibleReferrer &&
        referralBonus > 0 &&
        !Number.isSafeInteger(
          eligibleReferrer.play + referralBonus
        )
      )
    ) {
      throw new Error(
        "Registration reward exceeds the supported wallet limit."
      );
    }

    user.phone = cleanPhone;
    user.registeredAt = Date.now();
    user.telegramId = key;

    if (eligibleReferrer) {
      user.referredBy = eligibleReferrer.id;
    }

    if (signupBonus > 0) {
      this._post(
        user,
        "play",
        signupBonus,
        "signup_bonus",
        "Signup gift"
      );
    }

    if (eligibleReferrer && referralBonus > 0) {
      this._post(
        eligibleReferrer,
        "play",
        referralBonus,
        "referral_bonus",
        `Referral reward for ${user.name}`
      );

      eligibleReferrer.referralEarnings =
        (eligibleReferrer.referralEarnings || 0) +
        referralBonus;
    }

    this.save();

    return {
      user,
      created: true,
      referrer: eligibleReferrer,
    };
  }

  balances(id) {
    const user = this.ensureUser(id);

    return {
      main: user.main,
      play: user.play,
    };
  }

  _post(user, kind, delta, type, note = "") {
    if (!["main", "play"].includes(kind)) {
      throw new Error("Invalid wallet");
    }

    if (!Number.isSafeInteger(delta)) {
      throw new Error(
        "Wallet amount must be a whole number of cents."
      );
    }

    const next = user[kind] + delta;

    if (next < 0) {
      throw new Error("Not enough balance");
    }

    if (!Number.isSafeInteger(next)) {
      throw new Error(
        "Wallet balance exceeds the supported limit."
      );
    }

    user[kind] = next;
    user.history ||= [];

    user.history.unshift({
      type,
      amount: delta,
      walletKind: kind,
      balanceAfter: next,
      note,
      at: Date.now(),
    });

    user.history = user.history.slice(0, 50);

    return next;
  }

  post(id, kind, delta, type, note = "") {
    const user = this.ensureUser(id);

    const next = this._post(
      user,
      kind,
      delta,
      type,
      note
    );

    this.save();

    return next;
  }

  createRequest(
    id,
    kind,
    amount,
    detail,
    { minimumWithdrawal = 0 } = {}
  ) {
    const user = this.ensureUser(id);

    if (
      !Number.isSafeInteger(amount) ||
      amount <= 0
    ) {
      throw new Error(
        "Enter a valid request amount."
      );
    }

    const cleanDetail = String(detail || "").trim();

    if (!cleanDetail) {
      throw new Error(
        "Request details are required."
      );
    }

    const pending = this.data.requests.filter(
      (item) =>
        item.userId === String(id) &&
        item.status === "pending"
    ).length;

    if (pending >= 5) {
      throw new Error(
        "Wait for your pending requests to be reviewed."
      );
    }

    if (kind === "withdraw") {
      if (amount < minimumWithdrawal) {
        throw new Error(
          `The minimum withdrawal is ${
            (minimumWithdrawal / 100).toFixed(2)
          } ETB.`
        );
      }

      if (amount > user.main) {
        throw new Error(
          "You can only withdraw from your Main wallet."
        );
      }
    } else if (kind !== "deposit") {
      throw new Error(
        "Invalid request type."
      );
    }

    const request = {
      id: (
        this.data.requests.reduce(
          (max, item) =>
            Math.max(max, item.id),
          0
        ) + 1
      ),
      userId: String(id),
      kind,
      amount,
      detail: cleanDetail,
      status: "pending",
      at: Date.now(),
    };

    if (kind === "withdraw") {
      this._post(
        user,
        "main",
        -amount,
        "withdraw",
        `Withdrawal request #${request.id}`
      );
    }

    this.data.requests.unshift(request);
    this.save();

    return request;
  }

  resolveRequest(id, approved) {
    const request = this.data.requests.find(
      (item) =>
        item.id === Number(id)
    );

    if (!request) {
      throw new Error("Request not found");
    }

    if (request.status !== "pending") {
      throw new Error(
        "Request already resolved"
      );
    }

    const user =
      this.getUser(request.userId);

    if (!user) {
      throw new Error(
        "Request owner not found"
      );
    }

    if (
      request.kind === "deposit" &&
      approved
    ) {
      this._post(
        user,
        "main",
        request.amount,
        "deposit",
        `Deposit request #${request.id} approved`
      );
    } else if (
      request.kind === "withdraw" &&
      !approved
    ) {
      this._post(
        user,
        "main",
        request.amount,
        "refund",
        `Withdrawal request #${request.id} rejected`
      );
    }

    request.status =
      approved
        ? "approved"
        : "rejected";

    request.resolvedAt = Date.now();

    this.save();

    return request;
  }

  transfer(
    fromId,
    recipientTarget,
    amount
  ) {
    const sender =
      this.ensureUser(fromId);

    if (
      !Number.isSafeInteger(amount) ||
      amount <= 0
    ) {
      throw new Error(
        "Enter a valid transfer amount."
      );
    }

    if (amount > sender.main) {
      throw new Error(
        "You can only transfer from your Main wallet."
      );
    }

    const recipientEntry =
      this.findUser(recipientTarget);

    if (!recipientEntry?.registeredAt) {
      throw new Error(
        "That recipient is not registered."
      );
    }

    if (
      recipientEntry.id === String(fromId)
    ) {
      throw new Error(
        "Cannot transfer to yourself."
      );
    }

    if (
      !Number.isSafeInteger(
        sender.main - amount
      ) ||
      !Number.isSafeInteger(
        recipientEntry.play + amount
      )
    ) {
      throw new Error(
        "Transfer exceeds the supported wallet limit."
      );
    }

    this._post(
      sender,
      "main",
      -amount,
      "transfer_out",
      `To ${recipientEntry.name}`
    );

    this._post(
      recipientEntry,
      "play",
      amount,
      "transfer_in",
      `From ${sender.name}`
    );

    this.save();

    return recipientEntry;
  }

  adjust(
    id,
    kind,
    amount,
    note = "Admin adjustment"
  ) {
    const user = this.getUser(id);

    if (!user) {
      throw new Error("User not found.");
    }

    if (
      !Number.isSafeInteger(amount) ||
      amount === 0
    ) {
      throw new Error(
        "Enter a non-zero amount in cents."
      );
    }

    this._post(
      user,
      kind,
      amount,
      "admin_adjustment",
      note
    );

    this.save();

    return user;
  }

  setSetting(key, value) {
    this.data.settings[key] = value;
    this.save();
  }

  stats() {
    const users =
      Object.values(this.data.users);

    const activeSince =
      Date.now() -
      30 * 24 * 60 * 60 * 1000;

    return {
      users: users.length,

      verified: users.filter(
        (user) =>
          user.registeredAt
      ).length,

      active: users.filter(
        (user) =>
          user.history?.some(
            (entry) =>
              entry.at >= activeSince
          )
      ).length,

      mainBalance: users.reduce(
        (sum, user) =>
          sum + (user.main || 0),
        0
      ),

      playBalance: users.reduce(
        (sum, user) =>
          sum + (user.play || 0),
        0
      ),

      pendingDeposits:
        this.data.requests.filter(
          (item) =>
            item.status === "pending" &&
            item.kind === "deposit"
        ).length,

      pendingWithdrawals:
        this.data.requests.filter(
          (item) =>
            item.status === "pending" &&
            item.kind === "withdraw"
        ).length,
    };
  }

  referralStats(id) {
    const user =
      this.getUser(id);

    const referrals =
      Object.values(this.data.users).filter(
        (entry) =>
          entry.referredBy === String(id)
      );

    const earnings =
      user?.referralEarnings ??
      (
        user?.history
          ?.filter(
            (entry) =>
              entry.type === "referral_bonus"
          )
          .reduce(
            (sum, entry) =>
              sum + entry.amount,
            0
          ) || 0
      );

    return {
      referrals,
      earnings,
    };
  }
}

module.exports = { WalletStore };