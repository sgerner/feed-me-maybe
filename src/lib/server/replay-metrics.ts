export type Observations = Map<string, number[]>;

/** Probability of ordering a rated positive above a negative, splitting ties. */
export function concordance(
  rows: { id: string; score: number }[],
  positives: Set<string>,
) {
  let n = 0,
    wins = 0;
  for (const a of rows) {
    if (!positives.has(a.id)) continue;
    for (const b of rows) {
      if (positives.has(b.id)) continue;
      n++;
      if (a.score > b.score) wins++;
      else if (a.score === b.score) wins += 0.5;
    }
  }
  if (!n) throw new Error('Expected both outcomes');
  return wins / n;
}

function mean(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

// The same readers and slates appear on both sides. Resample readers,
// retaining all their days together instead of treating days as independent.
function pairedInterval(differences: number[]) {
  let seed = 0x1dea;
  function randomIndex() {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * differences.length);
  }
  const means = Array.from({ length: 2000 }, () => {
    let sum = 0;
    for (let i = 0; i < differences.length; i++)
      sum += differences[randomIndex()];
    return sum / differences.length;
  }).sort((a, b) => a - b);
  return {
    difference: Number(mean(differences).toFixed(5)),
    lower95: Number(means[49].toFixed(5)),
    upper95: Number(means[1949].toFixed(5)),
  };
}

export function summarize(readers: Observations[]) {
  const keys = new Set(readers.flatMap((r) => [...r.keys()]));
  return [...keys].sort().map((metric) => {
    const values = readers.flatMap((r) =>
      r.has(metric) ? [mean(r.get(metric)!)] : [],
    );
    const slates = readers.reduce(
      (n, r) => n + (r.get(metric)?.length ?? 0),
      0,
    );
    const deltas = metric.startsWith('ranked.')
      ? readers.flatMap((r) => {
          const full = r.get(metric);
          const base = r.get(metric.replace('ranked.', 'baseline.'));
          if (full?.length !== base?.length)
            throw new Error('Unpaired observations');
          return full && base ? [mean(full) - mean(base)] : [];
        })
      : [];
    return {
      metric,
      readers: values.length,
      slates,
      mean: Number(mean(values).toFixed(5)),
      ...(deltas.length ? pairedInterval(deltas) : {}),
    };
  });
}
