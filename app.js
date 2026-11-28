"use strict";

const CONFIG = {
  providers: ["lareper", "cloudapi"],
  pollMs: 1000,
  speedWindowMs: 5000,
  sessionListLimit: 60,
  requestTimeoutMs: 4000,
};

const state = {
  mode: "boot", // boot | live | demo | error
  catalog: new Map(), // "provider/model" -> model info
  providerModels: new Map(), // provider -> [model]
  lastUsed: new Map(), // provider -> { model, title, tokens, cost }
  speeds: new Map(), // sessionID -> tokens/sec (windowed)
  tokenHistory: new Map(), // sessionID -> [{ tokens, ts }]
  activeIds: new Set(),
  sessions: new Map(), // sessionID -> Session.Info
  demoSpeeds: new Map(), // provider -> number (demo only)
  timer: null,
};

const $ = (id) => document.getElementById(id);

function fmtInt(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return "—";
  return Math.round(n).toLocaleString("ru-RU");
}

function fmtSpeed(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return "0.0";
  return n.toFixed(1);
}

function fmtMoney(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return "—";
  if (n === 0) return "бесплатно";
  if (n < 0.01) return "$" + n.toFixed(4);
  return "$" + n.toFixed(2);
}

function priceClass(perMillion) {
  if (perMillion === null || perMillion === undefined) return "";
  if (perMillion === 0) return "cheap";
  if (perMillion >= 3) return "pricey";
  return "";
}

