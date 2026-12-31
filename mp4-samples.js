// Count actual MP4 video samples, not RAF calls or audio packets. Safari can
// deliver a fragmented movie (trun) or an ordinary sample table (stsz).
function reader(bytes) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = (p) => data.getUint32(p);
  const tag = (p) => String.fromCharCode(...bytes.subarray(p, p + 4));
  const root = { start: 0, end: data.byteLength };
  function* boxes(parent, type) {
    for (let at = parent.start; at + 8 <= parent.end;) {
      const size = u32(at);
      const start = at + (size === 1 ? 16 : 8);
      const end = !size ? parent.end : at + (size === 1 ? Number(data.getBigUint64(at + 8)) : size);
      if (end < start || end > parent.end) throw new RangeError('Invalid MP4 box');
      if (!type || tag(at + 4) === type) yield { start, end, at, type: tag(at + 4) };
      at = end;
    }
  }
  const child = (box, type) => boxes(box, type).next().value;
  return { data, u32, tag, root, boxes, child };
}

export function videoSamples(bytes) {
  const { u32, tag, root, boxes, child } = reader(bytes);
  try {
    const movie = child(root, 'moov');
    if (!movie) return null;
    for (const track of boxes(movie, 'trak')) {
      const media = child(track, 'mdia');
      if (tag(child(media, 'hdlr').start + 8) !== 'vide') continue;
      const header = child(track, 'tkhd').start;
      const id = u32(header + (bytes[header] === 1 ? 20 : 12));
      const table = child(child(media, 'minf'), 'stbl');
      const sizes = child(table, 'stsz') || child(table, 'stz2');
      let samples = sizes ? u32(sizes.start + 8) : 0;
      for (const part of boxes(root, 'moof')) {
        for (const fragment of boxes(part, 'traf')) {
          if (u32(child(fragment, 'tfhd').start + 4) !== id) continue;
          for (const run of boxes(fragment, 'trun')) samples += u32(run.start + 4);
        }
      }
      return samples;
    }
    return 0;
  } catch {
    return null;
  }
}

// Read the sample boundaries of the browser's own MediaRecorder output.
// No external files are accepted. Keep packet data as views over the original
// buffer and reject incomplete or unsupported tables before writing a movie.
export function recordedTracks(bytes, { audioOnly = false } = {}) {
  const { data, u32, root, child, boxes } = reader(bytes);
  const movie = child(root, 'moov');
  const tracks = new Map();
  const read64 = p => Number(data.getBigUint64(p));
  const check = ok => { if (!ok) throw new Error('Incomplete MP4 recording.'); };
  const packet = (track, at, size, delta, key) => {
    check(at >= 0 && size > 0 && at + size <= bytes.length && track.samples.length < 100000);
    track.samples.push({ data: bytes.subarray(at, at + size), time: track.ticks / track.scale, key });
    track.ticks += delta;
  };
  function tableSamples(track, table) {
    const sizes = child(table, 'stsz');
    if (!sizes || !u32(sizes.start + 8)) return;
    const n = u32(sizes.start + 8), fixed = u32(sizes.start + 4);
    check(n <= 100000);
    const offsets = child(table, 'stco') || child(table, 'co64');
    const chunks = child(table, 'stsc').start;
    const times = child(table, 'stts').start;
    const sync = child(table, 'stss');
    let ti = 0, left = 0, duration = 0, group = 0, i = 0, k = 0;
    for (let c = 0; c < u32(offsets.start + 4) && i < n; c++) {
      let pos = offsets.type === 'co64' ? read64(offsets.start + 8 + c*8) : u32(offsets.start + 8 + c*4);
      if (group + 1 < u32(chunks + 4) && u32(chunks + 20 + group*12) === c + 1) group++;
      const count = u32(chunks + 12 + group*12);
      check(count > 0 && i + count <= n);
      for (let j = 0; j < count; j++, i++) {
        if (!left) {
          check(ti < u32(times + 4));
          left = u32(times + 8 + ti*8);
          duration = u32(times + 12 + ti++*8);
        }
        left--;
        const size = fixed || u32(sizes.start + 12 + i*4);
        const key = !sync || (k < u32(sync.start + 4) && u32(sync.start + 8 + k*4) === i + 1);
        if (key) k++;
        packet(track, pos, size, duration, key);
        pos += size;
      }
    }
    check(i === n);
  }
  for (const track of boxes(movie, 'trak')) {
    const tk = child(track, 'tkhd').start;
    const id = u32(tk + (bytes[tk] ? 20 : 12));
    const media = child(track, 'mdia');
    const md = child(media, 'mdhd').start;
    const scale = u32(md + (bytes[md] ? 20 : 12));
    const table = child(child(media, 'minf'), 'stbl');
    const sd = child(table, 'stsd');
    const entry = boxes({ start: sd.start + 8, end: sd.end }).next().value;
    const codec = { avc1: 'avc', vp09: 'vp9', mp4a: 'aac', Opus: 'opus' }[entry.type];
    if (!codec) continue;
    const video = codec === 'avc' || codec === 'vp9';
    check(scale && (video || (u32(entry.start + 24) >>> 16) === 48000));
    const t = { codec, video, scale, samples: [], ticks: 0 };
    if (video) {
      t.width = data.getUint16(entry.start + 24);
      t.height = data.getUint16(entry.start + 26);
      const avc = child({ start: entry.start + 78, end: entry.end }, 'avcC');
      if (avc) t.description = bytes.slice(avc.start, avc.end);
    }
    tableSamples(t, table);
    tracks.set(id, t);
  }
  const ext = child(movie, 'mvex');
  for (const part of boxes(root, 'moof')) {
    let pos = part.end + 8;
    for (const fragment of boxes(part, 'traf')) {
      const h = child(fragment, 'tfhd').start;
      const flags = u32(h), id = u32(h + 4), track = tracks.get(id);
      if (!track) continue;
      const defaults = ext && [...boxes(ext, 'trex')].find(b => u32(b.start + 4) === id);
      let p = h + 8;
      const word = () => { p += 4; return u32(p - 4); };
      const base = flags & 1 ? read64(p) : part.at;
      if (flags & 1) p += 8;
      if (flags & 2) p += 4;
      const duration = flags & 8 ? word() : defaults && u32(defaults.start + 12);
      const size = flags & 16 ? word() : defaults && u32(defaults.start + 16);
      const sampleFlags = flags & 32 ? word() : defaults && u32(defaults.start + 20);
      for (const run of boxes(fragment, 'trun')) {
        p = run.start;
        const options = word(), n = word();
        if (options & 1) pos = base + (word() | 0);
        const first = options & 4 ? word() : sampleFlags;
        for (let i = 0; i < n; i++) {
          const delta = options & 256 ? word() : duration;
          const length = options & 512 ? word() : size;
          const state = options & 1024 ? word() : i ? sampleFlags : first;
          if (options & 2048) word();
          check(p <= run.end);
          packet(track, pos, length, delta, !(state & 0x10000));
          pos += length;
        }
      }
    }
  }
  const found = [...tracks.values()];
  const video = found.find(t => t.video), audio = found.find(t => !t.video);
  check((audioOnly || video?.samples[0]?.key) && audio?.samples.length);
  return { video, audio };
}
