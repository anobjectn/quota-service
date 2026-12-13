import { expect, test } from "bun:test";

// Exercise the browser entry point with controlled request ordering and no
// live network. Only the DOM operations used for polling and filtering matter.
let instance = 0;
const settle = () => new Promise(resolve => setImmediate(resolve));

function dashboardTest(name, exercise) {
  test(name, () => withDashboard(exercise));
}

async function withDashboard(exercise) {
  const nodes = new Map();
  const timers = new Map();
  function el(id) {
    if (id.startsWith("details-")) return nodes.get(id) ?? null;
    if (!nodes.has(id)) nodes.set(id, {
      dataset: {}, children: [], innerHTML: "", textContent: "",
      addEventListener(event, fn) { this[event] = fn; },
      querySelectorAll() { return []; }, querySelector() { return this; },
      setAttribute() {}, insertAdjacentHTML() {}, replaceChildren() {},
    });
    return nodes.get(id);
  }
  const click = (id, dataset) => el(id).click({ target: { closest: () => ({ dataset }) } });
  const saved = new Map();
  function replace(name, value) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  const now = Date.now();
  const state = { used: 10 };
  const mockFetch = async path => {
    const { used, delay, runsDelay, expired, collectorError } = state;
    const report = { generatedAt: now, providers: [{
      provider: "codex", status: "ok", snapshot: { kind: "window",
        extra: { planType: "prolite" },
        fiveHour: expired ? { usedPercent: 90, resetsAt: now + 600000 } : state.fiveHour ?? null,
        weekly: { usedPercent: used, resetsAt: expired ? now - 1000 : now + 600000 },
      },
    }] };
    const history = { providers: { codex: [{
      id: "one", provider: "codex", title: "<unsafe>", startedAt: now, endedAt: now, model: "Astra",
      totalTokens: 30, inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 20,
    }] }, notices: { warp: "Warp unavailable" } };
    if (collectorError) report.providers.push({
      provider: "anthropic", status: "stale", error: collectorError,
      snapshot: { kind: "window", weekly: { usedPercent: 10, resetsAt: now + 600000 } },
    });
    report.providers.push({ provider: "antigravity", status: "ok", plan: { label: "<demo>", source: "configured" }, snapshot: {
      kind: "window", fiveHour: { usedPercent: 10, resetsAt: now + 600000 },
    } });
    const unpriced = { ...history.providers.codex[0], apiEquivalentUsd: null };
    history.providers.antigravity = [{ ...unpriced, provider: "antigravity", id: "ag", title: "Local" }];
    history.providers.warp = [{ ...unpriced, provider: "warp", id: "wp", title: "Conversation", warpCredits: used + 2 }];
    const rec = {
      estimate: { rubricTier: "mid", tokenRangeByTier: { mid: { low: 1, high: 3, typical: 2 } } },
      recommendation: used === 100 ? null : { provider: "codex", model: "Astra 6.3" },
      reason: used === 100 ? "Blocked" : "Available", alternates: [], warnings: [],
    };
    const status = { enabledProviders: ["codex"], version: String(used), providers: [] };
    const data = { "/usage": report, "/runs": history, "/status": status, "/recommend?taskProfile=feature": rec }[path];
    if (!data) throw Error("Unexpected request " + path);
    await (path === "/runs" ? runsDelay ?? delay : delay);
    return { ok: true, json: async () => data };
  };
  try {
    replace("document", { getElementById: el, querySelectorAll: () => [] });
    replace("window", { location: { origin: "http://example.invalid" } });
    replace("setInterval", (cb, ms) => timers.set(ms, cb));
    replace("fetch", mockFetch);
    // Load fresh module state and register the listeners against this fixture.
    await import(`../public/app.js?dashboard-test=${++instance}`);
    await settle();
    await exercise({ el, click, nodes, state, poll: () => timers.get(30000)() });
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
}

dashboardTest("run filters escape titles and distinguish unpriced runs from credits", ({ el, click }) => {
  expect(el("run-data").innerHTML).toContain("&lt;unsafe&gt;");
  click("run-filter", { filter: "antigravity" });
  expect(el("run-data").innerHTML).toContain("30 tokens</p>");
  expect(el("run-data").innerHTML).not.toContain("$");
  click("run-filter", { filter: "warp" });
  expect(el("run-data").innerHTML).toContain("<span>12 credits</span>");
  expect(el("run-data").innerHTML).not.toContain("$");
  expect(el("run-data").innerHTML).toContain("Warp unavailable");
  expect(el("run-data").innerHTML).not.toContain("&lt;unsafe&gt;");
});

dashboardTest("cards render reported, escaped and unknown tiers", async ({ el, state, poll }) => {
  state.collectorError = "No plan data";
  poll();
  await settle();
  expect(el("cards").innerHTML).toContain(">Pro Lite</strong>");
  expect(el("cards").innerHTML).toContain(">&lt;demo&gt;</strong>");
  expect(el("cards").innerHTML).toContain('<span class="tier unknown">Plan unknown</span>');
});

dashboardTest("pause cancels all pending feeds and resume refreshes the selected profile", async ({ el, click, state, poll }) => {
  click("run-filter", { filter: "warp" });
  click("profile-row", { profile: "feature" });
  await settle();
  expect(el("recommend-result").innerHTML).toContain("Astra 6.3");
  const previous = el("service-summary").innerHTML;
  const pending = Promise.withResolvers();
  state.delay = pending.promise;
  state.used = 100;
  poll();
  click("pause");
  pending.resolve();
  await settle();
  expect(el("cards").innerHTML).toContain("90<");
  expect(el("cards").innerHTML).not.toContain("Weekly blocked");
  expect(el("run-data").innerHTML).toContain("<span>12 credits</span>");
  expect(el("service-summary").innerHTML).toBe(previous);
  click("pause");
  await settle();
  expect(el("cards").innerHTML).toContain("Weekly blocked");
  expect(el("service-summary").innerHTML).not.toBe(previous);
  expect(el("recommend-result").innerHTML).toContain("No available match");
  state.used = 10;
  poll();
  await settle();
  expect(el("recommend-result").innerHTML).toContain("Astra 6.3");
});

dashboardTest("an expired weekly window does not mask an active critical window", async ({ el, state, poll }) => {
  state.expired = true;
  poll();
  await settle();
  expect(el("overall-badge").dataset.state).toBe("critical");
  expect(el("summary").innerHTML).toContain("10%");
});

dashboardTest("a malformed five-hour reading leaves the valid weekly window visible", async ({ el, state, poll }) => {
  state.fiveHour = { usedPercent: null };
  poll();
  await settle();
  expect(el("cards").innerHTML).toContain("No 5h window reported");
});

dashboardTest("slow history allows fresh quotas and still applies before a newer history request completes", async ({ el, click, state, poll }) => {
  click("run-filter", { filter: "warp" });
  click("profile-row", { profile: "feature" });
  await settle();
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  state.used = 100;
  state.runsDelay = first.promise;
  poll();
  await settle();
  expect(el("cards").innerHTML).toContain("Weekly blocked");
  expect(el("recommend-result").innerHTML).toContain("No available match");
  expect(el("run-data").innerHTML).toContain("<span>12 credits</span>");
  state.used = 60;
  state.runsDelay = second.promise;
  poll();
  first.resolve();
  await settle();
  expect(el("run-data").innerHTML).toContain("<span>102 credits</span>");
  expect(el("cards").innerHTML).not.toContain("Weekly blocked");
  second.resolve();
  await settle();
  expect(el("run-data").innerHTML).toContain("<span>62 credits</span>");
});

dashboardTest("older poll responses cannot roll back newer readings", async ({ el, click, state, poll }) => {
  click("run-filter", { filter: "warp" });
  const pending = Promise.withResolvers();
  state.delay = pending.promise;
  poll();
  state.delay = undefined;
  state.used = 100;
  poll();
  await settle();
  const latestStatus = el("service-summary").innerHTML;
  pending.resolve();
  await settle();
  expect(el("cards").innerHTML).toContain("Weekly blocked");
  expect(el("service-summary").innerHTML).toBe(latestStatus);
  expect(el("run-data").innerHTML).toContain("<span>102 credits</span>");
});

dashboardTest("open provider details refresh errors without disturbing focus or drafts", async ({ nodes, state, poll }) => {
  const summary = {};
  const form = {
    value: "Unsaved edit", contains: () => false, hasAttribute: name => name === "data-dirty",
    replaceWith() { this.value = ""; },
  };
  const regions = ["source", "balances"].map(reading => ({
    dataset: { reading }, replaceChildren(text) { this.text = text; },
  }));
  nodes.set("details-anthropic", {
    querySelectorAll: () => regions,
    querySelector: selector => selector === "[data-claude-import-form]" ? form : null,
    contains: node => node === summary,
    set outerHTML(_) { document.activeElement = null; },
  });
  document.activeElement = summary;
  // Extract the actual rendered text with Bun's HTML parser.
  document.createElement = () => ({
    set innerHTML(html) {
      this.content = { querySelector(selector) {
        let text = "";
        new HTMLRewriter().on(selector, { text(chunk) { text += chunk.text; } }).transform(html);
        return { childNodes: [text] };
      } };
    },
  });
  state.collectorError = "Provider timeout";
  poll();
  await settle();
  expect(regions[0].text).toContain("stale");
  expect(regions[1].text).toContain("Provider timeout");
  expect(document.activeElement).toBe(summary);
  expect(form.value).toBe("Unsaved edit");
});
