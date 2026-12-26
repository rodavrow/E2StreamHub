'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const {
  parseTrackId, parseAudioTracks, chooseTrack, withAudioTrack, startWithAudioTrack,
  audioTracksHeader,
} = require('../src/lib/audio-tracks');

const VIDEO = '  Stream #0:0[0x100]: Video: h264 (High), yuv420p, 1920x1080, 25 fps';
const DESCRIPTION = '  Stream #0:1[0x101](eng): Audio: mp2 (mp3float), 48000 Hz, stereo, fltp, 256 kb/s (visual impaired) (descriptions)';
const MAIN = '  Stream #0:2[0x102](eng): Audio: mp2 (mp3float), 48000 Hz, stereo, fltp, 256 kb/s';
const logFor = (streams, audioIndex) => [
  "Input #0, mpegts, from 'http://receiver/':", '  Program 100 ', ...streams,
  'Stream mapping:', '  Stream #0:0 -> #0:0 (h264 (native) -> h264 (libx264))',
  ...(audioIndex === null ? [] : [`  Stream #0:${audioIndex} -> #0:1 (mp2 (native) -> aac (native))`]),
  "Output #0, mp4, to 'pipe:1':",
  '  Stream #0:1(eng): Audio: aac (LC), 48000 Hz, stereo',
];

