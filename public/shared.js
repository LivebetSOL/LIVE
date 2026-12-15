// Shared helpers for the table page and the dealer console.
(function () {
  const SUIT = { S: '♠', H: '♥', D: '♦', C: '♣' };

  function cardEl(code, { small = false } = {}) {
    const el = document.createElement('div');
    const rank = code.slice(0, -1);
    const suit = code.slice(-1);
    el.className = 'card' + (suit === 'H' || suit === 'D' ? ' red' : '') + (small ? ' small' : '');
    el.innerHTML = `<span class="r">${rank}</span><span class="s">${SUIT[suit]}</span><span class="c">${SUIT[suit]}</span>`;
    return el;
  }

  function fmt(minor, currency) {
    const d = currency ? currency.decimals : 2;
    const v = minor / 10 ** d;
    const shown = currency && currency.code === 'PLAY' ? Math.round(v * 100) / 100 : v;
    return (currency?.symbol || '') + shown.toLocaleString(undefined, { maximumFractionDigits: Math.min(d, 4) });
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

  window.BJ = { cardEl, fmt, handLabel, b58encode, playWhep, SUIT };
})();
