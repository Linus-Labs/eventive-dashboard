// Live dashboard: keeps a minimal copy of the Sales and Ops boards in Supabase.
//
// Two ways in:
//  1. Trello calls this address on every change to a watched board (webhook).
//     The call itself is not trusted: we ask Trello again for the action by its id,
//     on our own read-only token, and save only what Trello returns. A forged call
//     can at most make us re-read real data.
//  2. The dashboard page calls it on open, with the signed-in user's token, to
//     re-read both boards when the copy is older than 10 minutes (the safety net
//     for a missed Trello message, and the refresh for Amazing Fields money, which
//     Trello does not announce).
//
// Secrets: DASH_TRELLO_KEY, DASH_TRELLO_TOKEN (read and write: it adds a member to a new card with none), DASH_SALES_BOARD, DASH_OPS_BOARD, DASH_ADMIN_TOKEN.

import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import LZ from "npm:lz-string@1.5.0";

const KEY = Deno.env.get("DASH_TRELLO_KEY") ?? "";
const TOKEN = Deno.env.get("DASH_TRELLO_TOKEN") ?? "";
const SALES = Deno.env.get("DASH_SALES_BOARD") ?? "";
const OPS = Deno.env.get("DASH_OPS_BOARD") ?? "";
const BOARDS: Record<string, "sales" | "ops"> = { [SALES]: "sales", [OPS]: "ops" };
const AF = "60e068efb294647187bbe4f5"; // Amazing Fields power-up
const FULL_EVERY_MS = 10 * 60_000;
const SALES_LISTS = ["INBOX", "SCOPING", "PROPOSAL LIVE", "NEGOTIATION", "WON - OPS UPDATE", "KIV", "Reengage"];

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } });

async function trello(path: string) {
  const r = await fetch("https://api.trello.com/1" + path, { headers: { Authorization: `OAuth oauth_consumer_key="${KEY}", oauth_token="${TOKEN}"` } });
  if (!r.ok) throw new Error(`trello ${r.status} ${path.split("?")[0]}`);
  return await r.json();
}
const dec = (s: string) => { try { return JSON.parse(LZ.decompressFromUTF16(s) ?? "null"); } catch { return null; } };

// ---- context per board: list names, members, Amazing Fields definitions
type Ctx = { kind: "sales" | "ops"; lists: Record<string, string>; members: Record<string, string>; afDefs: any[] | null };
async function boardCtx(boardId: string, writePeople = false): Promise<Ctx> {
  const b = await trello(`/boards/${boardId}?fields=name&lists=open&members=all&member_fields=fullName,username&pluginData=true`);
  const lists = Object.fromEntries(b.lists.map((l: any) => [l.id, l.name]));
  const members = Object.fromEntries(b.members.map((m: any) => [m.id, String(m.fullName).trim()]));
  let afDefs = null;
  const bpd = (b.pluginData || []).find((p: any) => p.idPlugin === AF);
  if (bpd) { try { afDefs = dec(JSON.parse(bpd.value).CFG)?.fields ?? null; } catch { /* no defs */ } }
  if (writePeople) await db.from("dash_people").delete().eq("board", boardId);
  if (writePeople && b.members.length) await db.from("dash_people").insert(b.members.map((m: any) => ({ board: boardId, id: m.id, name: String(m.fullName).trim(), username: m.username })));
  return { kind: BOARDS[boardId], lists, members, afDefs };
}

function afVal(c: any, defs: any[] | null, name: string) {
  if (!defs || !c.af) return null;
  const f = defs.find((x: any) => x.name.includes(name));
  if (!f) return null;
  const v = c.af[f.id];
  if (v == null || v === "") return null;
  if (f.type === "L") { const ids = Array.isArray(v) ? v : [v]; return ids.map((i: string) => f.options?.find((o: any) => o.id === i)?.text ?? i).join(", "); }
  if (f.type === "N") return +v;
  return v;
}

