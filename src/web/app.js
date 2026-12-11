// Viewer logic. Fetches /data/window.json and renders the window, its hold-out
// predictions, and a click-through trace from a prediction back to the exact
// real-world time span and raw meter samples it covers.

const state = {
  data: null,
  selectedPartition: null,
  sort: { key: "start", dir: 1 },
  tab: "coverage",
};

const $ = (id) => document.getElementById(id);

function fmtNum(x, digits = 4) {
  if (x === null || x === undefined || Number.isNaN(x)) return "–";
  return Number(x).toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

// Trimming variant for durations: 5 -> "5", 2.5 -> "2.5", 2.25 -> "2.25".
function fmtDur(min) {
  if (min === null || min === undefined) return "–";
  return Number(min).toLocaleString("en-US", { maximumFractionDigits: 2 });
}

function fmtKwh(x) {
  if (x === null || x === undefined) return "–";
  return fmtNum(x, 6);
}

// Absolute UTC -> fixed-offset local string, HH:mm:ss.
function localTime(isoUtc) {
  const ms = Date.parse(isoUtc) + state.data.displayOffsetMinutes * 60_000;
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

function localClock(isoUtc) {
  const ms = Date.parse(isoUtc) + state.data.displayOffsetMinutes * 60_000;
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

function localClockRange(startIso, endIso) {
  return `${localClock(startIso)}–${localClock(endIso)}`;
}

function localDay(isoUtc) {
  const ms = Date.parse(isoUtc) + state.data.displayOffsetMinutes * 60_000;
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

async function load() {
  try {
    const res = await fetch("/data/window.json", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status} for /data/window.json`);
    state.data = await res.json();
  } catch (err) {
    $("error").classList.remove("hidden");
    $("error-text").textContent = String(err.message || err);
    return;
  }
  $("app").classList.remove("hidden");
  renderAll();
}

function renderAll() {
  const d = state.data;
  $("stamp").textContent = `生成于 ${new Date(d.generatedAtUtc).toISOString()} · ${d.roofId}`;
  renderSummary();
  renderTimeline();
  renderPredictions();
  renderTail();
  // Default to the first hold-out prediction; the narrow tail stays clickable
  // but does not dominate the initial view.
  selectPrediction(d.predictions[0].partitionIndex);
}

function renderSummary() {
  const d = state.data;
  const ev = d.holdoutEvaluation;
  const devEl = $("deviation-number");
  devEl.textContent = ev.passes ? "通过" : "未通过";
  devEl.classList.add(ev.passes ? "pass" : "fail");
  $("deviation-kwh").textContent = ev.energyDeviationKwh.toExponential(3);
  const badge = $("deviation-badge");
  badge.textContent = ev.passes ? "PASS" : "FAIL";
  badge.classList.add(ev.passes ? "pass" : "fail");

  $("align-number").textContent = `${d.alignment.maxAbsEnergyDiffKwh.toExponential(2)} kWh`;
  $("partition-number").textContent = `${d.window.partitionCount}`;
  $("partition-caption").textContent =
    `训练 ${d.window.trainRowCount} · 留出 ${d.window.holdoutRowCount} · 每分区 5 分钟（尾部 ${d.window.lastPartitionDurationMin} 分钟）`;

  const kv = $("summary-kv");
  const rows = [
    ["屋顶", d.roofId],
    ["分区周期", `${d.window.periodMinutes} 分钟`],
    ["窗起点（本地）", localTime(d.window.firstPartitionStartUtc)],
    ["窗终点（本地）", localTime(d.window.lastPartitionEndUtc)],
    ["显示时区", d.displayOffsetLabel],
    ["1 分钟电表行数", d.window.minutePartitionCount * 5 - (5 - d.window.lastPartitionDurationMin)],
    ["5 分钟电表行数", d.window.fivePartitionCount],
    ["留出分区数", ev.holdoutPartitionCount],
    ["分区预测总电量", `${fmtKwh(ev.partitionedPredictedEnergyKwh)} kWh`],
    ["集中参考总电量", `${fmtKwh(ev.centralizedReferenceEnergyKwh)} kWh`],
    ["留出实际总电量", `${fmtKwh(ev.actualEnergyKwh)} kWh`],
    ["权重最大偏差（分区 vs 集中）", ev.weightsMaxAbsDiff.toExponential(2)],
  ];
  kv.innerHTML = "";
  for (const [k, v] of rows) {
    const dt = document.createElement("dt");
    dt.textContent = k;
    const dd = document.createElement("dd");
    dd.textContent = v;
    kv.append(dt, dd);
  }
}

function renderTimeline() {
  const d = state.data;
  const tl = $("timeline");
  // Clear everything except the scale placeholder.
  [...tl.querySelectorAll(".tl-seg,.tl-part,.tl-hl,.tl-tick")].forEach((n) => n.remove());

  const t0 = Date.parse(d.partitions[0].startUtc);
  const t1 = Date.parse(d.partitions[d.partitions.length - 1].endUtc);
  const span = Math.max(1, t1 - t0);
  const pct = (ms) => ((ms - t0) / span) * 100;

  const segs = [
    { start: d.partitions[0].startUtc, end: d.partitions.find((p) => p.split === "holdout").startUtc, label: "训练段", cls: "train" },
    { start: d.partitions.find((p) => p.split === "holdout").startUtc, end: d.partitions[d.partitions.length - 1].endUtc, label: "留出段", cls: "holdout" },
  ];
  for (const s of segs) {
    const el = document.createElement("div");
    el.className = "tl-seg";
    el.style.left = `${pct(Date.parse(s.start))}%`;
    el.style.width = `${pct(Date.parse(s.end)) - pct(Date.parse(s.start))}%`;
    el.style.background = s.cls === "train" ? "rgba(59,110,165,.10)" : "rgba(180,120,42,.12)";
    // Only paint the inline label when the segment is wide enough to hold it.
    if (pct(Date.parse(s.end)) - pct(Date.parse(s.start)) > 8) {
      el.innerHTML = `<div class="label">${s.label}</div>`;
    }
    tl.appendChild(el);
  }

  // One bar per partition.
  for (const p of d.partitions) {
    const left = pct(Date.parse(p.startUtc));
    const right = pct(Date.parse(p.endUtc));
    const el = document.createElement("div");
    el.className = `tl-part ${p.split}${p.isPartialTail ? " tail" : ""}${p.hasForecast ? "" : " noforecast"}`;
    el.style.left = `${left}%`;
    el.style.width = `${Math.max(right - left, 0.18)}%`;
    el.title = `分区 #${p.partitionIndex} · ${localTime(p.startUtc)} → ${localTime(p.endUtc)} · ${p.durationMin} 分钟 · ${fmtKwh(p.energyKwh)} kWh`;
    el.dataset.partition = String(p.partitionIndex);
    el.addEventListener("click", () => {
      if (p.split === "holdout") selectPrediction(p.partitionIndex);
      else selectPartitionOnly(p.partitionIndex);
    });
    tl.appendChild(el);
  }

  // Axis ticks: a handful of clock times across the span. The first and last
  // ticks align inward so they are never clipped by the container edge.
  const scale = $("tl-scale");
  scale.innerHTML = "";
  const ticks = 6;
  for (let i = 0; i <= ticks; i++) {
    const at = t0 + (span * i) / ticks;
    const tick = document.createElement("div");
    tick.className = "tl-tick";
    tick.style.left = `${(i / ticks) * 100}%`;
    if (i === 0) tick.style.transform = "translateX(0)";
    else if (i === ticks) tick.style.transform = "translateX(-100%)";
    tick.textContent =
      i === 0 || i === ticks
        ? `${localDay(new Date(at).toISOString())} ${localClock(new Date(at).toISOString())}`
        : localClock(new Date(at).toISOString());
    scale.appendChild(tick);
  }

  const last = d.partitions[d.partitions.length - 1];
  $("timeline-caption").textContent =
    `窗起点 ${localTime(d.partitions[0].startUtc)}（本地 ${d.displayOffsetLabel}），窗终点 ${localTime(last.endUtc)}；` +
    `最末分区仅 ${last.durationMin} 分钟，独立成段。`;

  $("timeline-legend").innerHTML =
    `<span class="badge train">训练分区</span> ` +
    `<span class="badge holdout">留出分区</span> ` +
    `<span class="badge tail">不足 5 分钟尾部</span> ` +
    `&nbsp;色带高度对应分区跨度；点击留出分区或下方表格可追溯。`;
}

function renderPredictions() {
  const d = state.data;
  const body = $("pred-body");
  body.innerHTML = "";
  const preds = d.predictions.slice().sort((a, b) => {
    const { key, dir } = state.sort;
    const ak = key === "start" ? Date.parse(a.startUtc) : a[key];
    const bk = key === "start" ? Date.parse(b.startUtc) : b[key];
    return (ak - bk) * dir;
  });
  for (const p of preds) {
    const tr = document.createElement("tr");
    tr.dataset.partition = String(p.partitionIndex);
    tr.innerHTML = `
      <td class="time">${localClockRange(p.startUtc, p.endUtc)}${p.isPartialTail ? ' <span class="badge tail">尾</span>' : ""}</td>
      <td class="num">${fmtDur(p.durationMin)}m</td>
      <td class="num">${fmtKwh(p.predictedEnergyKwh)}</td>
      <td class="num">${fmtKwh(p.actualEnergyKwh)}</td>`;
    tr.addEventListener("click", () => selectPrediction(p.partitionIndex));
    body.appendChild(tr);
  }
  document.querySelectorAll("table.pred th[data-sort]").forEach((th) => {
    th.onclick = () => {
      const key = th.dataset.sort;
      if (state.sort.key === key) state.sort.dir *= -1;
      else state.sort = { key, dir: key === "start" ? 1 : -1 };
      renderPredictions();
      highlightTableSelection();
    };
  });
}

function renderTail() {
  const d = state.data;
  const body = $("tail-body");
  body.innerHTML = "";
  if (!d.tailPartitions.length) {
    body.innerHTML = `<div class="caption">本次数据收尾正好落在 5 分钟边界上，没有额外尾段。</div>`;
    return;
  }
  const note = document.createElement("div");
  note.className = "notice";
  note.textContent =
    `序列结束时距下一个 5 分钟边界不足一个完整分区。这些不足 5 分钟的收尾被单独列出，` +
    `没有并入前一个分区，因此不会污染前段能量。`;
  body.appendChild(note);
  const ul = document.createElement("ul");
  ul.className = "tail-list";
  for (const t of d.tailPartitions) {
    const li = document.createElement("li");
    li.textContent =
      `分区 #${t.index} · ${localTime(t.startUtc)} → ${localTime(t.endUtc)} · ` +
      `${fmtDur(t.durationMin)} 分钟 · ${fmtKwh(t.energyKwh)} kWh · 均功率 ${fmtNum(t.meanPowerKw, 4)} kW`;
    ul.appendChild(li);
  }
  body.appendChild(ul);
}

function predictionByPartition(idx) {
  return state.data.predictions.find((p) => p.partitionIndex === idx) ?? null;
}

function selectPrediction(partitionIndex) {
  const p = predictionByPartition(partitionIndex);
  if (!p) return;
  state.selectedPartition = partitionIndex;
  highlightTableSelection();
  drawHighlights(p);
  renderDetail(p);
}

function selectPartitionOnly(partitionIndex) {
  state.selectedPartition = partitionIndex;
  highlightTableSelection();
  drawHighlights(null);
  const d = state.data;
  const part = d.partitions[partitionIndex];
  $("detail-empty").classList.add("hidden");
  const body = $("detail-body");
  body.classList.remove("hidden");
  body.innerHTML = `
    <div class="caption">该分区属于训练段，没有留出预测；下面是它的覆盖信息。</div>
    <dl class="kv" style="margin-top:10px">
      <dt>分区 #</dt><dd>${part.partitionIndex}</dd>
      <dt>覆盖（本地）</dt><dd>${localTime(part.startUtc)} → ${localTime(part.endUtc)}</dd>
      <dt>时长</dt><dd>${fmtDur(part.durationMin)} 分钟</dd>
      <dt>能量</dt><dd>${fmtKwh(part.energyKwh)} kWh</dd>
      <dt>均功率</dt><dd>${fmtNum(part.meanPowerKw, 4)} kW</dd>
    </dl>`;
}

function highlightTableSelection() {
  const rows = $("pred-body").querySelectorAll("tr");
  rows.forEach((tr) => {
    tr.classList.toggle("selected", Number(tr.dataset.partition) === state.selectedPartition);
  });
  document.querySelectorAll(".tl-part").forEach((el) => {
    el.classList.toggle("selected", Number(el.dataset.partition) === state.selectedPartition);
  });
}

function drawHighlights(p) {
  const tl = $("timeline");
  [...tl.querySelectorAll(".tl-hl")].forEach((n) => n.remove());
  const d = state.data;
  const t0 = Date.parse(d.partitions[0].startUtc);
  const t1 = Date.parse(d.partitions[d.partitions.length - 1].endUtc);
  const span = Math.max(1, t1 - t0);
  const pct = (ms) => ((ms - t0) / span) * 100;

  const addBox = (startIso, endIso, cls) => {
    const left = pct(Date.parse(startIso));
    const right = pct(Date.parse(endIso));
    const el = document.createElement("div");
    el.className = `tl-hl ${cls}`;
    el.style.left = `${left}%`;
    el.style.width = `${Math.max(right - left, 0.15)}%`;
    tl.appendChild(el);
  };
  if (p) {
    for (const u of p.usedPartitions) addBox(u.startUtc, u.endUtc, "used");
    addBox(p.startUtc, p.endUtc, "target");
  } else {
    const part = d.partitions[state.selectedPartition];
    if (part) addBox(part.startUtc, part.endUtc, "target");
  }
}

function renderDetail(p) {
  $("detail-empty").classList.add("hidden");
  const body = $("detail-body");
  body.classList.remove("hidden");

  const c = p.coverage;
  const head = `
    <div class="trace-hero">
      <div class="caption">该预测覆盖的真实时段（本地 ${state.data.displayOffsetLabel}）</div>
      <div class="hero-time">${localTime(c.startUtc)} → ${localTime(c.endUtc)}</div>
      <div class="hero-meta">
        时长 ${fmtDur(c.durationMin)} 分钟${c.isPartialTail ? " · 尾部不足 5 分钟，独立成段" : ""}
        · 分区 #${p.partitionIndex}
      </div>
    </div>
    <div class="statgrid">
      <div><div class="caption">预测电量</div><div class="v">${fmtKwh(p.predictedEnergyKwh)} kWh</div></div>
      <div><div class="caption">实际电量</div><div class="v">${fmtKwh(p.actualEnergyKwh)} kWh</div></div>
      <div><div class="caption">残差</div><div class="v">${fmtKwh(p.residualKwh)} kWh</div></div>
    </div>`;

  // Trace chain: features -> source partitions -> target partition.
  const chainNodes = [];
  p.usedPartitions.forEach((u, i) => {
    chainNodes.push(`
      <div class="node feature">
        <div class="s">特征 lag${p.usedPartitions.length - i}（前 ${p.usedPartitions.length - i} 个分区）</div>
        <div class="t">${localTime(u.startUtc)}</div>
        <div class="s">${fmtDur(u.durationMin)}m · ${fmtKwh(u.energyKwh)} kWh · ${fmtNum(u.meanPowerKw, 3)} kW</div>
      </div>`);
  });
  chainNodes.push(`
    <div class="node target">
      <div class="s">预测目标分区 #${p.partitionIndex}</div>
      <div class="t">${localTime(c.startUtc)} → ${localTime(c.endUtc)}</div>
      <div class="s">${fmtDur(c.durationMin)}m · 实际 ${fmtKwh(p.actualEnergyKwh)} kWh</div>
    </div>`);

  const chainHtml = `<div class="chain">${chainNodes.join('<div class="arrow">→</div>')}</div>`;

  // Feature vector.
  const featRows = p.features.names
    .map((name, j) => `<tr><td>${name}</td><td class="num">${fmtNum(p.features.values[j], 6)}</td>
      <td class="num">${fmtNum(p.contributions[j]?.contributionKwh ?? 0, 6)}</td></tr>`)
    .join("");

  const tabs = `
    <div class="tabs">
      <button data-tab="coverage" class="${state.tab === "coverage" ? "active" : ""}">覆盖样本</button>
      <button data-tab="features" class="${state.tab === "features" ? "active" : ""}">特征与贡献</button>
      <button data-tab="chain" class="${state.tab === "chain" ? "active" : ""}">回溯链</button>
    </div>`;

  let panel = "";
  if (state.tab === "coverage") {
    panel = samplesTable(c);
  } else if (state.tab === "features") {
    panel = `
      <table class="samples">
        <thead><tr><th>特征</th><th class="num">取值</th><th class="num">贡献 kWh</th></tr></thead>
        <tbody>${featRows}</tbody>
      </table>
      <div class="caption" style="margin-top:8px">
        目标分区时长 ${fmtDur(c.durationMin)} 分钟（暴露 ${fmtNum(p.features.exposureHours, 6)} 小时）。
        贡献为标准化空间中 w·x̂ 折算回 kWh。
      </div>`;
  } else {
    panel = `<div class="caption" style="margin-bottom:8px">
        由前 3 个分区的均功率构造特征，预测本分区能量。所有时间均为同一真实时钟。</div>${chainHtml}`;
  }

  body.innerHTML = `${head}
    <div class="caption" style="margin-top:12px">
      主电表：${c.anchorMeter}（${c.anchorSamples.length} 条原始记录） ·
      对齐电表：${c.counterpartMeter ?? "无"}（${c.counterpartSamples.length} 条）
      ${c.counterpartEnergyKwh !== null ? `· 对齐表能量 ${fmtKwh(c.counterpartEnergyKwh)} kWh` : ""}
    </div>
    ${tabs}${panel}`;

  body.querySelectorAll(".tabs button").forEach((b) => {
    b.onclick = () => {
      state.tab = b.dataset.tab;
      renderDetail(p);
    };
  });
}

function samplesTable(c) {
  const rowOf = (s) => `
    <tr>
      <td><span class="meter-tag">${s.meter}</span></td>
      <td class="num">#${s.index}</td>
      <td>${localTime(s.startUtc)}</td>
      <td>${localTime(s.endUtc)}</td>
      <td class="num">${fmtNum(s.durationSec, 0)}s</td>
      <td class="num">${fmtNum(s.powerKw, 4)}</td>
      <td class="num">${fmtKwh(s.energyKwh)}</td>
    </tr>`;
  return `
    <table class="samples">
      <thead>
        <tr><th>电表</th><th class="num">行</th><th>记录开始</th><th>记录结束</th><th class="num">重叠秒</th><th class="num">功率 kW</th><th class="num">能量 kWh</th></tr>
      </thead>
      <tbody>
        ${c.anchorSamples.map(rowOf).join("")}
        ${c.counterpartSamples.map(rowOf).join("")}
      </tbody>
    </table>`;
}

load();
