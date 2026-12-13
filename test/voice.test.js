const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadVoice({ AudioClass, utterances, storage = new Map() }) {
  class Utterance {
    constructor(text) { this.text = text; }
  }
  const speechSynthesis = {
    cancel() {},
    speak(utterance) { utterances.push(utterance); },
  };
  const window = {
    speechSynthesis,
    SpeechSynthesisUtterance: Utterance,
  };
  const context = {
    Audio: AudioClass,
    SpeechSynthesisUtterance: Utterance,
    URL,
    window,
    localStorage: {
      getItem(key) { return storage.get(key) || null; },
      setItem(key, value) { storage.set(key, value); },
    },
    setTimeout,
    clearTimeout,
    console,
  };
  const source = fs.readFileSync(path.join(__dirname, "../public/snd/voice.js"), "utf8");
  vm.runInNewContext(source, context);
  return window.bestBingoVoice;
}

test("ball announcements play only the matching human recording", async () => {
  const requests = [];
  const utterances = [];
  class PlayingAudio {
    constructor(url) { requests.push(url); }
    play() {
      this.onplaying();
      return Promise.resolve();
    }
    pause() {}
  }
  const voice = loadVoice({ AudioClass: PlayingAudio, utterances });

  await voice.playBall(33);

  assert.deepEqual(requests, ["/snd/calls/33.mp3"]);
  assert.deepEqual(utterances, []);
});

test("ball announcements do not use a generated voice when the human clip is missing", async () => {
  const requests = [];
  const utterances = [];
  class MissingAudio {
    constructor(url) { requests.push(url); }
    play() { return Promise.reject(new Error("missing recording")); }
    pause() {}
  }
  const voice = loadVoice({ AudioClass: MissingAudio, utterances });
  const previousWarn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(await voice.playBall(33), false);
  } finally {
    console.warn = previousWarn;
  }
  assert.deepEqual(requests, ["/snd/calls/33.mp3"]);
  assert.deepEqual(utterances, []);
});
