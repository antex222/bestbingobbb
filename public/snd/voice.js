(function () {
  let muted = localStorage.getItem("bestbingo-sound") === "off";
  let activeAudio = null;
  let audioContext = null;

  function playAudio(url) {
    return new Promise((resolve) => {
      let audio;
      try {
        audio = new Audio(url);
      } catch {
        resolve(false);
        return;
      }
      let started = false;
      let settled = false;
      activeAudio = audio;
      audio.preload = "auto";
      const finish = (success) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (activeAudio === audio && !success) activeAudio = null;
        resolve(success);
      };
      const timeout = setTimeout(() => {
        if (!started) {
          audio.pause();
          audio.src = "";
          finish(false);
        }
      }, 8000);
      audio.onplaying = () => {
        started = true;
        finish(true);
      };
      audio.onended = () => finish(true);
      audio.onerror = () => finish(false);
      try {
        const result = audio.play();
        if (result && typeof result.catch === "function") {
          result.catch(() => finish(false));
        }
      } catch {
        finish(false);
      }
    });
  }

  function speak(text) {
    if (!("speechSynthesis" in window) || !("SpeechSynthesisUtterance" in window)) return;
    window.speechSynthesis.cancel();
    try {
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = "am-ET";
      utterance.rate = 0.82;
      window.speechSynthesis.speak(utterance);
    } catch (error) {
      console.warn("Amharic speech playback is unavailable:", error);
    }
  }

  async function play(text, file) {
    if (muted) return;
    if (await playAudio(`/snd/calls/${file}`)) return;
    const tts = new URL("https://translate.google.com/translate_tts");
    tts.searchParams.set("ie", "UTF-8");
    tts.searchParams.set("client", "tw-ob");
    tts.searchParams.set("tl", "am");
    tts.searchParams.set("q", text);
    if (await playAudio(tts.href)) return;
    speak(text);
  }

  window.bestBingoVoice = {
    playBall(number) {
      if (muted) return Promise.resolve(false);
      return playAudio(`/snd/calls/${number}.mp3`).then((played) => {
        if (!played) console.warn(`Human call recording ${number}.mp3 is unavailable.`);
        return played;
      });
    },
    playStart() {
      return play("ጨዋታው ተጀምሯል", "start.mp3");
    },
    playBingo() {
      return play("ቢንጎ አሸንፈዋል", "bingo.mp3");
    },
    toggle() {
      muted = !muted;
      localStorage.setItem("bestbingo-sound", muted ? "off" : "on");
      if (muted) {
        if (activeAudio) activeAudio.pause();
        window.speechSynthesis?.cancel();
      }
      return !muted;
    },
    enabled() {
      return !muted;
    },
    unlock() {
      if (!window.AudioContext && !window.webkitAudioContext) return;
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      audioContext ||= new AudioContextClass();
      if (audioContext.state === "suspended") audioContext.resume().catch(() => {});
    },
  };
})();
