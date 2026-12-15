// Shared helpers for the table page and the dealer console.
(function () {
  const SUIT = { S: '♠', H: '♥', D: '♦', C: '♣' };

  function cardEl(code, { small = false } = {}) {
    const el = document.createElement('div');
    const rank = code.slice(0, -1);
    const suit = code.slice(-1);
    const face = rank === 'J' || rank === 'Q' || rank === 'K';
    el.className = 'card' + (suit === 'H' || suit === 'D' ? ' red' : '') + (small ? ' small' : '') + (face ? ' face' : '');
    const idx = `<b>${rank}</b><i>${SUIT[suit]}</i>`;
    el.innerHTML = `<div class="idx">${idx}</div><div class="pip">${face ? `<span>${rank}</span>` : SUIT[suit]}</div><div class="idx br">${idx}</div>`;
    return el;
  }

  // A casino chip. value in major units; colour picked by its position in the chip list.
  function chipEl(value, chips, cls = '') {
    const el = document.createElement('div');
    const i = Math.max(0, chips.indexOf(value));
    el.className = 'chipface c' + i + (cls ? ' ' + cls : '');
    el.innerHTML = `<span>${value >= 1000 ? value / 1000 + 'K' : value < 1 ? Math.round(value * 100) + '¢' : '$' + value}</span>`;
    return el;
  }

  // Split an amount into chips, biggest first (for drawing bet stacks).
  function toChips(amount, chips) {
    const out = [];
    const sorted = [...chips].sort((a, b) => b - a);
    for (const c of sorted) while (amount >= c - 1e-9 && out.length < 12) { out.push(c); amount -= c; }
    if (amount > 1e-9 && out.length < 12) out.push(sorted[sorted.length - 1]);
    return out.reverse();
  }

  // ---------- sound effects, synthesised with Web Audio (no files to host) ----------
  const sfx = (() => {
    let ctx = null;
    let on = true;
    try { on = localStorage.getItem('bj_sfx') !== 'off'; } catch {}
    const ac = () => {
      if (!ctx) { try { ctx = new (window.AudioContext || window.webkitAudioContext)(); } catch { return null; } }
      if (ctx.state === 'suspended') ctx.resume();
      return ctx;
    };
    const tone = (freq, dur, { type = 'sine', vol = 0.15, at = 0, slide = 0 } = {}) => {
      const c = ac(); if (!c || !on) return;
      const t = c.currentTime + at;
      const o = c.createOscillator(); const g = c.createGain();
      o.type = type; o.frequency.setValueAtTime(freq, t);
      if (slide) o.frequency.exponentialRampToValueAtTime(freq * slide, t + dur);
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(vol, t + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.connect(g).connect(c.destination); o.start(t); o.stop(t + dur + 0.02);
    };
    const noise = (dur, { vol = 0.2, freq = 3000, q = 0.8, at = 0, type = 'bandpass' } = {}) => {
      const c = ac(); if (!c || !on) return;
      const t = c.currentTime + at;
      const buf = c.createBuffer(1, Math.ceil(c.sampleRate * dur), c.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / d.length) ** 2;
      const src = c.createBufferSource(); src.buffer = buf;
      const f = c.createBiquadFilter(); f.type = type; f.frequency.value = freq; f.Q.value = q;
      const g = c.createGain(); g.gain.value = vol;
      src.connect(f).connect(g).connect(c.destination); src.start(t);
    };
    return {
      unlock: ac,
      get on() { return on; },
      toggle() { on = !on; try { localStorage.setItem('bj_sfx', on ? 'on' : 'off'); } catch {} return on; },
      chip() { noise(0.05, { freq: 5200, q: 3, vol: 0.35 }); noise(0.04, { freq: 3800, q: 4, vol: 0.25, at: 0.045 }); },
      card() { noise(0.16, { freq: 1800, q: 0.6, vol: 0.28, type: 'highpass' }); },
      click() { tone(880, 0.05, { type: 'triangle', vol: 0.08 }); },
      tick() { tone(1250, 0.05, { type: 'square', vol: 0.035 }); },
      turn() { tone(660, 0.12, { vol: 0.1 }); tone(990, 0.18, { vol: 0.1, at: 0.1 }); },
      closed() { tone(520, 0.14, { type: 'triangle', vol: 0.1 }); tone(390, 0.22, { type: 'triangle', vol: 0.1, at: 0.12 }); },
      win() { [523, 659, 784, 1046].forEach((f, i) => tone(f, 0.25, { type: 'triangle', vol: 0.11, at: i * 0.08 })); },
      blackjack() { [523, 659, 784, 1046, 1318, 1568].forEach((f, i) => tone(f, 0.3, { type: 'triangle', vol: 0.11, at: i * 0.07 })); noise(0.5, { freq: 8000, q: 0.5, vol: 0.06, at: 0.3, type: 'highpass' }); },
      lose() { tone(330, 0.3, { type: 'sine', vol: 0.08, slide: 0.7 }); },
      push() { tone(600, 0.12, { vol: 0.07 }); tone(600, 0.12, { vol: 0.07, at: 0.15 }); },
    };
  })();

  function fmt(minor, currency) {
    const d = currency ? currency.decimals : 2;
    const v = minor / 10 ** d;
    if (currency?.symbol === '$') return '$' + v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }); // dollars: $12.50
    return (currency?.symbol || '') + v.toLocaleString(undefined, { maximumFractionDigits: Math.min(d, 4) });
  }

  function handLabel(value) {
    if (!value || value.total === 0) return '';
    if (value.soft && value.total < 21) return `${value.total - 10}/${value.total}`;
    return String(value.total);
  }

  // Base58 (Bitcoin alphabet) for Phantom signatures.
  const ALPHA = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  function b58encode(bytes) {
    const digits = [0];
    for (const b of bytes) {
      let carry = b;
      for (let i = 0; i < digits.length; i++) {
        carry += digits[i] << 8;
        digits[i] = carry % 58;
        carry = (carry / 58) | 0;
      }
      while (carry) {
        digits.push(carry % 58);
        carry = (carry / 58) | 0;
      }
    }
    let out = '';
    for (const b of bytes) {
      if (b === 0) out += '1';
      else break;
    }
    for (let i = digits.length - 1; i >= 0; i--) out += ALPHA[digits[i]];
    return out;
  }

  // Minimal WHEP player (WebRTC playback). Works with MediaMTX, LiveKit WHEP ingress/egress gateways,
  // Cloudflare Stream and others that speak WHEP. Sub-second latency.
  async function playWhep(videoEl, url) {
    const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }] });
    pc.addTransceiver('video', { direction: 'recvonly' });
    pc.addTransceiver('audio', { direction: 'recvonly' });
    pc.ontrack = (ev) => {
      if (videoEl.srcObject !== ev.streams[0]) videoEl.srcObject = ev.streams[0];
    };
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await new Promise((r) => {
      if (pc.iceGatheringState === 'complete') return r();
      pc.addEventListener('icegatheringstatechange', () => pc.iceGatheringState === 'complete' && r());
      setTimeout(r, 1500);
    });
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/sdp' }, body: pc.localDescription.sdp });
    if (!res.ok) throw new Error('WHEP ' + res.status);
    await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() });
    return pc;
  }

  window.BJ = { cardEl, chipEl, toChips, fmt, handLabel, b58encode, playWhep, sfx, SUIT };
})();
