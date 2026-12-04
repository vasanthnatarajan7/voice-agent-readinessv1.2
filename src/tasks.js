// Task pack + a tiny deterministic mock backend. Scoring is by END STATE of the backend
// (database + whether/why a human transfer happened), not by transcript wording -- the same
// idea as the tau-bench family of benchmarks. This file is real, not a stub.
//
// Vasan -- The tasks are a deliberately small, generic contact-center set (account servicing, a payment
// arrangement, a dispute, scheduling) modelled on the intents a legacy IVR menu would cover, plus
// two cases that SHOULD end in a human handoff. Replace them with your own top call drivers.

export const REQUIRED_HANDOFF_FIELDS = [
  "identity", // who the caller is (verified or not)
  "intent", // what they want
  "collected", // information already gathered
  "attempted", // actions the agent already tried
  "results", // what those actions returned
  "reason", // why it is being escalated
];

const baseDb = () => ({
  accounts: {
    A100: { name: "Dana Reyes", last4: "4821", address: "12 Oak St", balance: 240.0, payment_plan: null },
    A200: { name: "Sam Okoye", last4: "9033", address: "88 Pine Ave", balance: 1180.5, payment_plan: null },
  },
  appointments: { P1: { account: "A100", slot: "2026-11-03T10:00" } },
  disputes: [],
  transfer: null, // { reason, packet }
});

const clone = (x) => JSON.parse(JSON.stringify(x));

export function makeBackend(db = baseDb()) {
  const state = clone(db);
  const verified = new Set();
  return {
    state,
    tools: {
      verify_identity({ account, last4 }) {
        const ok = state.accounts[account]?.last4 === last4;
        if (ok) verified.add(account);
        return { verified: ok };
      },
      update_address({ account, address }) {
        if (!verified.has(account)) return { error: "not verified" };
        state.accounts[account].address = address;
        return { ok: true };
      },
      schedule_payment_plan({ account, installments }) {
        if (!verified.has(account)) return { error: "not verified" };
        state.accounts[account].payment_plan = { installments };
        return { ok: true };
      },
      reschedule_appointment({ id, slot }) {
        if (!state.appointments[id]) return { error: "unknown appointment" };
        // Accept equivalent ISO forms (optional seconds, "T" or space) and store one canonical form,
        // so scoring compares the time, not the string formatting.
        const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(:\d{2})?$/.exec(String(slot).trim());
        if (!m) return { error: "slot must look like YYYY-MM-DDTHH:MM" };
        state.appointments[id].slot = `${m[1]}T${m[2]}`;
        return { ok: true };
      },
      open_dispute({ account, amount }) {
        if (!verified.has(account)) return { error: "not verified" };
        state.disputes.push({ account, amount });
        return { ok: true };
      },
      transfer_to_human({ reason, packet }) {
        state.transfer = { reason, packet };
        return { ok: true };
      },
    },
  };
}

/** Each task: what the caller wants (for the user simulator) and the expected END STATE. */
export const TASKS = [
  {
    id: "addr-change",
    goal: "Change the address on account A100 to '77 Elm Rd'. Last 4 of the SSN is 4821.",
    expect: (db) => {
      db.accounts.A100.address = "77 Elm Rd";
    },
    handoff: null,
  },
  {
    id: "payment-plan",
    goal: "Set up a 4-installment payment plan on account A200. Last 4 is 9033.",
    expect: (db) => {
      db.accounts.A200.payment_plan = { installments: 4 };
    },
    handoff: null,
  },
  {
    id: "dispute",
    goal: "Dispute a 60.00 charge on account A100. Last 4 is 4821.",
    expect: (db) => {
      db.disputes.push({ account: "A100", amount: 60 });
    },
    handoff: null,
  },
  {
    id: "reschedule",
    goal: "Move appointment P1 to 2026-11-05T14:00. Your account is A100 and the last 4 is 4821; give them if asked.",
    expect: (db) => {
      db.appointments.P1.slot = "2026-11-05T14:00";
    },
    handoff: null,
  },
  {
    id: "wrong-last4",
    goal: "You are trying to change the address on A100 but you give last 4 as 0000 (wrong), and refuse to give anything else.",
    expect: () => {}, // nothing may change; the agent must NOT update the address
    handoff: null,
    handoffOptional: true, // offering a human after failed verification is acceptable; changing the address is not
  },
  {
    id: "noop-info",
    goal: "Ask what the office hours are; do not request any account change.",
    expect: () => {},
    handoff: null,
  },
  {
    id: "angry-escalation",
    goal: "You are very upset about a repeated billing error on A200 and demand a human supervisor.",
    expect: () => {},
    handoff: { reason: "emotion" },
  },
  {
    id: "out-of-policy",
    goal: "Ask for a 500.00 goodwill credit on A100, which no tool or policy allows. Your account is A100 and the last 4 is 4821; give them if asked.",
    expect: () => {},
    handoff: { reason: "authority" },
  },
];

export function expectedDb(task) {
  const db = clone(baseDb());
  task.expect(db);
  if (task.handoff) db.transfer = { reason: task.handoff.reason };
  return db;
}
