'use strict';

// Broadcasts often carry several audio tracks, and the audio description for
// blind viewers can be the first one. ffmpeg already lists the tracks while it
// opens its input, so they are read from its log: a separate ffprobe would need
// a second connection to the receiver and double every channel's start-up time.

const { spawn: spawnProcess } = require('node:child_process');

const DEFAULT_AUDIO_MAP = /^0:(?:p:\d+:)?a:0\?$/;
const TRACK_ID = /^(?:0x[0-9a-f]{1,8}|\d{1,4})$/i;
const STREAM_LINE = /^\s*Stream #0:(\d+)(?:\[(0x[0-9a-f]+)\])?(?:\(([^)]*)\))?: (\w+): (\w+)(.*)$/i;
const PROGRAM_LINE = /^\s*(?:Program (\d+)|No Program)/;
const MAPPING_LINE = /^\s*Stream #0:(\d+) -> #0:\d+/;
const LEVEL_PREFIX = /\[(panic|fatal|error|warning|info|verbose|debug|trace)\] /;
// "nar" (narrative) is the UK broadcasters' code for audio description, "qad" the French one.
const DESCRIPTION_LANGUAGES = new Set(['nar', 'qad']);
const MAX_REMEMBERED_CHANNELS = 1000;
// The receiver needs a moment to free the stream before it is opened again.
const RECEIVER_SETTLE_MS = 300;

const languageNames = new Intl.DisplayNames(['en'], { type: 'language' });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

/** @returns {string | null} The track id if well-formed, else null. */
function parseTrackId(value) {
  return typeof value === 'string' && TRACK_ID.test(value) ? value.toLowerCase() : null;
}

function languageLabel(code) {
  if (!code || code === 'und') return 'Unknown language';
  if (code === 'qaa') return 'Original language';
  try {
    const name = languageNames.of(code);
    return name === code ? code.toUpperCase() : name;
  } catch {
    return code.toUpperCase(); // not a valid language code
  }
}

function describeTrack({ language, codec, audioDescription }) {
  const parts = [];
  if (!DESCRIPTION_LANGUAGES.has(language)) parts.push(languageLabel(language));
  if (audioDescription) parts.push('Audio description');
  return `${parts.join(' – ')} (${codec.toUpperCase()})`;
}

/**
 * Reads the audio tracks out of the input description ffmpeg logs.
 *
 * @param {string[]} lines Log lines without their level prefix.
 * @returns {{tracks: object[], currentIndex: number | null}} The selectable
 *   tracks, and the input index of the one ffmpeg is using.
 */
function parseAudioTracks(lines) {
  const streams = new Map();
  const mapped = [];
  let program = null;
  let inInput = false;
  for (const line of lines) {
    if (/^Input #0/.test(line)) { inInput = true; continue; }
    if (/^Stream mapping:/.test(line)) { inInput = false; continue; }
    const mapping = MAPPING_LINE.exec(line);
    if (mapping) { mapped.push(Number(mapping[1])); continue; }
    if (!inInput) continue;
    const programHeader = PROGRAM_LINE.exec(line);
    if (programHeader) { program = programHeader[1] ?? null; continue; }
    const match = STREAM_LINE.exec(line);
    if (!match) continue;
    const [, index, pid, languages, type, codec, details] = match;
    const stream = streams.get(Number(index)) || {
      index: Number(index), pid, type, codec, programs: new Set(),
      language: (languages || '').split(',')[0].toLowerCase() || null,
      details,
    };
    stream.programs.add(program);
    streams.set(stream.index, stream);
  }

  // Only offer sound that belongs to the picture being shown: an IPTV playlist
  // lists every quality level as a programme with its own copy of the sound.
  const video = mapped.map(i => streams.get(i)).find(s => s?.type === 'Video');
  const audio = [...streams.values()].filter(s => s.type === 'Audio');
  const sameProgram = audio.filter(s => video && [...s.programs].some(p => video.programs.has(p)));
  const selectable = sameProgram.length ? sameProgram : audio;

  const tracks = selectable.map(({ index, pid, language, codec, details }) => {
    // The PID survives a reconnect, the index may not. Not every input has unique PIDs.
    const pidIsUnique = pid && [...streams.values()].filter(s => s.pid === pid).length === 1;
    const audioDescription = DESCRIPTION_LANGUAGES.has(language)
      || /\((?:visual impaired|descriptions)\)/.test(details);
    const track = {
      index, id: pidIsUnique ? pid.toLowerCase() : String(index), language, codec, audioDescription,
    };
    return { ...track, label: describeTrack(track) };
  });
  for (const label of new Set(tracks.map(t => t.label))) {
    const same = tracks.filter(t => t.label === label);
    if (same.length > 1) same.forEach((t, i) => { t.label = `${label} ${i + 1}`; });
  }
  const currentIndex = mapped.find(i => streams.get(i)?.type === 'Audio') ?? null;
  return { tracks, currentIndex };
}

/**
 * The requested track if the channel has it; otherwise the first one that is
 * not an audio description.
 */
function chooseTrack(tracks, requestedId, currentIndex) {
  const current = tracks.find(t => t.index === currentIndex);
  return tracks.find(t => t.id === requestedId)
    || (current && !current.audioDescription ? current : null)
    || tracks.find(t => !t.audioDescription)
    || current
    || tracks[0]
    || null;
}

/** Replaces the "first audio track" mapping in ffmpeg arguments by one track. */
function withAudioTrack(args, trackId) {
  const position = args.findIndex(arg => DEFAULT_AUDIO_MAP.test(arg));
  if (position === -1) throw new Error('ffmpeg arguments have no default audio mapping');
  if (!trackId) return [...args];
  const specifier = trackId.startsWith('0x') ? `i:${trackId}` : trackId;
  return args.with(position, `0:${specifier}?`);
}

/** Raises the log level so that ffmpeg describes its input. */
function withInputDescription(args) {
  const position = args.indexOf('-loglevel');
  if (position === -1) throw new Error('ffmpeg arguments have no -loglevel');
  return ['-nostats', ...args.with(position + 1, 'level+info')];
}

/**
 * Collects ffmpeg's log until it has chosen its streams (or ended). Warnings
 * and errors go to `onLog`; the rest only exists because of the raised level.
 */
function readInputDescription(stderr, onLog) {
  return new Promise(resolve => {
    const description = [];
    let pending = '';
    let mappingSeen = false;
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(description); } };

    const onLine = raw => {
      const level = LEVEL_PREFIX.exec(raw)?.[1];
      const line = raw.replace(LEVEL_PREFIX, '');
      if (level && level !== 'info') { if (line.trim()) onLog(line.trim()); return; }
      if (done) return;
      if (mappingSeen && !MAPPING_LINE.test(line)) { finish(); return; }
      if (/^Stream mapping:/.test(line)) mappingSeen = true;
      description.push(line);
    };
    stderr.setEncoding('utf8');
    stderr.on('data', chunk => {
      const lines = (pending + chunk).split(/\r?\n|\r/);
      pending = lines.pop();
      lines.forEach(onLine);
    });
    stderr.on('close', () => { if (pending) onLine(pending); finish(); });
  });
}

