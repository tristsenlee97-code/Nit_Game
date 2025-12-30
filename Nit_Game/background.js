/* global chrome */
(() => {
  "use strict";

  /**
   * Background Service Worker - WebSocket Connection Manager with JWT Auth
   * 
   * Responsibilities:
   * - Mint JWT tokens from auth service
   * - Maintain single WebSocket connection per gameCode
   * - Reconnect with exponential backoff
   * - Route messages between content scripts and hub
   * - Manage client state (gameCode, isHost, settings)
   * - Proactively refresh tokens before expiry
   */

  // Constants
  const HUB_WS_BASE = "wss://nit-hub-fzxw.onrender.com";
  const AUTH_URL = "https://nit-auth.onrender.com";
  const AUTH_PASSWORD = "5cf24a2d4dba8f2af7e4bfd53dc93dbb"; // Hardcoded auth password
  const TOKEN_SKEW_MS = 60_000; // Refresh 60s early
  const MAX_QUEUE = 50;
  const MAX_RECONNECT_ATTEMPTS = 10;
  const BASE_RECONNECT_DELAY = 1000; // 1 second

  // State
  let ws = null;
  let reconnectTimer = null;
  let refreshTimer = null;
  let reconnectAttempts = 0;
  let isConnecting = false;
  const outboundQueue = [];

  let state = {
    syncEnabled: false,
    gameCode: null,
    isHost: false,
    settings: { penalty: 10, currency: "$" },
    status: "disconnected",
    configComplete: true, // No config needed with hardcoded URLs
    clientId: null,
    token: null,
    tokenExp: 0,
    tokenRoom: null // Track which room the token was minted for
  };

  // Generate stable client ID (publisherId)
  function ensureClientId() {
    return new Promise((resolve) => {
      chrome.storage.local.get(["nit_client_id"], (result) => {
        const readError = chrome.runtime.lastError;
        if (readError) {
          console.warn("Failed to read nit_client_id from storage", readError);
        }

        const data = result || {};
        const existingId = data.nit_client_id || state.clientId;

        if (existingId) {
          state.clientId = existingId;
          resolve(existingId);
          return;
        }

        // Use crypto.randomUUID for better uniqueness
        const id = crypto.randomUUID();
        state.clientId = id;
        console.log("Generated new clientId", { clientId: id });
        chrome.storage.local.set({ nit_client_id: id }, () => {
          if (chrome.runtime.lastError) {
            console.warn("Failed to persist nit_client_id", chrome.runtime.lastError);
          }
          resolve(id);
        });
      });
    });
  }

  // Load state from storage (backward compatible)
  async function loadState() {
    return new Promise((resolve) => {
      chrome.storage.local.get(["nitgame_sync"], (result) => {
        if (result.nitgame_sync) {
          // Merge with defaults to ensure new fields exist
          state = {
            ...state,
            ...result.nitgame_sync,
            token: result.nitgame_sync.token || null,
            tokenExp: result.nitgame_sync.tokenExp || 0,
            configComplete: true // Always true with hardcoded URLs
          };
        }
        resolve();
      });
    });
  }

  // Save state to storage
  async function saveState() {
    return new Promise((resolve) => {
      chrome.storage.local.set({ nitgame_sync: state }, resolve);
    });
  }

  // Mint JWT token from auth service
  async function mintToken(gameCode) {
    const headers = { 
      "Content-Type": "application/json",
      "X-Auth-Password": AUTH_PASSWORD // Always use hardcoded password
    };
    
    console.log("Sending auth request with hardcoded password");

    try {
      const role = state.isHost ? "pub" : "sub";
      const res = await fetch(`${AUTH_URL}/token`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          room: gameCode,
          role,
          ...(role === "pub" ? { publisherId: state.clientId } : {})
        })
      });

      if (!res.ok) {
        const txt = await res.text().catch(() => "");
        const err = new Error(`mintToken failed ${res.status} ${txt}`);
        err.status = res.status;
        throw err;
      }

      const data = await res.json();
      console.log("Minted new token", { exp: data.exp, room: data.room });
      
      // Update state with new token AND the room it was minted for
      state.token = data.token;
      state.tokenExp = data.exp;
      state.tokenRoom = gameCode; // Track which room this token is for
      await saveState();
      
      return data;
    } catch (e) {
      console.error("Failed to mint token:", e);
      
      // Check for auth failures (401/403)
      if (e.status === 401 || e.status === 403) {
        state.status = "auth_failed";
        broadcastStatus();
      }
      
      throw e;
    }
  }

  // Build WebSocket URL with JWT token
  async function buildWsUrl(gameCode) {
    if (!state.syncEnabled || !gameCode) {
      throw new Error("Sync disabled or no game code");
    }

    const role = state.isHost ? "pub" : "sub";

    // Check if token exists, is not expiring soon, AND is for the correct room
    const now = Date.now();
    const tokenExpiringSoon = !state.token || !state.tokenExp || (state.tokenExp - now) < TOKEN_SKEW_MS;
    const tokenRoomMismatch = state.tokenRoom !== gameCode;
    const needsRefresh = tokenExpiringSoon || tokenRoomMismatch;

    if (needsRefresh) {
      if (tokenRoomMismatch) {
        console.log(`Token room mismatch: token for '${state.tokenRoom}' but connecting to '${gameCode}', minting new token`);
      } else {
        console.log("Token missing or expiring soon, minting new token");
      }
      await mintToken(gameCode);
    }

    // Build WebSocket URL
    const url = new URL(HUB_WS_BASE);
    url.searchParams.set("room", gameCode);
    url.searchParams.set("role", role);
    url.searchParams.set("token", state.token);
    url.searchParams.set("clientId", state.clientId);

    return url.toString();
  }

  // Connect to WebSocket hub with JWT auth
  async function connect() {
    if (!state.syncEnabled || !state.gameCode) {
      disconnect();
      return;
    }

    if (isConnecting || (ws && ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    if (ws && ws.readyState === WebSocket.OPEN) {
      console.log("Already connected");
      return;
    }

    try {
      state.status = "connecting";
      broadcastStatus();
      
      await ensureClientId();

      // Build URL (will mint token if needed)
      const url = await buildWsUrl(state.gameCode);
      
      isConnecting = true;
      ws = new WebSocket(url);

      ws.onopen = () => {
        console.log("WebSocket connected");
        isConnecting = false;
        state.status = "connected";
        reconnectAttempts = 0;
        broadcastStatus();

        // Flush queued messages
        flushQueue();

        // Send HELLO message
        sendToHub({
          kind: "HELLO",
          data: {
            clientId: state.clientId,
            isHost: state.isHost,
            settings: state.settings
          }
        });

        // If not host, request full state
        if (!state.isHost) {
          sendToHub({
            kind: "REQUEST_STATE",
            data: { clientId: state.clientId }
          });
        }

        // Schedule proactive token refresh
        scheduleTokenRefresh();
      };

      ws.onmessage = (event) => {
        try {
          const envelope = JSON.parse(event.data);
          handleHubMessage(envelope);
        } catch (e) {
          console.error("Failed to parse hub message:", e);
        }
      };

      ws.onerror = (error) => {
        console.error("WebSocket error:", error);
        state.status = "disconnected";
        broadcastStatus();
      };

      ws.onclose = (event) => {
        console.log("WebSocket closed", { code: event.code, reason: event.reason });
        isConnecting = false;
        state.status = "disconnected";
        ws = null;
        
        // Clear refresh timer
        if (refreshTimer) {
          clearTimeout(refreshTimer);
          refreshTimer = null;
        }
        
        broadcastStatus();

        // Handle auth-related close codes
        if (event.code === 4001 || event.code === 4003) {
          // 4001 = auth failed, 4003 = token expired
          console.log("Auth failure or token expired, re-minting and reconnecting");
          state.token = null; // Force new token
          state.tokenExp = 0;
          state.tokenRoom = null;
          
          // Attempt reconnect immediately (no backoff)
          if (state.syncEnabled && state.gameCode) {
            setTimeout(() => connect(), 1000);
          }
        } else if (state.syncEnabled && state.gameCode) {
          // Normal disconnect - use exponential backoff
          scheduleReconnect();
        }
      };
    } catch (e) {
      console.error("WebSocket connection error:", e);
      isConnecting = false;
      state.status = "disconnected";
      broadcastStatus();
      
      // Don't spam reconnect on auth failures
      if (state.status !== "auth_failed") {
        scheduleReconnect();
      }
    }
  }

  // Disconnect from WebSocket
  function disconnect() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }

    if (ws) {
      ws.close();
      ws = null;
    }

    state.status = "disconnected";
    reconnectAttempts = 0;
    outboundQueue.length = 0; // Clear queue
    broadcastStatus();
  }

  // Schedule reconnect with exponential backoff
  function scheduleReconnect() {
    if (!state.syncEnabled || !state.gameCode) return;
    if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      console.error("Max reconnect attempts reached");
      state.status = "error";
      broadcastStatus();
      return;
    }

    const delay = Math.min(BASE_RECONNECT_DELAY * Math.pow(2, reconnectAttempts), 30000);
    reconnectAttempts++;

    console.log(`Reconnecting in ${delay}ms (attempt ${reconnectAttempts})`);
    reconnectTimer = setTimeout(() => {
      connect();
    }, delay);
  }

  // Schedule proactive token refresh
  function scheduleTokenRefresh() {
    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }

    if (!state.tokenExp) return;

    const now = Date.now();
    const timeUntilRefresh = state.tokenExp - now - TOKEN_SKEW_MS;

    if (timeUntilRefresh <= 0) {
      console.log("Token already expiring, will refresh on next reconnect");
      return;
    }

    console.log(`Scheduling token refresh in ${Math.floor(timeUntilRefresh / 1000)}s`);
    refreshTimer = setTimeout(async () => {
      console.log("Proactively refreshing token");
      try {
        // Mint new token
        await mintToken(state.gameCode);
        
        // Reconnect with new token
        if (ws) {
          ws.close(); // Will trigger reconnect with new token
        }
      } catch (e) {
        console.error("Failed to refresh token:", e);
      }
    }, timeUntilRefresh);
  }

  // Flush outbound queue
  function flushQueue() {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    
    while (outboundQueue.length > 0) {
      const payload = outboundQueue.shift();
      sendToHub(payload);
    }
  }

  // Send message to hub (with queueing)
  function sendToHub(payload) {
    const envelope = {
      type: "nit",
      gameCode: state.gameCode,
      senderId: state.clientId,
      ts: Date.now(),
      payload
    };

    if (!ws || ws.readyState !== WebSocket.OPEN) {
      console.warn("WebSocket not open, queueing message");
      
      // Add to queue (drop oldest if full)
      if (outboundQueue.length >= MAX_QUEUE) {
        outboundQueue.shift();
      }
      outboundQueue.push(payload);
      
      return false;
    }

    try {
      ws.send(JSON.stringify(envelope));
      return true;
    } catch (e) {
      console.error("Failed to send message:", e);
      
      // Queue on send failure
      if (outboundQueue.length < MAX_QUEUE) {
        outboundQueue.push(payload);
      }
      
      return false;
    }
  }

  // Handle incoming hub message
  function handleHubMessage(envelope) {
    if (!envelope || envelope.type !== "nit") return;
    if (envelope.gameCode !== state.gameCode) return;

    const { payload } = envelope;
    if (!payload) return;

    // Ignore own messages (echo prevention)
    if (envelope.senderId === state.clientId) return;

    switch (payload.kind) {
      case "EVENT":
        // Forward to all content scripts
        broadcastToContent({
          type: "NIT_REMOTE_EVENT",
          event: payload.data,
          senderId: envelope.senderId
        });
        break;

      case "STATE":
        // Full state snapshot (from host)
        broadcastToContent({
          type: "NIT_REMOTE_STATE",
          state: payload.data,
          senderId: envelope.senderId
        });
        break;

      case "SETTINGS":
        // Settings update (from host)
        if (payload.data && payload.data.settings) {
          state.settings = payload.data.settings;
          saveState();
          broadcastStatus();
          broadcastToContent({
            type: "NIT_REMOTE_SETTINGS",
            settings: payload.data.settings
          });
        }
        break;

      case "REQUEST_STATE":
        // Another client wants state (only host should respond)
        if (state.isHost) {
          requestFullStateFromContent();
        }
        break;

      case "HELLO":
        // Another client joined
        console.log("Client joined:", envelope.senderId);
        break;

      default:
        console.log("Unknown message kind:", payload.kind);
    }
  }

  // Broadcast status to popup (and any listeners)
  function broadcastStatus() {
    const statusMsg = {
      type: "NIT_SYNC_STATUS",
      status: state.status,
      gameCode: state.gameCode,
      isHost: state.isHost,
      settings: state.settings,
      configComplete: state.configComplete
    };

    // Try to send to popup if open
    chrome.runtime.sendMessage(statusMsg).catch(() => {
      // Popup may not be open, ignore
    });
  }

  // Broadcast message to all PokerNow content scripts
  function broadcastToContent(message) {
    chrome.tabs.query({ url: "https://www.pokernow.club/games/*" }, (tabs) => {
      tabs.forEach((tab) => {
        chrome.tabs.sendMessage(tab.id, message).catch(() => {
          // Content script may not be ready
        });
      });
    });
  }

  // Request full state from content script (host only)
  function requestFullStateFromContent() {
    chrome.tabs.query({ url: "https://www.pokernow.club/games/*" }, (tabs) => {
      if (tabs.length > 0) {
        // Send to first matching tab
        chrome.tabs.sendMessage(tabs[0].id, {
          type: "NIT_REQUEST_FULL_STATE"
        }).catch((e) => {
          console.error("Failed to request state from content:", e);
        });
      }
    });
  }

  // --- Settlement State Management ---
  // Store settlement state in chrome.storage.local under key "nit_state"
  async function loadSettlementState() {
    return new Promise((resolve) => {
      chrome.storage.local.get(["nit_state"], (result) => {
        const defaultState = {
          ledger: { players: {}, updatedAt: 0 },
          nitNet: {},
          adjustedNet: {},
          transfers: [],
          updatedAt: 0
        };
        resolve(result.nit_state || defaultState);
      });
    });
  }

  async function saveSettlementState(settlementState) {
    return new Promise((resolve) => {
      chrome.storage.local.set({ nit_state: settlementState }, () => {
        if (chrome.runtime.lastError) {
          console.error("Failed to save settlement state:", chrome.runtime.lastError);
        }
        resolve();
      });
    });
  }

  // Compute adjusted net and transfers
  function computeSettlement(ledgerPlayers, nitNet) {
    // Compute adjusted net (ledger + nit)
    const adjustedNet = {};
    
    // Start with ledger nets
    Object.keys(ledgerPlayers).forEach((id) => {
      adjustedNet[id] = ledgerPlayers[id].ledgerNet || 0;
    });
    
    // Add nit nets
    Object.keys(nitNet).forEach((id) => {
      if (adjustedNet[id] === undefined) {
        adjustedNet[id] = 0;
      }
      adjustedNet[id] += nitNet[id] || 0;
    });
    
    // Round to 2 decimals
    Object.keys(adjustedNet).forEach((id) => {
      adjustedNet[id] = Math.round(adjustedNet[id] * 100) / 100;
      // Treat anything < 0.005 as 0
      if (Math.abs(adjustedNet[id]) < 0.005) {
        adjustedNet[id] = 0;
      }
    });
    
    // Compute transfers (greedy settlement)
    const creditors = [];
    const debtors = [];
    
    Object.entries(adjustedNet).forEach(([id, amt]) => {
      if (amt > 0) {
        creditors.push({ id, amt });
      } else if (amt < 0) {
        debtors.push({ id, amt: -amt }); // Store as positive amount owed
      }
    });
    
    // Sort largest first for stability
    creditors.sort((a, b) => b.amt - a.amt);
    debtors.sort((a, b) => b.amt - a.amt);
    
    const transfers = [];
    let i = 0;
    let j = 0;
    
    while (i < debtors.length && j < creditors.length) {
      const debtor = debtors[i];
      const creditor = creditors[j];
      const amount = Math.min(debtor.amt, creditor.amt);
      
      if (amount > 0.005) { // Only create transfer if meaningful
        transfers.push({
          from: debtor.id,
          to: creditor.id,
          amount: Math.round(amount * 100) / 100
        });
      }
      
      debtor.amt -= amount;
      creditor.amt -= amount;
      
      if (debtor.amt < 0.005) i++;
      if (creditor.amt < 0.005) j++;
    }
    
    return { adjustedNet, transfers };
  }

  // Update settlement state after ledger or nit change
  async function updateSettlement() {
    const settlementState = await loadSettlementState();
    const { adjustedNet, transfers } = computeSettlement(settlementState.ledger.players, settlementState.nitNet);
    
    settlementState.adjustedNet = adjustedNet;
    settlementState.transfers = transfers;
    settlementState.updatedAt = Date.now();
    
    await saveSettlementState(settlementState);
    console.log("Settlement updated:", { adjustedNet, transfers });
  }

  // Handle ledger snapshot from content script
  async function handleLedgerSnapshot(payload) {
    if (!payload || !payload.players) return;
    
    const settlementState = await loadSettlementState();
    settlementState.ledger = payload;
    await saveSettlementState(settlementState);
    
    // Recompute settlement
    await updateSettlement();
  }

  // Handle nit event (penalty applied)
  async function handleNitEvent(payload) {
    if (!payload || !payload.loserId) return;
    
    const { loserId, amountPerPlayer, includedPlayerIds } = payload;
    const amount = parseFloat(amountPerPlayer) || 0;
    
    if (amount <= 0 || !Array.isArray(includedPlayerIds) || includedPlayerIds.length < 2) {
      return;
    }
    
    const settlementState = await loadSettlementState();
    const nitNet = settlementState.nitNet || {};
    
    // Initialize nitNet for all players if not present
    includedPlayerIds.forEach((id) => {
      if (nitNet[id] === undefined) {
        nitNet[id] = 0;
      }
    });
    
    // Apply nit penalty
    const otherPlayers = includedPlayerIds.filter((id) => id !== loserId);
    const totalLoss = amount * otherPlayers.length;
    
    nitNet[loserId] = (nitNet[loserId] || 0) - totalLoss;
    
    otherPlayers.forEach((id) => {
      nitNet[id] = (nitNet[id] || 0) + amount;
    });
    
    // Round to 2 decimals
    Object.keys(nitNet).forEach((id) => {
      nitNet[id] = Math.round(nitNet[id] * 100) / 100;
    });
    
    settlementState.nitNet = nitNet;
    await saveSettlementState(settlementState);
    
    // Recompute settlement
    await updateSettlement();
    
    console.log("Nit event applied:", { loserId, amount, nitNet });
  }

  // Handle messages from popup and content scripts
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    (async () => {
      switch (message.type) {
        case "NIT_SET_SYNC":
          // Set sync settings (syncEnabled + gameCode)
          if (message.syncEnabled !== undefined) {
            state.syncEnabled = !!message.syncEnabled;
          }
          if (message.gameCode !== undefined) {
            state.gameCode = message.gameCode || null;
          }
          await saveState();
          
          if (state.syncEnabled && state.gameCode) {
            await connect();
          } else {
            disconnect();
          }
          sendResponse({ success: true });
          break;

        case "NIT_SET_AUTH":
          // Auth is now hardcoded - this handler kept for backward compatibility
          // Just clear token to force re-auth if needed
          state.token = null;
          state.tokenExp = 0;
          state.tokenRoom = null;
          await saveState();
          sendResponse({ success: true });
          break;

        case "NIT_SYNC_ENABLE":
          // Legacy support
          state.syncEnabled = !!message.enabled;
          await saveState();
          if (state.syncEnabled && state.gameCode) {
            await connect();
          } else {
            disconnect();
          }
          sendResponse({ success: true });
          break;

        case "NIT_CREATE_GAME":
          state.gameCode = message.gameCode;
          state.isHost = true;
          state.syncEnabled = true;
          if (message.settings) {
            state.settings = message.settings;
          }
          await saveState();
          await connect();
          sendResponse({ success: true, gameCode: state.gameCode });
          break;

        case "NIT_JOIN_GAME":
          state.gameCode = message.gameCode;
          state.isHost = false;
          state.syncEnabled = true;
          await saveState();
          await connect();
          sendResponse({ success: true, gameCode: state.gameCode });
          break;

        case "NIT_LEAVE_GAME":
          disconnect();
          state.gameCode = null;
          state.isHost = false;
          state.syncEnabled = false;
          // Clear token so next game gets a fresh one
          state.token = null;
          state.tokenExp = 0;
          state.tokenRoom = null;
          await saveState();
          sendResponse({ success: true });
          break;

        case "NIT_UPDATE_SETTINGS":
          if (state.isHost && message.settings) {
            state.settings = message.settings;
            await saveState();
            sendToHub({
              kind: "SETTINGS",
              data: { settings: state.settings }
            });
            // Also broadcast to local content scripts
            broadcastToContent({
              type: "NIT_REMOTE_SETTINGS",
              settings: state.settings
            });
          }
          sendResponse({ success: true });
          break;

        case "HUB_PUBLISH":
        case "NIT_EVENT":
          // Event from content script - broadcast to hub
          const payload = message.payload || message.event;
          if (state.syncEnabled && payload) {
            sendToHub(payload);
          }
          sendResponse({ success: true });
          break;

        case "NIT_FULL_STATE":
          // Full state from content script (host response to REQUEST_STATE)
          if (state.isHost && message.state) {
            sendToHub({
              kind: "STATE",
              data: message.state
            });
          }
          sendResponse({ success: true });
          break;

        case "NIT_REQUEST_STATUS":
          sendResponse({
            status: state.status,
            gameCode: state.gameCode,
            isHost: state.isHost,
            settings: state.settings,
            configComplete: state.configComplete,
            syncEnabled: state.syncEnabled
          });
          break;

        case "NIT_RESET_LOCAL":
          // Forward reset request to content scripts
          broadcastToContent({ type: "NIT_RESET_LOCAL" });
          sendResponse({ success: true });
          break;

        case "ledger:snapshot":
          // Ledger snapshot from content script
          await handleLedgerSnapshot(message.payload);
          sendResponse({ success: true });
          break;

        case "nit:event":
          // Nit event from content script (penalty applied)
          await handleNitEvent(message.payload);
          sendResponse({ success: true });
          break;

        default:
          sendResponse({ error: "Unknown message type" });
      }
    })();

    return true; // Keep channel open for async response
  });

  // Initialize on install/startup
  chrome.runtime.onInstalled.addListener(() => {
    console.log("Nit Game extension installed/updated");
  });

  // Initialize state on startup
  (async () => {
    await loadState();
    await ensureClientId();
    
    console.log("Background service worker initialized", {
      clientId: state.clientId,
      syncEnabled: state.syncEnabled,
      gameCode: state.gameCode
    });
    
    // Auto-connect if enabled
    if (state.syncEnabled && state.gameCode) {
      await connect();
    }
  })();
})();
