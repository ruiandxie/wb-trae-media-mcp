// Trae CN's usage meter. The IDE's usage panel and credits hover card (workbench ICubeUsageService)
// read one endpoint:
//   POST {bootConfig.ug.trae.normal}/trae/api/v2/pay/ide_user_ent_usage   { require_usage: true, req_source: 1 }
// and it is free to call. It is a running total per entitlement pack; Trae keeps no per-item
// breakdown reachable with the IDE login, so a generation's cost is the difference of two readings.
const PACK_PRODUCT = { 0: "free", 1: "pro", 2: "package", 3: "promo", 4: "pro+", 5: "pro+ pack", 6: "ultra", 7: "pay-as-you-go", 8: "lite", 9: "solo invite", 100: "cn express" };

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const at = (seconds) => (Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : null);

/** Collapse the raw entitlement response into the numbers that matter. */
export function summarizeTraeUsage(json) {
  const packs = Array.isArray(json?.user_entitlement_pack_list) ? json.user_entitlement_pack_list : [];
  let fastLimit = 0;
  let fastUsed = 0;
  let fastUnlimited = false;
  const items = [];
  for (const p of packs) {
    const base = p?.entitlement_base_info ?? {};
    const quota = base.quota ?? {};
    const usage = p?.usage ?? {};
    const fast = num(quota.premium_model_fast_request_limit) ?? 0;
    if (fast === -1) fastUnlimited = true;
    else fastLimit += fast;
    fastUsed += num(usage.premium_model_fast_amount) ?? 0;
    const creditsLimit = num(quota.credits_limit);
    const creditsUsed = num(usage.credits_amount) ?? 0;
    if (creditsLimit === undefined && !creditsUsed) continue;
    items.push({
      name: p.group_name ?? null,
      description: p.display_desc ?? null,
      product: PACK_PRODUCT[base.product_type] ?? base.product_type ?? null,
      creditsLimit: creditsLimit === -1 ? "unlimited" : (creditsLimit ?? null),
      creditsUsed,
      startsAt: at(base.start_time),
      expiresAt: at(base.end_time ?? p.expire_time),
    });
  }
  const summary = json?.usage_summary ?? {};
  const category = Array.isArray(json?.credit_category_summaries) ? json.credit_category_summaries[0] : null;
  return {
    billing: json?.is_credits_billing === true ? "credits" : json?.is_dollar_usage_billing === true ? "usd" : "unknown",
    // Remaining credits; consumed = quota - balance is the same meter seen from the other side.
    balance: num(json?.total_balance) ?? null,
    quota: num(json?.total_quota) ?? num(summary.total_amount) ?? null,
    consumed: num(summary.consumed_amount) ?? null,
    consumedRatio: num(summary.consumption_ratio) ?? null,
    fastRequests: packs.length ? { limit: fastUnlimited ? "unlimited" : fastLimit, used: fastUsed, remaining: fastUnlimited ? "unlimited" : Math.max(fastLimit - fastUsed, 0) } : null,
    earliestExpiring: category && num(category.earliest_expiring_credits) > 0 ? { credits: category.earliest_expiring_credits, at: at(category.earliest_expire_time_ms / 1000) } : null,
    packs: items,
  };
}
