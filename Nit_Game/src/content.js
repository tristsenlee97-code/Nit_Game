/* global chrome, NitGameStorage, NitGameSettlement */
(() => {
  "use strict";

  const { deriveTableKeyFromLocation, loadState, saveState, saveStateWithTimestamp, checkStorageQuota, resetState, uuid, now, makeInitialState } =
    window.NitGameStorage || {};
  const { computeNetByPlayerId, computeSettlementFromNet, buildSettlementText, buildSettlementCsv, formatMoney } =
    window.NitGameSettlement || {};

  if (!deriveTableKeyFromLocation || !loadState || !saveState || !resetState) return;

  const tableKey = deriveTableKeyFromLocation(window.location);
  let lastKnownTableKey = tableKey;

  // --- State management ---
  let state = null;
  let lastToastTs = 0;

  // --- Sync integration ---
  let syncEnabled = false;
  let syncStatus = "disconnected";
  const processedEventIds = new Set(); // LRU cache for echo prevention
  const MAX_PROCESSED_EVENTS = 100;

  // Request sync status from background on load
  try {
    chrome.runtime.sendMessage({ type: "NIT_REQUEST_STATUS" }, (response) => {
      if (response) {
        syncEnabled = !!response.syncEnabled;
        syncStatus = response.status || "disconnected";
      }
    });
  } catch (e) {
    // Background may not be ready yet
  }

  // Broadcast event to hub (via background)
  function broadcastEvent(event) {
    if (!syncEnabled || !event) return;
    
    // Add event ID if not present
    if (!event.id) event.id = uuid();
    
    // Track as processed to prevent echo
    addProcessedEventId(event.id);
    
    try {
      chrome.runtime.sendMessage({
        type: "NIT_EVENT",
        event
      }).catch(() => {
        // Background may not be ready
      });
    } catch (e) {
      console.error("Failed to broadcast event:", e);
    }
  }

  // Add event ID to processed cache (LRU)
  function addProcessedEventId(id) {
    processedEventIds.add(id);
    if (processedEventIds.size > MAX_PROCESSED_EVENTS) {
      // Remove oldest (first) entry
      const first = processedEventIds.values().next().value;
      processedEventIds.delete(first);
    }
  }

  // Check if event was already processed
  function isEventProcessed(id) {
    return processedEventIds.has(id);
  }

  // Apply remote event to local state
  async function applyRemoteEvent(event) {
    if (!event || !event.kind) return;
    
    // Check for duplicate
    if (event.id && isEventProcessed(event.id)) {
      console.log("Ignoring duplicate event:", event.id);
      return;
    }
    
    // Mark as processed
    if (event.id) addProcessedEventId(event.id);
    
    // Apply based on event kind
    switch (event.kind) {
      case "SETTINGS_UPDATE":
        if (event.data) {
          await setConfig(event.data, true); // true = remote source
        }
        break;
        
      case "PLAYER_SAFE":
        if (event.data && event.data.playerId) {
          await markSafe(event.data.playerId, true); // true = remote source
        }
        break;
        
      case "PLAYER_NIT":
        // Apply penalty for specific player
        if (event.data && event.data.playerId) {
          // This matches applyPenalty logic
          await applyPenaltyForPlayer(event.data.playerId, true);
        }
        break;
        
      case "UNDO":
        await undoLastAction(true); // true = remote source
        break;
        
      case "RESET_GAME":
        await resetAll(true); // true = remote source
        break;
        
      case "START_ROUND":
        await startRound(true);
        break;
        
      case "ABORT_ROUND":
        await abortRound(true);
        break;
        
      default:
        console.log("Unknown remote event kind:", event.kind);
    }
  }

  // Apply remote state snapshot (full state from host)
  async function applyRemoteState(remoteState) {
    if (!remoteState) return;
    
    // Merge remote state with local state
    // Prefer remote for authoritative data
    if (remoteState.config) {
      state.config = { ...state.config, ...remoteState.config };
    }
    if (remoteState.players) {
      state.players = remoteState.players;
    }
    if (remoteState.ledgerEvents) {
      state.ledgerEvents = remoteState.ledgerEvents;
    }
    if (remoteState.session) {
      state.session = { ...state.session, ...remoteState.session };
    }
    if (remoteState.round) {
      state.round = { ...state.round, ...remoteState.round };
    }
    
    await persist();
    render();
    toast("State synced from host");
  }

  // Send full state to hub (host only, on request)
  function sendFullState() {
    if (!syncEnabled || !state) return;
    
    try {
      chrome.runtime.sendMessage({
        type: "NIT_FULL_STATE",
        state: {
          config: state.config,
          players: state.players,
          ledgerEvents: state.ledgerEvents,
          session: state.session,
          round: state.round
        }
      }).catch(() => {
        // Background may not be ready
      });
    } catch (e) {
      console.error("Failed to send full state:", e);
    }
  }

  // Listen for messages from background
  try {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      (async () => {
        switch (message.type) {
          case "NIT_SYNC_STATUS":
            syncEnabled = !!message.syncEnabled;
            syncStatus = message.status || "disconnected";
            // Update settings if provided
            if (message.settings && !message.isHost) {
              // Non-hosts accept settings from sync
              state.config = { ...state.config, ...message.settings };
              await persist();
              render();
            }
            sendResponse({ success: true });
            break;
            
          case "NIT_REMOTE_EVENT":
            await applyRemoteEvent(message.event);
            sendResponse({ success: true });
            break;
            
          case "NIT_REMOTE_STATE":
            await applyRemoteState(message.state);
            sendResponse({ success: true });
            break;
            
          case "NIT_REMOTE_SETTINGS":
            if (message.settings) {
              state.config = { ...state.config, ...message.settings };
              await persist();
              render();
              toast("Settings updated by host");
            }
            sendResponse({ success: true });
            break;
            
          case "NIT_REQUEST_FULL_STATE":
            sendFullState();
            sendResponse({ success: true });
            break;
            
          case "NIT_RESET_LOCAL":
            await resetAll();
            sendResponse({ success: true });
            break;
            
          default:
            sendResponse({ error: "Unknown message type" });
        }
      })();
      
      return true; // Keep channel open for async response
    });
  } catch (e) {
    console.error("Failed to set up message listener:", e);
  }

  function clampPenalty(v) {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) return 0;
    return Math.round(n * 100) / 100;
  }

  function ensurePlayerIds(s) {
    s.players = (s.players || []).map((p) => {
      if (!p) return p;
      return {
        id: p.id || uuid(),
        name: typeof p.name === "string" ? p.name : "",
        participating: !!p.participating
      };
    });
    return s;
  }

  function getPlayerById(id) {
    return (state.players || []).find((p) => p && p.id === id) || null;
  }

  function playerNameById() {
    const map = {};
    (state.players || []).forEach((p) => {
      if (p && p.id) map[p.id] = (p.name || "").trim() || "Unnamed";
    });
    return map;
  }

  function participatingPlayerIds() {
    return (state.players || []).filter((p) => p && p.participating).map((p) => p.id);
  }

  function lockedParticipants() {
    return Array.isArray(state.round.lockedPlayerIds) ? state.round.lockedPlayerIds.slice() : [];
  }

  function inPlayerIds() {
    const locked = lockedParticipants();
    const safe = new Set(Array.isArray(state.round.safeIds) ? state.round.safeIds : []);
    return locked.filter((id) => !safe.has(id));
  }

  function loserCandidateId() {
    if (!state.round.active) return null;
    const ins = inPlayerIds();
    if (ins.length === 1) return ins[0];
    return null;
  }

  async function persist() {
    const result = await saveStateWithTimestamp(tableKey, state);
    if (!result.success) {
      const msg = `Failed to save: ${result.error || "Unknown error"}. Data may be lost.`;
      console.error(msg);
      toast(msg);
      return false;
    }
    if (result.conflict) {
      console.warn("Multi-tab conflict detected");
      if (!window._nitGameConflictWarned) {
        toast("⚠️ Another tab may have modified data");
        window._nitGameConflictWarned = true;
        setTimeout(() => { window._nitGameConflictWarned = false; }, 10000);
      }
    }
    return true;
  }

  function toast(msg) {
    const t = now();
    if (t - lastToastTs < 250) return;
    lastToastTs = t;
    if (!msg) return;
    // Overlay removed: log to console instead of rendering UI toast.
    console.log("[Nit Game]", msg);
  }

  // --- Scraping (best-effort) ---
  function scrapePlayerNamesBestEffort() {
    try {
      const candidates = [];
      const selectors = [
        "[class*='player'] [class*='name']",
        "[class*='Player'] [class*='Name']",
        "[data-qa*='player'] [data-qa*='name']",
        ".table-player-name",
        ".player-name"
      ];
      selectors.forEach((sel) => {
        document.querySelectorAll(sel).forEach((n) => {
          const s = (n && n.textContent ? n.textContent : "").trim();
          if (s && s.length <= 40) candidates.push(s);
        });
      });

      // Last resort: look for obvious name patterns in sidebar lists.
      document.querySelectorAll("li, div, span").forEach((n) => {
        if (!n || !n.textContent) return;
        if (n.children && n.children.length > 1) return;
        const s = n.textContent.trim();
        if (!s || s.length < 2 || s.length > 22) return;
        if (/^\$?\d/.test(s)) return;
        if (/^(fold|call|raise|check|bet|all-in)$/i.test(s)) return;
        if (/pokernow/i.test(s)) return;
        // keep it conservative: only add if the element looks like a name chip.
        if (n.className && /name|player/i.test(String(n.className))) candidates.push(s);
      });

      const uniq = Array.from(new Set(candidates.map((x) => x.trim()))).filter(Boolean);
      // Avoid obviously wrong imports (e.g. too many).
      return uniq.slice(0, 14);
    } catch (_) {
      return [];
    }
  }

  // --- PokerNow Ledger Scraping ---
  const LEDGER_DEBUG = true; // Enable debug logging
  
  function scrapeLedgerSnapshot() {
    try {
      const container = document.querySelector(".game-ledger-body");
      if (!container) {
        return null; // Ledger not visible
      }

      const rows = container.querySelectorAll(".ledger-rows .player-ledger-row");
      if (!rows || rows.length === 0) {
        return null; // No player rows found
      }

      const players = {};
      let validRowCount = 0;

      rows.forEach((row) => {
        try {
          // Find player cell with name and @ id
          const playerCell = row.querySelector(".cell.player-id");
          if (!playerCell) return;

          const playerText = playerCell.textContent.trim();
          if (!playerText) return;

          // Skip "Table Total" row
          if (playerText.toLowerCase().includes("table total")) return;

          // Extract name and ID (format: "PlayerName @ id123")
          const atIndex = playerText.indexOf("@");
          if (atIndex === -1) return;

          const playerName = playerText.substring(0, atIndex).trim();
          const playerId = playerText.substring(atIndex + 1).trim();

          if (!playerId || !playerName) return;

          // Find net cell (positive or negative)
          let netCell = row.querySelector(".cell.positive-net");
          let isPositive = true;
          
          if (!netCell) {
            netCell = row.querySelector(".cell.negative-net");
            isPositive = false;
          }

          if (!netCell) return;

          // Extract numeric value from .chips-value .normal-value
          const valueSpan = netCell.querySelector(".chips-value .normal-value");
          if (!valueSpan) return;

          const valueText = valueSpan.textContent.trim();
          // Remove currency symbols and commas
          const cleanValue = valueText.replace(/[^\d.-]/g, "");
          const numericValue = parseFloat(cleanValue);

          if (isNaN(numericValue)) return;

          // Apply sign
          const ledgerNet = isPositive ? numericValue : -numericValue;

          players[playerId] = {
            id: playerId,
            name: playerName,
            ledgerNet: ledgerNet
          };

          validRowCount++;
        } catch (e) {
          console.error("Error parsing ledger row:", e);
        }
      });

      if (validRowCount === 0) {
        return null; // No valid players found
      }

      const snapshot = {
        players,
        updatedAt: now()
      };

      if (LEDGER_DEBUG) {
        console.debug("[Nit Game] Ledger snapshot:", snapshot);
      }

      return snapshot;
    } catch (e) {
      console.error("Error scraping ledger:", e);
      return null;
    }
  }

  // Send ledger snapshot to background
  function sendLedgerSnapshot(snapshot) {
    if (!snapshot) return;
    
    try {
      chrome.runtime.sendMessage({
        type: "ledger:snapshot",
        payload: snapshot
      }).catch((e) => {
        console.error("Failed to send ledger snapshot:", e);
      });
    } catch (e) {
      console.error("Failed to send ledger snapshot:", e);
    }
  }

  // Poll ledger periodically (simple approach)
  let lastLedgerSnapshot = null;
  let ledgerPollInterval = null;

  function startLedgerPolling() {
    if (ledgerPollInterval) return; // Already polling

    // Poll every 2 seconds
    ledgerPollInterval = setInterval(() => {
      const snapshot = scrapeLedgerSnapshot();
      if (snapshot) {
        // Only send if data changed (simple check)
        const currentData = JSON.stringify(snapshot.players);
        const lastData = lastLedgerSnapshot ? JSON.stringify(lastLedgerSnapshot.players) : null;
        
        if (currentData !== lastData) {
          sendLedgerSnapshot(snapshot);
          lastLedgerSnapshot = snapshot;
        }
      }
    }, 2000);

    if (LEDGER_DEBUG) {
      console.debug("[Nit Game] Started ledger polling");
    }
  }

  function stopLedgerPolling() {
    if (ledgerPollInterval) {
      clearInterval(ledgerPollInterval);
      ledgerPollInterval = null;
      if (LEDGER_DEBUG) {
        console.debug("[Nit Game] Stopped ledger polling");
      }
    }
  }

  function mergeImportedNames(names) {
    const existing = new Set((state.players || []).map((p) => (p && p.name ? p.name.trim().toLowerCase() : "")));
    const add = (names || []).filter((n) => !existing.has(n.trim().toLowerCase()));
    add.forEach((name) => {
      state.players.push({ id: uuid(), name, participating: true });
    });
    return add.length;
  }

  // --- Validation helpers ---
  function validateAndCleanLedgerEvents() {
    if (!state || !Array.isArray(state.ledgerEvents)) return;
    const playerIds = new Set((state.players || []).map((p) => p && p.id).filter(Boolean));
    let cleaned = false;

    state.ledgerEvents = state.ledgerEvents.filter((ev) => {
      if (!ev || ev.type !== "NIT_ROUND_PENALTY") return false;
      const participantIds = Array.isArray(ev.participantIds) ? ev.participantIds : [];
      const loserId = ev.loserId;

      // Remove events with invalid loser references
      if (!loserId || !playerIds.has(loserId)) {
        console.warn("Removing ledger event with invalid loser:", loserId);
        cleaned = true;
        return false;
      }

      // Filter out invalid participant IDs but keep event if loser is valid
      const validParticipants = participantIds.filter((id) => id && playerIds.has(id));
      if (validParticipants.length !== participantIds.length) {
        ev.participantIds = validParticipants;
        cleaned = true;
      }

      // Remove event if loser is not in participants (data corruption)
      if (!validParticipants.includes(loserId)) {
        console.warn("Removing ledger event where loser is not in participants");
        cleaned = true;
        return false;
      }

      return true;
    });

    if (cleaned) {
      console.warn("Cleaned invalid ledger event references");
      persist();
    }
  }

  function checkTableKeyChange() {
    const current = deriveTableKeyFromLocation(window.location);
    if (current !== lastKnownTableKey) {
      const msg = `⚠️ Table URL changed. Reloading state for new table.`;
      console.warn(msg);
      toast(msg);
      lastKnownTableKey = current;
      return true;
    }
    return false;
  }

  // --- State transitions ---
  async function startSession() {
    if (state.session.active) return;
    state.session.active = true;
    state.session.startedAt = state.session.startedAt || now();
    state.session.endedAt = null;
    await persist();
    toast("Session started.");
    render();
  }

  async function endSession() {
    if (!state.session.active && !state.round.active) return;
    if (state.round.active) {
      const ok = window.confirm("End session will abort the active round (no penalty). Continue?");
      if (!ok) return;
      state.round = makeInitialState(tableKey).round;
    }
    state.session.active = false;
    state.session.endedAt = now();
    await persist();
    toast("Session ended.");
    render();
  }

  async function resetAll(isRemote = false) {
    if (!isRemote) {
      const ok = window.confirm("Reset ALL Nit Game data for this table? This cannot be undone.");
      if (!ok) return;
    }
    const result = await resetState(tableKey);
    if (!result.success) {
      toast(`Reset failed: ${result.error || "Unknown error"}`);
      return;
    }
    state = ensurePlayerIds(makeInitialState(tableKey));
    toast("Reset complete.");
    render();
    
    // Broadcast event if local action
    if (!isRemote) {
      broadcastEvent({
        id: uuid(),
        kind: "RESET_GAME",
        data: {},
        ts: now()
      });
    }
  }

  async function startRound(isRemote = false) {
    if (!state.session.active) return;
    if (state.round.active) return;
    const ids = participatingPlayerIds();
    if (ids.length < 2) {
      if (!isRemote) window.alert("Select at least 2 participating players to start a nit round.");
      return;
    }
    state.round.active = true;
    state.round.lockedPlayerIds = ids.slice();
    state.round.safeIds = [];
    state.round.actions = [];
    state.round.startedAt = now();
    await persist();
    toast("Round started (participants locked).");
    render();
    
    // Broadcast event if local action
    if (!isRemote) {
      broadcastEvent({
        id: uuid(),
        kind: "START_ROUND",
        data: { participantIds: ids },
        ts: now()
      });
    }
  }

  async function abortRound(isRemote = false) {
    if (!state.round.active) return;
    if (!isRemote) {
      const ok = window.confirm("Abort this round? No penalty will be applied.");
      if (!ok) return;
    }
    state.round = makeInitialState(tableKey).round;
    await persist();
    toast("Round aborted.");
    render();
    
    // Broadcast event if local action
    if (!isRemote) {
      broadcastEvent({
        id: uuid(),
        kind: "ABORT_ROUND",
        data: {},
        ts: now()
      });
    }
  }

  async function markSafe(playerId, isRemote = false) {
    if (!state.round.active) return;
    if (!playerId) return;
    const locked = new Set(lockedParticipants());
    if (!locked.has(playerId)) return;

    const safe = new Set(Array.isArray(state.round.safeIds) ? state.round.safeIds : []);
    if (safe.has(playerId)) return;
    safe.add(playerId);
    state.round.safeIds = Array.from(safe);
    state.round.actions = Array.isArray(state.round.actions) ? state.round.actions : [];
    state.round.actions.push({ type: "MARK_SAFE", playerId, ts: now() });
    await persist();
    render();
    
    // Broadcast event if local action
    if (!isRemote) {
      broadcastEvent({
        id: uuid(),
        kind: "PLAYER_SAFE",
        data: { playerId },
        ts: now()
      });
    }
  }

  async function undoLastAction(isRemote = false) {
    if (!state.round.active) return;
    const actions = Array.isArray(state.round.actions) ? state.round.actions : [];
    if (actions.length === 0) {
      toast("No actions to undo.");
      return;
    }

    const last = actions[actions.length - 1]; // Don't mutate yet
    if (!last || last.type !== "MARK_SAFE") {
      // Unknown action type - remove it but don't try to undo
      state.round.actions = actions.slice(0, -1);
      await persist();
      toast("Removed last action (unknown type).");
      render();
      return;
    }

    // Validate playerId exists in locked participants
    const locked = new Set(lockedParticipants());
    if (!last.playerId || !locked.has(last.playerId)) {
      // Invalid reference - remove action
      state.round.actions = actions.slice(0, -1);
      await persist();
      toast("Removed invalid action.");
      render();
      return;
    }

    // Safe to undo
    const safe = new Set(Array.isArray(state.round.safeIds) ? state.round.safeIds : []);
    if (!safe.has(last.playerId)) {
      console.warn("Player was not marked safe (state may be inconsistent).");
      // Still remove the action
      state.round.actions = actions.slice(0, -1);
      await persist();
      toast("Removed inconsistent action.");
      render();
      return;
    }

    safe.delete(last.playerId);
    state.round.safeIds = Array.from(safe);
    state.round.actions = actions.slice(0, -1);
    await persist();
    toast("Undid last action.");
    render();
    
    // Broadcast event if local action
    if (!isRemote) {
      broadcastEvent({
        id: uuid(),
        kind: "UNDO",
        data: {},
        ts: now()
      });
    }
  }

  async function applyPenalty(isRemote = false) {
    if (!state.session.active) return;
    if (!state.round.active) return;
    const loserId = loserCandidateId();
    if (!loserId) return;

    const participantIds = lockedParticipants();
    if (participantIds.length < 2) return;
    if (!participantIds.includes(loserId)) return;

    // Validate all participants still exist as players
    const playerIds = new Set((state.players || []).map((p) => p && p.id).filter(Boolean));
    const validParticipants = participantIds.filter((id) => playerIds.has(id));
    
    if (!validParticipants.includes(loserId)) {
      if (!isRemote) window.alert("Error: Loser is not a valid player. Cannot apply penalty.");
      return;
    }
    if (validParticipants.length < 2) {
      if (!isRemote) window.alert("Error: Not enough valid participants. Cannot apply penalty.");
      return;
    }
    if (validParticipants.length !== participantIds.length) {
      console.warn("Some participants were removed; using validated list only");
    }

    const penalty = clampPenalty(state.config.penaltyPerOpponent);
    if (penalty <= 0 && !isRemote) {
      const ok = window.confirm("Penalty per opponent is 0. Apply anyway (records a round but no money moves)?");
      if (!ok) return;
    }

    state.ledgerEvents = Array.isArray(state.ledgerEvents) ? state.ledgerEvents : [];
    state.ledgerEvents.push({
      id: uuid(),
      ts: now(),
      type: "NIT_ROUND_PENALTY",
      loserId,
      participantIds: validParticipants.slice(), // Use validated list
      penaltyPerOpponent: penalty
    });

    // End the round after applying.
    state.round = makeInitialState(tableKey).round;
    await persist();
    toast("Penalty applied + round ended.");
    render();
    
    // Send nit event to background for settlement tracking
    try {
      chrome.runtime.sendMessage({
        type: "nit:event",
        payload: {
          ts: now(),
          loserId,
          amountPerPlayer: penalty,
          includedPlayerIds: validParticipants.slice()
        }
      }).catch(() => {
        // Background may not be ready
      });
    } catch (e) {
      console.error("Failed to send nit event:", e);
    }
    
    // Broadcast event if local action
    if (!isRemote) {
      broadcastEvent({
        id: uuid(),
        kind: "PLAYER_NIT",
        data: { playerId: loserId, amount: penalty, participantIds: validParticipants },
        ts: now()
      });
    }
  }

  // Helper for applying penalty to specific player (from remote event)
  async function applyPenaltyForPlayer(loserId, isRemote = false) {
    if (!state.session.active) return;
    if (!state.round.active) return;
    if (!loserId) return;

    const participantIds = lockedParticipants();
    if (participantIds.length < 2) return;
    if (!participantIds.includes(loserId)) return;

    const playerIds = new Set((state.players || []).map((p) => p && p.id).filter(Boolean));
    const validParticipants = participantIds.filter((id) => playerIds.has(id));
    
    if (!validParticipants.includes(loserId)) return;
    if (validParticipants.length < 2) return;

    const penalty = clampPenalty(state.config.penaltyPerOpponent);

    state.ledgerEvents = Array.isArray(state.ledgerEvents) ? state.ledgerEvents : [];
    state.ledgerEvents.push({
      id: uuid(),
      ts: now(),
      type: "NIT_ROUND_PENALTY",
      loserId,
      participantIds: validParticipants.slice(),
      penaltyPerOpponent: penalty
    });

    state.round = makeInitialState(tableKey).round;
    await persist();
    toast("Penalty applied (remote).");
    render();
    
    // Send nit event to background for settlement tracking
    try {
      chrome.runtime.sendMessage({
        type: "nit:event",
        payload: {
          ts: now(),
          loserId,
          amountPerPlayer: penalty,
          includedPlayerIds: validParticipants.slice()
        }
      }).catch(() => {
        // Background may not be ready
      });
    } catch (e) {
      console.error("Failed to send nit event:", e);
    }
  }

  function setConfig(partial, isRemote = false) {
    state.config = { ...(state.config || {}), ...(partial || {}) };
    state.config.currency = String(state.config.currency || "$").slice(0, 3);
    state.config.penaltyPerOpponent = clampPenalty(state.config.penaltyPerOpponent);
    persist();
    render();
    
    // Broadcast event if local action (host setting changes)
    if (!isRemote) {
      broadcastEvent({
        id: uuid(),
        kind: "SETTINGS_UPDATE",
        data: { penalty: state.config.penaltyPerOpponent, currency: state.config.currency },
        ts: now()
      });
    }
  }

  function addPlayer() {
    state.players = Array.isArray(state.players) ? state.players : [];
    state.players.push({ id: uuid(), name: "", participating: true });
    persist();
    render();
  }

  function removePlayer(playerId) {
    if (!playerId) return;
    if (state.round.active && lockedParticipants().includes(playerId)) {
      window.alert("Cannot remove a player who is locked into the active round.");
      return;
    }
    state.players = (state.players || []).filter((p) => p && p.id !== playerId);
    // Also clean up round safeIds if present (shouldn't happen if guard above triggers).
    state.round.safeIds = (state.round.safeIds || []).filter((id) => id !== playerId);
    persist();
    render();
  }

  function updatePlayer(playerId, partial) {
    state.players = Array.isArray(state.players) ? state.players : [];
    state.players = state.players.map((p) => {
      if (!p || p.id !== playerId) return p;
      const next = { ...p, ...(partial || {}) };
      next.name = String(next.name || "").slice(0, 40);
      next.participating = !!next.participating;
      return next;
    });
    persist();
    render();
  }

  async function savePlayersNoop() {
    // Exists to satisfy the requested UI: we already persist on edit.
    await persist();
    toast("Players saved.");
  }

  // --- Settlement helpers ---
  function currentPayments() {
    const net = computeNetByPlayerId(state);
    return computeSettlementFromNet(net);
  }

  function downloadText(filename, content, mime) {
    const blob = new Blob([content], { type: mime || "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  async function copySettlement() {
    const payments = currentPayments();
    const text = buildSettlementText(payments, playerNameById(), state.config.currency);
    try {
      await navigator.clipboard.writeText(text);
      toast("Settlement copied.");
    } catch (_) {
      window.prompt("Copy settlement:", text);
    }
  }

  function exportCsv() {
    const payments = currentPayments();
    const csv = buildSettlementCsv(payments, playerNameById(), state.config.currency);
    const date = new Date().toISOString().slice(0, 10);
    downloadText(`nit-game-settlement-${date}.csv`, csv, "text/csv");
  }

  // --- Rendering ---
  // Overlay UI has been removed; keep render as a no-op for compatibility.
  function render() {}

  // --- Init ---
  (async () => {
    state = ensurePlayerIds(await loadState(tableKey));

    // Validate and clean up any corrupted ledger events
    validateAndCleanLedgerEvents();

    // Check storage quota and warn if getting full
    if (checkStorageQuota) {
      const quota = await checkStorageQuota();
      if (quota.available && quota.percent > 80) {
        toast(`⚠️ Storage ${quota.percent.toFixed(1)}% full. Consider exporting data.`);
      } else if (quota.available && quota.percent > 95) {
        console.error("Storage nearly full:", quota);
        toast(`⚠️ Storage ${quota.percent.toFixed(0)}% full!`);
      }
    }

    // Best-effort auto-import on first run (only if no players exist).
    if ((state.players || []).length === 0) {
      const names = scrapePlayerNamesBestEffort();
      if (names.length) {
        state.players = [];
        names.forEach((name) => state.players.push({ id: uuid(), name, participating: true }));
        await persist();
      }
    }

    render();

    // Start ledger polling
    startLedgerPolling();

    // Monitor for table URL changes (hash/query params)
    let lastUrl = window.location.href;
    setInterval(() => {
      if (window.location.href !== lastUrl) {
        lastUrl = window.location.href;
        if (checkTableKeyChange()) {
          // Reload state for new table
          (async () => {
            const newKey = deriveTableKeyFromLocation(window.location);
            state = ensurePlayerIds(await loadState(newKey));
            validateAndCleanLedgerEvents();
            render();
          })();
        }
      }
    }, 1000);

    // Keep in sync if storage is modified (rare but helps in multi-tab).
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "local") return;
        const key = window.NitGameStorage.storageKey(lastKnownTableKey);
        if (!changes[key] || !changes[key].newValue) return;
        console.log("Storage changed in another tab, reloading state");
        state = ensurePlayerIds(changes[key].newValue);
        validateAndCleanLedgerEvents();
        render();
      });
    } catch (_) {}
  })();
})();

