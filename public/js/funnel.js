// Funnel for the /admin page: totals over the given days, and the % lost from each step to the next.
const STEPS = [["visitors", "Visitors"], ["signinClicks", "Clicked sign-in"], ["signups", "Sign-ups"], ["started", "Started"], ["completed", "Done"], ["scored", "Scored"]];

export function funnelSteps(days) {
  let prev = null;
  return STEPS.map(([key, label]) => {
    const count = days.reduce((n, d) => n + (Number(d[key]) || 0), 0);
    const lost = prev === null ? null : prev > 0 ? Math.max(0, Math.round((1 - count / prev) * 100)) : 0;
    prev = count;
    return { key, label, count, lost };
  });
}