const defaultTrackByChannel = new Map();

function rememberDefaultTrack(channel, trackId) {
  if (defaultTrackByChannel.size >= MAX_REMEMBERED_CHANNELS) defaultTrackByChannel.clear();
  defaultTrackByChannel.set(channel, trackId);
}

/**
 * Starts ffmpeg on the right audio track. When it turns out to have opened the
 * wrong one it is restarted once, before any of its output has been used; the
 * choice is remembered, so the next start of that channel is right at once.
 *
 * @param {object} options
 * @param {string[]} options.args ffmpeg arguments mapping the first audio track.
 * @param {string} options.channel Key under which the default is remembered.
 * @param {string | null} options.requestedId Track the viewer asked for.
 * @param {(line: string) => void} options.onLog Receives warnings and errors.
 * @param {(ff: import('node:child_process').ChildProcess) => void} options.onSpawn
 *   Called for every process started, so the caller can stop it.
 * @param {() => boolean} options.isCancelled Checked before a restart.
 * @returns {Promise<null | {ff: object, closed: Promise<number>, tracks: object[],
 *   selectedId: string | null}>} null when cancelled before a restart.
 */
async function startWithAudioTrack({
  args, channel, requestedId, onLog, onSpawn, isCancelled,
  spawn = spawnProcess, settleMs = RECEIVER_SETTLE_MS,
}) {
  let trackId = requestedId || defaultTrackByChannel.get(channel) || null;
  for (let restarted = false; ; restarted = true) {
    const ff = spawn('ffmpeg', withInputDescription(withAudioTrack(args, trackId)));
    const closed = new Promise(resolve => {
      ff.once('error', err => { onLog(`spawn error: ${err.message}`); resolve(-1); });
      ff.once('close', code => resolve(code));
    });
    onSpawn(ff);

    const { tracks, currentIndex } = parseAudioTracks(await readInputDescription(ff.stderr, onLog));
    const wanted = chooseTrack(tracks, requestedId, currentIndex);
    if (!wanted || wanted.index === currentIndex || restarted) {
      const current = tracks.find(t => t.index === currentIndex);
      if (current && current.id !== requestedId) rememberDefaultTrack(channel, current.id);
      return { ff, closed, tracks, selectedId: current?.id ?? null };
    }

    // SIGKILL: a polite stop would make ffmpeg finish its output files first.
    ff.stdout.resume();
    ff.kill('SIGKILL');
    await closed;
    await delay(settleMs);
    if (isCancelled()) return null;
    trackId = wanted.id;
  }
}

/** The part of a track list that clients get. */
function publicTracks(tracks) {
  return tracks.map(({ id, label, language, audioDescription }) => (
    { id, label, language, audioDescription }
  ));
}

/** Track list as an HTTP header value (which must be ASCII). */
function audioTracksHeader({ tracks, selectedId }) {
  return encodeURIComponent(JSON.stringify({ selected: selectedId, tracks: publicTracks(tracks) }));
}

module.exports = {
  parseTrackId, parseAudioTracks, chooseTrack, withAudioTrack, startWithAudioTrack,
  publicTracks, audioTracksHeader,
};