// ---- one Trello card to the page's shape (same shape as the mock-up's data.json)
function shape(c: any, ctx: Ctx, creator: string | null, checklists: any[]) {
  const list = ctx.lists[c.idList] ?? "";
  const owners = (c.idMembers || []).map((i: string) => ctx.members[i]).filter(Boolean);
  const base = { id: c.id, url: c.shortUrl, list, title: c.name, due: c.due, done: !!c.dueComplete, last: c.dateLastActivity, owners, creator };
  if (ctx.kind === "sales") {
    const p = (c.pluginData || []).find((x: any) => x.idPlugin === AF);
    if (p) { try { c.af = dec(JSON.parse(p.value).FD); } catch { /* none */ } }
    const parts = String(c.name).split("|").map((s: string) => s.trim());
    const m = (parts[1] || "").match(/^(.*?)\s+x\s+Eventive:\s*(.*)$/i);
    const d = ctx.afDefs;
    return { ...base, num: (parts[0] || "").split(".")[0], company: m ? m[1].trim() : (parts[1] || c.name), event: m ? m[2].trim() : "",
      next: parts.slice(2).join(" | "), priority: afVal(c, d, "Priority"), eventDate: afVal(c, d, "Event Date"), budget: afVal(c, d, "Initial Budget"),
      prob: afVal(c, d, "Probability"), revenue: afVal(c, d, "Projected Revenue"), cogs: afVal(c, d, "C.O.G.S"), margin: afVal(c, d, "Margin (Auto)"),
      weighted: afVal(c, d, "Weighted Revenue"), deposit: afVal(c, d, "Deposit"), source: afVal(c, d, "Lead Source"), close: afVal(c, d, "Expected Close") };
  }
  const stages = checklists.find((x: any) => /stage/i.test(x.name));
  return { ...base, labels: (c.labels || []).map((l: any) => ({ name: l.name, color: l.color })), checks: [c.badges?.checkItemsChecked ?? 0, c.badges?.checkItems ?? 0],
    stages: stages ? stages.checkItems.sort((a: any, b: any) => a.pos - b.pos).map((i: any) => ({ name: i.name, done: i.state === "complete" })) : null,
    desc: /^Job:/.test(c.name) ? String(c.desc || "").slice(0, 600) : undefined };
}

// The add-on's saved money wins over Amazing Fields once it holds a value.
async function addonMoney(ids: string[]) {
  if (!ids.length) return {} as Record<string, any>;
  const { data } = await db.from("cards").select("card_id, projected_revenue, cogs, margin, probability, deposit, expected_close, priority, event_date, initial_budget, lead_source").in("card_id", ids);
  const out: Record<string, any> = {};
  for (const r of data ?? []) out[r.card_id] = Object.fromEntries(Object.entries({ revenue: r.projected_revenue, cogs: r.cogs, margin: r.margin, prob: r.probability,
    deposit: r.deposit ? "yes" : null, close: r.expected_close, priority: r.priority, eventDate: r.event_date, budget: r.initial_budget, source: r.lead_source, addon: true }).filter(([, v]) => v != null));
  return out;
}

const keep = (ctx: Ctx, data: any) => ctx.kind === "ops" || SALES_LISTS.includes(data.list);

