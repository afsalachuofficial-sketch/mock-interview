/* The live interview call: Gemini Live (WebSocket), OpenAI Realtime (WebRTC),
   or backup voice mode (browser speech + text model). The real API key never
   reaches the browser; the server hands out short-lived tokens. */
import { api, tz, track, reportError } from "./api.js";
import { $, esc, sleep, fmtTime } from "./ui.js";
import { roundLabel } from "./scoring.js";

const todayText = () => new Date().toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" });

function bytesToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function base64ToBytes(b64) {
  const bin = atob(b64), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function setStatus(kind, text) {
  $("status-dot").className = "dot " + kind;
  $("status-text").textContent = text;
}

/* ---------- audio contexts ----------
   iPhone Safari only lets audio start from a tap. The tap handler calls primeAudio() before any await, and the
   call then uses these already-running contexts instead of creating new ones after the mic prompt (when the tap no longer counts). */
let primed = [];
export function primeAudio() {
  closePrimed();
  for (let i = 0; i < 3; i++) {
    try { const c = new AudioContext(); c.resume().catch(() => {}); primed.push(c); } catch { /* the call falls back to creating its own */ }
  }
}
function takeCtx() {
  const c = primed.find((x) => x.state !== "closed");
  if (c) { primed = primed.filter((x) => x !== c); return c; }
  return new AudioContext();
}
function closePrimed() { for (const c of primed) { try { c.close(); } catch { /* ignore */ } } primed = []; }

/* ---------- voice level meter (works for every engine) ---------- */
class VoiceMeter {
  constructor(stream) {
    this.ctx = takeCtx();
    this.an = this.ctx.createAnalyser();
    this.an.fftSize = 1024;
    this.ctx.createMediaStreamSource(stream).connect(this.an);
    this.data = new Float32Array(this.an.fftSize);
  }
  level() {
    this.an.getFloatTimeDomainData(this.data);
    let s = 0; for (let i = 0; i < this.data.length; i++) s += this.data[i] * this.data[i];
    return Math.sqrt(s / this.data.length);
  }
  close() { try { this.ctx.close(); } catch { /* ignore */ } }
}

/* =====================================================================
   Session: shared by all engines
   ===================================================================== */
export class CallSession {
  constructor({ C, info, cameraOn, userName, devices, onEnded }) {
    Object.assign(this, { C, cameraOn, userName, devices, onEnded });
    this.callType = info.callType;
    this.id = info.id; this.length = info.length; this.round = info.round; this.family = info.family; this.interviewer = info.interviewer || "Interviewer";
    this.transcript = info.transcript || []; this.events = info.events || [];
    this.mode = "live"; this.ended = false; this.dirty = false; this.snapsKept = 0;
    this.txSent = 0; this.saving = false; // txSent: turns the server has confirmed (the last one is always sent again, it may have grown)
    this.title = `${info.company} · ${info.roundLabel}`;
    this.preferProvider = info.provider || null;
    this.forceBackup = !!info.forceBackup;
    this.gender = info.gender || "";
  }

  log(e) { this.events.push({ t: Date.now(), e: String(e).slice(0, 300) }); this.dirty = true; }

  addTranscript(role, text, startedAt) {
    if (!text) return;
    const now = Date.now();
    let last = this.transcript[this.transcript.length - 1];
    if (!last || last.role !== role) {
      last = { role, text: "", start: startedAt && startedAt < now ? startedAt : now, end: now };
      this.transcript.push(last);
    }
    last.text += (last.text && role === "candidate" && !/^\s/.test(text) && !/\s$/.test(last.text) ? " " : "") + text;
    last.end = now;
    this.dirty = true;
    this.renderCaptions();
  }
  renderCaptions() {
    const c = $("captions");
    c.innerHTML = this.transcript.slice(-6).map((t) => `<p><b>${t.role === "interviewer" ? esc(this.interviewer) : "You"}:</b> ${esc(t.text.trim())}</p>`).join("");
    c.scrollTop = c.scrollHeight;
  }

  async start() {
    $("call").classList.remove("hidden");
    document.body.style.overflow = "hidden";
    $("ai-name").textContent = this.interviewer;
    $("ai-avatar").textContent = (this.interviewer[0] || "I").toUpperCase();
    $("call-title").textContent = this.title;
    $("captions").innerHTML = "";
    $("self-initial").textContent = (this.userName || "You")[0].toUpperCase();
    setStatus("wait", "Starting your microphone…");
    const video = this.cameraOn ? { width: { ideal: 960 }, height: { ideal: 540 }, deviceId: this.devices.camera ? { exact: this.devices.camera } : undefined } : false;
    const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, deviceId: this.devices.mic ? { exact: this.devices.mic } : undefined };
    let camWhy = this.callType === "voice" ? "Voice only" : "Camera off";
    try {
      try { this.stream = await navigator.mediaDevices.getUserMedia({ video, audio }); }
      catch (e) {
        if (!video) throw e;
        // A blocked or busy camera shouldn't stop the interview: carry on with the mic.
        this.stream = await navigator.mediaDevices.getUserMedia({ audio });
        this.cameraOn = false;
        camWhy = e.name === "NotAllowedError" ? "Camera blocked" : "Camera unavailable";
        this.log("camera_failed: " + e.name);
      }
    } catch (e) {
      this.close();
      throw new Error(e.name === "NotAllowedError" ? "Your browser blocked the microphone. Allow microphone access (the icon in the address bar) and try again."
        : e.name === "NotFoundError" ? "No microphone found. Plug one in or pick another in the mic check." : "Couldn't open your microphone. Close other apps using it and try again.");
    }
    $("cam-why").textContent = camWhy;
    $("cam-off").classList.toggle("hidden", this.cameraOn);
    $("self-video").srcObject = this.cameraOn ? this.stream : null;
    this.meter = new VoiceMeter(this.stream);
    this.wireButtons();
    this.startClock();
    this.autosave = setInterval(() => this.save(), Math.max(3, this.C.call.autosaveEverySeconds) * 1000);
    window.addEventListener("beforeunload", this.onUnload = (e) => { if (!this.ended) { this.save(true); e.preventDefault(); e.returnValue = ""; } });
    // Phones: a locked screen or another tab pauses the page. Save what we have, keep the screen awake, and recover when the user is back.
    window.addEventListener("pagehide", this.onHide = () => { if (!this.ended) this.save(true); });
    document.addEventListener("visibilitychange", this.onVis = () => this.onVisibility());
    this.holdScreen();

    let live = null;
    if (!this.forceBackup) {
      try { live = await api(`/api/sessions/${this.id}/live`, { method: "POST", body: { provider: this.preferProvider, tz: tz() } }); }
      catch (e) { this.log("live token failed: " + e.code); live = { provider: null, error: e }; }
    }
    this.system = live && live.system;
    if (live && live.gender) this.gender = live.gender;
    try {
      if (live && live.provider === "gemini") { this.engine = new GeminiEngine(this, live); }
      else if (live && live.provider === "openai") { this.engine = new OpenAIEngine(this, live); }
      else throw new Error(live && live.error ? live.error.message : "No live voice provider set up");
      await this.engine.start();
    } catch (e) {
      this.log("live_failed: " + e.message);
      if (this.engine) { try { this.engine.stop(); } catch { /* ignore */ } }
      await this.switchToBackup(this.forceBackup ? "Starting voice mode…" : `Live voice couldn't start: ${e.message}. We switched to backup voice mode. It works, but it's slower and uses your browser's voice.`);
    }
    if (this.cameraOn) this.startSnapshots();
  }

  async holdScreen() {
    try { if (navigator.wakeLock && !this.ended && !(this.wake && !this.wake.released)) this.wake = await navigator.wakeLock.request("screen"); }
    catch { /* not supported or refused: the call still works */ }
  }
  resumeAudio() {
    const list = [this.meter && this.meter.ctx, this.engine && this.engine.inCtx, this.engine && this.engine.outCtx];
    for (const c of list) if (c && c.state !== "running" && c.state !== "closed") c.resume().catch(() => {});
  }
  onVisibility() {
    if (this.ended) return;
    if (document.hidden) { this.hiddenAt = Date.now(); this.log("page_hidden"); this.save(true); return; }
    this.log(`page_visible after ${Math.round((Date.now() - (this.hiddenAt || Date.now())) / 1000)}s`);
    this.holdScreen();
    this.resumeAudio();
    try { this.engine && this.engine.onVisible && this.engine.onVisible(); } catch { /* ignore */ }
  }

  async switchToBackup(reason) {
    if (this.ended) return;
    try { this.engine && this.engine.stop(); } catch { /* ignore */ }
    this.mode = "backup"; this.dirty = true;
    track("backup_mode");
    setStatus("wait", reason);
    await sleep(1200);
    this.engine = new BackupEngine(this);
    try { await this.engine.start(this.transcript.length > 0); }
    catch (e) { setStatus("down", e.message); reportError("backup_failed", e.message); }
  }

  wireButtons() {
    $("btn-captions").onclick = () => {
      const c = $("captions"); c.classList.toggle("hidden");
      $("btn-captions").textContent = c.classList.contains("hidden") ? "Show captions" : "Hide captions";
    };
    $("btn-mute").onclick = () => {
      this.muted = !this.muted;
      this.stream.getAudioTracks().forEach((t) => (t.enabled = !this.muted));
      $("btn-mute").textContent = this.muted ? "Unmute mic" : "Mute mic";
    };
    $("btn-end").onclick = () => { if (!this.ended) this.end("ended_by_candidate"); };
  }

  startClock() {
    const total = this.length * 60;
    const warnAt = total - Math.min(this.C.call.wrapUpWarningMinutes * 60, total * 0.3);
    const switches = [];
    if (this.round === "full") {
      let acc = 0;
      this.C.fullLoop.forEach((x, i) => { if (i > 0) switches.push({ at: acc, label: x.round, done: false }); acc += x.share * total; });
    }
    this.clockStart = Date.now();
    this.voiceStart = null; this.lastVoice = 0; this.cutInDone = false;
    this.clock = setInterval(() => {
      if (this.ended) return;
      const el = (Date.now() - this.clockStart) / 1000;
      $("timer").textContent = fmtTime(el) + " / " + fmtTime(total);
      const eng = this.engine;
      if (!eng) return;
      for (const sw of switches) if (!sw.done && el >= sw.at) { sw.done = true; eng.note(`[Time check: move on to the next round now (${roundLabel(this.C, this.family, sw.label)}). At the next natural pause, hand over and continue as the new interviewer. ${sw.label === "skills" ? "Technical and job-knowledge questions belong in this round." : "No technical or job-knowledge questions in this round."}]`, false); }
      if (!this.warned && el >= warnAt) { this.warned = true; eng.note(`[Time check: about ${Math.max(1, Math.round((total - el) / 60))} minutes left. Finish the current topic, ask if they have any questions, then close.]`, false); }
      if (!this.timeUp && el >= total) {
        this.timeUp = true;
        eng.note(`[Time is up. Close the interview now in one or two sentences, the way a real interviewer would. Do not ask more questions.]`, true);
        this.closeDeadline = Date.now() + 40000;
      }
      if (this.closeDeadline && Date.now() > this.closeDeadline) this.end("time_up");
      // Cut in when the candidate has been answering too long.
      const playing = eng.isPlaying();
      const now = Date.now();
      if (!this.muted && !playing && this.meter.level() > this.C.call.voiceLevel) {
        if (!this.voiceStart || now - this.lastVoice > this.C.call.answerGapSeconds * 1000) { this.voiceStart = now; this.cutInDone = false; }
        this.lastVoice = now;
      }
      if (playing) this.voiceStart = null;
      const talking = this.voiceStart && now - this.lastVoice < 2500;
      if (eng.canInterrupt && talking && !this.cutInDone && (now - this.voiceStart) / 1000 > this.C.call.cutInAfterSeconds) {
        this.cutInDone = true;
        eng.note(`[The candidate has been answering for over ${this.C.call.cutInAfterSeconds} seconds. Cut in now, politely but firmly, and redirect with a sharper follow-up.]`, true);
      }
      $("ai-avatar").classList.toggle("speaking", playing);
      eng.tick && eng.tick();
    }, 500);
  }

  grabFrame(width, quality) {
    const v = $("self-video");
    if (!v.videoWidth) return null;
    const c = document.createElement("canvas");
    c.width = width; c.height = Math.round(width * v.videoHeight / v.videoWidth);
    c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", quality);
  }
  startSnapshots() {
    const C = this.C.call;
    const every = Math.max(1, C.cameraFrameEverySeconds) * 1000;
    const keepEvery = Math.max(20, (this.length * 60) / Math.max(1, C.reportSnapshots)) * 1000;
    let lastKeep = Date.now() - keepEvery + 15000;
    this.snapTimer = setInterval(() => {
      if (this.ended) return;
      if (this.engine && this.engine.sendFrame) { const f = this.grabFrame(C.cameraFrameWidth, C.cameraJpegQuality); if (f) this.engine.sendFrame(f); }
      if (Date.now() - lastKeep >= keepEvery && this.snapsKept < C.reportSnapshots) {
        const small = this.grabFrame(320, 0.6);
        if (small) { lastKeep = Date.now(); this.snapsKept++; api(`/api/sessions/${this.id}/snapshot`, { method: "POST", body: { dataUrl: small } }).catch(() => {}); }
      }
    }, every);
  }

  turns() {
    return this.transcript.map((t) => ({ role: t.role, text: t.text.trim(), start: t.start, end: t.end })).filter((t) => t.text);
  }
  /* full: whole transcript (final save). Otherwise only turns from txSent on, and the server keeps the earlier ones. */
  payload(full) {
    const all = this.turns();
    const from = full ? 0 : Math.min(this.txSent, all.length);
    const p = { transcript: all.slice(from), events: this.events.slice(-300), mode: this.mode };
    if (!full) p.transcriptFrom = from;
    return { p, count: all.length };
  }
  async save(beacon) {
    if (!this.dirty || (this.saving && !beacon)) return;
    this.dirty = false;
    const { p: body, count } = this.payload(false);
    if (beacon) {
      // Best effort on page close. fetch keepalive keeps our CSRF header. No confirmation, so txSent does not move.
      try { fetch(`/api/sessions/${this.id}`, { method: "PATCH", keepalive: true, credentials: "same-origin", headers: { "Content-Type": "application/json", "X-Requested-With": "mi" }, body: JSON.stringify(body) }); } catch { /* ignore */ }
      return;
    }
    this.saving = true;
    try {
      await api(`/api/sessions/${this.id}`, { method: "PATCH", body });
      this.txSent = Math.max(0, count - 1); // confirmed; the newest turn may still grow, so it goes again next time
    } catch (e) {
      this.dirty = true;
      if (/out of step|transcript_gap/i.test(String(e && (e.code || e.message)))) this.txSent = 0; // server is behind: resend everything
    } finally { this.saving = false; }
  }

  async end(why) {
    if (this.ended) return;
    this.ended = true; this.log("end: " + why);
    this.close();
    const body = { ...this.payload(true).p, ended: true }; // scoreSession() claims "scoring" right after
    for (let i = 0; i < 3; i++) {
      try { await api(`/api/sessions/${this.id}`, { method: "PATCH", body }); break; }
      catch (e) { if (i === 2) reportError("final_save", e.message); await sleep(1500); }
    }
    this.onEnded && this.onEnded(this.id);
  }

  close() {
    clearInterval(this.clock); clearInterval(this.snapTimer); clearInterval(this.autosave);
    if (this.onUnload) window.removeEventListener("beforeunload", this.onUnload);
    if (this.onHide) window.removeEventListener("pagehide", this.onHide);
    if (this.onVis) document.removeEventListener("visibilitychange", this.onVis);
    try { this.wake && this.wake.release(); } catch { /* ignore */ }
    closePrimed();
    try { this.engine && this.engine.stop(); } catch { /* ignore */ }
    try { this.meter && this.meter.close(); } catch { /* ignore */ }
    try { this.stream && this.stream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
    $("call").classList.add("hidden");
    document.body.style.overflow = "";
    $("ai-avatar").classList.remove("speaking");
  }
}

/* =====================================================================
   GEMINI LIVE over WebSocket with an ephemeral token
   ===================================================================== */
class GeminiEngine {
  constructor(sess, live) {
    this.sess = sess; this.live = live; this.ws = null; this.ready = false; this.handle = null;
    this.playQueue = []; this.nextPlay = 0; this.reconnects = 0; this.micPaused = false; this.canInterrupt = true;
  }
  async start() {
    this.inCtx = takeCtx();
    const source = this.inCtx.createMediaStreamSource(this.sess.stream);
    await this.inCtx.audioWorklet.addModule("/js/mic-worklet.js");
    this.micNode = new AudioWorkletNode(this.inCtx, "mic-capture");
    source.connect(this.micNode);
    this.micNode.port.onmessage = (e) => this.onMic(e.data);
    this.outCtx = takeCtx();
    if (this.outCtx.state !== "running") await this.outCtx.resume();
    await this.connect(true);
  }
  setupMsg() {
    const cfg = {
      model: "models/" + this.live.model,
      generationConfig: { responseModalities: ["AUDIO"] },
      systemInstruction: { parts: [{ text: this.live.system }] },
      inputAudioTranscription: {}, outputAudioTranscription: {},
      realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: this.sess.C.call.silenceToEndTurnMs } },
      contextWindowCompression: { slidingWindow: {} },
      sessionResumption: this.handle ? { handle: this.handle } : {},
    };
    if (this.live.voiceName) cfg.generationConfig.speechConfig = { voiceConfig: { prebuiltVoiceConfig: { voiceName: this.live.voiceName } } };
    return { setup: cfg };
  }
  async connect(first) {
    let lastErr;
    for (const base of this.wsUrl ? [this.wsUrl] : this.live.wsUrls) {
      try { await this.connectTo(base, first); this.wsUrl = base; return; }
      catch (e) { lastErr = e; }
    }
    throw lastErr || new Error("couldn't connect");
  }
  connectTo(base, first) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${base}?access_token=${encodeURIComponent(this.live.token)}`);
      let settled = false;
      const fail = (msg) => { if (!settled) { settled = true; reject(new Error(msg)); } };
      const timer = setTimeout(() => { fail("timeout"); try { ws.close(); } catch { /* ignore */ } }, 15000);
      ws.onopen = () => ws.send(JSON.stringify(this.setupMsg()));
      ws.onmessage = async (ev) => {
        const raw = typeof ev.data === "string" ? ev.data : await ev.data.text();
        let msg; try { msg = JSON.parse(raw); } catch { return; }
        if (msg.setupComplete) {
          clearTimeout(timer);
          const old = this.ws;
          this.ws = ws; this.ready = true;
          if (old && old !== ws) { try { old.close(1000); } catch { /* ignore */ } }
          setStatus("live", "Live");
          if (!settled) { settled = true; resolve(); }
          if (first) this.note(`[Today is ${todayText()}. The candidate has joined the call. Start the interview now.]`, true);
          return;
        }
        if (ws !== this.ws) return;
        this.onServer(msg);
      };
      ws.onerror = () => fail("connection error");
      ws.onclose = (ev) => {
        clearTimeout(timer);
        if (!settled) { fail(ev.reason || `closed (${ev.code})`); return; }
        if (ws !== this.ws || this.sess.ended || this.stopped) return;
        this.ready = false;
        this.recover(`closed ${ev.code}`);
      };
    });
  }
  async recover(reason) {
    if (this.recovering) return;
    this.recovering = true;
    this.sess.log("reconnect: " + reason);
    track("call_dropped", "gemini");
    while (!this.sess.ended && this.reconnects < 4) {
      this.reconnects++;
      setStatus("wait", "Reconnecting…");
      try { await this.connect(false); this.recovering = false; this.reconnects = 0; return; }
      catch {
        // The token may have run out: ask for a fresh one.
        try { const t = await api(`/api/sessions/${this.sess.id}/live`, { method: "POST", body: { provider: "gemini", tz: tz() } }); this.live.token = t.token; } catch { /* ignore */ }
        await sleep(1500 * this.reconnects);
      }
    }
    this.recovering = false;
    if (!this.sess.ended) this.sess.switchToBackup("The live connection dropped. Switched to backup voice mode.");
  }
  send(obj) { if (this.ws && this.ready && this.ws.readyState === 1) this.ws.send(JSON.stringify(obj)); }
  onVisible() {
    if (this.stopped || this.sess.ended || this.recovering) return;
    if (!this.ws || this.ws.readyState !== 1) { this.ready = false; this.recover("page came back, connection was gone"); }
  }
  onMic(buf) {
    if (this.sess.ended || this.sess.muted || this.micPaused) return;
    this.send({ realtimeInput: { audio: { data: bytesToBase64(new Uint8Array(buf)), mimeType: "audio/pcm;rate=16000" } } });
  }
  sendFrame(dataUrl) { this.send({ realtimeInput: { video: { data: dataUrl.split(",")[1], mimeType: "image/jpeg" } } }); }
  note(text, trigger) {
    this.sess.log("note: " + text);
    if (trigger) {
      this.send({ realtimeInput: { audioStreamEnd: true } });
      this.micPaused = true;
      clearTimeout(this.micResume);
      this.micResume = setTimeout(() => (this.micPaused = false), 20000);
    }
    this.send({ clientContent: { turns: [{ role: "user", parts: [{ text }] }], turnComplete: !!trigger } });
  }
  isPlaying() { return !!this.outCtx && this.nextPlay > this.outCtx.currentTime + 0.05; }
  onServer(msg) {
    const r = msg.sessionResumptionUpdate;
    if (r && r.resumable && r.newHandle) this.handle = r.newHandle;
    if (msg.goAway) { this.sess.log("goAway"); if (this.handle) this.connect(false).catch(() => this.recover("goAway reconnect failed")); }
    const sc = msg.serverContent;
    if (!sc) return;
    if (sc.interrupted) this.stopPlayback();
    if (sc.inputTranscription && sc.inputTranscription.text) this.sess.addTranscript("candidate", sc.inputTranscription.text, this.sess.voiceStart);
    if (sc.outputTranscription && sc.outputTranscription.text) this.sess.addTranscript("interviewer", sc.outputTranscription.text);
    if (sc.modelTurn && sc.modelTurn.parts) for (const p of sc.modelTurn.parts) if (p.inlineData && p.inlineData.data && /audio/.test(p.inlineData.mimeType || "audio")) this.play(p.inlineData.data);
    if (sc.turnComplete || sc.generationComplete) {
      const wait = Math.max(0, (this.nextPlay - this.outCtx.currentTime) * 1000);
      if (this.micPaused) { clearTimeout(this.micResume); this.micResume = setTimeout(() => (this.micPaused = false), wait + 300); }
      if (this.sess.timeUp && sc.turnComplete) setTimeout(() => this.sess.end("time_up"), wait + 1500);
    }
  }
  play(b64) {
    const bytes = base64ToBytes(b64);
    const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.length / 2));
    const f = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) f[i] = pcm[i] / 32768;
    const buf = this.outCtx.createBuffer(1, f.length, 24000);
    buf.copyToChannel(f, 0);
    const src = this.outCtx.createBufferSource();
    src.buffer = buf;
    src.connect(this.outCtx.destination);
    if (this.sess.devices.speaker && this.outCtx.setSinkId) this.outCtx.setSinkId(this.sess.devices.speaker).catch(() => {});
    const at = Math.max(this.outCtx.currentTime + 0.03, this.nextPlay);
    src.start(at);
    this.nextPlay = at + buf.duration;
    this.playQueue.push(src);
    src.onended = () => { this.playQueue = this.playQueue.filter((s) => s !== src); };
  }
  stopPlayback() { for (const s of this.playQueue) { try { s.stop(); } catch { /* ignore */ } } this.playQueue = []; this.nextPlay = 0; }
  stop() {
    this.stopped = true; this.stopPlayback();
    try { this.ws && this.ws.close(1000); } catch { /* ignore */ }
    try { this.inCtx && this.inCtx.close(); } catch { /* ignore */ }
    try { this.outCtx && this.outCtx.close(); } catch { /* ignore */ }
    clearTimeout(this.micResume);
  }
}

/* =====================================================================
   OPENAI REALTIME over WebRTC with an ephemeral client secret
   ===================================================================== */
class OpenAIEngine {
  constructor(sess, live) { this.sess = sess; this.live = live; this.playing = false; this.canInterrupt = true; this.pendingText = ""; }
  async start() {
    const pc = new RTCPeerConnection();
    this.pc = pc;
    const audio = $("remote-audio");
    if (this.sess.devices.speaker && audio.setSinkId) audio.setSinkId(this.sess.devices.speaker).catch(() => {});
    pc.ontrack = (e) => { audio.srcObject = e.streams[0]; audio.play().catch(() => {}); };
    for (const t of this.sess.stream.getAudioTracks()) pc.addTrack(t, this.sess.stream);
    const dc = pc.createDataChannel("oai-events");
    this.dc = dc;
    dc.onmessage = (ev) => { try { this.onEvent(JSON.parse(ev.data)); } catch { /* ignore */ } };
    const opened = new Promise((res, rej) => { dc.onopen = res; setTimeout(() => rej(new Error("timeout")), 15000); });
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const r = await fetch("https://api.openai.com/v1/realtime/calls", {
      method: "POST", body: offer.sdp, headers: { Authorization: `Bearer ${this.live.token}`, "Content-Type": "application/sdp" },
    });
    if (!r.ok) throw new Error(r.status === 401 ? "OpenAI rejected the call token" : `OpenAI call failed (${r.status})`);
    await pc.setRemoteDescription({ type: "answer", sdp: await r.text() });
    await opened;
    pc.onconnectionstatechange = () => {
      if (["failed", "disconnected"].includes(pc.connectionState) && !this.sess.ended && !this.stopped) {
        this.sess.log("openai connection " + pc.connectionState);
        track("call_dropped", "openai");
        this.sess.switchToBackup("The live connection dropped. Switched to backup voice mode.");
      }
    };
    setStatus("live", "Live");
    this.note(`[Today is ${todayText()}. The candidate has joined the call. Start the interview now.]`, true);
  }
  send(obj) { if (this.dc && this.dc.readyState === "open") this.dc.send(JSON.stringify(obj)); }
  onVisible() {
    if (this.stopped || this.sess.ended) return;
    if (this.pc && ["failed", "closed"].includes(this.pc.connectionState)) { this.sess.switchToBackup("The live connection dropped. Switched to backup voice mode."); return; }
    $("remote-audio").play().catch(() => {}); // the browser may have paused the audio while the page was hidden
  }
  note(text, trigger) {
    this.sess.log("note: " + text);
    this.send({ type: "conversation.item.create", item: { type: "message", role: "system", content: [{ type: "input_text", text }] } });
    if (trigger) {
      if (this.playing) this.send({ type: "response.cancel" });
      this.send({ type: "response.create" });
    }
  }
  isPlaying() { return this.playing; }
  onEvent(ev) {
    switch (ev.type) {
      case "input_audio_buffer.speech_started": this.sess.voiceStart = this.sess.voiceStart || Date.now(); break;
      case "conversation.item.input_audio_transcription.completed":
        if (ev.transcript) this.sess.addTranscript("candidate", ev.transcript.trim(), this.sess.voiceStart);
        break;
      case "response.output_audio_transcript.delta":
      case "response.audio_transcript.delta":
        if (ev.delta) this.sess.addTranscript("interviewer", ev.delta);
        break;
      case "output_audio_buffer.started": this.playing = true; break;
      case "output_audio_buffer.stopped":
      case "output_audio_buffer.cleared":
        this.playing = false;
        if (this.sess.timeUp) setTimeout(() => this.sess.end("time_up"), 1500);
        break;
      case "error":
        this.sess.log("openai error: " + (ev.error && ev.error.code));
        break;
      default: break;
    }
  }
  stop() {
    this.stopped = true;
    try { this.dc && this.dc.close(); } catch { /* ignore */ }
    try { this.pc && this.pc.close(); } catch { /* ignore */ }
    const a = $("remote-audio"); a.srcObject = null;
  }
}

/* =====================================================================
   BACKUP: browser speech recognition + browser voice + text model on our server
   ===================================================================== */
/* Browsers don't report a voice's gender, so guess it from common voice names. */
const MALE_VOICE = /\b(male|man|rishi|ravi|prabhat|hemant|madhur|daniel|david|mark|george|james|guy|ryan|aaron|alex|fred|thomas|oliver|arthur|liam|eric|brian|christopher|roger|steffan|william|tom|reed|rocko|grandpa|eddy)\b/i;
const FEMALE_VOICE = /\b(female|woman|heera|neerja|veena|lekha|kalpana|swara|aditi|raveena|samantha|zira|susan|hazel|karen|moira|tessa|serena|kate|fiona|victoria|allison|ava|joanna|jenny|aria|sonia|libby|emma|michelle|catherine|natasha|clara|kendra|kimberly|salli|ivy|nicky|shelley|sandy|flo|grandma)\b/i;
function voiceGender(v) { return FEMALE_VOICE.test(v.name) ? "female" : MALE_VOICE.test(v.name) ? "male" : ""; }
function pickBrowserVoice(voices, gender) {
  const en = voices.filter((x) => /^en/i.test(x.lang));
  const india = en.filter((x) => /^en[-_]IN$/i.test(x.lang));
  if (gender) {
    const match = (list) => list.find((x) => voiceGender(x) === gender);
    const v = match(india) || match(en);
    if (v) return v;
  }
  return india[0] || en[0] || null;
}

class BackupEngine {
  constructor(sess) { this.sess = sess; this.history = []; this.pending = ""; this.speaking = false; this.thinking = false; this.notes = []; this.canInterrupt = false; }
  async start(resumed) {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) throw new Error("This browser can't do backup voice mode. Use Chrome or Edge on a computer, or set up a Gemini or OpenAI key for live voice.");
    for (const t of this.sess.transcript) this.history.push({ role: t.role === "interviewer" ? "model" : "user", text: t.text.trim() });
    this.rec = new SR();
    this.rec.continuous = true; this.rec.interimResults = true; this.rec.lang = "en-IN";
    this.rec.onresult = (e) => {
      for (let i = e.resultIndex; i < e.results.length; i++) {
        if (e.results[i].isFinal) this.pending += " " + e.results[i][0].transcript;
        this.lastHeard = Date.now();
      }
    };
    this.rec.onend = () => { if (!this.sess.ended && !this.speaking && !this.stopped) { try { this.rec.start(); } catch { /* ignore */ } } };
    this.rec.onerror = (e) => { if (e.error === "not-allowed") setStatus("down", "The microphone is blocked for speech recognition."); };
    setStatus("live", "Backup voice mode (no interruptions)");
    this.sess.mode = "backup";
    await this.reply(resumed ? "[The connection dropped and is back. Continue the interview naturally from where you left off.]" : `[Today is ${todayText()}. The candidate has joined the call. Start the interview now.]`);
  }
  isPlaying() { return this.speaking; }
  listen() { if (!this.sess.ended && !this.stopped) { try { this.rec.start(); } catch { /* ignore */ } } }
  flush() {
    const said = this.pending.trim(); this.pending = "";
    if (said) { this.sess.addTranscript("candidate", said); this.history.push({ role: "user", text: said }); }
  }
  tick() {
    if (!this.speaking && !this.thinking && this.pending.trim() && Date.now() - this.lastHeard > Math.max(1500, this.sess.C.call.silenceToEndTurnMs * 2)) { this.flush(); this.reply(); }
  }
  note(text, trigger) {
    this.sess.log("note: " + text);
    this.notes.push(text);
    if (trigger && !this.speaking && !this.thinking) { this.flush(); this.reply(); }
  }
  async reply(kick) {
    this.thinking = true;
    const notes = this.notes.splice(0).join(" ");
    const prompt = ((kick || "") + (notes ? " " + notes : "")).trim() || "[Continue the interview.]";
    try {
      const { text } = await api(`/api/sessions/${this.sess.id}/turn`, { method: "POST", body: { history: this.history.slice(-60), prompt, tz: tz() } });
      this.history.push({ role: "user", text: prompt }, { role: "model", text });
      this.sess.addTranscript("interviewer", text);
      this.thinking = false;
      await this.say(text);
      if (this.sess.timeUp) { this.sess.end("time_up"); return; }
    } catch (e) {
      this.thinking = false;
      setStatus("down", e.message + " Speak again to retry.");
    }
    this.listen();
  }
  say(text) {
    return new Promise((resolve) => {
      this.speaking = true;
      try { this.rec.stop(); } catch { /* ignore */ }
      const u = new SpeechSynthesisUtterance(text);
      u.lang = "en-IN"; u.rate = 1.02;
      const v = pickBrowserVoice(speechSynthesis.getVoices(), this.sess.gender);
      if (v) u.voice = v;
      // No voice of the right gender on this device: lower or raise the pitch a little.
      if (this.sess.gender && (!v || voiceGender(v) !== this.sess.gender)) u.pitch = this.sess.gender === "male" ? 0.75 : 1.2;
      u.onend = u.onerror = () => { this.speaking = false; resolve(); };
      speechSynthesis.speak(u);
    });
  }
  stop() { this.stopped = true; try { this.rec && this.rec.stop(); } catch { /* ignore */ } speechSynthesis.cancel(); }
}
