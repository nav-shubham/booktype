/**
 * BookType Statistics, SVG Charts, and QWERTY Keyboard Error Heatmap.
 */

const QWERTY_ROWS = [
  ["`", "1", "2", "3", "4", "5", "6", "7", "8", "9", "0", "-", "="],
  ["q", "w", "e", "r", "t", "y", "u", "i", "o", "p", "[", "]", "\\"],
  ["a", "s", "d", "f", "g", "h", "j", "k", "l", ";", "'", "Enter"],
  ["z", "x", "c", "v", "b", "n", "m", ",", ".", "/"],
  ["Space"],
];

export function formatDuration(totalSeconds) {
  const sec = Math.max(0, Math.round(totalSeconds || 0));
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const remM = mins % 60;
    return `${hrs}h ${remM}m`;
  }
  return `${mins}:${String(rem).padStart(2, "0")}`;
}

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderWpmAccuracyChart(container, sessions) {
  if (!sessions || sessions.length === 0) {
    container.innerHTML = `<div class="chart-empty">Complete or save a typing session to see your WPM &amp; accuracy trend.</div>`;
    return;
  }

  const recent = sessions.slice(-30);
  const width = 520;
  const height = 210;
  const padL = 38;
  const padR = 38;
  const padT = 18;
  const padB = 26;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const maxWpm = Math.max(40, ...recent.map((s) => Number(s.wpm || 0)), ...recent.map((s) => Number(s.raw_wpm || 0)));
  const yMaxWpm = Math.ceil(maxWpm / 10) * 10;

  const xFor = (i) => (recent.length === 1 ? padL + plotW / 2 : padL + (i / (recent.length - 1)) * plotW);
  const yWpm = (v) => padT + plotH - (Math.min(v, yMaxWpm) / yMaxWpm) * plotH;
  const yAcc = (v) => padT + plotH - (Math.max(0, Math.min(100, v)) / 100) * plotH;

  const wpmPoints = recent.map((s, i) => `${xFor(i).toFixed(1)},${yWpm(s.wpm).toFixed(1)}`).join(" ");
  const accPoints = recent.map((s, i) => `${xFor(i).toFixed(1)},${yAcc(s.accuracy).toFixed(1)}`).join(" ");

  const wpmDots = recent
    .map(
      (s, i) =>
        `<circle cx="${xFor(i).toFixed(1)}" cy="${yWpm(s.wpm).toFixed(1)}" r="3.2" fill="var(--accent)"><title>${escapeHtml(
          `${s.book_title}: ${s.wpm} WPM (${s.accuracy}% acc)`
        )}</title></circle>`
    )
    .join("");

  const gridLines = [0, 0.25, 0.5, 0.75, 1]
    .map((f) => {
      const y = (padT + plotH * (1 - f)).toFixed(1);
      const wpmTick = Math.round(yMaxWpm * f);
      const accTick = Math.round(100 * f);
      return `
        <line x1="${padL}" y1="${y}" x2="${width - padR}" y2="${y}" stroke="var(--border)" stroke-dasharray="3 3" />
        <text x="${padL - 6}" y="${Number(y) + 3}" text-anchor="end" fill="var(--muted)" font-size="10">${wpmTick}</text>
        <text x="${width - padR + 6}" y="${Number(y) + 3}" text-anchor="start" fill="var(--muted)" font-size="10">${accTick}%</text>
      `;
    })
    .join("");

  container.innerHTML = `
    <svg viewBox="0 0 ${width} ${height}" width="100%" height="210" role="img" aria-label="WPM and accuracy chart">
      ${gridLines}
      ${
        recent.length > 1
          ? `<polyline fill="none" stroke="var(--muted)" stroke-width="1.6" stroke-dasharray="4 3" points="${accPoints}" />`
          : ""
      }
      ${
        recent.length > 1
          ? `<polyline fill="none" stroke="var(--accent)" stroke-width="2.4" stroke-linejoin="round" points="${wpmPoints}" />`
          : ""
      }
      ${wpmDots}
      <text x="${padL}" y="${height - 6}" fill="var(--accent)" font-size="10" font-weight="600">● Net WPM</text>
      <text x="${padL + 75}" y="${height - 6}" fill="var(--muted)" font-size="10">-- Accuracy %</text>
    </svg>
  `;
}

