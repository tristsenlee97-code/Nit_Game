(() => {
  "use strict";

  // Legacy function - kept for backward compatibility
  function computeNetByPlayerId(state) {
    const net = {};

    // Initialize nets for known players to 0 for display stability.
    (state.players || []).forEach((p) => {
      if (p && p.id) net[p.id] = 0;
    });

    (state.ledgerEvents || []).forEach((ev) => {
      if (!ev || ev.type !== "NIT_ROUND_PENALTY") return;
      const participantIds = Array.isArray(ev.participantIds) ? ev.participantIds : [];
      const loserId = ev.loserId;
      const penalty = Number(ev.penaltyPerOpponent || 0);
      if (!loserId || penalty <= 0) return;

      const others = participantIds.filter((id) => id && id !== loserId);
      const totalOwed = penalty * others.length;

      if (typeof net[loserId] !== "number") net[loserId] = 0;
      net[loserId] -= totalOwed;

      others.forEach((id) => {
        if (typeof net[id] !== "number") net[id] = 0;
        net[id] += penalty;
      });
    });

    return net;
  }

  // Legacy function - kept for backward compatibility
  function computeSettlementFromNet(netById) {
    // Greedy matching: debtors pay creditors until settled.
    const debtors = [];
    const creditors = [];

    Object.entries(netById || {}).forEach(([id, amt]) => {
      const n = Number(amt || 0);
      if (n < 0) debtors.push({ id, amt: -n }); // amt owed (positive)
      if (n > 0) creditors.push({ id, amt: n }); // amt to receive
    });

    // Sort optional for stability: largest first.
    debtors.sort((a, b) => b.amt - a.amt);
    creditors.sort((a, b) => b.amt - a.amt);

    const payments = [];
    let i = 0;
    let j = 0;

    while (i < debtors.length && j < creditors.length) {
      const d = debtors[i];
      const c = creditors[j];
      const x = Math.min(d.amt, c.amt);
      if (x > 0) payments.push({ fromId: d.id, toId: c.id, amount: x });
      d.amt -= x;
      c.amt -= x;
      if (d.amt <= 1e-9) i++;
      if (c.amt <= 1e-9) j++;
    }

    return payments;
  }

  /**
   * Compute adjusted net by combining ledger net and nit net
   * @param {Object} ledgerPlayers - { [playerId]: { id, name, ledgerNet } }
   * @param {Object} nitNet - { [playerId]: number }
   * @returns {Object} - { [playerId]: number }
   */
  function computeAdjustedNet(ledgerPlayers, nitNet) {
    const adjustedNet = {};
    
    // Start with ledger nets
    Object.keys(ledgerPlayers || {}).forEach((id) => {
      const player = ledgerPlayers[id];
      adjustedNet[id] = Number(player.ledgerNet || 0);
    });
    
    // Add nit nets
    Object.keys(nitNet || {}).forEach((id) => {
      if (adjustedNet[id] === undefined) {
        adjustedNet[id] = 0;
      }
      adjustedNet[id] += Number(nitNet[id] || 0);
    });
    
    // Round to 2 decimals and handle floating point drift
    Object.keys(adjustedNet).forEach((id) => {
      adjustedNet[id] = Math.round(adjustedNet[id] * 100) / 100;
      // Treat anything < 0.005 as 0
      if (Math.abs(adjustedNet[id]) < 0.005) {
        adjustedNet[id] = 0;
      }
    });
    
    return adjustedNet;
  }

  /**
   * Compute settlement transfers from adjusted net
   * @param {Object} adjustedNet - { [playerId]: number }
   * @returns {Array} - [{ from: playerId, to: playerId, amount: number }]
   */
  function computeTransfers(adjustedNet) {
    const creditors = [];
    const debtors = [];
    
    Object.entries(adjustedNet || {}).forEach(([id, amt]) => {
      const n = Number(amt || 0);
      if (n > 0.005) {
        creditors.push({ id, amt: n });
      } else if (n < -0.005) {
        debtors.push({ id, amt: -n }); // Store as positive amount owed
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
    
    return transfers;
  }

  function formatMoney(amount, currency) {
    const c = currency || "$";
    // v1: basic formatting, no locale; keep 2 decimals only if needed.
    const n = Number(amount || 0);
    const isInt = Math.abs(n - Math.round(n)) < 1e-9;
    const s = isInt ? String(Math.round(n)) : n.toFixed(2);
    return `${c}${s}`;
  }

  function buildSettlementText(payments, playerNameById, currency) {
    if (!payments || payments.length === 0) return "All settled.";
    return payments
      .map((p) => {
        const from = (playerNameById && playerNameById[p.fromId]) || p.fromId || "Unknown";
        const to = (playerNameById && playerNameById[p.toId]) || p.toId || "Unknown";
        return `${from} pays ${to} ${formatMoney(p.amount, currency)}`;
      })
      .join("\n");
  }

  function buildSettlementCsv(payments, playerNameById, currency) {
    const rows = [["from", "to", "amount", "currency"]];
    (payments || []).forEach((p) => {
      const from = (playerNameById && playerNameById[p.fromId]) || p.fromId || "Unknown";
      const to = (playerNameById && playerNameById[p.toId]) || p.toId || "Unknown";
      rows.push([from, to, String(p.amount), currency || "$"]);
    });
    return rows
      .map((r) =>
        r
          .map((cell) => {
            const s = String(cell ?? "");
            // CSV escape
            if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
            return s;
          })
          .join(",")
      )
      .join("\n");
  }

  window.NitGameSettlement = {
    computeNetByPlayerId,
    computeSettlementFromNet,
    computeAdjustedNet,
    computeTransfers,
    formatMoney,
    buildSettlementText,
    buildSettlementCsv
  };
})();

