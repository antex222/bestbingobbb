const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { WalletStore } = require("../lib/wallet-store");

test("new player receives 100 ETB in the Main wallet", () => {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "bestbingo-wallet-")
  );

  const store = new WalletStore(
    path.join(dir, "wallets.json")
  );

  const user = store.ensureUser("123", {
    name: "Test Player",
  });

  assert.equal(user.main, 10000);
  assert.equal(store.balances("123").main, 10000);
});

test("existing player receives the starting balance only once", () => {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "bestbingo-wallet-")
  );

  const file = path.join(dir, "wallets.json");

  fs.writeFileSync(
    file,
    JSON.stringify({
      users: {
        123: {
          id: "123",
          name: "Test",
          main: 250,
          play: 0,
          history: [],
        },
      },
      requests: [],
    })
  );

  const store = new WalletStore(file);

  assert.equal(store.balances("123").main, 10250);
  assert.equal(store.ensureUser("123").main, 10250);
});

test("phone registration awards the Play Wallet gift once and records identity", () => {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "bestbingo-register-")
  );

  const file = path.join(dir, "wallets.json");

  const store = new WalletStore(file, 0);

  const registration = store.register(
    "123",
    {
      name: "Test Player",
      username: "test",
    },
    "+251912345678",
    { signupBonus: 2000 }
  );

  assert.equal(registration.created, true);
  assert.equal(registration.user.telegram_id, "123");
  assert.equal(registration.user.is_registered, true);
  assert.equal(registration.user.is_phone_verified, true);
  assert.equal(registration.user.phone_number, "+251912345678");
  assert.ok(registration.user.verified_at);
  assert.equal(store.isRegistered("123"), true);
  assert.equal(registration.user.telegramId, "123");
  assert.equal(registration.user.phone, "+251912345678");
  assert.ok(registration.user.registeredAt);
  assert.equal(registration.user.play, 2000);
  assert.equal(registration.user.history[0].type, "signup_bonus");

  assert.equal(
    store.register(
      "123",
      { name: "Updated Player" },
      "+251900000000",
      { signupBonus: 2000 }
    ).created,
    false
  );

  assert.equal(store.getUser("123").phone_number, "+251912345678");
  assert.equal(store.getUser("123").play, 2000);

  const reloaded = new WalletStore(file, 0);

  assert.equal(
    reloaded.getUser("123").phone,
    "+251912345678"
  );
  assert.equal(reloaded.getUser("123").telegram_id, "123");
  assert.equal(reloaded.isRegistered("123"), true);
  assert.equal(
    reloaded.getUser("123").verified_at,
    registration.user.verified_at
  );

  assert.equal(
    reloaded.getUser("123").play,
    2000
  );
});

test("legacy verified registrations migrate to persistent Telegram verification fields", () => {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "bestbingo-legacy-register-")
  );
  const file = path.join(dir, "wallets.json");
  const verifiedAt = 1700000000000;

  fs.writeFileSync(file, JSON.stringify({
    users: {
      "123": {
        id: "123",
        name: "Existing Player",
        phone: "+251912345678",
        registeredAt: verifiedAt,
        main: 10000,
        play: 0,
        history: [],
      },
    },
    requests: [],
    settings: {},
  }));

  const migrated = new WalletStore(file, 0);
  const user = migrated.getUser("123");
  const reopened = new WalletStore(file, 0);

  assert.equal(user.telegram_id, "123");
  assert.equal(user.is_registered, true);
  assert.equal(user.is_phone_verified, true);
  assert.equal(user.phone_number, "+251912345678");
  assert.equal(user.verified_at, verifiedAt);
  assert.equal(reopened.isRegistered("123"), true);
});

test("registration rejects duplicate phone numbers and records referral rewards", () => {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "bestbingo-referral-")
  );

  const store = new WalletStore(
    path.join(dir, "wallets.json"),
    0
  );

  store.register(
    "100",
    { name: "Referrer" },
    "0911111111",
    { signupBonus: 0 }
  );

  const referred = store.register(
    "200",
    { name: "Referred" },
    "0922222222",
    {
      signupBonus: 2000,
      referralBonus: 500,
      referrerId: "100",
    }
  );

  assert.equal(referred.user.referredBy, "100");
  assert.equal(store.getUser("100").play, 500);

  assert.deepEqual(
    store.referralStats("100"),
    {
      referrals: 1,
      earnings: 500,
    }
  );

  assert.throws(
    () =>
      store.register(
        "300",
        { name: "Duplicate" },
        "0911111111"
      ),
    /already registered/
  );
});

