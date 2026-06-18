/**
 * Synthesised order-notification sound using Web Audio API.
 * Two ascending tones — audible without any audio file asset.
 *
 * iOS WKWebView suspends AudioContext until a user gesture.
 * Call unlockAudio() inside a button handler (e.g. "Go Online") so the
 * context is running before the first background notification arrives.
 */

let ctx: AudioContext | null = null;

export function unlockAudio(): void {
  try {
    if (!ctx) ctx = new AudioContext();
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  } catch {}
}

export function playOrderNotification(): void {
  try {
    if (!ctx) ctx = new AudioContext();
    if (ctx.state === 'suspended') {
      ctx.resume().then(() => _play(ctx!)).catch(() => {});
    } else {
      _play(ctx);
    }
  } catch {}
}

function _play(ctx: AudioContext): void {
  // Two-tone ascending "ding ding" — 700 Hz then 1050 Hz
  const tones = [700, 1050];
  tones.forEach((freq, i) => {
    const osc  = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.type = 'sine';
    osc.frequency.value = freq;

    const t0 = ctx.currentTime + i * 0.22;
    gain.gain.setValueAtTime(0, t0);
    gain.gain.linearRampToValueAtTime(0.5, t0 + 0.03);
    gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.38);

    osc.start(t0);
    osc.stop(t0 + 0.38);
  });
}
