/* global chrome */
(() => {
  "use strict";

  const STORAGE_PREFIX = "nitGame:";

  function now() {
    return Date.now();
  }

  function uuid() {
    // Prefer crypto UUID; fallback to a decent unique-ish id.
    try {
      // eslint-disable-next-line no-undef
      if (crypto && typeof crypto.randomUUID === "function") return crypto.randomUUID();
    } catch (_) {}
    return `id_${Math.random().toString(16).slice(2)}_${now()}`;
  }

  function deriveTableKeyFromLocation(loc) {
    // Stable per PokerNow game URL (prefer game id path segment).
    // Example: https://www.pokernow.club/games/abcdEFGH12345
    try {
      const url = new URL(loc.href);
      const m = url.pathname.match(/^\/games\/([^\/\?#]+)/i);
      if (m && m[1]) return `pokernow:game:${m[1]}`;
      // Fallback: strip hash for stability, keep full href if needed.
      url.hash = "";
      return `pokernow:url:${url.toString()}`;
    } catch (_) {
      return `pokernow:url:${String(loc && loc.href ? loc.href : "unknown")}`;
    }
  }

  function makeInitialState(tableKey) {
    return {
      version: 1,
      tableKey,
      session: { active: false, startedAt: null, endedAt: null },
      config: { currency: "$", penaltyPerOpponent: 10 },
      players: [],
      round: {
        active: false,
        lockedPlayerIds: [],
        safeIds: [],
        actions: [],
        startedAt: null
      },
      ledgerEvents: []
    };
  }

  function migrateOrReset(raw, tableKey) {
    if (!raw || typeof raw !== "object") return makeInitialState(tableKey);
    
    // Version 1: current version
    if (raw.version === 1) {
      // Ensure required fields exist (non-destructive).
      const s = { ...makeInitialState(tableKey), ...raw };
      s.version = 1;
      s.tableKey = tableKey;
      s.session = { ...makeInitialState(tableKey).session, ...(raw.session || {}) };
      s.config = { ...makeInitialState(tableKey).config, ...(raw.config || {}) };
      s.players = Array.isArray(raw.players) ? raw.players : [];
      s.round = { ...makeInitialState(tableKey).round, ...(raw.round || {}) };
      s.ledgerEvents = Array.isArray(raw.ledgerEvents) ? raw.ledgerEvents : [];
      return s;
    }

    // Future versions: attempt to preserve data even if we can't migrate
    if (raw.version && typeof raw.version === "number" && raw.version > 1) {
      console.warn(`State version ${raw.version} is newer than supported (v1). Resetting to prevent corruption.`);
      return makeInitialState(tableKey);
    }

    // No version or invalid: try to salvage what we can
    if (raw.players && Array.isArray(raw.players)) {
      console.warn("State has no version but contains data. Attempting to salvage players.");
      const salvaged = makeInitialState(tableKey);
      salvaged.players = raw.players.filter((p) => p && typeof p === "object");
      // Try to salvage ledger events too if they exist
      if (raw.ledgerEvents && Array.isArray(raw.ledgerEvents)) {
        salvaged.ledgerEvents = raw.ledgerEvents;
      }
      return salvaged;
    }

    // Unknown version: reset.
    return makeInitialState(tableKey);
  }

  function storageKey(tableKey) {
    return STORAGE_PREFIX + tableKey;
  }

  function loadState(tableKey) {
    const key = storageKey(tableKey);
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get([key], (res) => {
          const raw = res ? res[key] : null;
          resolve(migrateOrReset(raw, tableKey));
        });
      } catch (_) {
        resolve(makeInitialState(tableKey));
      }
    });
  }

  function saveState(tableKey, state) {
    const key = storageKey(tableKey);
    return new Promise((resolve) => {
      try {
        chrome.storage.local.set({ [key]: state }, () => {
          const err = chrome.runtime.lastError;
          if (err) {
            console.error("Storage save error:", err);
            resolve({ success: false, error: err.message || "Storage failed" });
          } else {
            resolve({ success: true });
          }
        });
      } catch (e) {
        console.error("Storage save exception:", e);
        resolve({ success: false, error: String(e) });
      }
    });
  }

  function saveStateWithTimestamp(tableKey, state) {
    const key = storageKey(tableKey);
    return new Promise((resolve) => {
      try {
        // Add/update timestamp for conflict detection
        const stateWithTs = { ...state, _lastModified: now() };
        chrome.storage.local.get([key], (res) => {
          const existing = res ? res[key] : null;
          if (existing && existing._lastModified && state._lastModified && existing._lastModified > state._lastModified) {
            // Another tab modified more recently - warn but allow override
            console.warn("Potential multi-tab conflict detected");
          }
          chrome.storage.local.set({ [key]: stateWithTs }, () => {
            const err = chrome.runtime.lastError;
            if (err) {
              console.error("Storage save error:", err);
              resolve({ success: false, error: err.message || "Storage failed" });
            } else {
              resolve({ success: true, conflict: !!(existing && existing._lastModified && state._lastModified && existing._lastModified > state._lastModified) });
            }
          });
        });
      } catch (e) {
        console.error("Storage save exception:", e);
        resolve({ success: false, error: String(e) });
      }
    });
  }

  function checkStorageQuota() {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.getBytesInUse(null, (bytes) => {
          const err = chrome.runtime.lastError;
          if (err) {
            resolve({ available: false, error: err.message });
          } else {
            const quota = 10 * 1024 * 1024; // 10MB
            const used = bytes || 0;
            resolve({ available: true, used, quota, percent: (used / quota) * 100 });
          }
        });
      } catch (e) {
        resolve({ available: false, error: String(e) });
      }
    });
  }

  function resetState(tableKey) {
    const key = storageKey(tableKey);
    return new Promise((resolve) => {
      try {
        chrome.storage.local.remove([key], () => {
          const err = chrome.runtime.lastError;
          if (err) {
            console.error("Storage reset error:", err);
            resolve({ success: false, error: err.message });
          } else {
            resolve({ success: true });
          }
        });
      } catch (e) {
        console.error("Storage reset exception:", e);
        resolve({ success: false, error: String(e) });
      }
    });
  }

  // Expose a tiny API for other scripts (content.js).
  window.NitGameStorage = {
    STORAGE_PREFIX,
    now,
    uuid,
    deriveTableKeyFromLocation,
    makeInitialState,
    migrateOrReset,
    storageKey,
    loadState,
    saveState,
    saveStateWithTimestamp,
    checkStorageQuota,
    resetState
  };
})();

