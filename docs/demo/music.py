"""Gentle score for the trailer, synthesized from scratch (no samples, no AI): soft pad + felt-piano arpeggios in D major.
Timeline matches build.sh: polarization cards 0-23s (pad only, darker), reveal at 23s, app clips, cadence at 115s, end 121.5s."""
import sys, wave
import numpy as np

SR = 44100
END = float(sys.argv[2]) if len(sys.argv) > 2 else 121.5
OUT = sys.argv[1]
N = int(SR * (END + 4))
L = np.zeros(N); R = np.zeros(N)
rng = np.random.default_rng(7)

def hz(m): return 440.0 * 2 ** ((m - 69) / 12)
NOTE = {n: i for i, n in enumerate(['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'])}
def m(name, octv): return 12 * (octv + 1) + NOTE[name]

# chords: (bass, [pad tones], [arpeggio tones])
CH = {
    'D':  (m('D', 2), [m('D', 3), m('A', 3), m('F#', 4), m('C#', 5)], [m('D', 4), m('A', 4), m('E', 5), m('F#', 5)]),
    'Bm': (m('B', 1), [m('B', 2), m('F#', 3), m('D', 4), m('A', 4)], [m('B', 3), m('F#', 4), m('C#', 5), m('D', 5)]),
    'G':  (m('G', 1), [m('G', 2), m('D', 3), m('B', 3), m('F#', 4)], [m('G', 3), m('D', 4), m('A', 4), m('B', 4)]),
    'A':  (m('A', 1), [m('A', 2), m('E', 3), m('C#', 4), m('D', 4)], [m('A', 3), m('E', 4), m('B', 4), m('C#', 5)]),
    'Em': (m('E', 2), [m('E', 3), m('B', 3), m('G', 4), m('D', 5)], [m('E', 4), m('B', 4), m('D', 5), m('G', 5)]),
}

def add(sig, t0, pan=0.0, gain=1.0):
    i = int(t0 * SR); j = min(N, i + len(sig))
    if j <= i: return
    s = sig[: j - i] * gain
    L[i:j] += s * np.sqrt(0.5 * (1 - pan)); R[i:j] += s * np.sqrt(0.5 * (1 + pan))

def pad(chord, t0, dur, gain):
    bass, tones, _ = CH[chord]
    n = int((dur + 2.5) * SR); t = np.arange(n) / SR
    env = np.minimum(1, t / 1.8) * np.where(t < dur, 1.0, np.exp(-(t - dur) / 0.9))
    for k, note in enumerate([bass] + tones):
        f = hz(note); s = np.zeros(n)
        for det in (-0.0018, 0.0018):
            ph = rng.uniform(0, 2 * np.pi)
            s += np.sin(2 * np.pi * f * (1 + det) * t + ph) + 0.18 * np.sin(4 * np.pi * f * (1 + det) * t + ph)
        s *= 1 + 0.08 * np.sin(2 * np.pi * (0.13 + 0.03 * k) * t)  # slow breathing
        add(s * env, t0, pan=(k - 2) * 0.18, gain=gain * (0.9 if k == 0 else 0.55))

def piano(note, t0, vel):
    f = hz(note); n = int(4.5 * SR); t = np.arange(n) / SR
    s = np.zeros(n)
    for k in range(1, 9):
        fk = k * f * np.sqrt(1 + 0.0004 * k * k)
        if fk > 9000: break
        s += (1 / k ** 1.7) * np.exp(-t * (0.55 + 0.45 * k) * (f / 400) ** 0.3) * np.sin(2 * np.pi * fk * t)
    s *= np.minimum(1, t / 0.006)                      # soft felt attack
    s += 0.03 * rng.standard_normal(n) * np.exp(-t / 0.01)  # hammer thump, tiny
    add(s, t0, pan=np.clip((note - 64) / 30, -0.6, 0.6), gain=vel)

# ---- arrangement ----
intro = [('Bm', 0, 4), ('G', 4, 4), ('Em', 8, 4), ('Bm', 12, 4), ('G', 16, 4), ('A', 20, 3)]
for c, t0, d in intro:
    pad(c, t0, d, 0.030 if t0 < 8 else 0.036)
# a few lonely high notes as the cards turn toward stories
for t0, note in [(9.0, m('F#', 5)), (12.5, m('D', 5)), (15.0, m('B', 4)), (17.5, m('D', 5)), (20.0, m('E', 5)), (21.5, m('C#', 5))]:
    piano(note, t0, 0.10)

PROG = ['D', 'Bm', 'G', 'A']
k = 0
while 23 + 4 * k < END:
    t0 = 23 + 4 * k
    last = t0 >= 115
    c = 'D' if last else PROG[k % 4]
    d = min(4 if not last else END - t0, END - t0)
    pad(c, t0, d, 0.040)
    bass, _, arp = CH[c]
    piano(bass + 12, t0, 0.16)                       # low note on the downbeat
    if last:
        for i, note in enumerate([m('D', 4), m('F#', 4), m('A', 4), m('D', 5)]):
            piano(note, t0 + i * 0.12, 0.11)        # final rolled chord
        break
    dense = 27.5 <= t0 < 111                         # eighths during the app clips, quarters elsewhere
    step = 0.5 if dense else 1.0
    pattern = [0, 1, 2, 3, 2, 1, 2, 3] if dense else [0, 2, 3, 1]
    for i, idx in enumerate(pattern):
        vel = (0.085 if dense else 0.10) * (1.15 if i % 4 == 0 else 1.0) * rng.uniform(0.85, 1.1)
        piano(arp[idx], t0 + i * step + rng.uniform(-0.012, 0.012), vel)
    k += 1

# ---- room: convolution with a decaying noise tail ----
def reverb(x, seed):
    n = int(3.2 * SR); t = np.arange(n) / SR
    ir = np.random.default_rng(seed).standard_normal(n) * np.exp(-t / 0.75)
    ir[: int(0.02 * SR)] = 0; ir /= np.sqrt(np.sum(ir ** 2))
    size = 1 << int(np.ceil(np.log2(len(x) + n)))
    y = np.fft.irfft(np.fft.rfft(x, size) * np.fft.rfft(ir, size), size)[: len(x)]
    return y
wL, wR = reverb(L, 1), reverb(R, 2)
L = 0.72 * L + 0.42 * wL; R = 0.72 * R + 0.42 * wR

# fades + trim + normalise to a gentle level
n = int(END * SR); L, R = L[:n], R[:n]; t = np.arange(n) / SR
fade = np.minimum(1, t / 2.0) * np.clip((END - t) / 4.0, 0, 1)
L *= fade; R *= fade
peak = max(np.abs(L).max(), np.abs(R).max())
L, R = L / peak * 0.5, R / peak * 0.5
pcm = (np.stack([L, R], 1) * 32767).astype(np.int16)
with wave.open(OUT, 'wb') as w:
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR); w.writeframes(pcm.tobytes())
print('wrote', OUT, round(END, 2), 's')
