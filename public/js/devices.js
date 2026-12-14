/* Pre-call check: pick devices, see the mic level, test the speaker, preview the camera. */
import { esc } from "./ui.js";
import { track } from "./api.js";

const KEY = "mi_devices";
export const savedDevices = () => { try { return JSON.parse(localStorage.getItem(KEY) || "{}"); } catch { return {}; } };
const saveDevices = (d) => localStorage.setItem(KEY, JSON.stringify(d));

export function browserProblems() {
  const p = [];
  if (!window.isSecureContext) p.push("This page must be opened over https.");
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) p.push("This browser can't use a microphone here.");
  if (!window.AudioContext || !window.AudioWorkletNode) p.push("This browser is missing audio features the call needs.");
  if (!window.WebSocket || !window.RTCPeerConnection) p.push("This browser is missing connection features the call needs.");
  return p;
}
export const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

export class DeviceCheck {
  constructor(el, { camera }) { this.el = el; this.camera = camera; this.sel = savedDevices(); }

  async mount() {
    const problems = browserProblems();
    if (problems.length) {
      this.el.innerHTML = `<div class="msg err">${problems.map(esc).join(" ")} Use the latest Chrome, Edge or Safari.</div>`;
      track("unsupported_browser", navigator.userAgent.slice(0, 80));
      return false;
    }
    this.el.innerHTML = `<button type="button" class="primary" data-act="start">Start mic check</button>
      <p class="hint">Your browser will ask to use the microphone${this.camera ? " and camera" : ""}. Click Allow.</p><div data-msg></div>`;
    this.el.querySelector("[data-act=start]").onclick = () => this.start();
    return true;
  }

  async start() {
    const msg = this.el.querySelector("[data-msg]");
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: this.sel.mic ? { deviceId: { ideal: this.sel.mic } } : true, video: this.camera ? (this.sel.camera ? { deviceId: { ideal: this.sel.camera } } : true) : false });
    } catch (e) {
      msg.innerHTML = `<div class="msg err">${e.name === "NotAllowedError" ? "Microphone access was blocked. Click the lock or camera icon in the address bar, allow the microphone, then try again." : "No working microphone found. Plug one in and try again."}</div>`;
      track("device_check_failed", e.name);
      return;
    }
    const devs = await navigator.mediaDevices.enumerateDevices();
    const opts = (kind, cur) => devs.filter((d) => d.kind === kind).map((d, i) => `<option value="${esc(d.deviceId)}"${d.deviceId === cur ? " selected" : ""}>${esc(d.label || kind + " " + (i + 1))}</option>`).join("");
    const canSpeaker = "setSinkId" in HTMLMediaElement.prototype;
    this.el.innerHTML = `
      <label>Microphone</label><select data-k="mic">${opts("audioinput", this.sel.mic)}</select>
      <div class="meter" aria-label="Microphone level"><div data-meter></div></div>
      <p class="hint" data-meter-hint>Say something. The bar should move.</p>
      ${canSpeaker ? `<label>Speaker or earphones</label><select data-k="speaker"><option value="">System default</option>${opts("audiooutput", this.sel.speaker)}</select>` : ""}
      <div class="row-btns"><button type="button" data-act="beep">Play test sound</button></div>
      ${this.camera ? `<label>Camera</label><select data-k="camera">${opts("videoinput", this.sel.camera)}</select><video class="preview" data-preview autoplay muted playsinline></video><p class="cam-ok hidden" data-cam-ok>Your camera works.</p>` : ""}
      <div data-msg></div>`;
    this.el.querySelectorAll("select[data-k]").forEach((s) => (s.onchange = () => { this.sel[s.dataset.k] = s.value; saveDevices(this.sel); if (s.dataset.k !== "speaker") this.restart(); }));
    this.sel.mic = this.stream.getAudioTracks()[0]?.getSettings().deviceId || this.sel.mic;
    if (this.camera) this.sel.camera = this.stream.getVideoTracks()[0]?.getSettings().deviceId || this.sel.camera;
    saveDevices(this.sel);
    this.el.querySelector("[data-act=beep]").onclick = () => this.beep();
    if (this.camera) {
      const v = this.el.querySelector("[data-preview]");
      v.onplaying = () => this.el.querySelector("[data-cam-ok]").classList.remove("hidden");
      v.srcObject = this.stream;
    }
    this.meter();
    this.ok = true;
    track("device_check_ok");
  }
  async restart() { this.stop(); await this.start(); }

  meter() {
    this.ctx = new AudioContext();
    const an = this.ctx.createAnalyser(); an.fftSize = 1024;
    this.ctx.createMediaStreamSource(this.stream).connect(an);
    const data = new Float32Array(an.fftSize);
    const bar = this.el.querySelector("[data-meter]"), hint = this.el.querySelector("[data-meter-hint]");
    let heard = false;
    const loop = () => {
      if (!this.ctx) return;
      an.getFloatTimeDomainData(data);
      let s = 0; for (const v of data) s += v * v;
      const rms = Math.sqrt(s / data.length);
      bar.style.width = Math.min(100, rms * 600) + "%";
      if (!heard && rms > 0.02) { heard = true; hint.textContent = "Your mic works."; hint.classList.add("ok"); }
      this.raf = requestAnimationFrame(loop);
    };
    loop();
  }

  async beep() {
    const a = new Audio();
    // A short tone made in the browser, so no file or third party is needed.
    const ctx = new AudioContext();
    const dest = ctx.createMediaStreamDestination();
    const osc = ctx.createOscillator(); const g = ctx.createGain();
    osc.frequency.value = 660; g.gain.value = 0.15;
    osc.connect(g); g.connect(dest);
    a.srcObject = dest.stream;
    if (this.sel.speaker && a.setSinkId) { try { await a.setSinkId(this.sel.speaker); } catch { /* ignore */ } }
    await a.play().catch(() => {});
    osc.start(); osc.stop(ctx.currentTime + 0.6);
    setTimeout(() => { ctx.close(); a.srcObject = null; }, 900);
    const msg = this.el.querySelector("[data-msg]");
    msg.innerHTML = `<div class="msg info">Did you hear a beep? If not, raise the volume or pick another speaker. With earphones, the interviewer can't hear itself.</div>`;
  }

  selection() { return { ...this.sel }; }
  stop() {
    cancelAnimationFrame(this.raf);
    try { this.ctx && this.ctx.close(); } catch { /* ignore */ }
    this.ctx = null;
    try { this.stream && this.stream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
  }
}
