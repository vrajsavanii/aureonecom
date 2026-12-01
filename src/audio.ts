/**
 * Instrumental audio presets, custom audio uploads, and FFmpeg carousel-music
 * video rendering (`src/audio.ts`).
 *
 * Meta's Graph API Content Publishing endpoint (`POST /{ig-user-id}/media`) does
 * not accept an overlay `audio_id` on static photo `CAROUSEL` containers, so this
 * module enables two real workflows:
 *   1. `carousel_slide1`: Turns slide 1 into a crisp 4:5 musical cover clip with
 *      the chosen instrumental track while keeping slides 2..N as swipeable photos
 *      inside a genuine `CAROUSEL` post.
 *   2. `slideshow_reel`: Renders all selected carousel slides with smooth fades
 *      into a continuous musical slideshow video (`REELS`, `share_to_feed: true`),
 *      which also supports official IG `audio_configuration` and Auto-DM.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type CarouselMusicDelivery = "carousel_slide1" | "slideshow_reel";
export type CarouselMusicSource = "none" | "ig" | "preset" | "upload";

export type CarouselMusicOption = {
  source: CarouselMusicSource;
  delivery: CarouselMusicDelivery;
  audioId?: string | null;
  presetId?: string | null;
  uploadName?: string | null;
  downloadUrl?: string | null;
  title?: string | null;
  artist?: string | null;
  slideDurationSec?: number;
};

export type InstrumentalPreset = {
  id: string;
  title: string;
  artist: string;
  mood: string;
  durationSec: number;
};

const AUDIO_EXT = new Set([".mp3", ".m4a", ".wav", ".aac", ".ogg"]);
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const RENDER_WIDTH = 1080;
const RENDER_HEIGHT = 1350;

export const INSTRUMENTAL_PRESETS: readonly InstrumentalPreset[] = [
  {
    id: "lofi-chill",
    title: "Warm Lo-Fi Chords (Instrumental)",
    artist: "Studio Synth",
    mood: "Warm chill · Ideal for lifestyle & home products",
    durationSec: 20,
  },
  {
    id: "warm-piano",
    title: "Soft Minimal Piano (Instrumental)",
    artist: "Studio Synth",
    mood: "Gentle clean keys · Ideal for beauty & wellness",
    durationSec: 20,
  },
  {
    id: "ambient-zen",
    title: "Ambient Aura Pad (Instrumental)",
    artist: "Studio Synth",
    mood: "Smooth cinematic wash · Ideal for lighting & decor",
    durationSec: 20,
  },
  {
    id: "upbeat-acoustic",
    title: "Light Pluck Pulse (Instrumental)",
    artist: "Studio Synth",
    mood: "Bright steady rhythm · Ideal for kitchen & gadgets",
    durationSec: 20,
  },
];

// Gentle chord expressions synthesized via ffmpeg `aevalsrc` + warm lowpass/echo.
const PRESET_SYNTH_CONFIG: Record<string, { expr: string; filter: string }> = {
  "lofi-chill": {
    // Cmaj7 -> Am7 -> Fmaj7 -> G6 over 20s (5s per bar)
    expr: [
      "if(lt(mod(t,20),5), 0.12*sin(2*PI*261.63*t)+0.09*sin(2*PI*329.63*t)+0.08*sin(2*PI*392.00*t)+0.07*sin(2*PI*493.88*t)+0.05*sin(2*PI*130.81*t),",
      "if(lt(mod(t,20),10), 0.12*sin(2*PI*220.00*t)+0.09*sin(2*PI*261.63*t)+0.08*sin(2*PI*329.63*t)+0.07*sin(2*PI*392.00*t)+0.05*sin(2*PI*110.00*t),",
      "if(lt(mod(t,20),15), 0.12*sin(2*PI*174.61*t)+0.09*sin(2*PI*220.00*t)+0.08*sin(2*PI*261.63*t)+0.07*sin(2*PI*329.63*t)+0.05*sin(2*PI*174.61*t*0.5),",
      "0.12*sin(2*PI*196.00*t)+0.09*sin(2*PI*246.94*t)+0.08*sin(2*PI*293.66*t)+0.07*sin(2*PI*329.63*t)+0.05*sin(2*PI*98.00*t))))*(0.85+0.15*sin(2*PI*0.4*t))",
    ].join(""),
    filter: "lowpass=f=780,aecho=0.6:0.7:140|280:0.28|0.18",
  },
  "warm-piano": {
    // Gentle pulsing piano-like envelope at 2Hz (Am - F - C - G)
    expr: [
      "(0.72+0.28*exp(-4*mod(t,1)))*(",
      "if(lt(mod(t,16),4), 0.13*sin(2*PI*220.00*t)+0.09*sin(2*PI*261.63*t)+0.07*sin(2*PI*329.63*t),",
      "if(lt(mod(t,16),8), 0.13*sin(2*PI*174.61*t)+0.09*sin(2*PI*220.00*t)+0.07*sin(2*PI*261.63*t),",
      "if(lt(mod(t,16),12), 0.13*sin(2*PI*261.63*t)+0.09*sin(2*PI*329.63*t)+0.07*sin(2*PI*392.00*t),",
      "0.13*sin(2*PI*196.00*t)+0.09*sin(2*PI*246.94*t)+0.07*sin(2*PI*293.66*t)))))",
    ].join(""),
    filter: "lowpass=f=1100,aecho=0.65:0.75:180|360:0.30|0.22",
  },
  "ambient-zen": {
    // Deep open fifths + slow breath swell
    expr: "(0.7+0.3*sin(2*PI*0.15*t))*(0.12*sin(2*PI*146.83*t)+0.10*sin(2*PI*220.00*t)+0.08*sin(2*PI*293.66*t)+0.06*sin(2*PI*329.63*t)+0.05*sin(2*PI*440.00*t))",
    filter: "lowpass=f=680,aecho=0.7:0.8:220|440:0.35|0.25",
  },
  "upbeat-acoustic": {
    // Bright rhythmic pluck envelope at 3Hz over uplifting major progression
    expr: [
      "(0.55+0.45*exp(-6*mod(t,0.5)))*(",
      "if(lt(mod(t,12),3), 0.12*sin(2*PI*261.63*t)+0.10*sin(2*PI*329.63*t)+0.08*sin(2*PI*392.00*t),",
      "if(lt(mod(t,12),6), 0.12*sin(2*PI*196.00*t)+0.10*sin(2*PI*246.94*t)+0.08*sin(2*PI*293.66*t),",
      "if(lt(mod(t,12),9), 0.12*sin(2*PI*220.00*t)+0.10*sin(2*PI*261.63*t)+0.08*sin(2*PI*329.63*t),",
      "0.12*sin(2*PI*174.61*t)+0.10*sin(2*PI*220.00*t)+0.08*sin(2*PI*349.23*t)))))",
    ].join(""),
    filter: "lowpass=f=1400,aecho=0.5:0.6:90|180:0.22|0.14",
  },
};

let cachedFfmpegPath: string | null | undefined;

export function musicRoot(outRoot: string): string {
  return path.join(outRoot, ".cache", "music");
}

function resolveSafeAudioUploadPath(outRoot: string, fileName: string): string {
  const clean = path.basename(fileName.trim());
  const ext = path.extname(clean).toLowerCase();
  if (!clean || !AUDIO_EXT.has(ext) || !/^[A-Za-z0-9._-]{1,120}$/.test(clean)) {
    throw new Error("Invalid audio filename");
  }
  return path.join(musicRoot(outRoot), "uploads", clean);
}

/** Locates ffmpeg binary on PATH, env `FFMPEG_PATH`, or standard Windows WinGet links. */
export async function findFfmpeg(): Promise<string | null> {
  if (cachedFfmpegPath !== undefined) return cachedFfmpegPath;

  const candidates: string[] = [];
  if (process.env.FFMPEG_PATH?.trim()) candidates.push(process.env.FFMPEG_PATH.trim());
  candidates.push("ffmpeg");
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Links", "ffmpeg.exe"));
  }

  for (const bin of candidates) {
    try {
      await execFileAsync(bin, ["-version"], { timeout: 6_000 });
      cachedFfmpegPath = bin;
      return bin;
    } catch {}
  }
  cachedFfmpegPath = null;
  return null;
}

