import path from 'node:path';

// Keep the distribution source-only. Use the host PATH or an explicit bin directory.
export function ffmpegExecutable(name) {
  const directory = process.env.CUEBANK_FFMPEG_DIR;
  if (!directory) return name;
  return path.join(directory, process.platform === 'win32' ? `${name}.exe` : name);
}
