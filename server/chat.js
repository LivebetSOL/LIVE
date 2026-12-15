// Table chat with basic moderation: length cap, per-user cooldown, banned words, mutes, message removal.
export class Chat {
  constructor({ db, config }) {
    this.db = db;
    this.cfg = config;
    this.messages = []; // last 100, kept in memory (chat is ephemeral)
    this.lastSent = new Map();
    this.seq = 0;
  }

  post(user, text, { role = 'player' } = {}) {
    if (typeof text !== 'string') throw new Error('Empty message.');
    text = text.replace(/\s+/g, ' ').trim().slice(0, this.cfg.chatMaxLength);
    if (!text) throw new Error('Empty message.');
    if (role === 'player') {
      const muted = this.db.prepare('SELECT muted_until FROM users WHERE id = ?').get(user.id)?.muted_until || 0;
      if (muted > Date.now()) throw new Error('You are muted for ' + Math.ceil((muted - Date.now()) / 60000) + ' more min.');
      const last = this.lastSent.get(user.id) || 0;
      if (Date.now() - last < this.cfg.chatCooldownMs) throw new Error('Slow down a little.');
      const lower = text.toLowerCase();
      if (this.cfg.chatBannedWords.some((w) => lower.includes(w))) throw new Error('That message is not allowed.');
      this.lastSent.set(user.id, Date.now());
    }
    const msg = { id: ++this.seq, userId: user.id, name: user.name, role, text, at: Date.now(), tier: user.tier || null, avatar: user.avatar || null };
    this.messages.push(msg);
    if (this.messages.length > 100) this.messages.shift();
    return msg;
  }

  remove(id) {
    const i = this.messages.findIndex((m) => m.id === id);
    if (i !== -1) this.messages.splice(i, 1);
  }

  mute(userId, minutes) {
    this.db.prepare('UPDATE users SET muted_until = ? WHERE id = ?').run(Date.now() + minutes * 60000, userId);
    const removed = this.messages.filter((m) => m.userId === userId).map((m) => m.id);
    this.messages = this.messages.filter((m) => m.userId !== userId);
    return removed;
  }
}
