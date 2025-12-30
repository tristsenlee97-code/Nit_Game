/* global chrome */
(() => {
  "use strict";

  // DOM elements
  const syncToggle = document.getElementById("syncToggle");
  const createGameBtn = document.getElementById("createGameBtn");
  const joinGameBtn = document.getElementById("joinGameBtn");
  const connectBtn = document.getElementById("connectBtn");
  const disconnectBtn = document.getElementById("disconnectBtn");
  const gameCodeInput = document.getElementById("gameCodeInput");
  const gameCodeDisplay = document.getElementById("gameCodeDisplay");
  const gameCodeValue = document.getElementById("gameCodeValue");
  const copyCodeBtn = document.getElementById("copyCodeBtn");
  const roleDisplay = document.getElementById("roleDisplay");
  const roleValue = document.getElementById("roleValue");
  const penaltyInput = document.getElementById("penaltyInput");
  const currencyInput = document.getElementById("currencyInput");
  const saveSettingsBtn = document.getElementById("saveSettingsBtn");
  const settingsNote = document.getElementById("settingsNote");
  const resetLocalBtn = document.getElementById("resetLocalBtn");
  const statusDot = document.getElementById("statusDot");
  const statusText = document.getElementById("statusText");

  // State
  let currentState = {
    syncEnabled: false,
    gameCode: null,
    isHost: false,
    settings: { penalty: 10, currency: "$" },
    status: "disconnected",
    configComplete: true
  };

  // Generate game code (8 chars alphanumeric)
  function generateGameCode() {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // Exclude similar chars
    let code = "";
    for (let i = 0; i < 8; i++) {
      code += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return code;
  }

  // Update UI based on state
  function updateUI() {
    // Sync toggle
    syncToggle.checked = currentState.syncEnabled;

    // Connection controls
    const hasGame = !!currentState.gameCode;
    const isConnected = currentState.status === "connected";
    
    gameCodeInput.disabled = isConnected;
    createGameBtn.disabled = isConnected;
    joinGameBtn.disabled = isConnected || !gameCodeInput.value.trim();
    connectBtn.disabled = isConnected || !gameCodeInput.value.trim();
    disconnectBtn.disabled = !isConnected;

    // Game code display
    if (hasGame) {
      gameCodeDisplay.style.display = "block";
      gameCodeValue.textContent = currentState.gameCode;
      roleDisplay.style.display = "block";
      roleValue.textContent = currentState.isHost ? "Host" : "Player";
    } else {
      gameCodeDisplay.style.display = "none";
      roleDisplay.style.display = "none";
    }

    // Settings
    penaltyInput.value = currentState.settings.penalty;
    currencyInput.value = currentState.settings.currency;
    
    // Only host can edit settings when in a game
    const canEditSettings = !hasGame || currentState.isHost;
    penaltyInput.disabled = !canEditSettings;
    currencyInput.disabled = !canEditSettings;
    saveSettingsBtn.disabled = !canEditSettings;
    settingsNote.style.display = hasGame && !currentState.isHost ? "block" : "none";

    // Status indicator
    statusDot.className = "status-dot";
    statusText.textContent = "Disconnected";
    
    if (currentState.status === "connected") {
      statusDot.classList.add("connected");
      statusText.textContent = "Connected";
    } else if (currentState.status === "connecting") {
      statusDot.classList.add("connecting");
      statusText.textContent = "Connecting...";
    } else if (currentState.status === "auth_failed") {
      statusText.textContent = "Auth Failed";
    } else if (currentState.status === "error") {
      statusText.textContent = "Error";
    }
  }

  // Load state from storage
  async function loadState() {
    return new Promise((resolve) => {
      chrome.storage.local.get(["nitgame_sync"], (result) => {
        if (result.nitgame_sync) {
          currentState = { ...currentState, ...result.nitgame_sync };
        }
        resolve();
      });
    });
  }

  // Save state to storage
  async function saveState() {
    return new Promise((resolve) => {
      chrome.storage.local.set({ nitgame_sync: currentState }, resolve);
    });
  }

  // Send message to background script
  function sendToBackground(message) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(message, (response) => {
        resolve(response || {});
      });
    });
  }

  // Event handlers
  syncToggle.addEventListener("change", async () => {
    currentState.syncEnabled = syncToggle.checked;
    await saveState();
    updateUI();
  });

  createGameBtn.addEventListener("click", async () => {
    const gameCode = generateGameCode();
    currentState.gameCode = gameCode;
    currentState.isHost = true;
    currentState.syncEnabled = true;
    gameCodeInput.value = gameCode;
    await saveState();
    
    // Create game (auth is handled automatically with hardcoded password)
    await sendToBackground({
      type: "NIT_CREATE_GAME",
      gameCode,
      settings: currentState.settings
    });
    
    updateUI();
  });

  joinGameBtn.addEventListener("click", async () => {
    const code = gameCodeInput.value.trim().toUpperCase();
    if (!code) {
      alert("Please enter a game code");
      return;
    }
    
    currentState.gameCode = code;
    currentState.isHost = false;
    currentState.syncEnabled = true;
    await saveState();
    
    // Join game (auth is handled automatically with hardcoded password)
    await sendToBackground({
      type: "NIT_JOIN_GAME",
      gameCode: code
    });
    
    updateUI();
  });

  connectBtn.addEventListener("click", async () => {
    const code = gameCodeInput.value.trim().toUpperCase();
    if (!code) {
      alert("Please enter a game code");
      return;
    }
    
    currentState.gameCode = code;
    currentState.syncEnabled = true;
    await saveState();
    
    // Connect (auth is handled automatically with hardcoded password)
    await sendToBackground({
      type: "NIT_SET_SYNC",
      syncEnabled: true,
      gameCode: code
    });
    
    updateUI();
  });

  disconnectBtn.addEventListener("click", async () => {
    currentState.syncEnabled = false;
    await saveState();
    
    await sendToBackground({
      type: "NIT_SET_SYNC",
      syncEnabled: false,
      gameCode: null
    });
    
    updateUI();
  });

  copyCodeBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(currentState.gameCode);
      copyCodeBtn.textContent = "✓";
      setTimeout(() => { copyCodeBtn.textContent = "📋"; }, 1500);
    } catch (err) {
      prompt("Copy game code:", currentState.gameCode);
    }
  });

  saveSettingsBtn.addEventListener("click", async () => {
    const penalty = parseFloat(penaltyInput.value) || 10;
    const currency = currencyInput.value.trim() || "$";
    
    currentState.settings = {
      penalty: Math.max(0, Math.round(penalty * 100) / 100),
      currency: currency.slice(0, 3)
    };
    
    await saveState();
    
    // If host, broadcast settings update
    if (currentState.isHost && currentState.gameCode) {
      await sendToBackground({
        type: "NIT_UPDATE_SETTINGS",
        settings: currentState.settings
      });
    }
    
    alert("Settings saved");
    updateUI();
  });

  resetLocalBtn.addEventListener("click", async () => {
    if (!confirm("Reset all local Nit Game data for the current table? This cannot be undone.")) return;
    
    // Send reset request to content script via background
    await sendToBackground({ type: "NIT_RESET_LOCAL" });
    alert("Local game reset (if on a PokerNow table)");
  });

  // Update game code input on change
  gameCodeInput.addEventListener("input", () => {
    updateUI();
  });

  // Listen for status updates from background
  chrome.runtime.onMessage.addListener((message) => {
    if (message.type === "NIT_SYNC_STATUS") {
      // Update status from background
      if (message.status) currentState.status = message.status;
      if (message.gameCode !== undefined) currentState.gameCode = message.gameCode;
      if (message.isHost !== undefined) currentState.isHost = message.isHost;
      if (message.settings) currentState.settings = message.settings;
      if (message.configComplete !== undefined) currentState.configComplete = message.configComplete;
      updateUI();
    }
  });

  // --- Settlement Tab Functions ---
  
  function formatMoney(amount, currency = "$") {
    const n = Number(amount || 0);
    const isInt = Math.abs(n - Math.round(n)) < 1e-9;
    const s = isInt ? String(Math.round(n)) : n.toFixed(2);
    return `${currency}${s}`;
  }

  function formatTimeAgo(timestamp) {
    if (!timestamp) return "Never";
    const now = Date.now();
    const diff = now - timestamp;
    
    if (diff < 5000) return "Just now";
    if (diff < 60000) return `${Math.floor(diff / 1000)}s ago`;
    if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
    return `${Math.floor(diff / 3600000)}h ago`;
  }

  async function loadSettlementState() {
    return new Promise((resolve) => {
      chrome.storage.local.get(["nit_state"], (result) => {
        resolve(result.nit_state || null);
      });
    });
  }

  async function renderSettlement() {
    const settlementState = await loadSettlementState();
    
    if (!settlementState) {
      // No state yet
      document.getElementById("ledgerDetected").textContent = "NO";
      document.getElementById("playersDetected").textContent = "0";
      document.getElementById("lastUpdated").textContent = "Never";
      document.getElementById("settlementTableBody").innerHTML = '<tr><td colspan="4" style="text-align: center; color: #95a5a6;">No data</td></tr>';
      document.getElementById("transfersList").innerHTML = '<div style="color: #95a5a6; text-align: center;">No transfers</div>';
      document.getElementById("noLedgerMessage").style.display = "block";
      return;
    }

    const { ledger, nitNet, adjustedNet, transfers, updatedAt } = settlementState;
    const hasLedger = ledger && ledger.players && Object.keys(ledger.players).length > 0;
    
    // Update status
    document.getElementById("ledgerDetected").textContent = hasLedger ? "YES" : "NO";
    document.getElementById("playersDetected").textContent = hasLedger ? String(Object.keys(ledger.players).length) : "0";
    document.getElementById("lastUpdated").textContent = formatTimeAgo(updatedAt);

    if (!hasLedger) {
      document.getElementById("settlementTableBody").innerHTML = '<tr><td colspan="4" style="text-align: center; color: #95a5a6;">No data</td></tr>';
      document.getElementById("transfersList").innerHTML = '<div style="color: #95a5a6; text-align: center;">No transfers</div>';
      document.getElementById("noLedgerMessage").style.display = "block";
      return;
    }

    document.getElementById("noLedgerMessage").style.display = "none";

    // Render player table
    const tableBody = document.getElementById("settlementTableBody");
    tableBody.innerHTML = "";
    
    const playerIds = Object.keys(ledger.players);
    playerIds.forEach((id) => {
      const player = ledger.players[id];
      const playerNitNet = nitNet[id] || 0;
      const playerAdjustedNet = adjustedNet[id] || 0;
      
      const row = document.createElement("tr");
      
      // Player name and ID
      const nameCell = document.createElement("td");
      nameCell.innerHTML = `<div class="player-name-cell"><div class="player-name">${escapeHtml(player.name)}</div><div class="player-id">@${escapeHtml(id.substring(0, 8))}</div></div>`;
      row.appendChild(nameCell);
      
      // PokerNow Net
      const ledgerCell = document.createElement("td");
      ledgerCell.textContent = formatMoney(player.ledgerNet, currentState.settings.currency);
      ledgerCell.className = player.ledgerNet >= 0 ? "net-positive" : "net-negative";
      row.appendChild(ledgerCell);
      
      // Nit Net
      const nitCell = document.createElement("td");
      nitCell.textContent = formatMoney(playerNitNet, currentState.settings.currency);
      nitCell.className = playerNitNet >= 0 ? "net-positive" : "net-negative";
      row.appendChild(nitCell);
      
      // Adjusted Net
      const adjustedCell = document.createElement("td");
      adjustedCell.textContent = formatMoney(playerAdjustedNet, currentState.settings.currency);
      adjustedCell.className = playerAdjustedNet >= 0 ? "net-positive" : "net-negative";
      adjustedCell.style.fontWeight = "600";
      row.appendChild(adjustedCell);
      
      tableBody.appendChild(row);
    });

    // Render transfers
    const transfersList = document.getElementById("transfersList");
    transfersList.innerHTML = "";
    
    if (!transfers || transfers.length === 0) {
      transfersList.innerHTML = '<div style="color: #27ae60; text-align: center; font-weight: 500;">✓ All settled</div>';
    } else {
      transfers.forEach((transfer) => {
        const fromPlayer = ledger.players[transfer.from];
        const toPlayer = ledger.players[transfer.to];
        
        const fromName = fromPlayer ? fromPlayer.name : transfer.from;
        const toName = toPlayer ? toPlayer.name : transfer.to;
        
        const transferDiv = document.createElement("div");
        transferDiv.className = "transfer-item";
        transferDiv.innerHTML = `<strong>${escapeHtml(fromName)}</strong> owes <strong>${escapeHtml(toName)}</strong> ${formatMoney(transfer.amount, currentState.settings.currency)}`;
        transfersList.appendChild(transferDiv);
      });
    }
  }

  function escapeHtml(text) {
    const div = document.createElement("div");
    div.textContent = text;
    return div.innerHTML;
  }

  // Listen for storage changes to update settlement in real-time
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.nit_state) {
      renderSettlement();
    }
  });

  // Initialize
  (async () => {
    await loadState();
    
    // Update UI from local state
    if (currentState.gameCode) {
      gameCodeInput.value = currentState.gameCode;
    }
    
    // Request current status from background
    const status = await sendToBackground({ type: "NIT_REQUEST_STATUS" });
    if (status) {
      if (status.status) currentState.status = status.status;
      if (status.gameCode !== undefined) currentState.gameCode = status.gameCode;
      if (status.isHost !== undefined) currentState.isHost = status.isHost;
      if (status.settings) currentState.settings = status.settings;
      if (status.configComplete !== undefined) currentState.configComplete = status.configComplete;
      if (status.syncEnabled !== undefined) currentState.syncEnabled = status.syncEnabled;
    }
    
    updateUI();
    
    // Render settlement tab
    await renderSettlement();
  })();
})();