export function renderDailyPracticeChart(container, daily) {
  if (!daily || daily.length === 0) {
    container.innerHTML = `<div class="chart-empty">No daily practice logs yet.</div>`;
    return;
  }

  const recent = daily.slice(-14);
  const width = 520;
  const height = 210;
  const padL = 36;
  const padR = 14;
  const padT = 18;
  const padB = 34;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const minsList = recent.map((d) => Math.max(0.1, (d.active_seconds || 0) / 60));
  const maxMins = Math.max(10, Math.ceil(Math.max(...minsList) / 5) * 5);
  const barGap = 8;
  const barW = Math.max(10, plotW / recent.length - barGap);

  const bars = recent
    .map((d, i) => {
      const mins = (d.active_seconds || 0) / 60;
      const barH = Math.max(2, (mins / maxMins) * plotH);
      const x = padL + i * (plotW / recent.length) + barGap / 2;
      const y = padT + plotH - barH;
      const label = d.date.slice(5);
      return `
        <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" rx="3" fill="var(--accent)" opacity="0.86">
          <title>${escapeHtml(`${d.date}: ${mins.toFixed(1)} min (${d.avg_wpm} avg WPM)`)}</title>
        </rect>
        <text x="${(x + barW / 2).toFixed(1)}" y="${height - 10}" text-anchor="middle" fill="var(--muted)" font-size="9">${escapeHtml(label)}</text>
      `;
    })
    .join("");

  const yLines = [0, 0.5, 1]
    .map((f) => {
      const y = (padT + plotH * (1 - f)).toFixed(1);
      return `
        <line x1="${padL}" y1="${y}" x2="${width - padR}" y2="${y}" stroke="var(--border)" stroke-dasharray="3 3" />
        <text x="${padL - 6}" y="${Number(y) + 3}" text-anchor="end" fill="var(--muted)" font-size="10">${Math.round(maxMins * f)}m</text>
      `;
    })
    .join("");

  container.innerHTML = `
    <svg viewBox="0 0 ${width} ${height}" width="100%" height="210" role="img" aria-label="Daily practice minutes chart">
      ${yLines}
      ${bars}
    </svg>
  `;
}

export function renderKeyboardHeatmap(heatmapEl, weakListEl, keyStats) {
  const byKey = new Map();
  for (const item of keyStats || []) {
    byKey.set(item.key_char, item);
  }

  heatmapEl.innerHTML = QWERTY_ROWS.map((row) => {
    const keysHtml = row
      .map((label) => {
        const lookup = label === "Space" ? "Space" : label === "Enter" ? "Enter" : label.toLowerCase();
        const stat = byKey.get(lookup);
        let rateClass = "";
        let sub = "";
        let title = `${label}: no data yet`;
        if (stat && stat.attempts > 0) {
          const rate = stat.error_rate;
          sub = `${rate.toFixed(0)}%`;
          const topWrong = (stat.top_wrong_keys || [])
            .slice(0, 3)
            .map(([pressed, cnt]) => `${pressed} (${cnt})`)
            .join(", ");
          title = `${label}: ${stat.errors} errors / ${stat.attempts} attempts (${rate.toFixed(1)}%)${
            topWrong ? ` — pressed: ${topWrong}` : ""
          }`;
          if (rate >= 8) rateClass = "rate-high";
          else if (rate >= 3) rateClass = "rate-med";
          else rateClass = "rate-low";
        }
        const extraClass = label === "Space" ? "kb-space" : "";
        return `
          <div class="kb-key ${extraClass} ${rateClass}" title="${escapeHtml(title)}">
            <span>${escapeHtml(label)}</span>
            ${sub ? `<small>${escapeHtml(sub)}</small>` : ""}
          </div>
        `;
      })
      .join("");
    return `<div class="kb-row">${keysHtml}</div>`;
  }).join("");

  const weak = (keyStats || []).filter((k) => k.errors > 0).slice(0, 10);
  if (!weak.length) {
    weakListEl.innerHTML = `<li><span>No missed keys recorded yet</span></li>`;
    return;
  }

  weakListEl.innerHTML = weak
    .map((k) => {
      const topWrong = (k.top_wrong_keys || [])
        .slice(0, 3)
        .map(([pressed, cnt]) => `${pressed}×${cnt}`)
        .join(", ");
      return `
      <li>
        <div class="weak-key-top">
          <strong>Expected: ${escapeHtml(k.key_char)}</strong>
          <span>${k.error_rate.toFixed(1)}% (${k.errors}/${k.attempts})</span>
        </div>
        ${topWrong ? `<div class="weak-key-sub">Pressed: ${escapeHtml(topWrong)}</div>` : ""}
      </li>
    `;
    })
    .join("");
}

