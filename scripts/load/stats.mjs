// today CRM: сводка нагрузочного теста — перцентили времени по действиям, ответы с ошибками отдельно.
export const percentile = (values, p) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
};

const round = v => (v == null ? null : Math.round(v * 10) / 10);

// samples: [{ action, ms, status, error }]; время считается только по успешным ответам; errors — «код текст»: сколько раз
export function summarize(samples) {
  const by = new Map();
  for (const s of samples) {
    let a = by.get(s.action);
    if (!a) by.set(s.action, (a = { n: 0, ok: 0, s429: 0, s503: 0, s5xx: 0, s4xx: 0, times: [], errors: {} }));
    a.n++;
    if (s.status >= 400 || s.status === 0) {
      const key = `${s.status} ${s.error || ''}`.trim();
      a.errors[key] = (a.errors[key] || 0) + 1;
    }
    if (s.status === 429) a.s429++;
    else if (s.status === 503) a.s503++;
    else if (s.status >= 500 || s.status === 0) a.s5xx++;
    else if (s.status >= 400) a.s4xx++;
    else {
      a.ok++;
      a.times.push(s.ms);
    }
  }
  return Object.fromEntries(
    [...by].map(([action, { times, ...a }]) => [
      action,
      {
        ...a,
        p50: round(percentile(times, 50)),
        p95: round(percentile(times, 95)),
        p99: round(percentile(times, 99)),
        max: round(times.length ? Math.max(...times) : null),
      },
    ]),
  );
}