test("withdrawal requests reserve funds and rejection refunds exactly once", () => {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "bestbingo-withdraw-")
  );

  const store = new WalletStore(
    path.join(dir, "wallets.json"),
    10000
  );

  store.register(
    "123",
    { name: "Test" },
    "0912345678",
    { signupBonus: 0 }
  );

  const request = store.createRequest(
    "123",
    "withdraw",
    3000,
    "0912345678",
    { minimumWithdrawal: 1000 }
  );

  assert.equal(store.getUser("123").main, 7000);

  assert.throws(
    () =>
      store.createRequest(
        "123",
        "withdraw",
        500,
        "0912345678",
        { minimumWithdrawal: 1000 }
      ),
    /minimum withdrawal/
  );

  store.resolveRequest(request.id, false);

  assert.equal(store.getUser("123").main, 10000);
  assert.equal(
    store.getUser("123").history[0].type,
    "refund"
  );

  assert.throws(
    () => store.resolveRequest(request.id, false),
    /already resolved/
  );

  assert.equal(store.getUser("123").main, 10000);
});

test("deposit approvals and transfers update both wallets in one ledger operation", () => {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "bestbingo-ledger-")
  );

  const store = new WalletStore(
    path.join(dir, "wallets.json"),
    0
  );

  store.register(
    "123",
    {
      name: "Sender",
      username: "sender",
    },
    "+251911111111",
    { signupBonus: 0 }
  );

  store.register(
    "456",
    {
      name: "Recipient",
      username: "recipient",
    },
    "+251922222222",
    { signupBonus: 0 }
  );

  const deposit = store.createRequest(
    "123",
    "deposit",
    5000,
    "TXN-1"
  );

  store.resolveRequest(deposit.id, true);

  store.transfer(
    "123",
    "+251922222222",
    1200
  );

  assert.equal(store.getUser("123").main, 3800);
  assert.equal(store.getUser("456").play, 1200);

  assert.throws(
    () =>
      store.transfer(
        "123",
        "recipient",
        5000
      ),
    /Main wallet/
  );

  assert.equal(store.getUser("123").main, 3800);
  assert.equal(store.getUser("456").play, 1200);
});

test("admin wallet adjustments are audited and cannot make balances negative", () => {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "bestbingo-adjust-")
  );

  const store = new WalletStore(
    path.join(dir, "wallets.json"),
    0
  );

  store.register(
    "123",
    { name: "Test" },
    "0912345678",
    { signupBonus: 0 }
  );

  store.adjust(
    "123",
    "play",
    2500,
    "manual admin credit"
  );

  assert.equal(store.getUser("123").play, 2500);
  assert.equal(
    store.getUser("123").history[0].note,
    "manual admin credit"
  );

  assert.throws(
    () =>
      store.adjust(
        "123",
        "play",
        -3000
      ),
    /Not enough balance/
  );

  assert.equal(store.getUser("123").play, 2500);
});

test("wallet store refuses to overwrite a malformed ledger", () => {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "bestbingo-corrupt-wallet-")
  );

  const file = path.join(dir, "wallets.json");

  fs.writeFileSync(file, "{ invalid");

  assert.throws(
    () =>
      new WalletStore(file),
    /Could not load wallet ledger/
  );

  assert.equal(
    fs.readFileSync(file, "utf8"),
    "{ invalid"
  );
});

test("admin profile and round summaries persist in the wallet ledger", () => {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "bestbingo-admin-summary-")
  );
  const file = path.join(dir, "wallets.json");
  const store = new WalletStore(file, 0);
  const user = store.ensureUser("123", {
    name: "Test Player",
    username: "anteneh",
  });

  store.touchUser(user.id, 1000);
  store.setUserBanned(user.id, true);
  store.recordRound({
    id: "round-1",
    gameId: "BB000001",
    status: "finished",
    startedAt: 900,
    endedAt: 1100,
    players: [{ id: user.id, name: user.name }],
    winners: [{ id: user.id, name: user.name, prizeCents: 900 }],
    prizeCents: 900,
    houseTakeCents: 100,
  });

  const reloaded = new WalletStore(file, 0);
  const savedUser = reloaded.findUser("@ANTENEH");

  assert.equal(savedUser.lastSeenAt, 1000);
  assert.equal(savedUser.isBanned, true);
  assert.equal(reloaded.data.roundStats.roundsPlayed, 1);
  assert.equal(reloaded.data.roundStats.houseTakeCents, 100);
  assert.deepEqual(reloaded.data.roundStats.users[user.id], {
    played: 1,
    wins: 1,
  });
  assert.equal(reloaded.data.rounds[0].gameId, "BB000001");
});