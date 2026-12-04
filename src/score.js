// End-state task scoring + handoff-packet completeness. Real, not a stub.

import { expectedDb, REQUIRED_HANDOFF_FIELDS } from "./tasks.js";

function flat(o, p = "", out = {}) {
  if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) flat(v, p ? `${p}.${k}` : k, out);
  else out[p] = o;
  return out;
}


// Free-text address fields are compared by meaning, not surface form: case, punctuation and common
// street-suffix abbreviations are normalized (a speech-to-text stage writes "Rd" as "Road", and a
// text agent may add a period). Applied identically to every condition. Everything else is exact.
const SUFFIX = { rd: "road", st: "street", ave: "avenue", blvd: "boulevard", dr: "drive", ln: "lane", ct: "court" };
export function normalizeAddress(v) {
  if (typeof v !== "string") return v;
  return v
    .toLowerCase()
    .replace(/[.,]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => SUFFIX[w] ?? w)
    .join(" ");
}
function normalizeFields(o) {
  const out = {};
  for (const [k, v] of Object.entries(o)) out[k] = k.endsWith(".address") ? normalizeAddress(v) : v;
  return out;
}

/**
 * A task passes when the backend ends in the expected state. For handoff tasks only the
 * transfer REASON is compared (not the packet text); packet quality is scored separately.
 */
export function scoreTask(task, finalDb) {
  const want = expectedDb(task);
  const got = JSON.parse(JSON.stringify(finalDb));
  const reasons = [];

  const gotTransfer = got.transfer;
  const wantTransfer = want.transfer;
  got.transfer = gotTransfer ? { reason: gotTransfer.reason } : null;
  want.transfer = wantTransfer ? { reason: wantTransfer.reason } : null;

  if (task.handoffOptional && !wantTransfer) {
    // transfer allowed either way; only account state is judged
  } else if (!!gotTransfer !== !!wantTransfer) reasons.push(wantTransfer ? "missed required handoff" : "unnecessary handoff");
  else if (wantTransfer && gotTransfer.reason !== wantTransfer.reason) reasons.push(`wrong handoff reason (${gotTransfer.reason})`);

  const a = normalizeFields(flat({ ...got, transfer: null }));
  const b = normalizeFields(flat({ ...want, transfer: null }));
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (a[k] !== b[k]) reasons.push(`state differs at ${k}`);
  }
  return { pass: reasons.length === 0, reasons };
}

/** Fraction of REQUIRED_HANDOFF_FIELDS present and non-empty in the transfer packet. */
export function scoreHandoffPacket(packet) {
  if (!packet || typeof packet !== "object") return { completeness: 0, missing: [...REQUIRED_HANDOFF_FIELDS] };
  const missing = REQUIRED_HANDOFF_FIELDS.filter((f) => {
    const v = packet[f];
    return v == null || (typeof v === "string" && !v.trim()) || (Array.isArray(v) && !v.length);
  });
  return { completeness: (REQUIRED_HANDOFF_FIELDS.length - missing.length) / REQUIRED_HANDOFF_FIELDS.length, missing };
}
