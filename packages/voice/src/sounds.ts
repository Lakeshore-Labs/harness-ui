// The call's sounds, one for each change of the orb's state (the "Glass" set the user picked from a few made for it):
// short sine bells made in Web Audio, no files to ship. Web Audio playback is what Chrome's echo cancellation keeps out
// of the microphone. Speaking has none: the voice is the cue.
let context: AudioContext | undefined

function note(frequency: number, at: number, length: number, peak: number, glide?: number) {
  context ??= new AudioContext()
  const t = context.currentTime + at
  const tone = context.createOscillator()
  const gain = context.createGain()
  tone.frequency.setValueAtTime(frequency, t)
  if (glide) tone.frequency.exponentialRampToValueAtTime(glide, t + length)
  gain.gain.setValueAtTime(0.0001, t)
  gain.gain.exponentialRampToValueAtTime(peak, t + Math.min(0.015, length / 4))
  gain.gain.exponentialRampToValueAtTime(0.0001, t + length)
  tone.connect(gain).connect(context.destination)
  tone.start(t)
  tone.stop(t + length + 0.05)
}

export const sounds = {
  connecting: () => note(523, 0, 0.25, 0.08),
  listening: () => {
    note(659, 0, 0.22, 0.12)
    note(988, 0.1, 0.35, 0.12)
  },
  heard: () => note(1175, 0, 0.12, 0.07),
  working: () => {
    note(784, 0, 0.5, 0.03)
    note(1046, 0.25, 0.5, 0.02)
  },
  muted: () => note(587, 0, 0.18, 0.08, 440),
  unmuted: () => note(440, 0, 0.18, 0.08, 587),
  ended: () => {
    note(988, 0, 0.22, 0.11)
    note(659, 0.12, 0.4, 0.11)
  },
}

// How often working sounds while a turn runs and nothing is said.
export const WORKING_EVERY_MS = 1800