async function fullBoard(boardId: string) {
  const ctx = await boardCtx(boardId, true);
  const b = await trello(`/boards/${boardId}?fields=name&cards=open&card_fields=name,idList,labels,due,dueComplete,idMembers,shortUrl,dateLastActivity,desc,badges,closed&checklists=all&card_pluginData=true`);
  const creators: Record<string, string> = {};
  let before = "";
  for (let page = 0; page < 5; page++) {
    const acts = await trello(`/boards/${boardId}/actions?filter=createCard,copyCard,convertToCardFromCheckItem,moveCardToBoard&limit=1000&fields=data,date&memberCreator_fields=fullName${before ? "&before=" + before : ""}`);
    for (const a of acts) { const cid = a.data?.card?.id; if (cid && !creators[cid]) creators[cid] = a.memberCreator?.fullName ?? null; }
    if (acts.length < 1000) break;
    before = acts[acts.length - 1].id;
  }
  const byCard: Record<string, any[]> = {};
  for (const cl of b.checklists || []) (byCard[cl.idCard] ||= []).push(cl);
  const rows = b.cards.map((c: any) => ({ c, data: shape(c, ctx, creators[c.id] ?? null, byCard[c.id] || []) })).filter((x: any) => keep(ctx, x.data));
  const money = ctx.kind === "sales" ? await addonMoney(rows.map((x: any) => x.c.id)) : {};
  const up = rows.map((x: any) => ({ id: x.c.id, board: boardId, kind: ctx.kind, closed: false, data: { ...x.data, ...(money[x.c.id] || {}) }, updated_at: new Date().toISOString() }));
  for (let i = 0; i < up.length; i += 200) { const { error } = await db.from("dash_cards").upsert(up.slice(i, i + 200)); if (error) throw error; }
  const live = new Set(up.map((r: any) => r.id));
  const { data: old } = await db.from("dash_cards").select("id").eq("board", boardId).eq("closed", false);
  const gone = (old ?? []).map((r: any) => r.id).filter((id: string) => !live.has(id));
  if (gone.length) await db.from("dash_cards").update({ closed: true, updated_at: new Date().toISOString() }).in("id", gone);
  return up.length;
}

async function fullSync() {
  const n = { sales: await fullBoard(SALES), ops: await fullBoard(OPS) };
  const now = new Date().toISOString();
  await db.from("dash_meta").upsert([{ key: "lastFull", value: now, updated_at: now }, { key: "lastChange", value: now, updated_at: now }]);
  return n;
}

async function oneCard(boardId: string, cardId: string, creatorFromAction: string | null) {
  const ctx = await boardCtx(boardId);
  let c: any;
  try { c = await trello(`/cards/${cardId}?fields=name,idList,idBoard,labels,due,dueComplete,idMembers,shortUrl,dateLastActivity,desc,badges,closed&checklists=all&pluginData=true`); }
  catch { await db.from("dash_cards").update({ closed: true, updated_at: new Date().toISOString() }).eq("id", cardId); return; } // deleted
  if (c.closed || c.idBoard !== boardId || !BOARDS[c.idBoard]) {
    await db.from("dash_cards").update({ closed: true, updated_at: new Date().toISOString() }).eq("id", cardId); return;
  }
  const { data: prev } = await db.from("dash_cards").select("data").eq("id", cardId).maybeSingle();
  let creator = creatorFromAction ?? prev?.data?.creator ?? null;
  if (!creator) {
    const acts = await trello(`/cards/${cardId}/actions?filter=createCard,copyCard,convertToCardFromCheckItem,moveCardToBoard&fields=type&memberCreator_fields=fullName`).catch(() => []);
    creator = acts.length ? (acts[acts.length - 1].memberCreator?.fullName ?? null) : null;
  }
  const data = shape(c, ctx, creator, c.checklists || []);
  if (!keep(ctx, data)) { await db.from("dash_cards").update({ closed: true, updated_at: new Date().toISOString() }).eq("id", cardId); return; }
  const money = ctx.kind === "sales" ? await addonMoney([cardId]) : {};
  await db.from("dash_cards").upsert({ id: cardId, board: boardId, kind: ctx.kind, closed: false, data: { ...data, ...(money[cardId] || {}) }, updated_at: new Date().toISOString() });
}

