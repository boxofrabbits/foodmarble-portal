// Tiny JSON-file datastore for this app's own history — everything logged through
// this interface, independent of FoodMarble's server (which has no read-back API).
// Atomic-ish writes with a backup copy, following the same pattern as other add-ons.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DEFAULT = () => ({ entries: [] });

export class Db {
  constructor(file) {
    this.file = file;
    fs.mkdirSync(path.dirname(file), { recursive: true });

    this.data = null;
    for (const candidate of [file, `${file}.tmp`, `${file}.bak`]) {
      try {
        const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8').replace(/^﻿/, ''));
        if (parsed && typeof parsed === 'object') {
          this.data = parsed;
          break;
        }
      } catch { /* try next candidate */ }
    }
    if (!this.data) this.data = DEFAULT();
    if (!Array.isArray(this.data.entries)) this.data.entries = [];
    this._flush();
  }

  _flush() {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    try { fs.copyFileSync(this.file, `${this.file}.bak`); } catch { /* first run, no file yet */ }
    fs.renameSync(tmp, this.file);
  }

  // type: 'food' | 'symptom' | 'sleep' | 'stress'
  // apiRef: whatever's needed to delete it later (shape depends on type)
  // occurredAt: when the thing actually happened (user-editable); loggedAt is always
  // real submission time, kept for audit even when occurredAt is backdated.
  addEntry({ type, label, detail, apiRef, occurredAt }) {
    const now = Date.now();
    const entry = {
      id: crypto.randomUUID(),
      type,
      label,
      detail: detail || null,
      loggedAt: now,
      occurredAt: occurredAt || now,
      apiRef,
    };
    this.data.entries.push(entry);
    this._flush();
    return entry;
  }

  removeEntry(id) {
    const idx = this.data.entries.findIndex((e) => e.id === id);
    if (idx === -1) return null;
    const [removed] = this.data.entries.splice(idx, 1);
    this._flush();
    return removed;
  }

  getEntry(id) {
    return this.data.entries.find((e) => e.id === id) || null;
  }

  // Newest-occurred first, optionally only the last N days (by occurredAt, since
  // that's what the history view groups and displays by).
  listEntries({ days } = {}) {
    let entries = [...this.data.entries].sort((a, b) => b.occurredAt - a.occurredAt);
    if (days) {
      const cutoff = Date.now() - days * 86400000;
      entries = entries.filter((e) => e.occurredAt >= cutoff);
    }
    return entries;
  }
}
