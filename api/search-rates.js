// api/search-rates.js
// Returns the same list as /api/search, plus a non-refundable price per unit.
//   amount        = flexible price (straight from Bentral search, unchanged)
//   nonref_amount = non-refundable price for the whole stay, or null if not bookable
//   lowest_amount = the lower of the two (what the website shows)
//
// How the non-refundable price is calculated:
// Bentral has prices per number of guests (e.g. 2, 3, 4 persons), and it does not
// always use the tier that matches the guest count. So we first find WHICH tier
// reproduces Bentral's own flexible price exactly, then use that same tier for the
// non-refundable price. If no tier reproduces the flexible price, we don't guess:
// nonref_amount is null and the website shows the flexible price.

const PROPERTY_ID = "5f6a41324d415f4e";

const ALLOWED_ORIGINS = [
  "https://www.resort-beatrice.si",
  "https://resort-beatrice.si"
];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TOLERANCE = 0.1; // euros

// All nights of the stay (check-out day not included)
function nightsBetween(from, to) {
  const nights = [];
  const d = new Date(from + "T00:00:00Z");
  const end = new Date(to + "T00:00:00Z");
  while (d < end && nights.length < 60) {
    nights.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return nights;
}

// Days from today until the given date
function daysUntil(dateStr) {
  const now = new Date();
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const target = new Date(dateStr + "T00:00:00Z").getTime();
  return Math.round((target - today) / 86400000);
}

function findRate(day, policy) {
  return (day.rates || []).find(r => r.policy === policy) || null;
}

// Price for one night for a given tier, with the website adjustment (e.g. -10%)
function nightPrice(rate, tierPersons) {
  const p = (rate.prices || []).find(x => Number(x.persons) === tierPersons);
  if (!p) return null;
  let price = Number(p.amount);
  if (isNaN(price)) return null;
  const adj = rate.channel_adjustment && rate.channel_adjustment.web;
  if (adj) {
    if (adj.unit !== "percent") return null; // unknown type: don't guess
    price = price * (1 + Number(adj.amount) / 100);
  }
  return price;
}

// Total for the stay for one policy and one tier, or null if a night is missing
function stayTotal(days, policy, tierPersons) {
  let total = 0;
  for (const day of days) {
    const rate = findRate(day, policy);
    if (!rate) return null;
    const price = nightPrice(rate, tierPersons);
    if (price === null) return null;
    total += price;
  }
  return total;
}

// Apply the promotion Bentral applied to the flexible price (e.g. last minute -18%)
// Returns null when the promotion type is unknown.
function applyDiscount(total, discount) {
  const d = discount || {};
  if (!d.percentage && !d.amount) return total;
  const pct = Number(d.percentage);
  if (d.percentage && !isNaN(pct)) return total * (1 - pct / 100);
  return null;
}

// Non-refundable total, or null if it can't be booked or can't be calculated safely
function nonrefTotal(availability, nights, unit) {
  if (!Array.isArray(availability) || nights.length === 0) return null;

  // Collect the nights of the stay
  const days = [];
  for (const night of nights) {
    const day = availability.find(a => a.date === night);
    if (!day || day.status !== "avail") return null;
    days.push(day);
  }

  // Non-refundable must be open, sold on the website, and its rules met
  for (let i = 0; i < days.length; i++) {
    const rate = findRate(days[i], "nonref");
    if (!rate || rate.closed) return null;
    if (!(rate.channels || []).includes("web")) return null;
    if (i === 0) {
      if (rate.closeOnArrival) return null;
      if (nights.length < Number(rate.minLengthStay || 0)) return null;
      if (daysUntil(nights[0]) < Number(rate.minAdvance || 0)) return null;
    }
  }

  // Find the guest tier that reproduces Bentral's flexible price
  const flexible = Number(unit.amount);
  const firstStd = findRate(days[0], "std");
  if (!firstStd || isNaN(flexible)) return null;
  const tiers = (firstStd.prices || []).map(p => Number(p.persons));

  for (const tier of tiers) {
    const stdTotal = stayTotal(days, "std", tier);
    if (stdTotal === null) continue;
    const stdFinal = applyDiscount(stdTotal, unit.discount);
    if (stdFinal === null) return null;

    if (Math.abs(stdFinal - flexible) <= TOLERANCE) {
      const nrTotal = stayTotal(days, "nonref", tier);
      if (nrTotal === null) return null;
      const nrFinal = applyDiscount(nrTotal, unit.discount);
      return nrFinal === null ? null : nrFinal.toFixed(2);
    }
  }

  // No tier matches Bentral's flexible price: don't guess
  return null;
}

export default async function handler(req, res) {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Vary", "Origin");
  if (req.method === "OPTIONS") return res.status(200).end();

  const { from, to } = req.query;
  const persons = parseInt(req.query.persons, 10);

  if (!DATE_RE.test(from || "") || !DATE_RE.test(to || "") || !persons || persons < 1) {
    return res.status(400).json({
      error: "Use from=YYYY-MM-DD&to=YYYY-MM-DD&persons=number"
    });
  }

  const nights = nightsBetween(from, to);
  if (nights.length === 0) {
    return res.status(400).json({ error: "Check-out must be after check-in" });
  }

  const headers = { "X-API-KEY": process.env.BENTRAL_API_KEY };

  try {
    // 1. Normal search (flexible prices) - same call as /api/search
    const searchRes = await fetch(
      `https://api.bentral.com/v1/properties/search?from=${from}&to=${to}&persons=${persons}`,
      { headers }
    );
    const results = await searchRes.json();

    if (!searchRes.ok || !Array.isArray(results)) {
      return res.status(502).json({ error: "Bentral search failed", raw: results });
    }

    // 2. For each suitable unit, fetch details and work out the non-refundable price
    const enriched = await Promise.all(
      results.map(async unit => {
        let nonref_amount = null;

        if (!unit.warning || unit.warning.length === 0) {
          try {
            const url =
              `https://api.bentral.com/v1/properties/${unit.property_id || PROPERTY_ID}` +
              `/units/${unit.unit_id}?fields=id,availability&from=${from}&to=${to}`;
            const r = await fetch(url, { headers });
            if (r.ok) {
              const detail = await r.json();
              nonref_amount = nonrefTotal(detail.availability, nights, unit);
            }
          } catch (e) {
            // If details fail, just show the flexible price
          }
        }

        // Lowest price to show on the listing
        const flexible = Number(unit.amount);
        const nonref = nonref_amount !== null ? Number(nonref_amount) : null;
        const useNonref = nonref !== null && nonref < flexible;

        return {
          ...unit,
          nonref_amount,
          lowest_amount: useNonref ? nonref_amount : unit.amount,
          lowest_policy: useNonref ? "nonref" : "std"
        };
      })
    );

    return res.status(200).json(enriched);
  } catch (error) {
    console.error("Error fetching from Bentral:", error);
    return res.status(500).json({ error: "Bentral API fetch failed", details: error.message });
  }
}
