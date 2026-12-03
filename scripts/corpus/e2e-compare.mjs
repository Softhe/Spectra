// End-to-end accuracy check through the PUBLIC comparison pipeline
// (compareGroup: analysis → recording match → shared-passage refinement →
// content check → verdict), on real codec encodes of stereo material.
//
// score-corpus.mjs tests the detector on mono dumps; this checks the
// decisions users see, with known ground truth:
//   - quality pairs: a lossless reference or a clearly higher bitrate of the
//     same codec must never lose (a "false preference" is the worst error);
//   - trimmed copies: the same pairs with a 3 s intro cut from the worse copy;
//   - different songs: must never receive a preference.
// Missed preferences (inconclusive / not comparable on a true quality pair)
// are counted separately, so withholding more verdicts can't read as
// "more accurate".
//
// Run (FF = a native FFmpeg with libmp3lame / aac / libopus / libvorbis):
//   FF=/path/to/ffmpeg node --no-warnings --loader ./scripts/corpus/ts-resolve.mjs \
//     [--loader ./scripts/corpus/ts-transpile.mjs] scripts/corpus/e2e-compare.mjs
// Exit code 1 on any false preference or cross-song preference.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareGroup } from "../../src/lib/audio/compare-group.ts";

const FF = process.env.FF || "ffmpeg";
const SR = 44100;
const SEC = 30;
const work = mkdtempSync(join(tmpdir(), "spectra-e2e-"));

/** Deterministic music-like stereo: chords, bass, drums, ambience, a loudness arc. */
function song(seed) {
  let s = seed | 0;
  const rnd = () => {
    s = (Math.imul(s, 1664525) + 1013904223) | 0;
    return (s >>> 0) / 4294967296;
  };
  const n = SR * SEC;
  const L = new Float32Array(n);
  const R = new Float32Array(n);
  const root = 98 * 2 ** (Math.floor(rnd() * 12) / 12);
  const progression = Array.from({ length: 8 }, () => [0, 3, 5, 7, 8, 10][Math.floor(rnd() * 6)]);
  const beat = 0.35 + rnd() * 0.25;
  let hatL = 0;
  let hatR = 0;
  let kickPhase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const bar = Math.floor(t / (beat * 4)) % progression.length;
    const f0 = root * 2 ** (progression[bar] / 12);
    const arc = 0.45 + 0.35 * Math.sin((Math.PI * t) / SEC) + 0.15 * Math.sin(t * 0.9 + seed);
    let chord = 0;
    for (const [mult, amp] of [
      [1, 0.3],
      [1.25, 0.2],
      [1.5, 0.2],
      [2, 0.12],
      [3, 0.06],
      [4, 0.04],
      [6, 0.025],
      [8, 0.015],
    ])
      chord += amp * Math.sin(2 * Math.PI * f0 * mult * t + mult);
    const bass = 0.35 * Math.sin(2 * Math.PI * (f0 / 2) * t);
    const inBeat = (t % beat) / beat;
    kickPhase += (2 * Math.PI * (50 + 90 * Math.exp(-inBeat * 30))) / SR;
    const kick = 0.6 * Math.exp(-inBeat * 12) * Math.sin(kickPhase);
    // Hats: white noise bursts on off-beats, a little decorrelated per side.
    const hatEnv = Math.exp(-((t + beat / 2) % beat) * 40);
    hatL = 0.6 * (rnd() * 2 - 1) + 0.4 * hatL * 0;
    hatR = 0.6 * (rnd() * 2 - 1);
    const air = 0.03 * (rnd() * 2 - 1);
    const mid = arc * (chord + bass + kick);
    L[i] = 0.5 * (mid + 0.25 * hatEnv * hatL + air);
    R[i] = 0.5 * (mid + 0.25 * hatEnv * (0.7 * hatL + 0.3 * hatR) - air);
  }
  return [L, R];
}

function writeWav(path, [L, R], start = 0) {
  const n = L.length - start;
  const buf = Buffer.alloc(44 + n * 4);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + n * 4, 4);
  buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(SR, 24);
  buf.writeUInt32LE(SR * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) {
    buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, L[start + i])) * 32767), 44 + i * 4);
    buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, R[start + i])) * 32767), 46 + i * 4);
  }
  writeFileSync(path, buf);
}

const ENCODES = {
  ref: { args: ["-c:a", "flac"], ext: "flac", codec: "FLAC", rate: SR },
  "mp3-320": { args: ["-c:a", "libmp3lame", "-b:a", "320k"], ext: "mp3", codec: "MP3", rate: SR },
  "mp3-128": { args: ["-c:a", "libmp3lame", "-b:a", "128k"], ext: "mp3", codec: "MP3", rate: SR },
  "mp3-64": { args: ["-c:a", "libmp3lame", "-b:a", "64k"], ext: "mp3", codec: "MP3", rate: SR },
  "aac-256": { args: ["-c:a", "aac", "-b:a", "256k"], ext: "m4a", codec: "AAC", rate: SR },
  "aac-96": { args: ["-c:a", "aac", "-b:a", "96k"], ext: "m4a", codec: "AAC", rate: SR },
  "opus-64": { args: ["-c:a", "libopus", "-b:a", "64k"], ext: "opus", codec: "Opus", rate: 48000 },
  "mp3-32": { args: ["-c:a", "libmp3lame", "-b:a", "32k"], ext: "mp3", codec: "MP3", rate: SR },
  "opus-32": { args: ["-c:a", "libopus", "-b:a", "32k"], ext: "opus", codec: "Opus", rate: 48000 },
  "vorbis-q2": { args: ["-c:a", "libvorbis", "-q:a", "2"], ext: "ogg", codec: "Vorbis", rate: SR },
};

