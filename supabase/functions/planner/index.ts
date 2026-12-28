// Jarvis's way into the planner. Two doors onto the same actions:
//   MCP (streamable HTTP):  POST /functions/v1/planner
//   Plain JSON:             POST /functions/v1/planner/<action>   e.g. /add_task {"title":"Call Sam"}
// Both need "Authorization: Bearer <key>", a key made in the planner's Settings.
// The journal is out of reach: the database functions used here leave it out.

type Any = Record<string, any>;
class Bad extends Error {}
const env = (globalThis as any).Deno.env;
const BASE = env.get("SUPABASE_URL"), SECRET = env.get("SUPABASE_SERVICE_ROLE_KEY");
const OZ = 29.5735;

async function rpc(name: string, body: Any) {
  const r = await fetch(`${BASE}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: { apikey: SECRET, Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) { console.error(name, r.status, await r.text()); throw new Error("The planner's database did not answer."); }
  return r.json();
}

/* ---- dates: the same rules as the planner page ---- */
const DAY = 864e5, pad = (n: number) => (n < 10 ? "0" : "") + n;
const ymd = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;
const parts = (s: string) => ({ y: +s.slice(0, 4), m: +s.slice(5, 7), d: +s.slice(8, 10) });
const utc = (s: string) => { const p = parts(s); return Date.UTC(p.y, p.m - 1, p.d); };
const addDays = (s: string, n: number) => new Date(utc(s) + n * DAY).toISOString().slice(0, 10);
const diffDays = (a: string, b: string) => Math.round((utc(b) - utc(a)) / DAY);
const dow = (s: string) => new Date(utc(s)).getUTCDay();
const dim = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const weekOf = (s: string) => addDays(s, -((dow(s) + 6) % 7));
const isDate = (s: any) => { if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false; const p = parts(s); return p.y > 1900 && p.y < 2200 && p.m >= 1 && p.m <= 12 && p.d >= 1 && p.d <= dim(p.y, p.m); };
export function occursOn(it: Any, date: string): boolean {
  if (!it.date) return false;
  const r = it.repeat;
  if (!r) return it.end ? date >= it.date && date <= it.end : it.date === date;
  if (date < it.date || (r.until && date > r.until) || (it.skip || []).includes(date)) return false;
  const every = r.every || 1, a = parts(it.date), b = parts(date);
  if (r.freq === "day") return diffDays(it.date, date) % every === 0;
  if (r.freq === "week") {
    const days = r.days?.length ? r.days : [dow(it.date)];
    return days.includes(dow(date)) && (every === 1 || (diffDays(weekOf(it.date), weekOf(date)) / 7) % every === 0);
  }
  if (r.freq === "month") {
    if (((b.y - a.y) * 12 + (b.m - a.m)) % every) return false;
    const last = dim(b.y, b.m);
    if (r.nth) return dow(date) === r.wd && (r.nth < 0 ? b.d + 7 > last : Math.ceil(b.d / 7) === r.nth);
    return b.d === (r.dom === "last" ? last : Math.min(r.dom || a.d, last));
  }
  if (r.freq === "year") return !((b.y - a.y) % every || b.m !== a.m) && b.d === Math.min(a.d, dim(b.y, b.m));
  return false;
}
const habitDue = (h: Any, date: string) => !h.days?.length || h.days.includes(dow(date));

/* ---- checking what came in ---- */
const uid = () => Date.now().toString(36) + crypto.randomUUID().replace(/-/g, "").slice(0, 6);
const has = (a: Any, k: string) => a[k] !== undefined;
function text(v: any, name: string, max: number) {
  if (typeof v !== "string" || !v.trim()) throw new Bad(`${name} is needed.`);
  if (v.length > max) throw new Bad(`${name} can be at most ${max} characters.`);
  return v.trim();
}
function dateOf(v: any, name = "date") { if (!isDate(v)) throw new Bad(`${name} must look like 2027-01-31.`); return v as string; }
function timeOf(v: any) {
  const m = typeof v === "string" && /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(v);
  if (!m) throw new Bad("time must be 24-hour, like 14:30."); return +m[1] * 60 + +m[2];
}
const clock = (t: number | null | undefined) => t == null ? null : `${pad(Math.floor(t / 60))}:${pad(t % 60)}`;
function num(v: any, name: string, min: number, max: number) {
  if (typeof v !== "number" || !isFinite(v) || v < min || v > max) throw new Bad(`${name} must be a number from ${min} to ${max}.`); return v;
}
function bool(v: any, dflt: boolean) { if (v === undefined) return dflt; if (typeof v !== "boolean") throw new Bad("done must be true or false."); return v; }
function daysOf(v: any) {
  if (!Array.isArray(v) || v.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) throw new Bad("days must be numbers from 0 (Sunday) to 6 (Saturday).");
  return [...new Set(v as number[])].sort();
}
function repeatOf(v: any, date: string) {
  if (!v || !["day", "week", "month", "year"].includes(v.freq)) throw new Bad("repeat.freq must be day, week, month or year.");
  const r: Any = { freq: v.freq };
  if (has(v, "every") && num(v.every, "repeat.every", 1, 999) > 1) r.every = Math.round(v.every);
  if (v.freq === "week") r.days = v.days?.length ? daysOf(v.days) : [dow(date)];
  if (v.freq === "month") r.dom = parts(date).d;
  if (has(v, "until")) { r.until = dateOf(v.until, "repeat.until"); if (r.until < date) throw new Bad("repeat.until is before the first day."); }
  return r;
}

/* ---- one request's view of the planner ---- */
class Book {
  rows = new Map<string, { kind: string; id: string; data: Any; rev: number }>();
  changed = new Map<string, Any>();
  today: string;
  constructor(list: any[], today: string) { this.today = today; for (const r of list) this.rows.set(r.kind + "\n" + r.id, r); }
  all(kind: string) { return [...this.rows.values()].filter((r) => r.kind === kind).map((r) => r.data); }
  get(kind: string, id: string) { return this.rows.get(kind + "\n" + id)?.data; }
  put(kind: string, id: string, data: Any | null) {
    const k = kind + "\n" + id, was = this.rows.get(k);
    this.changed.set(k, { kind, id, data, base: was?.rev ?? 0 });
  }
  find(kind: "item" | "habit" | "goal", ref: any) {
    const t = kind === "habit" ? "name" : "title", word = kind === "item" ? "task" : kind;
    if (typeof ref !== "string" || !ref.trim()) throw new Bad(`${word} is needed: its id, or its exact name.`);
    const byId = this.get(kind, ref); if (byId) return structuredClone(byId);
    const hits = this.all(kind).filter((x) => x[t].trim().toLowerCase() === ref.trim().toLowerCase());
    if (hits.length === 1) return structuredClone(hits[0]);
    throw new Bad(hits.length ? `${hits.length} ${word}s have that name. Use the id: ${hits.slice(0, 10).map((x) => x.id + (x.date ? " (" + x.date + ")" : "")).join(", ")}.` : `No ${word} matches "${ref.slice(0, 80)}".`);
  }
}
function taskView(it: Any, date?: string) {
  const o: Any = { id: it.id, title: it.title, date: date ?? it.date ?? null, done: it.repeat ? !!(date && it.doneOn?.[date]) : !!it.done };
  if (it.time != null) o.time = clock(it.time);
  if (it.part) o.part = it.part;
  if (it.dur) o.duration_minutes = it.dur;
  if (it.end) o.end_date = it.end;
  if (it.repeat) { o.repeat = it.repeat; if (!date) o.starts = it.date; }
  if (it.note) o.note = it.note;
  if (it.cal) o.calendar_event = true;
  if (it.checks?.length) o.steps = it.checks.map((c: Any) => ({ id: c.id, text: c.text, done: c.on ? !!(date && c.on[date]) : !!c.done }));
  return o;
}
function goalView(g: Any) {
  return { id: g.id, title: g.title, why: g.why || undefined, month: g.month ?? undefined, done: g.done,
    target: g.target ? { have: g.target.have, of: g.target.n, unit: g.target.unit } : undefined,
    counted_from_habit: g.habitId ?? undefined, steps: g.steps.map((s: Any) => ({ id: s.id, text: s.text, done: s.done })) };
}
function waterView(b: Book, date: string) {
  const p = b.get("profile", "me") || {}, ml = (b.get("water", date)?.list || []).reduce((n: number, e: Any) => n + e.ml, 0);
  const oz = p.unit === "oz", f = (x: number) => oz ? Math.round(x / OZ * 10) / 10 : Math.round(x);
  return { unit: oz ? "oz" : "ml", drunk: f(ml), target: f(p.target || 2000) };
}
const order = (t: Any) => t.time ? +t.time.slice(0, 2) * 60 + +t.time.slice(3) : ({ morning: 719, afternoon: 1019, evening: 1439 } as Any)[t.part] ?? -1;
function dayView(b: Book, date: string) {
  return {
    date, today: b.today,
    tasks: b.all("item").filter((i) => occursOn(i, date)).map((i) => taskView(i, i.repeat || i.end ? date : undefined)).sort((x, y) => order(x) - order(y)),
    habits: b.all("habit").filter((h) => habitDue(h, date) || h.log?.[date]).map((h) => ({ id: h.id, name: h.name, done: !!h.log?.[date] })),
    water: waterView(b, date),
    focus_minutes: b.all("session").filter((s) => s.date === date).reduce((n, s) => n + s.minutes, 0),
    ...(date === b.today ? { overdue: overdue(b).map((i) => taskView(i)) } : {}),
  };
}
const overdue = (b: Book) => b.all("item").filter((i) => i.date && !i.repeat && !i.done && !i.cal && (i.end || i.date) < b.today).sort((x, y) => x.date < y.date ? -1 : 1);

function fill(it: Any, a: Any) {
  if (has(a, "title")) it.title = text(a.title, "title", 500);
  if (has(a, "time")) { if (a.time === null) it.time = null; else { it.time = timeOf(a.time); delete it.part; } }
  if (has(a, "part")) {
    if (a.part === null) delete it.part;
    else { if (!["morning", "afternoon", "evening"].includes(a.part)) throw new Bad("part must be morning, afternoon or evening."); if (has(a, "time") && a.time !== null) throw new Bad("Use time or part, not both."); it.part = a.part; it.time = null; }
  }
  if (has(a, "duration_minutes")) it.dur = a.duration_minutes === null ? null : Math.round(num(a.duration_minutes, "duration_minutes", 1, 1440));
  if (has(a, "note")) { if (a.note === null || a.note === "") delete it.note; else it.note = text(a.note, "note", 4000); }
  if (has(a, "steps")) {
    if (!Array.isArray(a.steps) || a.steps.length > 200) throw new Bad("steps must be a list of short texts.");
    const old: Any[] = it.checks || [];
    it.checks = a.steps.map((s: any) => { const t = text(s, "each step", 300), was = old.find((c) => c.text === t); return was ?? (it.repeat ? { id: uid(), text: t, on: {} } : { id: uid(), text: t, done: false }); });
    if (!it.checks.length) delete it.checks;
  }
}

/* ---- the actions ---- */
const S = { type: "string" }, N = { type: "number" }, B = { type: "boolean" };
const D = { type: "string", description: "YYYY-MM-DD" }, NS = (d: string) => ({ type: ["string", "null"], description: d });
const T = { time: NS("24-hour HH:MM"), part: NS("morning, afternoon or evening, when there is no exact time"), duration_minutes: { type: ["number", "null"] }, note: NS("A note"), steps: { type: "array", items: S, description: "Small steps. Replaces the whole list." } };
const TASK = { type: "string", description: "The task's id, or its exact title" };
type Tool = { about: string; props: Any; need?: string[]; read?: boolean; destroys?: boolean; run: (b: Book, a: Any) => any };
export const tools: Record<string, Tool> = {
  get_day: { read: true, about: "One day of the planner: tasks, habits, water, focus time, and for today anything overdue. Defaults to today.", props: { date: D },
    run: (b, a) => dayView(b, has(a, "date") ? dateOf(a.date) : b.today) },
  list_tasks: { read: true, about: "Tasks between two days (up to 62), or a text search over every task, or tasks with no day yet (later: true).", props: { from: D, to: D, search: S, later: B, include_done: B },
    run: (b, a) => {
      const keep = (t: Any) => a.include_done || !t.done;
      let out: Any[];
      if (a.search) { const q = text(a.search, "search", 200).toLowerCase(); out = b.all("item").filter((i) => (i.title + "\n" + (i.note || "")).toLowerCase().includes(q)).map((i) => taskView(i)); }
      else if (a.later) out = b.all("item").filter((i) => !i.date).map((i) => taskView(i));
      else {
        const from = has(a, "from") ? dateOf(a.from, "from") : b.today, to = has(a, "to") ? dateOf(a.to, "to") : addDays(from, 6);
        if (to < from || diffDays(from, to) > 61) throw new Bad("to must be on or after from, and at most 62 days in all.");
        out = []; for (let d = from; d <= to; d = addDays(d, 1)) out.push(...dayView(b, d).tasks);
      }
      out = out.filter(keep);
      return { today: b.today, tasks: out.slice(0, 200), ...(out.length > 200 ? { left_out: out.length - 200 } : {}) };
    } },
  add_task: { about: "Add a task or event. With no date it goes to Later.", need: ["title"],
    props: { title: S, date: D, end_date: { ...D, description: "Last day, for something lasting several days" }, ...T, repeat: { type: "object", description: "Needs a date, the first day. days: 0 Sunday to 6 Saturday, for freq week.", properties: { freq: { enum: ["day", "week", "month", "year"] }, every: N, days: { type: "array", items: N }, until: D }, required: ["freq"] } },
    run: (b, a) => {
      text(a.title, "title", 500);
      const it: Any = { id: uid(), title: "", date: has(a, "date") ? dateOf(a.date) : null, time: null, dur: null, done: false };
      if (a.repeat) {
        if (!it.date) throw new Bad("A repeating task needs a date.");
        it.repeat = repeatOf(a.repeat, it.date); it.skip = []; it.doneOn = {};
        for (let i = 0; i < 7 && !occursOn(it, it.date); i++) it.date = addDays(it.date, 1);
        if (it.repeat.until && it.date > it.repeat.until) throw new Bad("That repeat ends before its first day.");
      } else if (has(a, "end_date")) { const e = dateOf(a.end_date, "end_date"); if (!it.date || e < it.date) throw new Bad("end_date must be on or after date."); if (e > it.date) it.end = e; }
      fill(it, a); b.put("item", it.id, it); return { added: taskView(it) };
    } },
  update_task: { about: "Change a task. Leave out what stays the same; null clears a field. For one day of a repeating task pass occurrence (that day): it becomes its own task. Without occurrence every day of the repeat changes.", need: ["task"],
    props: { task: TASK, occurrence: D, title: S, date: NS("New day, YYYY-MM-DD, or null for Later"), ...T },
    run: (b, a) => {
      let it = b.find("item", a.task);
      if (it.repeat && has(a, "occurrence")) {
        const day = dateOf(a.occurrence, "occurrence"); if (!occursOn(it, day)) throw new Bad("That task does not fall on that day.");
        const one: Any = { ...structuredClone(it), id: uid(), date: day, done: !!it.doneOn?.[day] };
        if (one.done) one.doneAt = day;
        delete one.repeat; delete one.skip; delete one.doneOn; delete one.uid;
        if (one.checks) one.checks = one.checks.map((c: Any) => ({ id: c.id, text: c.text, done: !!c.on?.[day] }));
        (it.skip ||= []).push(day); b.put("item", it.id, it); it = one;
      } else if (it.repeat && has(a, "date")) throw new Bad("To move one day of a repeating task, pass occurrence. To move the whole repeat, change it in the planner.");
      if (has(a, "date")) {
        if (a.date === null) { it.date = null; delete it.end; }
        else { const d = dateOf(a.date); if (it.end && it.date) it.end = addDays(it.end, diffDays(it.date, d)); it.date = d; }
      }
      fill(it, a); b.put("item", it.id, it); return { saved: taskView(it) };
    } },
  complete_task: { about: "Tick a task (or one of its steps) as done, or untick it with done: false. For a repeating task, date says which day; it defaults to today.", need: ["task"], props: { task: TASK, date: D, step: { type: "string", description: "Id or exact text of one step" }, done: B },
    run: (b, a) => {
      const it = b.find("item", a.task), done = bool(a.done, true), day = has(a, "date") ? dateOf(a.date) : b.today;
      if (it.repeat && !occursOn(it, day)) throw new Bad(`"${it.title}" does not fall on ${day}. Pass the date of the day to tick.`);
      if (has(a, "step")) {
        const c = (it.checks || []).find((x: Any) => x.id === a.step || x.text.toLowerCase() === String(a.step).trim().toLowerCase());
        if (!c) throw new Bad("That task has no such step.");
        if (it.repeat) { c.on ||= {}; if (done) c.on[day] = 1; else delete c.on[day]; } else c.done = done;
      } else if (it.repeat) { it.doneOn ||= {}; if (done) it.doneOn[day] = 1; else delete it.doneOn[day]; }
      else { if (done && !it.done) it.doneAt = b.today; if (!done) delete it.doneAt; it.done = done; }
      b.put("item", it.id, it); return { saved: taskView(it, it.repeat ? day : undefined) };
    } },
  delete_task: { destroys: true, about: "Delete a task for good. For a repeating task pass occurrence to drop one day, or all: true to delete every day of it.", need: ["task"], props: { task: TASK, occurrence: D, all: B },
    run: (b, a) => {
      const it = b.find("item", a.task);
      if (it.repeat && has(a, "occurrence")) { const d = dateOf(a.occurrence, "occurrence"); if (!occursOn(it, d)) throw new Bad("That task does not fall on that day."); (it.skip ||= []).push(d); b.put("item", it.id, it); return { deleted: it.title, only: d }; }
      if (it.repeat && a.all !== true) throw new Bad("This task repeats. Pass occurrence for one day, or all: true for every day.");
      b.put("item", it.id, null); return { deleted: it.title };
    } },
  log_water: { about: "Add a drink of water. Uses the person's own unit unless unit is given.", need: ["amount"], props: { amount: N, unit: { enum: ["ml", "oz"] }, date: D },
    run: (b, a) => {
      const unit = a.unit ?? (b.get("profile", "me")?.unit || "ml"); if (unit !== "ml" && unit !== "oz") throw new Bad("unit must be ml or oz.");
      const ml = num(a.amount, "amount", 0.1, 10000) * (unit === "oz" ? OZ : 1); if (ml > 10000) throw new Bad("That is more than 10 litres.");
      const day = has(a, "date") ? dateOf(a.date) : b.today, w = structuredClone(b.get("water", day) || { list: [] });
      w.list.push({ id: uid(), ml }); const v = waterView(b, day); b.put("water", day, w);
      return { date: day, unit: v.unit, target: v.target, drunk: Math.round((v.drunk + (v.unit === "oz" ? ml / OZ : ml)) * 10) / 10 };
    } },
  list_habits: { read: true, about: "Every habit, the weekdays it is for (0 Sunday to 6 Saturday, empty = every day) and which of the last 14 days it was done.", props: {},
    run: (b) => ({ today: b.today, habits: b.all("habit").map((h) => ({ id: h.id, name: h.name, days: h.days, done_on: Object.keys(h.log || {}).filter((d) => d > addDays(b.today, -14)).sort() })) }) },
  check_habit: { about: "Mark a habit done for a day (default today), or not done with done: false.", need: ["habit"], props: { habit: { type: "string", description: "Id or exact name" }, date: D, done: B },
    run: (b, a) => {
      const h = b.find("habit", a.habit), day = has(a, "date") ? dateOf(a.date) : b.today, done = bool(a.done, true);
      if (day > b.today) throw new Bad("That day has not come yet.");
      h.log ||= {}; if (done) h.log[day] = 1; else delete h.log[day]; b.put("habit", h.id, h); return { habit: h.name, date: day, done };
    } },
  add_habit: { about: "Add a habit. days: 0 Sunday to 6 Saturday; leave out for every day.", need: ["name"], props: { name: S, days: { type: "array", items: N } },
    run: (b, a) => { const h = { id: uid(), name: text(a.name, "name", 200), days: has(a, "days") ? daysOf(a.days) : [], created: b.today, log: {} }; b.put("habit", h.id, h); return { added: { id: h.id, name: h.name, days: h.days } }; } },
  list_goals: { read: true, about: "The year's goals with their steps and progress.", props: {}, run: (b) => ({ goals: b.all("goal").map(goalView) }) },
  add_goal: { about: "Add a goal for the year, with an optional number to reach.", need: ["title"], props: { title: S, why: S, month: { ...N, description: "1 to 12" }, target: { ...N, description: "The number to reach, e.g. 12" }, unit: { ...S, description: "What the number counts, e.g. books" }, steps: { type: "array", items: S } },
    run: (b, a) => {
      const g: Any = { id: uid(), title: text(a.title, "title", 300), why: has(a, "why") ? text(a.why, "why", 1000) : "", steps: [], target: null, month: has(a, "month") ? Math.round(num(a.month, "month", 1, 12)) : null, habitId: null, done: false, created: b.today, marks: {} };
      if (has(a, "target")) g.target = { n: num(a.target, "target", 0.01, 1e12), unit: has(a, "unit") ? text(a.unit, "unit", 30) : "", have: 0 };
      if (has(a, "steps")) { if (!Array.isArray(a.steps) || a.steps.length > 100) throw new Bad("steps must be a list of short texts."); g.steps = a.steps.map((s: any) => ({ id: uid(), text: text(s, "each step", 300), done: false, doneAt: null })); }
      b.put("goal", g.id, g); return { added: goalView(g) };
    } },
  update_goal: { about: "Record progress on a goal: add to its number, set the number, tick or add a step, or mark the goal done.", need: ["goal"], props: { goal: { type: "string", description: "Id or exact title" }, add_progress: N, set_progress: N, step: { type: "string", description: "Id or exact text of a step to tick" }, add_step: S, done: { ...B, description: "For the step if step is given, otherwise for the goal" } },
    run: (b, a) => {
      const g = b.find("goal", a.goal), was = g.target?.have ?? 0;
      if (has(a, "add_progress") || has(a, "set_progress")) {
        if (!g.target) throw new Bad("That goal has no number to count towards.");
        if (g.habitId) throw new Bad("That goal is counted from a habit. Use check_habit.");
        g.target.have = Math.max(0, Math.round((has(a, "set_progress") ? num(a.set_progress, "set_progress", 0, 1e12) : was + num(a.add_progress, "add_progress", -1e12, 1e12)) * 100) / 100);
        if (g.target.have > was) (g.marks ||= {})[b.today] = 1;
      }
      if (has(a, "add_step")) g.steps.push({ id: uid(), text: text(a.add_step, "add_step", 300), done: false, doneAt: null });
      if (has(a, "step")) { const s = g.steps.find((x: Any) => x.id === a.step || x.text.toLowerCase() === String(a.step).trim().toLowerCase()); if (!s) throw new Bad("That goal has no such step."); s.done = bool(a.done, true); s.doneAt = s.done ? b.today : null; }
      else if (has(a, "done")) g.done = bool(a.done, true);
      b.put("goal", g.id, g); return { saved: goalView(g) };
    } },
  log_focus: { about: "Record focus time that already happened.", need: ["minutes"], props: { minutes: N, label: S, date: D },
    run: (b, a) => { const s = { id: uid(), date: has(a, "date") ? dateOf(a.date) : b.today, minutes: Math.round(num(a.minutes, "minutes", 1, 1440)), label: has(a, "label") ? text(a.label, "label", 300) : "", at: Date.now() }; b.put("session", s.id, s); return { saved: s }; } },
};

async function call(who: { user_id: string; tz: string }, name: string, args: Any) {
  const tool = Object.hasOwn(tools, name) ? tools[name] : null;
  if (!tool) throw new Bad(`There is no action called ${String(name).slice(0, 60)}. Actions: ${Object.keys(tools).join(", ")}.`);
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Bad("Arguments must be an object.");
  const odd = Object.keys(args).filter((k) => !Object.hasOwn(tool.props, k)); if (odd.length) throw new Bad(`${name} does not take: ${odd.join(", ")}.`);
  const missing = (tool.need || []).filter((k) => !has(args, k)); if (missing.length) throw new Bad(`${name} needs: ${missing.join(", ")}.`);
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: who.tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  // Someone else may save the same thing in between. Nothing is written then, so read again and redo it.
  for (let go = 0; go < 4; go++) {
    const book = new Book(await rpc("planner_load_for", { uid: who.user_id }), today), out = tool.run(book, args);
    if (!book.changed.size) return out;
    const r = await rpc("planner_push_for", { uid: who.user_id, changes: [...book.changed.values()] });
    if (!r.conflicts.length) return out;
  }
  throw new Error("The planner is being changed at the same moment. Try again.");
}

const json = (body: any, status = 200, more: Any = {}) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...more } });
const VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

export async function handle(req: Request): Promise<Response> {
  try {
    const key = /^Bearer\s+(wp_[A-Za-z0-9_-]{43})$/i.exec(req.headers.get("authorization") || "")?.[1];
    const sum = key && await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
    const who = sum ? (await rpc("planner_key_owner", { key_hash: [...new Uint8Array(sum)].map((b) => b.toString(16).padStart(2, "0")).join("") }))[0] : null;
    if (!who) return json({ error: "A valid planner key is needed: Authorization: Bearer wp_..." }, 401);
    if (req.method !== "POST") return json({ error: "Use POST." }, 405, { Allow: "POST" });
    const raw = await req.text(); if (raw.length > 200000) return json({ error: "Too much at once." }, 413);
    let body: any; try { body = raw.trim() ? JSON.parse(raw) : {}; } catch { return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "That is not valid JSON." } }, 400); }
    const action = /\/planner\/([a-z_]+)\/?$/.exec(new URL(req.url).pathname)?.[1];
    if (action) {
      try { return json(await call(who, action, body)); }
      catch (e) { if (e instanceof Bad) return json({ error: e.message }, 400); throw e; }
    }
    // MCP
    if (!body || Array.isArray(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Send one JSON-RPC 2.0 request." } }, 400);
    if (body.id === undefined) return new Response(null, { status: 202 });
    const ok = (result: any) => json({ jsonrpc: "2.0", id: body.id, result }), p = body.params || {};
    if (body.method === "initialize") return ok({ protocolVersion: VERSIONS.includes(p.protocolVersion) ? p.protocolVersion : VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: "planner", version: "1.0.0" }, instructions: "The user's 2027 planner: tasks, habits, goals, water and focus time. Start with get_day. Things can be named by id or exact name. Ask before deleting. The journal is private and not available here." });
    if (body.method === "ping") return ok({});
    if (body.method === "tools/list") return ok({ tools: Object.entries(tools).map(([name, t]) => ({ name, description: t.about, inputSchema: { type: "object", properties: t.props, required: t.need || [], additionalProperties: false }, annotations: { readOnlyHint: !!t.read, destructiveHint: !!t.destroys, openWorldHint: false } })) });
    if (body.method === "tools/call") {
      try { return ok({ content: [{ type: "text", text: JSON.stringify(await call(who, p.name, p.arguments ?? {})) }] }); }
      catch (e) { return ok({ content: [{ type: "text", text: (e as Error).message }], isError: true }); }
    }
    return json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Unknown method." } });
  } catch (e) { console.error(e); return json({ error: "Something went wrong on the planner's side." }, 500); }
}
(globalThis as any).Deno.serve(handle);