async function runFfmpeg(args: string[], timeoutMs = 120_000): Promise<void> {
  const bin = await findFfmpeg();
  if (!bin) {
    throw new Error("FFmpeg is not installed on this machine — install ffmpeg or set FFMPEG_PATH to enable carousel audio mixing.");
  }
  try {
    await execFileAsync(bin, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
  } catch (err: any) {
    const stderr = typeof err?.stderr === "string" ? err.stderr.trim() : "";
    const tail = stderr.split(/\r?\n/).slice(-3).join(" | ");
    throw new Error(`FFmpeg audio render failed: ${tail || err?.message || "unknown error"}`);
  }
}

/** Ensures a built-in instrumental preset audio file exists under out/.cache/music/presets/. */
export async function ensurePresetAudioFile(outRoot: string, presetId: string): Promise<string> {
  const preset = INSTRUMENTAL_PRESETS.find((p) => p.id === presetId) ?? INSTRUMENTAL_PRESETS[0];
  const spec = PRESET_SYNTH_CONFIG[preset.id];
  const dir = path.join(musicRoot(outRoot), "presets");
  await mkdir(dir, { recursive: true });
  const target = path.join(dir, `${preset.id}.m4a`);
  if (existsSync(target) && (await stat(target).catch(() => null))?.size) {
    return target;
  }

  await runFfmpeg([
    "-y",
    "-f",
    "lavfi",
    "-i",
    `aevalsrc='${spec.expr}':s=44100:d=${preset.durationSec}`,
    "-af",
    `${spec.filter},afade=t=in:st=0:d=0.8,afade=t=out:st=${Math.max(1, preset.durationSec - 1.2)}:d=1.2`,
    "-ac",
    "2",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    target,
  ]);
  return target;
}

/** Lists custom uploaded instrumental tracks saved locally. */
export async function listUploadedAudio(outRoot: string): Promise<Array<{ name: string; bytes: number; url: string }>> {
  const dir = path.join(musicRoot(outRoot), "uploads");
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  const out: Array<{ name: string; bytes: number; url: string }> = [];
  for (const e of entries) {
    if (!e.isFile() || !AUDIO_EXT.has(path.extname(e.name).toLowerCase())) continue;
    const s = await stat(path.join(dir, e.name)).catch(() => null);
    if (!s) continue;
    out.push({ name: e.name, bytes: s.size, url: `/api/audio/file/uploads/${encodeURIComponent(e.name)}` });
  }
  return out;
}

/** Saves an uploaded custom audio track (base64 data or raw Buffer) safely under out/.cache/music/uploads/. */
export async function saveUploadedAudio(outRoot: string, filename: string, buf: Buffer): Promise<{ name: string; bytes: number; url: string }> {
  if (buf.byteLength === 0) throw new Error("Audio file is empty");
  if (buf.byteLength > MAX_UPLOAD_BYTES) throw new Error("Audio file must be under 25 MB");
  const ext = path.extname(filename.trim()).toLowerCase();
  if (!AUDIO_EXT.has(ext)) throw new Error("Supported audio formats: .mp3, .m4a, .wav, .aac, .ogg");

  const stem = path.basename(filename.trim(), ext).replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "track";
  const hash = createHash("sha256").update(buf).digest("hex").slice(0, 8);
  const safeName = `${stem}-${hash}${ext}`;
  const dir = path.join(musicRoot(outRoot), "uploads");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, safeName), buf);
  return { name: safeName, bytes: buf.byteLength, url: `/api/audio/file/uploads/${encodeURIComponent(safeName)}` };
}

