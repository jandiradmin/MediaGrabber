// Склейка двух фрагментированных MP4 (DASH-дорожки: видео + звук) в один MP4
// без перекодирования. Берём ftyp и moov видео, добавляем в moov дорожку звука
// (track_ID = 2), а фрагменты moof+mdat обеих дорожек выкладываем по времени.
// Требование: tfhd без явного base_data_offset (смещения считаются от moof),
// так Instagram/Facebook и большинство DASH-упаковщиков и пишут.
(() => {
  const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'mvex', 'moof', 'traf', 'edts']);
  const td = new TextDecoder('latin1');
  const te = new TextEncoder();

  function boxes(buf, start = 0, end = buf.length) {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const out = [];
    let off = start;
    while (off + 8 <= end) {
      let size = dv.getUint32(off);
      const type = td.decode(buf.subarray(off + 4, off + 8));
      let hdr = 8;
      if (size === 1) { size = Number(dv.getBigUint64(off + 8)); hdr = 16; } else if (size === 0) size = end - off;
      if (size < hdr || off + size > end) throw new Error(`битый бокс ${type}`);
      out.push({ type, start: off, end: off + size, body: off + hdr });
      off += size;
    }
    return out;
  }
  const child = (buf, b, type) => boxes(buf, b.body, b.end).find((x) => x.type === type);
  const children = (buf, b, type) => boxes(buf, b.body, b.end).filter((x) => x.type === type);

  function makeBox(type, parts) {
    const size = 8 + parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(size);
    new DataView(out.buffer).setUint32(0, size);
    out.set(te.encode(type), 4);
    let off = 8;
    for (const p of parts) { out.set(p, off); off += p.length; }
    return out;
  }

  // Копия бокса, по которой можно ходить и править
  const copy = (buf, b) => buf.slice(b.start, b.end);
  const dvOf = (a) => new DataView(a.buffer, a.byteOffset, a.byteLength);

  function trackInfo(buf) {
    const top = boxes(buf);
    const moov = top.find((b) => b.type === 'moov');
    if (!moov) throw new Error('нет moov');
    const mvhd = child(buf, moov, 'mvhd');
    const dv = dvOf(buf);
    const mvTs = buf[mvhd.body] === 1 ? dv.getUint32(mvhd.body + 20) : dv.getUint32(mvhd.body + 12);
    const traks = children(buf, moov, 'trak');
    if (traks.length !== 1) throw new Error(`ожидалась одна дорожка, а их ${traks.length}`);
    const mdhd = child(buf, child(buf, traks[0], 'mdia'), 'mdhd');
    const mdTs = buf[mdhd.body] === 1 ? dv.getUint32(mdhd.body + 20) : dv.getUint32(mdhd.body + 12);
    const mvex = child(buf, moov, 'mvex');
    if (!mvex) throw new Error('файл не фрагментированный');
    const frags = [];
    let cur = null;
    for (const b of top) {
      if (b.type === 'moof') { cur = { moof: b, mdats: [], time: 0 }; frags.push(cur); }
      else if (b.type === 'mdat' && cur) cur.mdats.push(b);
    }
    if (!frags.length) throw new Error('нет фрагментов');
    for (const f of frags) {
      for (const traf of children(buf, f.moof, 'traf')) {
        const tfhd = child(buf, traf, 'tfhd');
        if (buf[tfhd.body + 3] & 0x01) throw new Error('tfhd с base_data_offset не поддерживается');
        const tfdt = child(buf, traf, 'tfdt');
        if (tfdt) f.time = (buf[tfdt.body] === 1 ? Number(dv.getBigUint64(tfdt.body + 4)) : dv.getUint32(tfdt.body + 4)) / mdTs;
      }
    }
    return { buf, top, moov, mvhd, mvTs, trak: traks[0], mvex, frags };
  }

  // Меняет track_ID (и при необходимости длительность в масштабе mvhd) в копии trak
  function patchTrak(trak, id, scale) {
    const dv = dvOf(trak);
    const root = { body: 8, end: trak.length };
    const tkhd = child(trak, root, 'tkhd');
    const v1 = trak[tkhd.body] === 1;
    dv.setUint32(tkhd.body + (v1 ? 20 : 12), id);
    if (scale !== 1) {
      if (v1) dv.setBigUint64(tkhd.body + 28, BigInt(Math.round(Number(dv.getBigUint64(tkhd.body + 28)) * scale)));
      else dv.setUint32(tkhd.body + 20, Math.round(dv.getUint32(tkhd.body + 20) * scale));
      const edts = child(trak, root, 'edts');
      const elst = edts && child(trak, edts, 'elst');
      if (elst) {
        const ev1 = trak[elst.body] === 1;
        const n = dv.getUint32(elst.body + 4);
        for (let i = 0, p = elst.body + 8; i < n; i++, p += ev1 ? 20 : 12) {
          if (ev1) dv.setBigUint64(p, BigInt(Math.round(Number(dv.getBigUint64(p)) * scale)));
          else dv.setUint32(p, Math.round(dv.getUint32(p) * scale));
        }
      }
    }
    return trak;
  }

  function patchTrex(buf, mvex, id) {
    const t = copy(buf, child(buf, mvex, 'trex'));
    dvOf(t).setUint32(12, id);
    return t;
  }

  function patchMoof(buf, moof, id, seq) {
    const m = copy(buf, moof);
    const dv = dvOf(m);
    const root = { body: 8, end: m.length };
    dv.setUint32(child(m, root, 'mfhd').body + 4, seq);
    for (const traf of children(m, root, 'traf')) dv.setUint32(child(m, traf, 'tfhd').body + 4, id);
    return m;
  }

  /** @returns {Uint8Array[]} части итогового файла (для new Blob(parts)) */
  function muxFmp4(videoBuf, audioBuf) {
    const v = trackInfo(new Uint8Array(videoBuf));
    const a = trackInfo(new Uint8Array(audioBuf));

    const mvhd = copy(v.buf, v.mvhd);
    dvOf(mvhd).setUint32(mvhd.length - 4, 3); // next_track_ID
    const meta = child(v.buf, v.moov, 'meta');
    const mehd = child(v.buf, v.mvex, 'mehd');
    const moov = makeBox('moov', [
      mvhd,
      ...(meta ? [copy(v.buf, meta)] : []),
      patchTrak(copy(v.buf, v.trak), 1, 1),
      patchTrak(copy(a.buf, a.trak), 2, v.mvTs / a.mvTs),
      makeBox('mvex', [...(mehd ? [copy(v.buf, mehd)] : []), patchTrex(v.buf, v.mvex, 1), patchTrex(a.buf, a.mvex, 2)]),
    ]);

    const all = [
      ...v.frags.map((f, i) => ({ ...f, src: v, id: 1, i })),
      ...a.frags.map((f, i) => ({ ...f, src: a, id: 2, i })),
    ].sort((x, y) => x.time - y.time || x.id - y.id || x.i - y.i);

    const ftyp = v.top.find((b) => b.type === 'ftyp');
    const parts = [...(ftyp ? [v.buf.subarray(ftyp.start, ftyp.end)] : []), moov];
    let seq = 1;
    for (const f of all) {
      parts.push(patchMoof(f.src.buf, f.moof, f.id, seq++));
      for (const m of f.mdats) parts.push(f.src.buf.subarray(m.start, m.end));
    }
    return parts;
  }

  globalThis.muxFmp4 = muxFmp4;
})();
