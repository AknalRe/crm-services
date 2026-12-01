// Synthesized dual-tone ringtone via Web Audio API (no external audio assets required)

class RingtonePlayer {
  private ctx: AudioContext | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private playing = false;

  private playBurst() {
    if (typeof window === 'undefined') return;
    try {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (!AudioCtx) return;
      if (!this.ctx) {
        this.ctx = new AudioCtx();
      }
      if (this.ctx.state === 'suspended') {
        void this.ctx.resume().catch(() => {});
      }

      const now = this.ctx.currentTime;
      const gain = this.ctx.createGain();
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(0.08, now + 0.04);
      gain.gain.setValueAtTime(0.08, now + 0.42);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.48);

      gain.gain.setValueAtTime(0.001, now + 0.56);
      gain.gain.exponentialRampToValueAtTime(0.08, now + 0.6);
      gain.gain.setValueAtTime(0.08, now + 0.98);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 1.05);
      gain.connect(this.ctx.destination);

      const osc1 = this.ctx.createOscillator();
      const osc2 = this.ctx.createOscillator();
      osc1.type = 'sine';
      osc2.type = 'sine';
      osc1.frequency.setValueAtTime(440, now);
      osc2.frequency.setValueAtTime(480, now);

      osc1.connect(gain);
      osc2.connect(gain);
      osc1.start(now);
      osc2.start(now);
      osc1.stop(now + 1.1);
      osc2.stop(now + 1.1);
    } catch {
      // Browser autoplay restriction before first user interaction
    }
  }

  public start() {
    if (this.playing) return;
    this.playing = true;
    this.playBurst();
    this.timer = setInterval(() => {
      if (this.playing) this.playBurst();
    }, 2600);
  }

  public stop() {
    this.playing = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

export const ringtonePlayer = new RingtonePlayer();