/** Deletes a custom uploaded audio track cleanly from out/.cache/music/uploads/. */
export async function deleteUploadedAudio(outRoot: string, filename: string): Promise<boolean> {
  const target = resolveSafeAudioUploadPath(outRoot, filename);
  if (!existsSync(target)) return false;
  await unlink(target);
  return true;
}

/** Resolves a local file path for any chosen CarouselMusicOption (downloads remote IG CDN track if needed). */
export async function resolveMusicAudioPath(outRoot: string, music: CarouselMusicOption): Promise<string | null> {
  if (!music || music.source === "none") return null;

  if (music.source === "preset") {
    return ensurePresetAudioFile(outRoot, music.presetId || INSTRUMENTAL_PRESETS[0].id);
  }

  if (music.source === "upload") {
    if (!music.uploadName) throw new Error("Select an uploaded audio track");
    const target = resolveSafeAudioUploadPath(outRoot, music.uploadName);
    if (!existsSync(target)) throw new Error(`Uploaded audio file not found: ${music.uploadName}`);
    return target;
  }

  if (music.source === "ig") {
    const url = (music.downloadUrl ?? "").trim();
    if (!url) return null;
    if (!/^https:\/\//i.test(url)) throw new Error("Invalid Instagram audio download URL");
    const dir = path.join(musicRoot(outRoot), "downloads");
    await mkdir(dir, { recursive: true });
    const key = createHash("sha256").update(music.audioId || url).digest("hex").slice(0, 16);
    const target = path.join(dir, `${key}.m4a`);
    if (existsSync(target) && (await stat(target).catch(() => null))?.size) {
      return target;
    }
    const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`Could not download IG audio track (${res.status})`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength < 1024) throw new Error("Downloaded IG audio track was empty");
    await writeFile(target, buf);
    return target;
  }

  return null;
}