// ffmpeg stand-in: maps the first track, or the one asked for by PID.
function fakeFfmpeg(streams) {
  const calls = [];
  const spawn = (_command, args) => {
    calls.push(args);
    const ff = new EventEmitter();
    ff.stdout = new PassThrough();
    ff.stderr = new PassThrough();
    ff.kill = () => { ff.stderr.destroy(); setImmediate(() => ff.emit('close', null)); };
    const pid = args.map(a => /^0:i:(0x\w+)\?$/.exec(a)?.[1]).find(Boolean);
    const audio = streams.filter(s => s.includes('Audio:'));
    const line = pid ? audio.find(s => s.includes(`[${pid}]`)) : audio[0];
    const index = line ? Number(/#0:(\d+)/.exec(line)[1]) : null;
    setImmediate(() => ff.stderr.write(logFor(streams, index).map(l => `[info] ${l}\n`).join('')));
    return ff;
  };
  return { spawn, calls };
}

let channelCount = 0;
const start = (spawn, options = {}) => startWithAudioTrack({
  args: ['-loglevel', 'warning', '-i', 'x', '-map', '0:p:100:a:0?'],
  channel: `channel-${++channelCount}`, requestedId: null, settleMs: 0,
  onLog: () => {}, onSpawn: () => {}, isCancelled: () => false, spawn, ...options,
});

test('reads tracks, their labels and the one in use', () => {
  const { tracks, currentIndex } = parseAudioTracks(logFor([VIDEO, DESCRIPTION, MAIN], 1));

  assert.equal(currentIndex, 1);
  assert.deepEqual(tracks.map(t => [t.id, t.label, t.audioDescription]), [
    ['0x101', 'English – Audio description (MP2)', true],
    ['0x102', 'English (MP2)', false],
  ]);
});

test('recognises the UK "nar" language code as audio description', () => {
  const { tracks } = parseAudioTracks(logFor([VIDEO, MAIN.replace('eng', 'nar')], 2));

  assert.equal(tracks[0].audioDescription, true);
  assert.equal(tracks[0].label, 'Audio description (MP2)');
});

test('numbers tracks that would look the same', () => {
  const twin = MAIN.replace('0:2[0x102]', '0:3[0x103]');
  const { tracks } = parseAudioTracks(logFor([VIDEO, MAIN, twin], 2));

  assert.deepEqual(tracks.map(t => t.label), ['English (MP2) 1', 'English (MP2) 2']);
});

test('uses the index when a PID is missing or not unique', () => {
  const noPid = '  Stream #0:1: Audio: aac (LC), 48000 Hz, stereo';
  const samePid = MAIN.replace('0x102', '0x100');
  const { tracks } = parseAudioTracks(logFor([VIDEO, noPid, samePid], 1));

  assert.deepEqual(tracks.map(t => t.id), ['1', '2']);
});

test('leaves out the sound of other programmes', () => {
  const other = ['  Program 200 ', '  Stream #0:3[0x203](ger): Audio: mp2, 48000 Hz, stereo'];
  const { tracks } = parseAudioTracks(logFor([VIDEO, MAIN, ...other], 2));

  assert.deepEqual(tracks.map(t => t.id), ['0x102']);
});

test('keeps the audio description when there is nothing else', () => {
  const { tracks } = parseAudioTracks(logFor([VIDEO, DESCRIPTION], 1));

  assert.equal(chooseTrack(tracks, null, 1).id, '0x101');
});

test('returns no track for a channel without sound', () => {
  assert.equal(chooseTrack([], null, null), null);
});

test('accepts only well-formed track ids', () => {
  assert.equal(parseTrackId('0x1FF'), '0x1ff');
  assert.equal(parseTrackId('12'), '12');
  for (const bad of [undefined, null, '', '0x', '1 -i /etc/passwd', ['1'], '-1']) {
    assert.equal(parseTrackId(bad), null);
  }
});

test('replaces only the audio mapping', () => {
  const args = ['-map', '0:v:0?', '-map', '0:a:0?'];

  assert.deepEqual(withAudioTrack(args, '0x102'), ['-map', '0:v:0?', '-map', '0:i:0x102?']);
  assert.deepEqual(withAudioTrack(args, '2'), ['-map', '0:v:0?', '-map', '0:2?']);
  assert.throws(() => withAudioTrack(['-i', 'x'], '2'), /no default audio mapping/);
});

test('does not restart a channel whose first track is the normal one', async () => {
  const { spawn, calls } = fakeFfmpeg([VIDEO, MAIN, DESCRIPTION]);

  const { selectedId } = await start(spawn);

  assert.equal(selectedId, '0x102');
  assert.equal(calls.length, 1);
});

test('regression: skips an audio description that comes first, and remembers it', async () => {
  const { spawn, calls } = fakeFfmpeg([VIDEO, DESCRIPTION, MAIN]);

  assert.equal((await start(spawn, { channel: 'bbc' })).selectedId, '0x102');
  assert.equal(calls.length, 2);
  assert.equal((await start(spawn, { channel: 'bbc' })).selectedId, '0x102');
  assert.equal(calls.length, 3);
});

test('plays the audio description when asked, without making it the default', async () => {
  const { spawn } = fakeFfmpeg([VIDEO, DESCRIPTION, MAIN]);

  const asked = await start(spawn, { channel: 'itv', requestedId: '0x101' });
  const next = await start(spawn, { channel: 'itv' });

  assert.equal(asked.selectedId, '0x101');
  assert.equal(next.selectedId, '0x102');
});

test('falls back to the default when the requested track is gone', async () => {
  const { spawn } = fakeFfmpeg([VIDEO, DESCRIPTION, MAIN]);

  assert.equal((await start(spawn, { requestedId: '0x999' })).selectedId, '0x102');
});

test('does not restart once cancelled', async () => {
  const { spawn, calls } = fakeFfmpeg([VIDEO, DESCRIPTION, MAIN]);

  assert.equal(await start(spawn, { isCancelled: () => true }), null);
  assert.equal(calls.length, 1);
});

test('reports a missing ffmpeg instead of hanging', async () => {
  const { spawn } = require('node:child_process');
  const log = [];

  const started = await start((_cmd, args) => spawn('/nonexistent/ffmpeg', args), {
    onLog: line => log.push(line),
  });

  assert.equal(await started.closed, -1);
  assert.match(log.join(), /ENOENT/);
});

test('passes on warnings but not the descriptive log lines', async () => {
  const log = [];
  const spawn = () => {
    const ff = new EventEmitter();
    ff.stdout = new PassThrough();
    ff.stderr = new PassThrough();
    setImmediate(() => {
      ff.stderr.end('[info] Input #0\n[h264 @ 0x1] [error] non-existing PPS\n');
      ff.emit('close', 1);
    });
    return ff;
  };

  await start(spawn, { onLog: line => log.push(line) });

  assert.deepEqual(log, ['[h264 @ 0x1] non-existing PPS']);
});

test('the response header is ASCII and leaves out internals', () => {
  const { tracks } = parseAudioTracks(logFor([VIDEO, DESCRIPTION, MAIN], 2));
  const header = audioTracksHeader({ tracks, selectedId: '0x102' });

  assert.match(header, /^[\x20-\x7e]+$/);
  const value = JSON.parse(decodeURIComponent(header));
  assert.equal(value.selected, '0x102');
  assert.deepEqual(Object.keys(value.tracks[0]), ['id', 'label', 'language', 'audioDescription']);
});