function encodeDecode(wav, name) {
  const e = ENCODES[name];
  const enc = join(work, `${name}-${Math.random().toString(36).slice(2)}.${e.ext}`);
  execFileSync(FF, ["-hide_banner", "-loglevel", "error", "-y", "-i", wav, ...e.args, enc]);
  const raw = execFileSync(
    FF,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      enc,
      "-f",
      "f32le",
      "-ac",
      "2",
      "-ar",
      String(e.rate),
      "-",
    ],
    { maxBuffer: 1 << 30 },
  );
  const inter = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
  const frames = inter.length / 2;
  const ch = [new Float32Array(frames), new Float32Array(frames)];
  for (let i = 0; i < frames; i++) {
    ch[0][i] = inter[2 * i];
    ch[1][i] = inter[2 * i + 1];
  }
  const bytes = readFileSync(enc).length;
  rmSync(enc);
  return { name, channels: ch, rate: e.rate, codec: e.codec, bytes };
}

function input(file) {
  const length = file.channels[0].length;
  return {
    sha256: `${file.name}:${Math.random()}`,
    audio: {
      sampleRate: file.rate,
      length,
      numberOfChannels: 2,
      duration: length / file.rate,
      getChannelData: (c) => file.channels[c],
    },
    info: {
      fileName: file.name,
      fileSize: file.bytes,
      mimeType: "",
      objectUrl: "",
      container: {
        codec: file.codec,
        sampleRate: file.rate,
        channels: 2,
        bitDepth: file.codec === "FLAC" ? 16 : null,
        claimedKbps: null,
        vbr: null,
      },
      cacheKey: null,
    },
  };
}

// [better, worse]: the first must never lose.
const QUALITY_PAIRS = [
  ["ref", "mp3-128"],
  ["ref", "mp3-64"],
  ["ref", "aac-96"],
  ["ref", "opus-64"],
  ["ref", "vorbis-q2"],
  ["ref", "mp3-32"],
  ["ref", "opus-32"],
  ["mp3-320", "mp3-64"],
  ["aac-256", "aac-96"],
];
const TRIMMED = [
  ["ref", "mp3-128"],
  ["ref", "aac-96"],
];

const tally = {
  correct: 0,
  missed: 0,
  falsePreference: 0,
  crossSongPreference: 0,
  crossSongRejected: 0,
};
const failures = [];
const rows = [];

async function judge(kind, x, y, expectBetter) {
  const report = await compareGroup([input(x), input(y)], { checkDecodedEquivalence: false });
  const p = report.pairs[0];
  const preferred = p.preferred === "A" ? x.name : p.preferred === "B" ? y.name : null;
  rows.push({ kind, a: x.name, b: y.name, outcome: p.outcome, preferred, match: p.recordingMatch });
  if (kind === "cross-song") {
    if (preferred) {
      tally.crossSongPreference++;
      failures.push(`cross-song preference: ${x.name} vs ${y.name} → ${preferred}`);
    } else tally.crossSongRejected++;
    return;
  }
  if (preferred === expectBetter) tally.correct++;
  else if (preferred === null) tally.missed++;
  else {
    tally.falsePreference++;
    failures.push(`false preference (${kind}): ${x.name} vs ${y.name} → ${preferred}`);
  }
}

try {
  const seeds = [11, 23, 37, 51];
  const songs = [];
  for (const seed of seeds) {
    const pcm = song(seed);
    const wav = join(work, `song-${seed}.wav`);
    const trimmedWav = join(work, `song-${seed}-trim.wav`);
    writeWav(wav, pcm);
    writeWav(trimmedWav, pcm, SR * 3);
    const files = Object.fromEntries(
      Object.keys(ENCODES).map((name) => {
        const f = encodeDecode(wav, name);
        return [name, { ...f, name: `s${seed}/${name}` }];
      }),
    );
    for (const [better, worse] of QUALITY_PAIRS)
      await judge("quality", files[better], files[worse], files[better].name);
    for (const [better, worse] of TRIMMED) {
      const t = encodeDecode(trimmedWav, worse);
      await judge(
        "trimmed",
        files[better],
        { ...t, name: `s${seed}/${worse}-trim` },
        files[better].name,
      );
    }
    songs.push(files);
  }
  for (let i = 0; i < songs.length; i++) {
    const j = (i + 1) % songs.length;
    await judge("cross-song", songs[i].ref, songs[j]["mp3-128"], null);
    await judge("cross-song", songs[i]["aac-256"], songs[j]["mp3-64"], null);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

for (const r of rows)
  console.log(
    `${r.kind.padEnd(10)} ${r.a.padEnd(16)} ${r.b.padEnd(20)} ${r.outcome.padEnd(14)} match=${r.match.padEnd(9)} preferred=${r.preferred ?? "-"}`,
  );
console.log("\nSUMMARY", JSON.stringify(tally));
if (process.env.E2E_OUT) {
  mkdirSync(join(process.env.E2E_OUT, ".."), { recursive: true });
  writeFileSync(process.env.E2E_OUT, JSON.stringify({ tally, rows }, null, 1));
}
for (const f of failures) console.log("FAIL", f);
process.exitCode = tally.falsePreference + tally.crossSongPreference > 0 ? 1 : 0;