/**
 * Renders carousel slide 1 image with subtle slow zoom + instrumental audio track
 * into a 4:5 (1080x1350) Instagram carousel video item (`is_carousel_item=true`).
 */
export async function renderCoverSlideWithAudio(params: {
  outRoot: string;
  imagePath: string;
  audioPath: string;
  durationSec?: number;
}): Promise<string> {
  const durationSec = Math.max(4, Math.min(25, Math.round(params.durationSec ?? 8)));
  const imgStat = await stat(params.imagePath);
  const audStat = await stat(params.audioPath);
  const key = createHash("sha256")
    .update(`cover|${params.imagePath}|${imgStat.mtimeMs}|${params.audioPath}|${audStat.mtimeMs}|${durationSec}`)
    .digest("hex")
    .slice(0, 16);

  const dir = path.join(musicRoot(params.outRoot), "rendered");
  await mkdir(dir, { recursive: true });
  const outFile = path.join(dir, `cover-${key}.mp4`);
  if (existsSync(outFile) && (await stat(outFile).catch(() => null))?.size) {
    return outFile;
  }

  const frames = durationSec * 30;
  // Subtle slow zoom-in on 1080x1350 canvas padded white cleanly to match Instagram 4:5 portrait ratio.
  const vf = [
    `scale=${RENDER_WIDTH}:${RENDER_HEIGHT}:force_original_aspect_ratio=decrease`,
    `pad=${RENDER_WIDTH}:${RENDER_HEIGHT}:(ow-iw)/2:(oh-ih)/2:white`,
    `zoompan=z='min(zoom+0.0007,1.08)':d=${frames}:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=${RENDER_WIDTH}x${RENDER_HEIGHT}:fps=30`,
    "format=yuv420p",
  ].join(",");

  await runFfmpeg([
    "-y",
    "-i",
    params.imagePath,
    "-stream_loop",
    "-1",
    "-i",
    params.audioPath,
    "-t",
    String(durationSec),
    "-vf",
    vf,
    "-af",
    `afade=t=in:st=0:d=0.5,afade=t=out:st=${Math.max(1, durationSec - 1)}:d=1`,
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "21",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-movflags",
    "+faststart",
    "-shortest",
    outFile,
  ]);

  return outFile;
}

/**
 * Stitches 1..10 ordered carousel images into a continuous 1080x1350 slideshow Reel MP4
 * with smooth crossfades and instrumental audio across all slides.
 */