// Never a card with no name: a new card with no member gets one, like Trello's
// "join the card" rule. Sales: the board member named at the start of the next-step
// text ("KH - ..."), else whoever made it. Ops: whoever made it.
async function autoAssign(boardId: string, cardId: string, creatorId: string | null) {
  const c = await trello(`/cards/${cardId}?fields=name,idMembers,idBoard,closed`);
  if (c.closed || c.idBoard !== boardId || (c.idMembers || []).length) return null;
  let pickId: string | null = null;
  if (BOARDS[boardId] === "sales") {
    const members = await trello(`/boards/${boardId}/members?fields=fullName,username`);
    const alias: Record<string, string | null> = {};
    for (const m of members) {
      const w = String(m.fullName).trim().split(/\s+/);
      for (const a of [String(m.fullName).trim(), w[0], w.slice(0, 2).join(" "), w.slice(0, 2).map((x: string) => x[0]).join(""), m.username]) {
        if (!a || a.length < 2) continue;
        const k = a.toLowerCase();
        alias[k] = k in alias && alias[k] !== m.id ? null : m.id;
      }
    }
    const next = String(c.name).split("|").slice(2).join("|");
    const mm = next.match(/^\s*([A-Za-z][A-Za-z ]{0,30}?)\s*(?:[-:/,]|\bto\b|$)/);
    if (mm) { const w = mm[1].trim().split(/\s+/); for (let n = Math.min(3, w.length); n > 0 && !pickId; n--) pickId = alias[w.slice(0, n).join(" ").toLowerCase()] ?? null; }
  }
  pickId ||= creatorId;
  if (!pickId) return null;
  const r = await fetch(`https://api.trello.com/1/cards/${cardId}/idMembers?value=${pickId}`, { method: "POST", headers: { Authorization: `OAuth oauth_consumer_key="${KEY}", oauth_token="${TOKEN}"` } });
  return r.ok ? pickId : null;
}

function jwtClaims(t: string) { try { return JSON.parse(atob(t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))); } catch { return {}; } }

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  // Trello checks the address with a HEAD call when the webhook is made.
  if (req.method === "HEAD" || req.method === "GET") return new Response("ok", { status: 200 });
  if (req.method !== "POST") return new Response("no", { status: 405 });
  const body = await req.json().catch(() => null);

  // ---- from the page: safety-net re-read, signed-in users with the app code only
  if (body?.refresh) {
    const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const admin = jwt.length > 20 && jwt === (Deno.env.get("DASH_ADMIN_TOKEN") ?? ""); // Spock's own rebuild
    if (!admin) {
      const { data: u, error } = await db.auth.getUser(jwt);
      if (error || !u?.user || jwtClaims(jwt).aal !== "aal2") return json({ error: "sign in first" }, 401);
    }
    const { data: m } = await db.from("dash_meta").select("value").eq("key", "lastFull").maybeSingle();
    const age = m?.value ? Date.now() - Date.parse(m.value) : Infinity;
    if (age < FULL_EVERY_MS && !(admin && body.force)) return json({ skipped: true, age });
    try { return json({ synced: await fullSync() }); } catch (e) { console.error(e); return json({ error: "trello read failed" }, 502); }
  }

  // ---- from Trello
  try {
    const id = body?.action?.id;
    if (!id || !/^[0-9a-f]{24}$/i.test(id)) return new Response("ignored", { status: 200 });
    const a = await trello(`/actions/${id}?fields=type,data,date,idMemberCreator&memberCreator=true&memberCreator_fields=fullName`); // the trusted copy
    const boardId = a.data?.board?.id;
    if (!boardId || !BOARDS[boardId]) return new Response("ignored", { status: 200 });
    const cardId = a.data?.card?.id;
    if (cardId && a.type !== "updateList") {
      const made = ["createCard", "copyCard", "convertToCardFromCheckItem", "moveCardToBoard"].includes(a.type) ? (a.memberCreator?.fullName ?? null) : null;
      if (made) await autoAssign(boardId, cardId, a.idMemberCreator ?? null).catch((e) => console.error("assign", e));
      await oneCard(boardId, cardId, made);
    } else {
      await fullBoard(boardId); // a list renamed, a member joined or left: re-read that board
    }
    const now = new Date().toISOString();
    await db.from("dash_meta").upsert({ key: "lastChange", value: now, updated_at: now });
    return new Response("saved", { status: 200 });
  } catch (e) {
    console.error(e);
    return new Response("error", { status: 200 }); // never make Trello retry forever
  }
});