async function apiGet(path) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), CONFIG.requestTimeoutMs);
  try {
    const res = await fetch(path, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

function tokenTotal(tokens) {
  if (!tokens) return 0;
  return (tokens.output || 0) + (tokens.reasoning || 0);
}

/* ---------- catalog ---------- */

function buildCatalog(list) {
  state.catalog.clear();
  state.providerModels.clear();
  for (const m of list) {
    if (!m || !m.providerID || !m.id) continue;
    const tier = Array.isArray(m.cost) && m.cost.length ? m.cost[0] : null;
    const model = {
      providerID: m.providerID,
      id: m.id,
      name: m.name || m.id,
      input: tier && typeof tier.input === "number" ? tier.input : null,
      output: tier && typeof tier.output === "number" ? tier.output : null,
      context:
        m.limit && typeof m.limit.context === "number" ? m.limit.context : null,
    };
    state.catalog.set(m.providerID + "/" + m.id, model);
    if (!state.providerModels.has(m.providerID)) {
      state.providerModels.set(m.providerID, []);
    }
    state.providerModels.get(m.providerID).push(model);
  }
}

function modelInfo(provider, modelId) {
  return state.catalog.get(provider + "/" + modelId) || null;
}

/* ---------- live polling ---------- */

function rememberLastUsed(session) {
  const provider = session.model && session.model.providerID;
  if (!provider) return;
  const current = state.lastUsed.get(provider);
  const updated = (session.time && session.time.updated) || 0;
  if (!current || updated >= current.updated) {
    state.lastUsed.set(provider, {
      updated,
      model: session.model.id,
      title: session.title || "без названия",
      tokens: session.tokens || null,
      cost: typeof session.cost === "number" ? session.cost : null,
    });
  }
}

function updateSpeed(sessionId, tokens, now) {
  const total = tokenTotal(tokens);
  let history = state.tokenHistory.get(sessionId);
  if (!history) {
    history = [];
    state.tokenHistory.set(sessionId, history);
  }
  history.push({ tokens: total, ts: now });

  const cutoff = now - CONFIG.speedWindowMs;
  while (history.length > 1 && history[0].ts < cutoff) history.shift();

  const first = history[0];
  const last = history[history.length - 1];
  const dt = (last.ts - first.ts) / 1000;
  if (dt < 0.5) {
    if (!state.speeds.has(sessionId)) state.speeds.set(sessionId, 0);
    return;
  }
  const delta = last.tokens - first.tokens;
  const speed = delta > 0 ? delta / dt : 0;
  state.speeds.set(sessionId, speed);
}

async function pollLive() {
  const now = Date.now();
  try {
    const [active, list] = await Promise.all([
      apiGet("/api/session/active"),
      apiGet("/api/session?limit=" + CONFIG.sessionListLimit),
    ]);

    const activeMap = (active && active.data) || {};
    const ids = Object.keys(activeMap);
    state.activeIds = new Set(ids);

    const listData = (list && list.data) || [];
    for (const s of listData) {
      if (s && s.id) {
        state.sessions.set(s.id, s);
        rememberLastUsed(s);
      }
    }

    const activeSessions = await Promise.all(
      ids.map((id) => apiGet("/api/session/" + encodeURIComponent(id)))
    );

    for (const payload of activeSessions) {
      const s = payload && payload.data;
      if (!s || !s.id) continue;
      state.sessions.set(s.id, s);
      updateSpeed(s.id, s.tokens, now);
    }

    for (const id of Array.from(state.tokenHistory.keys())) {
      if (!state.activeIds.has(id)) {
        state.speeds.set(id, 0);
        state.tokenHistory.delete(id);
      }
    }

    setMode("live");
    render();
  } catch (err) {
    setMode(state.sessions.size ? "error" : "demo");
    if (state.sessions.size === 0) startDemo();
    else render();
  }
}

/* ---------- demo mode ---------- */

function demoSeed() {
  buildCatalog([
    { providerID: "lareper", id: "deepseek-v4-pro", name: "DeepSeek V4 Pro (lareper)", cost: [{ input: 0.66, output: 1.98 }], limit: { context: 1000000 } },
    { providerID: "lareper", id: "glm-5.3", name: "GLM 5.3 (lareper)", cost: [{ input: 0.56, output: 1.68 }], limit: { context: 1000000 } },
    { providerID: "cloudapi", id: "qwen3.8-max-0902", name: "qwen3.8-max-0902", cost: [{ input: 0.5, output: 1.5 }], limit: { context: 200000 } },
  ]);
  state.lastUsed.set("lareper", {
    updated: Date.now(),
    model: "deepseek-v4-pro",
    title: "rust-launcher: рефакторинг ядра",
    tokens: { input: 48210, output: 18934, reasoning: 5120, cache: { read: 220000, write: 0 } },
    cost: 0.0381,
  });
  state.lastUsed.set("cloudapi", {
    updated: Date.now() - 600000,
    model: "qwen3.8-max-0902",
    title: "grillme: разбор архитектуры",
    tokens: { input: 12044, output: 8321, reasoning: 1204, cache: { read: 96000, write: 0 } },
    cost: 0.0142,
  });
  state.demoSpeeds.set("lareper", 47.3);
  state.demoSpeeds.set("cloudapi", 0);
  state.activeIds = new Set(["demo-lareper"]);
  state.sessions.set("demo-lareper", {
    id: "demo-lareper",
    title: "rust-launcher: рефакторинг ядра",
    model: { providerID: "lareper", id: "deepseek-v4-pro" },
    tokens: { input: 48210, output: 18934, reasoning: 5120, cache: { read: 220000, write: 0 } },
    cost: 0.0381,
  });
}

function demoStep() {
  for (const provider of CONFIG.providers) {
    const target = provider === "lareper" ? 52 : 0;
    const current = state.demoSpeeds.get(provider) || 0;
    const next = current + (target - current) * 0.25 + (Math.random() - 0.5) * 6;
    state.demoSpeeds.set(provider, Math.max(0, next));
  }
  const s = state.sessions.get("demo-lareper");
  if (s) {
    const inc = (state.demoSpeeds.get("lareper") || 0) * 1.2;
    s.tokens.output += Math.round(inc);
  }
  render();
}

function startDemo() {
  if (state.mode === "demo" && state.timer) return;
  if (state.timer) clearInterval(state.timer);
  demoSeed();
  setMode("demo");
  render();
  state.timer = setInterval(demoStep, 1200);
}

/* ---------- rendering ---------- */

function setMode(mode) {
  state.mode = mode;
  const badge = $("mode-badge");
  if (!badge) return;
  if (mode === "live") {
    badge.className = "badge live";
    badge.textContent = "LIVE";
  } else if (mode === "demo") {
    badge.className = "badge demo";
    badge.textContent = "DEMO";
  } else if (mode === "error") {
    badge.className = "badge error";
    badge.textContent = "OFFLINE";
  } else {
    badge.className = "badge";
    badge.textContent = "…";
  }
}

function providerView(provider) {
  const sessions = [];
  for (const id of state.activeIds) {
    const s = state.sessions.get(id);
    if (s && s.model && s.model.providerID === provider) sessions.push(s);
  }
  let speed = 0;
  if (state.mode === "demo") {
    speed = state.demoSpeeds.get(provider) || 0;
  } else {
    for (const s of sessions) speed += state.speeds.get(s.id) || 0;
  }
  const activeSession = sessions[0] || null;
  const last = state.lastUsed.get(provider) || null;
  const modelId = activeSession ? activeSession.model.id : last ? last.model : null;
  const info = modelId ? modelInfo(provider, modelId) : null;
  return {
    provider,
    generating: sessions.length > 0,
    speed,
    session: activeSession || last,
    modelId,
    info,
  };
}

function metric(label, value, cls) {
  return (
    '<div class="metric"><span class="metric-label">' +
    label +
    '</span><span class="metric-value ' +
    (cls || "") +
    '">' +
    value +
    "</span></div>"
  );
}

function renderCard(v) {
  const tokens = v.session && v.session.tokens ? v.session.tokens : null;
  const cost = v.session && typeof v.session.cost === "number" ? v.session.cost : null;
  const inputPrice = v.info ? v.info.input : null;
  const outputPrice = v.info ? v.info.output : null;
  const context = v.info ? v.info.context : null;

  const statusClass = v.generating ? "status generating" : "status";
  const statusText = v.generating ? "генерирует" : "простаивает";
  const modelText = v.modelId
    ? v.modelId
    : '<span class="none">нет данных</span>';
  const sessionTitle = v.session && v.session.title ? v.session.title : "нет активной сессии";

  return (
    '<article class="card ' +
    (v.generating ? "active" : "") +
    '">' +
    '<div class="card-head">' +
    '<span class="provider">' +
    v.provider +
    "</span>" +
    '<span class="' +
    statusClass +
    '"><span class="dot"></span>' +
    statusText +
    "</span>" +
    "</div>" +
    '<div class="card-model">' +
    modelText +
    "</div>" +
    '<div class="card-session">' +
    sessionTitle +
    "</div>" +
    '<div class="speed"><span class="speed-value">' +
    fmtSpeed(v.speed) +
    '</span><span class="speed-unit">токен/с</span></div>' +
    '<div class="grid">' +
    metric("Цена вход / 1M", fmtMoney(inputPrice), priceClass(inputPrice)) +
    metric("Цена выход / 1M", fmtMoney(outputPrice), priceClass(outputPrice)) +
    metric("Контекст", context ? fmtInt(context) + " ток." : "—") +
    metric("Стоимость сессии", fmtMoney(cost)) +
    metric("Вход сессии", tokens ? fmtInt(tokens.input) : "—") +
    metric("Выход сессии", tokens ? fmtInt(tokens.output) : "—") +
    metric(
      "Кэш (чтение)",
      tokens && tokens.cache ? fmtInt(tokens.cache.read) : "—"
    ) +
    metric(
      "Всего сгенерировано",
      tokens ? fmtInt(tokenTotal(tokens)) : "—"
    ) +
    "</div>" +
    "</article>"
  );
}

function render() {
  const cards = $("cards");
  if (!cards) return;
  const views = CONFIG.providers.map(providerView);
  cards.innerHTML = views.map(renderCard).join("");

  const generating = views.filter((v) => v.generating && v.speed > 0.05);
  const nowEl = $("now-model");
  if (nowEl) {
    if (generating.length === 0) {
      nowEl.innerHTML = '<span class="muted">тишина — никто не генерит</span>';
    } else {
      nowEl.innerHTML = generating
        .map(
          (v) =>
            '<span class="gen">' +
            v.provider +
            "</span> / " +
            v.modelId +
            " — " +
            fmtSpeed(v.speed) +
            " токен/с"
        )
        .join("&nbsp;&nbsp;·&nbsp;&nbsp;");
    }
  }

  const clock = $("clock");
  if (clock) {
    clock.textContent = new Date().toLocaleTimeString("ru-RU");
  }

  const note = $("footnote");
  if (note) {
    if (state.mode === "demo") {
      note.innerHTML =
        "Демо-режим: живых данных нет. Для live запусти локально <code>node server.mjs</code> — он проксирует API OpenCode.";
    } else if (state.mode === "live") {
      note.textContent =
        "LIVE · данные обновляются раз в секунду из HTTP API OpenCode.";
    } else if (state.mode === "error") {
      note.textContent =
        "Потеряна связь с локальным API OpenCode. Пробую переподключиться…";
    }
  }
}

/* ---------- boot ---------- */

async function init() {
  try {
    const info = await apiGet("/api/info");
    if (info && info.version) {
      const models = await apiGet("/api/model");
      buildCatalog((models && models.data) || []);
      setMode("live");
      state.timer = setInterval(pollLive, CONFIG.pollMs);
      await pollLive();
      return;
    }
  } catch (_) {
    /* not live */
  }
  startDemo();
}

init();