export function renderStatsDashboard(data) {
  const sessions = data.sessions || [];
  const daily = data.daily || [];
  const bookTotals = data.book_totals || [];
  const keyStats = data.key_stats || [];

  document.getElementById("stat-streak").textContent = `${data.streak || 0} ${data.streak === 1 ? "day" : "days"}`;
  document.getElementById("stat-longest-streak").textContent = `Best: ${data.longest_streak || 0} days`;

  if (sessions.length) {
    const avgWpm = sessions.reduce((s, r) => s + Number(r.wpm || 0), 0) / sessions.length;
    const bestWpm = Math.max(...sessions.map((r) => Number(r.wpm || 0)));
    const avgAcc = sessions.reduce((s, r) => s + Number(r.accuracy || 0), 0) / sessions.length;
    const totalChars = sessions.reduce((s, r) => s + Number(r.chars_typed || 0), 0);
    const totalSecs = sessions.reduce((s, r) => s + Number(r.active_seconds || 0), 0);

    document.getElementById("stat-avg-wpm").textContent = `${avgWpm.toFixed(1)}`;
    document.getElementById("stat-best-wpm").textContent = `Best: ${bestWpm.toFixed(1)} WPM`;
    document.getElementById("stat-avg-acc").textContent = `${avgAcc.toFixed(1)}%`;
    document.getElementById("stat-total-chars").textContent = `${totalChars.toLocaleString()} chars typed`;
    document.getElementById("stat-total-time").textContent = formatDuration(totalSecs);
    document.getElementById("stat-total-sessions").textContent = `${sessions.length} ${sessions.length === 1 ? "session" : "sessions"}`;
  } else {
    document.getElementById("stat-avg-wpm").textContent = "0";
    document.getElementById("stat-best-wpm").textContent = "Best: 0 WPM";
    document.getElementById("stat-avg-acc").textContent = "100%";
    document.getElementById("stat-total-chars").textContent = "0 chars typed";
    document.getElementById("stat-total-time").textContent = "0:00";
    document.getElementById("stat-total-sessions").textContent = "0 sessions";
  }

  renderWpmAccuracyChart(document.getElementById("chart-wpm-acc"), sessions);
  renderDailyPracticeChart(document.getElementById("chart-daily"), daily);
  renderKeyboardHeatmap(
    document.getElementById("keyboard-heatmap"),
    document.getElementById("weak-keys-list"),
    keyStats
  );

  const bookWrap = document.getElementById("book-totals-wrap");
  if (!bookTotals.length) {
    bookWrap.innerHTML = `<p class="status-inline">No reading sessions recorded yet.</p>`;
  } else {
    bookWrap.innerHTML = `
      <table>
        <thead>
          <tr><th>Book</th><th>Time</th><th>Chars</th><th>Avg WPM</th><th>Avg Acc</th></tr>
        </thead>
        <tbody>
          ${bookTotals
            .map(
              (b) => `
            <tr>
              <td><strong>${escapeHtml(b.title)}</strong></td>
              <td>${formatDuration(b.total_seconds)}</td>
              <td>${Number(b.total_chars_typed || 0).toLocaleString()}</td>
              <td>${Number(b.avg_wpm || 0).toFixed(1)}</td>
              <td>${Number(b.avg_accuracy || 0).toFixed(1)}%</td>
            </tr>
          `
            )
            .join("")}
        </tbody>
      </table>
    `;
  }

  const sessWrap = document.getElementById("recent-sessions-wrap");
  if (!sessions.length) {
    sessWrap.innerHTML = `<p class="status-inline">No sessions recorded yet.</p>`;
  } else {
    const recent = [...sessions].reverse().slice(0, 12);
    sessWrap.innerHTML = `
      <table>
        <thead>
          <tr><th>Book &amp; Chapter</th><th>WPM</th><th>Acc</th><th>Time</th></tr>
        </thead>
        <tbody>
          ${recent
            .map(
              (s) => `
            <tr>
              <td>${escapeHtml(s.book_title)}${s.chapter_title ? ` · <span class="muted">${escapeHtml(s.chapter_title)}</span>` : ""}</td>
              <td>${Number(s.wpm || 0).toFixed(1)}</td>
              <td>${Number(s.accuracy || 0).toFixed(1)}%</td>
              <td>${formatDuration(s.active_seconds)}</td>
            </tr>
          `
            )
            .join("")}
        </tbody>
      </table>
    `;
  }
}