export async function renderCarouselSlideshowVideo(params: {
  outRoot: string;
  imagePaths: string[];
  audioPath: string | null;
  slideSec?: number;
}): Promise<string> {
  if (params.imagePaths.length === 0) throw new Error("At least 1 image is required for a slideshow Reel");
  const slideSec = Math.max(1.8, Math.min(6, Number(params.slideSec ?? 2.8)));
  const fadeSec = params.imagePaths.length > 1 ? 0.35 : 0;

  const sigParts = await Promise.all(
    params.imagePaths.map(async (p) => `${p}:${(await stat(p)).mtimeMs}`),
  );
  const audSig = params.audioPath ? `${params.audioPath}:${(await stat(params.audioPath)).mtimeMs}` : "silent";
  const key = createHash("sha256")
    .update(`reel|${sigParts.join(",")}|${audSig}|${slideSec}`)
    .digest("hex")
    .slice(0, 16);

  const dir = path.join(musicRoot(params.outRoot), "rendered");
  await mkdir(dir, { recursive: true });
  const outFile = path.join(dir, `slideshow-${key}.mp4`);
  if (existsSync(outFile) && (await stat(outFile).catch(() => null))?.size) {
    return outFile;
  }

  if (params.imagePaths.length === 1 && params.audioPath) {
    return renderCoverSlideWithAudio({
      outRoot: params.outRoot,
      imagePath: params.imagePaths[0],
      audioPath: params.audioPath,
      durationSec: Math.max(5, Math.round(slideSec * 2)),
    });
  }

  const totalDur = Math.max(
    4,
    params.imagePaths.length * slideSec - Math.max(0, params.imagePaths.length - 1) * fadeSec,
  );

  const inputs: string[] = [];
  for (const img of params.imagePaths) {
    inputs.push("-loop", "1", "-t", String(slideSec), "-i", img);
  }
  const audioInputIdx = params.imagePaths.length;
  if (params.audioPath) {
    inputs.push("-stream_loop", "-1", "-i", params.audioPath);
  } else {
    inputs.push("-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo");
  }

  const filters: string[] = [];
  for (let i = 0; i < params.imagePaths.length; i++) {
    filters.push(
      `[${i}:v]scale=${RENDER_WIDTH}:${RENDER_HEIGHT}:force_original_aspect_ratio=decrease,pad=${RENDER_WIDTH}:${RENDER_HEIGHT}:(ow-iw)/2:(oh-ih)/2:white,setsar=1,fps=30,format=yuv420p[v${i}]`,
    );
  }

  let videoOutLabel = "v0";
  if (params.imagePaths.length > 1) {
    let prev = "v0";
    for (let i = 1; i < params.imagePaths.length; i++) {
      const offset = Number((i * (slideSec - fadeSec)).toFixed(2));
      const next = i === params.imagePaths.length - 1 ? "vout" : `x${i}`;
      filters.push(`[${prev}][v${i}]xfade=transition=fade:duration=${fadeSec}:offset=${offset}[${next}]`);
      prev = next;
    }
    videoOutLabel = "vout";
  }

  if (params.audioPath) {
    const fadeOutAt = Math.max(0.5, Number((totalDur - 0.8).toFixed(2)));
    filters.push(`[${audioInputIdx}:a]atrim=0:${totalDur.toFixed(2)},asetpts=PTS-STARTPTS,afade=t=in:st=0:d=0.4,afade=t=out:st=${fadeOutAt}:d=0.8[aout]`);
  } else {
    filters.push(`[${audioInputIdx}:a]atrim=0:${totalDur.toFixed(2)},asetpts=PTS-STARTPTS[aout]`);
  }

  await runFfmpeg([
    "-y",
    ...inputs,
    "-filter_complex",
    filters.join(";"),
    "-map",
    `[${videoOutLabel}]`,
    "-map",
    "[aout]",
    "-t",
    totalDur.toFixed(2),
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "21",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-movflags",
    "+faststart",
    outFile,
  ]);

  return outFile;
}

/** Reads an audio file safely from out/.cache/music/ (presets or uploads). */
export async function readMusicAsset(outRoot: string, kind: "presets" | "uploads", name: string): Promise<{ bytes: Buffer; mime: string } | null> {
  const clean = path.basename(name.trim());
  if (!clean || !/^[A-Za-z0-9._-]{1,120}$/.test(clean)) return null;
  const target = path.join(musicRoot(outRoot), kind, clean);
  if (!existsSync(target) && kind === "presets") {
    const id = clean.replace(/\.m4a$/i, "");
    if (INSTRUMENTAL_PRESETS.some((p) => p.id === id)) {
      await ensurePresetAudioFile(outRoot, id);
    }
  }
  if (!existsSync(target)) return null;
  const ext = path.extname(clean).toLowerCase();
  const mime =
    ext === ".mp3"
      ? "audio/mpeg"
      : ext === ".wav"
        ? "audio/wav"
        : ext === ".ogg"
          ? "audio/ogg"
          : "audio/mp4";
  return { bytes: await readFile(target), mime };
}
