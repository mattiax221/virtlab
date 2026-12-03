/**
 * PowerShell simulato (stile Windows PowerShell 5.1) per i PC Windows di NetLab.
 *
 * - cmdlet di rete collegati al motore: Get-NetIPAddress, New-NetIPAddress,
 *   Test-Connection, Test-NetConnection, Resolve-DnsName, Get-NetAdapter…
 * - cmdlet di sistema e file: Get-ChildItem, Set-Location, Get-Content,
 *   Get-Service (collegato ai servizi del server), Get-Process…
 * - pipeline: Where-Object, Select-Object, Sort-Object, Format-Table,
 *   Format-List, Measure-Object, Select-String/findstr
 * - variabili semplici ($x = …), alias classici (ls, cd, cat, gip, tnc, curl…)
 * - gli eseguibili Windows (ping, ipconfig, tracert, arp…) passano al prompt.
 */
import { formatIp, isValidIp, maskToCidr, parseIp, parseMask } from "./ip";
import { getDevice } from "./engine-helpers";
import { runPing, setDevicePower, updateDevice, updateIface } from "./engine";
import { runPcCommand, type CommandContext } from "./commands";
import { isLinkPhysicallyUp } from "./linkStatus";
import { defaultHostFirewall } from "./hostFirewall";
import { fetchHttp, requestDhcp, resolveDnsQuery } from "./services";
import { canRoute } from "./routing";
import type {
  CommandResult,
  Device,
  DeviceServices,
  HostFirewallRule,
  InterfaceConfig,
  LabState,
} from "./types";

// ---------------------------------------------------------------------------
// Sessione (cartella corrente, file, variabili, cache DNS) per dispositivo
// ---------------------------------------------------------------------------

type FsNode = { dir: boolean; content: string; mtime: number };

type Obj = Record<string, unknown>;

type PsSession = {
  cwd: string;
  fs: Map<string, FsNode>;
  vars: Map<string, unknown>;
  dnsCache: { name: string; ip: string; ttl: number }[];
  history: string[];
  killed: Set<string>;
};

const HOME = "C:\\Users\\Studente";
const sessions = new Map<string, PsSession>();

function key(path: string) {
  return path.toLowerCase();
}

function session(deviceId: string): PsSession {
  let s = sessions.get(deviceId);
  if (!s) {
    const t = Date.parse("2026-01-01T12:00:00");
    const fs = new Map<string, FsNode>();
    for (const d of [
      "C:\\",
      "C:\\Users",
      HOME,
      `${HOME}\\Desktop`,
      `${HOME}\\Documenti`,
      `${HOME}\\Download`,
      "C:\\Windows",
      "C:\\Windows\\System32",
      "C:\\Windows\\System32\\drivers",
      "C:\\Windows\\System32\\drivers\\etc",
    ]) {
      fs.set(key(d), { dir: true, content: d, mtime: t });
    }
    const file = (p: string, c: string) => fs.set(key(p), { dir: false, content: c, mtime: t });
    file(`${HOME}\\readme.txt`, "Benvenuto in NetLab.\r\nProva: Get-NetIPConfiguration, Test-Connection, Get-Help");
    file(
      "C:\\Windows\\System32\\drivers\\etc\\hosts",
      "# File hosts di Windows (simulato)\r\n127.0.0.1       localhost",
    );
    s = { cwd: HOME, fs, vars: new Map(), dnsCache: [], history: [], killed: new Set() };
    // il nome originale (con maiuscole) va tenuto a parte
    names.set(deviceId, new Map([...fs.keys()].map((k) => [k, originalName(k)])));
    sessions.set(deviceId, s);
  }
  return s;
}

/** Nomi con le maiuscole originali (la mappa fs usa chiavi minuscole). */
const names = new Map<string, Map<string, string>>();
const KNOWN_NAMES = [
  "C:\\",
  "C:\\Users",
  HOME,
  `${HOME}\\Desktop`,
  `${HOME}\\Documenti`,
  `${HOME}\\Download`,
  `${HOME}\\readme.txt`,
  "C:\\Windows",
  "C:\\Windows\\System32",
  "C:\\Windows\\System32\\drivers",
  "C:\\Windows\\System32\\drivers\\etc",
  "C:\\Windows\\System32\\drivers\\etc\\hosts",
];
function originalName(k: string) {
  return KNOWN_NAMES.find((n) => key(n) === k) ?? k;
}
function displayPath(deviceId: string, path: string) {
  return names.get(deviceId)?.get(key(path)) ?? path;
}

export function powershellPrompt(deviceId: string): string {
  const s = session(deviceId);
  return `PS ${displayPath(deviceId, s.cwd)}>`;
}

/** Solo per i test: azzera le sessioni. */
export function resetPowerShellSessions() {
  sessions.clear();
  names.clear();
}

// ---------------------------------------------------------------------------
// Errori in stile PowerShell
// ---------------------------------------------------------------------------

class PsError extends Error {
  constructor(
    message: string,
    public category = "InvalidOperation",
    public id = "NetLabError",
  ) {
    super(message);
  }
}

function formatError(line: string, cmd: string, e: PsError): string {
  const under = "~".repeat(Math.max(1, Math.min(line.length, cmd.length || line.length)));
  return [
    `${cmd ? `${cmd} : ` : ""}${e.message}`,
    "In riga:1 car:1",
    `+ ${line}`,
    `+ ${under}`,
    `    + CategoryInfo          : ${e.category}`,
    `    + FullyQualifiedErrorId : ${e.id}`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Lettura della riga: token, pipeline, parametri
// ---------------------------------------------------------------------------

function splitOutside(line: string, sep: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      cur += c;
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
      continue;
    }
    if (c === "{" || c === "(") depth++;
    if (c === "}" || c === ")") depth = Math.max(0, depth - 1);
    if (c === sep && depth === 0) {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out.map((p) => p.trim());
}

function tokenize(text: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let depth = 0;
  let started = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      cur += c;
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
      started = true;
      continue;
    }
    if (c === "{" || c === "(") depth++;
    if (c === "}" || c === ")") depth = Math.max(0, depth - 1);
    if (/\s/.test(c) && depth === 0) {
      if (started) tokens.push(cur);
      cur = "";
      started = false;
      continue;
    }
    cur += c;
    started = true;
  }
  if (started) tokens.push(cur);
  return tokens;
}

function unquote(v: string): string {
  const t = v.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  if (t.startsWith("(") && t.endsWith(")")) return unquote(t.slice(1, -1));
  return t;
}

type Args = {
  named: Map<string, string | true>;
  positional: string[];
};

function parseArgs(tokens: string[]): Args {
  const named = new Map<string, string | true>();
  const positional: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (/^-[A-Za-z]/.test(t) && !/^-\d/.test(t)) {
      const m = /^-([A-Za-z][\w]*)(?::(.*))?$/.exec(t);
      if (!m) {
        positional.push(t);
        continue;
      }
      const name = m[1]!.toLowerCase();
      if (m[2] !== undefined) {
        named.set(name, m[2]);
        continue;
      }
      const next = tokens[i + 1];
      if (next !== undefined && !/^-[A-Za-z]/.test(next)) {
        // valori a lista: a, b, c → un solo argomento
        let value = next;
        let j = i + 1;
        while (value.endsWith(",") && tokens[j + 1] !== undefined) {
          j++;
          value += tokens[j];
        }
        named.set(name, value);
        i = j;
      } else {
        named.set(name, true);
      }
    } else {
      positional.push(t);
    }
  }
  return { named, positional };
}

/** Parametro per nome o prefisso univoco (come PowerShell). */
function param(args: Args, names: string[], posIndex?: number): string | undefined {
  const wanted = names.map((n) => n.toLowerCase());
  for (const [k, v] of args.named) {
    if (wanted.some((w) => w === k || (k.length >= 2 && w.startsWith(k)))) {
      return v === true ? "" : unquote(v);
    }
  }
  if (posIndex !== undefined && args.positional[posIndex] !== undefined) {
    return unquote(args.positional[posIndex]!);
  }
  return undefined;
}

function flag(args: Args, names: string[]): boolean {
  const wanted = names.map((n) => n.toLowerCase());
  for (const [k, v] of args.named) {
    if (wanted.some((w) => w === k || (k.length >= 3 && w.startsWith(k)))) {
      if (v === true) return true;
      return !/^\$?false$/i.test(String(v));
    }
  }
  return false;
}

function listValue(v: string | undefined): string[] {
  if (!v) return [];
  return v
    .replace(/^@?\(/, "")
    .replace(/\)$/, "")
    .split(",")
    .map((x) => unquote(x))
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// Formattazione (tabella / elenco) come la console di PowerShell
// ---------------------------------------------------------------------------

function show(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "boolean") return v ? "True" : "False";
  if (Array.isArray(v)) return `{${v.map(show).join(", ")}}`;
  if (typeof v === "object") return "@{" + Object.entries(v as Obj).map(([k, x]) => `${k}=${show(x)}`).join("; ") + "}";
  return String(v);
}

function propsOf(o: Obj): string[] {
  return Object.keys(o).filter((k) => !k.startsWith("__"));
}

function getProp(o: Obj, name: string): unknown {
  const k = Object.keys(o).find((x) => x.toLowerCase() === name.toLowerCase());
  return k ? o[k] : undefined;
}

function formatTable(objs: Obj[], columns?: string[]): string {
  if (objs.length === 0) return "";
  const cols = columns?.length ? columns : (objs[0]!.__table as string[] | undefined) ?? propsOf(objs[0]!);
  const realCols = cols.map(
    (c) => Object.keys(objs[0]!).find((x) => x.toLowerCase() === c.toLowerCase()) ?? c,
  );
  const cells = objs.map((o) => realCols.map((c) => show(getProp(o, c))));
  const widths = realCols.map((c, i) =>
    Math.min(48, Math.max(c.length, ...cells.map((r) => r[i]!.length))),
  );
  const fit = (s: string, w: number) => (s.length > w ? `${s.slice(0, w - 3)}...` : s.padEnd(w));
  const lines = [
    "",
    realCols.map((c, i) => fit(c, widths[i]!)).join(" ").trimEnd(),
    realCols.map((c, i) => "-".repeat(Math.min(c.length, widths[i]!)).padEnd(widths[i]!)).join(" ").trimEnd(),
    ...cells.map((r) => r.map((c, i) => fit(c, widths[i]!)).join(" ").trimEnd()),
    "",
  ];
  return lines.join("\n");
}

function formatList(objs: Obj[], props?: string[]): string {
  const blocks: string[] = [""];
  for (const o of objs) {
    const keys =
      props && props.length && !(props.length === 1 && props[0] === "*")
        ? props.map((p) => Object.keys(o).find((x) => x.toLowerCase() === p.toLowerCase()) ?? p)
        : props?.[0] === "*"
          ? propsOf(o)
          : (o.__list as string[] | undefined) ?? propsOf(o);
    const w = Math.max(...keys.map((k) => k.length));
    for (const k of keys) blocks.push(`${k.padEnd(w)} : ${show(getProp(o, k))}`);
    blocks.push("");
  }
  return blocks.join("\n");
}

/** Vista predefinita di un insieme di oggetti. */
function render(out: Output): string {
  if (out.text !== undefined) return out.text;
  const objs = out.objects ?? [];
  if (objs.length === 0) return "";
  if (objs.every((o) => "__value" in o)) return objs.map((o) => show(o.__value)).join("\n");
  const view = (objs[0]!.__view as string | undefined) ?? (propsOf(objs[0]!).length > 5 ? "list" : "table");
  return view === "list" ? formatList(objs) : formatTable(objs);
}

type Output = { objects?: Obj[]; text?: string; clear?: boolean; warn?: string[] };

function scalar(v: unknown): Obj {
  return { __value: v };
}

// ---------------------------------------------------------------------------
// Aiuti sul lab
// ---------------------------------------------------------------------------

type Ctx = CommandContext & { session: PsSession; line: string };

function me(ctx: Ctx): Device {
  const d = getDevice(ctx.state, ctx.deviceId);
  if (!d) throw new PsError("Dispositivo non trovato.");
  return d;
}

function nics(d: Device): InterfaceConfig[] {
  return d.interfaces.filter((i) => !i.parentIfaceId && !i.sviVlan);
}

function ifIndex(d: Device, iface: InterfaceConfig): number {
  return 10 + d.interfaces.indexOf(iface) * 2;
}

function adapterStatus(state: LabState, d: Device, i: InterfaceConfig): string {
  if (!i.enabled) return "Disabled";
  if (!i.connectedLinkId) return "Disconnected";
  const link = state.links.find((l) => l.id === i.connectedLinkId);
  if (!link || !isLinkPhysicallyUp(state, link)) return "Disconnected";
  return "Up";
}

function linkSpeed(i: InterfaceConfig): string {
  if (i.media === "wireless") return "54 Mbps";
  if (i.media === "fiber" || /^Gig/i.test(i.name)) return "1 Gbps";
  return "100 Mbps";
}

function macDash(mac: string) {
  return mac.replace(/[:.]/g, "-").toUpperCase();
}

/** -InterfaceAlias / -InterfaceIndex / -Name → interfaccia; default: scheda principale. */
function pickIface(ctx: Ctx, args: Args, required = false, posIndex?: number): InterfaceConfig {
  const d = me(ctx);
  const alias = param(args, ["InterfaceAlias", "Alias", "Name", "ifAlias"], posIndex);
  const index = param(args, ["InterfaceIndex", "ifIndex"]);
  if (alias) {
    const re = new RegExp(`^${alias.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`, "i");
    const found = nics(d).find((i) => re.test(i.name));
    if (!found) {
      throw new PsError(
        `Nessun oggetto MSFT_NetAdapter trovato con la proprietà 'Name' uguale a '${alias}'. Schede disponibili: ${nics(d).map((i) => i.name).join(", ")}`,
        "ObjectNotFound",
        "CmdletizationQuery_NotFound_Name",
      );
    }
    return found;
  }
  if (index) {
    const found = nics(d).find((i) => String(ifIndex(d, i)) === index);
    if (!found) throw new PsError(`Nessuna interfaccia con indice ${index}.`, "ObjectNotFound");
    return found;
  }
  if (required) throw new PsError("Specifica la scheda con -InterfaceAlias (es. -InterfaceAlias FastEthernet0).", "InvalidArgument");
  return (
    nics(d).find((i) => i.connectedLinkId && (i.media === "ethernet" || i.media === "fiber")) ??
    nics(d).find((i) => i.ip) ??
    nics(d)[0]!
  );
}

function prefixToMask(n: number): string | null {
  if (!Number.isInteger(n) || n < 0 || n > 32) return null;
  const m = n === 0 ? 0 : (~0 << (32 - n)) >>> 0;
  return formatIp(m);
}

function setState(ctx: Ctx, next: LabState) {
  ctx.state = next;
  ctx.setState(next);
}

function resolveTarget(ctx: Ctx, target: string): string | null {
  if (isValidIp(target)) return target;
  if (/^localhost$/i.test(target)) return "127.0.0.1";
  const d = me(ctx);
  if (target.toLowerCase() === d.name.toLowerCase()) return d.interfaces.find((i) => i.ip)?.ip ?? "127.0.0.1";
  const r = resolveDnsQuery(ctx.state, ctx.deviceId, target);
  setState(ctx, r.state);
  if (r.ip) {
    ctx.session.dnsCache = [
      { name: target.toLowerCase(), ip: r.ip, ttl: 300 },
      ...ctx.session.dnsCache.filter((c) => c.name !== target.toLowerCase()),
    ].slice(0, 50);
  }
  return r.ip;
}

const PORT_NAMES: Record<string, number> = { http: 80, rdp: 3389, smb: 445, winrm: 5985 };

function portOpen(target: Device | undefined, port: number): boolean {
  if (!target || !target.powered) return false;
  const s: DeviceServices = target.services ?? {};
  switch (port) {
    case 80:
      return Boolean(s.http?.enabled);
    case 443:
      return Boolean(s.http?.enabled && s.http.https);
    case 21:
      return Boolean(s.ftp?.enabled);
    case 25:
    case 110:
      return Boolean(s.email?.enabled);
    case 53:
      return Boolean(s.dns?.enabled);
    case 3389:
    case 445:
    case 135:
      return target.type === "pc" || target.type === "laptop" || target.type === "server";
    case 22:
    case 23:
      return canRoute(target) || target.type.startsWith("switch") || target.type === "multilayer_switch";
    default:
      return false;
  }
}

function deviceByIp(state: LabState, ip: string): Device | undefined {
  return state.devices.find((d) => d.interfaces.some((i) => i.ip === ip));
}

// ---------------------------------------------------------------------------
// File system della sessione
// ---------------------------------------------------------------------------

function resolvePath(ctx: Ctx, raw: string | undefined): string {
  const s = ctx.session;
  let p = (raw ?? "").trim();
  if (!p || p === ".") return s.cwd;
  p = p.replace(/\//g, "\\");
  if (p === "~" || p.startsWith("~\\")) p = HOME + p.slice(1);
  if (/^\$env:userprofile/i.test(p)) p = HOME + p.slice("$env:USERPROFILE".length);
  let base = /^[a-z]:\\?/i.test(p) ? "" : s.cwd;
  if (/^[a-z]:$/i.test(p)) p = `${p}\\`;
  if (p.startsWith("\\")) {
    base = "C:";
  }
  const parts = (base ? `${base}\\${p}` : p).split("\\").filter((x, i) => x !== "" || i === 0);
  const stack: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (stack.length > 1) stack.pop();
      continue;
    }
    stack.push(part);
  }
  if (stack.length === 1) return `${stack[0]!.toUpperCase()}\\`;
  return stack.join("\\").replace(/^([a-z]):/i, (m) => m.toUpperCase());
}

function parentOf(path: string): string {
  const i = path.lastIndexOf("\\");
  if (i <= 2) return path.slice(0, 3);
  return path.slice(0, i);
}

function leaf(path: string): string {
  return path.slice(path.lastIndexOf("\\") + 1) || path;
}

function nodeAt(ctx: Ctx, path: string) {
  return ctx.session.fs.get(key(path));
}

function addNode(ctx: Ctx, path: string, dir: boolean, content = "") {
  ctx.session.fs.set(key(path), { dir, content, mtime: Date.now() });
  names.get(ctx.deviceId)?.set(key(path), path);
}

function childrenOf(ctx: Ctx, dir: string): string[] {
  const prefix = key(dir.endsWith("\\") ? dir : `${dir}\\`);
  const out: string[] = [];
  for (const k of ctx.session.fs.keys()) {
    if (k.startsWith(prefix) && k !== prefix && !k.slice(prefix.length).includes("\\")) {
      out.push(displayPath(ctx.deviceId, k));
    }
  }
  return out.sort((a, b) => {
    const da = nodeAt(ctx, a)!.dir;
    const db = nodeAt(ctx, b)!.dir;
    return da === db ? a.localeCompare(b) : da ? -1 : 1;
  });
}

const fmtDate = (t: number) => {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}     ${p(d.getHours())}:${p(d.getMinutes())}`;
};

// ---------------------------------------------------------------------------
// Cmdlet
// ---------------------------------------------------------------------------

type Cmdlet = {
  name: string;
  aliases?: string[];
  synopsis: string;
  syntax: string;
  run: (ctx: Ctx, args: Args, input: Obj[]) => Output;
};

const CMDLETS: Cmdlet[] = [];
function def(c: Cmdlet) {
  CMDLETS.push(c);
}

// ---- Rete: indirizzi e schede ----

def({
  name: "Get-NetAdapter",
  synopsis: "Elenca le schede di rete con stato, MAC e velocità.",
  syntax: "Get-NetAdapter [[-Name] <nome>]",
  run(ctx, args) {
    const d = me(ctx);
    const name = param(args, ["Name"], 0);
    const list = name ? [pickIface(ctx, { named: new Map([["name", name]]), positional: [] })] : nics(d);
    return {
      objects: list.map((i) => ({
        Name: i.name,
        InterfaceDescription: i.media === "wireless" ? "NetLab Wireless Adapter" : "NetLab Ethernet Adapter",
        ifIndex: ifIndex(d, i),
        Status: adapterStatus(ctx.state, d, i),
        MacAddress: macDash(i.mac),
        LinkSpeed: linkSpeed(i),
        MediaConnectionState: i.connectedLinkId ? "Connected" : "Disconnected",
        __view: "table",
        __table: ["Name", "InterfaceDescription", "ifIndex", "Status", "MacAddress", "LinkSpeed"],
      })),
    };
  },
});

for (const [verb, enabled] of [
  ["Enable", true],
  ["Disable", false],
] as const) {
  def({
    name: `${verb}-NetAdapter`,
    synopsis: enabled ? "Attiva una scheda di rete." : "Disattiva una scheda di rete (come shutdown).",
    syntax: `${verb}-NetAdapter [-Name] <nome> [-Confirm:$false]`,
    run(ctx, args) {
      const iface = pickIface(ctx, args, true, 0);
      setState(ctx, updateIface(ctx.state, ctx.deviceId, iface.id, { enabled }));
      return { objects: [] };
    },
  });
}

def({
  name: "Restart-NetAdapter",
  synopsis: "Disattiva e riattiva la scheda; se è in DHCP chiede di nuovo l’indirizzo.",
  syntax: "Restart-NetAdapter [-Name] <nome>",
  run(ctx, args) {
    const iface = pickIface(ctx, args, true, 0);
    setState(ctx, updateIface(ctx.state, ctx.deviceId, iface.id, { enabled: true }));
    if (iface.dhcpClient) {
      const r = requestDhcp(ctx.state, ctx.deviceId, iface.id);
      setState(ctx, r.state);
    }
    return { objects: [] };
  },
});

function ipObjects(ctx: Ctx, args: Args): Obj[] {
  const d = me(ctx);
  const only = param(args, ["InterfaceAlias", "Alias"]) ? [pickIface(ctx, args)] : nics(d);
  const ipFilter = param(args, ["IPAddress"]);
  const out: Obj[] = [];
  for (const i of only) {
    if (!i.ip || !i.mask) continue;
    if (ipFilter && i.ip !== ipFilter) continue;
    out.push({
      IPAddress: i.ip,
      InterfaceIndex: ifIndex(d, i),
      InterfaceAlias: i.name,
      AddressFamily: "IPv4",
      Type: "Unicast",
      PrefixLength: maskToCidr(i.mask) ?? 0,
      PrefixOrigin: i.dhcpClient ? "Dhcp" : "Manual",
      SuffixOrigin: i.dhcpClient ? "Dhcp" : "Manual",
      AddressState: "Preferred",
      ValidLifetime: i.dhcpClient ? "23:59:59" : "Infinite ([TimeSpan]::MaxValue)",
      PreferredLifetime: i.dhcpClient ? "23:59:59" : "Infinite ([TimeSpan]::MaxValue)",
      SkipAsSource: false,
      PolicyStore: "ActiveStore",
      __view: "list",
      __table: ["IPAddress", "InterfaceAlias", "PrefixLength", "PrefixOrigin", "AddressState"],
    });
  }
  if (!param(args, ["InterfaceAlias", "Alias"]) && !ipFilter) {
    out.push({
      IPAddress: "127.0.0.1",
      InterfaceIndex: 1,
      InterfaceAlias: "Loopback Pseudo-Interface 1",
      AddressFamily: "IPv4",
      Type: "Unicast",
      PrefixLength: 8,
      PrefixOrigin: "WellKnown",
      SuffixOrigin: "WellKnown",
      AddressState: "Preferred",
      ValidLifetime: "Infinite ([TimeSpan]::MaxValue)",
      PreferredLifetime: "Infinite ([TimeSpan]::MaxValue)",
      SkipAsSource: false,
      PolicyStore: "ActiveStore",
      __view: "list",
      __table: ["IPAddress", "InterfaceAlias", "PrefixLength", "PrefixOrigin", "AddressState"],
    });
  }
  return out;
}

def({
  name: "Get-NetIPAddress",
  synopsis: "Mostra gli indirizzi IP configurati (con prefisso e origine Manual/Dhcp).",
  syntax: "Get-NetIPAddress [-AddressFamily IPv4] [-InterfaceAlias <nome>] [-IPAddress <ip>]",
  run(ctx, args) {
    const fam = param(args, ["AddressFamily"]);
    if (fam && /ipv6/i.test(fam)) return { objects: [] };
    return { objects: ipObjects(ctx, args) };
  },
});

def({
  name: "New-NetIPAddress",
  synopsis: "Assegna un IP statico a una scheda (opzionale il gateway).",
  syntax:
    "New-NetIPAddress -InterfaceAlias <nome> -IPAddress <ip> -PrefixLength <0-32> [-DefaultGateway <ip>]",
  run(ctx, args) {
    const iface = pickIface(ctx, args, !param(args, ["InterfaceIndex", "ifIndex"]));
    const ip = param(args, ["IPAddress"]);
    const prefix = Number(param(args, ["PrefixLength"]) ?? "24");
    const gw = param(args, ["DefaultGateway"]);
    if (!ip || !isValidIp(ip)) throw new PsError(`Indirizzo IP non valido: ${ip ?? "(mancante)"}`, "InvalidArgument");
    const mask = prefixToMask(prefix);
    if (!mask) throw new PsError(`PrefixLength non valido: ${prefix}`, "InvalidArgument");
    if (gw && !isValidIp(gw)) throw new PsError(`Gateway non valido: ${gw}`, "InvalidArgument");
    if (iface.ip && !iface.dhcpClient) {
      throw new PsError(
        `L'oggetto esiste già: ${iface.name} ha già l'indirizzo ${iface.ip}. Usa Set-NetIPAddress oppure prima Remove-NetIPAddress.`,
        "ResourceExists",
        "Windows System Error 87,New-NetIPAddress",
      );
    }
    if (gw && iface.gateway && iface.gateway !== gw) {
      throw new PsError(
        `Esiste già una rotta predefinita (${iface.gateway}). Rimuovila con Remove-NetRoute -DestinationPrefix 0.0.0.0/0.`,
        "ResourceExists",
      );
    }
    setState(
      ctx,
      updateIface(ctx.state, ctx.deviceId, iface.id, {
        ip,
        mask,
        gateway: gw ?? (iface.dhcpClient ? null : iface.gateway),
        dhcpClient: false,
      }),
    );
    return { objects: ipObjects(ctx, { named: new Map([["interfacealias", iface.name]]), positional: [] }) };
  },
});

def({
  name: "Set-NetIPAddress",
  synopsis: "Modifica IP o prefisso di un indirizzo già presente.",
  syntax: "Set-NetIPAddress -InterfaceAlias <nome> [-IPAddress <ip>] [-PrefixLength <n>]",
  run(ctx, args) {
    const iface = pickIface(ctx, args, true);
    if (!iface.ip) throw new PsError(`${iface.name} non ha un indirizzo: usa New-NetIPAddress.`, "ObjectNotFound");
    const ip = param(args, ["IPAddress"]) ?? iface.ip;
    const pfx = param(args, ["PrefixLength"]);
    const mask = pfx !== undefined ? prefixToMask(Number(pfx)) : iface.mask;
    if (!isValidIp(ip) || !mask) throw new PsError("Valori non validi.", "InvalidArgument");
    setState(ctx, updateIface(ctx.state, ctx.deviceId, iface.id, { ip, mask, dhcpClient: false }));
    return { objects: [] };
  },
});

def({
  name: "Remove-NetIPAddress",
  synopsis: "Rimuove l’indirizzo IP di una scheda.",
  syntax: "Remove-NetIPAddress -InterfaceAlias <nome> [-IPAddress <ip>] [-Confirm:$false]",
  run(ctx, args) {
    const ipArg = param(args, ["IPAddress"]);
    const d = me(ctx);
    const iface = ipArg
      ? nics(d).find((i) => i.ip === ipArg)
      : pickIface(ctx, args, true);
    if (!iface?.ip) throw new PsError(`Nessun indirizzo ${ipArg ?? ""} da rimuovere.`, "ObjectNotFound");
    setState(ctx, updateIface(ctx.state, ctx.deviceId, iface.id, { ip: null, mask: null, dhcpClient: false }));
    return { objects: [] };
  },
});

def({
  name: "Set-NetIPInterface",
  synopsis: "Attiva o disattiva il DHCP su una scheda.",
  syntax: "Set-NetIPInterface -InterfaceAlias <nome> -Dhcp Enabled|Disabled",
  run(ctx, args) {
    const iface = pickIface(ctx, args, true);
    const dhcp = param(args, ["Dhcp"]);
    if (!dhcp) throw new PsError("Specifica -Dhcp Enabled oppure -Dhcp Disabled.", "InvalidArgument");
    if (/^enabled$/i.test(dhcp)) {
      // passando al DHCP l’indirizzo statico viene tolto
      setState(
        ctx,
        updateIface(ctx.state, ctx.deviceId, iface.id, { dhcpClient: true, ip: null, mask: null, gateway: null }),
      );
      const r = requestDhcp(ctx.state, ctx.deviceId, iface.id);
      setState(ctx, r.state);
      return { objects: [], warn: r.ok ? [] : [`DHCP: ${r.message}`] };
    }
    setState(ctx, updateIface(ctx.state, ctx.deviceId, iface.id, { dhcpClient: false }));
    return { objects: [] };
  },
});

def({
  name: "Get-NetIPInterface",
  synopsis: "Mostra per ogni scheda se il DHCP è attivo e lo stato di connessione.",
  syntax: "Get-NetIPInterface [-InterfaceAlias <nome>] [-AddressFamily IPv4]",
  run(ctx, args) {
    const d = me(ctx);
    const list = param(args, ["InterfaceAlias", "Alias"]) ? [pickIface(ctx, args)] : nics(d);
    return {
      objects: list.map((i) => ({
        ifIndex: ifIndex(d, i),
        InterfaceAlias: i.name,
        AddressFamily: "IPv4",
        NlMtu: 1500,
        InterfaceMetric: i.media === "wireless" ? 35 : 25,
        Dhcp: i.dhcpClient ? "Enabled" : "Disabled",
        ConnectionState: adapterStatus(ctx.state, d, i) === "Up" ? "Connected" : "Disconnected",
        PolicyStore: "ActiveStore",
        __view: "table",
        __table: ["ifIndex", "InterfaceAlias", "AddressFamily", "NlMtu", "InterfaceMetric", "Dhcp", "ConnectionState"],
      })),
    };
  },
});

def({
  name: "Get-NetIPConfiguration",
  aliases: ["gip"],
  synopsis: "Riepilogo per scheda: IP, gateway e DNS (come ipconfig).",
  syntax: "Get-NetIPConfiguration [-InterfaceAlias <nome>] [-Detailed] [-All]",
  run(ctx, args) {
    const d = me(ctx);
    const all = flag(args, ["All"]);
    const list = param(args, ["InterfaceAlias", "Alias"])
      ? [pickIface(ctx, args)]
      : nics(d).filter((i) => all || adapterStatus(ctx.state, d, i) !== "Disabled");
    const detailed = flag(args, ["Detailed"]);
    return {
      objects: list.map((i) => {
        const o: Obj = {
          InterfaceAlias: i.name,
          InterfaceIndex: ifIndex(d, i),
          InterfaceDescription: i.media === "wireless" ? "NetLab Wireless Adapter" : "NetLab Ethernet Adapter",
        };
        if (detailed) {
          o.NetAdapter_LinkLayerAddress = macDash(i.mac);
          o.NetAdapter_Status = adapterStatus(ctx.state, d, i);
        }
        o["NetProfile.Name"] = i.ip ? "Rete" : "";
        o.IPv4Address = i.ip ?? "";
        if (detailed) o.IPv4Address = i.ip ? `${i.ip}/${maskToCidr(i.mask ?? "") ?? ""}` : "";
        o.IPv4DefaultGateway = i.gateway ?? "";
        o.DNSServer = i.dnsServers?.length ? i.dnsServers : "";
        if (detailed) o.DhcpEnabled = i.dhcpClient ? "True" : "False";
        o.__view = "list";
        return o;
      }),
    };
  },
});

// ---- Routing e vicini ----

def({
  name: "Get-NetRoute",
  synopsis: "Tabella di routing IPv4 (reti collegate, rotta predefinita, loopback).",
  syntax: "Get-NetRoute [-DestinationPrefix <prefisso>] [-AddressFamily IPv4]",
  run(ctx, args) {
    const d = me(ctx);
    const rows: Obj[] = [];
    const row = (idx: number, prefix: string, hop: string, metric: number) =>
      rows.push({
        ifIndex: idx,
        DestinationPrefix: prefix,
        NextHop: hop,
        RouteMetric: metric,
        ifMetric: 25,
        PolicyStore: "ActiveStore",
        __view: "table",
      });
    for (const i of nics(d)) {
      if (!i.ip || !i.mask) continue;
      const idx = ifIndex(d, i);
      const ip = parseIp(i.ip)!;
      const mask = parseMask(i.mask)!;
      const cidr = maskToCidr(i.mask) ?? 0;
      if (i.gateway) row(idx, "0.0.0.0/0", i.gateway, 0);
      row(idx, `${formatIp((ip & mask) >>> 0)}/${cidr}`, "0.0.0.0", 256);
      row(idx, `${i.ip}/32`, "0.0.0.0", 256);
      row(idx, `${formatIp(((ip & mask) | (~mask >>> 0)) >>> 0)}/32`, "0.0.0.0", 256);
    }
    row(1, "127.0.0.0/8", "0.0.0.0", 256);
    row(1, "127.0.0.1/32", "0.0.0.0", 256);
    row(1, "255.255.255.255/32", "0.0.0.0", 256);
    const prefix = param(args, ["DestinationPrefix"]);
    return { objects: prefix ? rows.filter((r) => r.DestinationPrefix === prefix) : rows };
  },
});

def({
  name: "New-NetRoute",
  synopsis: "Aggiunge una rotta. Sui PC NetLab gestisce la rotta predefinita (gateway).",
  syntax: "New-NetRoute -DestinationPrefix 0.0.0.0/0 -InterfaceAlias <nome> -NextHop <gateway>",
  run(ctx, args) {
    const prefix = param(args, ["DestinationPrefix"]);
    const hop = param(args, ["NextHop"]);
    if (prefix !== "0.0.0.0/0") {
      throw new PsError(
        "In NetLab i PC usano solo la rotta predefinita: usa -DestinationPrefix 0.0.0.0/0 (le altre rotte vanno sui router).",
        "NotImplemented",
      );
    }
    if (!hop || !isValidIp(hop)) throw new PsError("NextHop non valido.", "InvalidArgument");
    const iface = pickIface(ctx, args);
    if (iface.gateway) throw new PsError(`Esiste già la rotta predefinita via ${iface.gateway}.`, "ResourceExists");
    setState(ctx, updateIface(ctx.state, ctx.deviceId, iface.id, { gateway: hop }));
    return { objects: [{ ifIndex: ifIndex(me(ctx), iface), DestinationPrefix: prefix, NextHop: hop, RouteMetric: 0, ifMetric: 25, PolicyStore: "ActiveStore" }] };
  },
});

def({
  name: "Remove-NetRoute",
  synopsis: "Rimuove la rotta predefinita (il gateway) di una scheda.",
  syntax: "Remove-NetRoute -DestinationPrefix 0.0.0.0/0 [-InterfaceAlias <nome>] [-Confirm:$false]",
  run(ctx, args) {
    const prefix = param(args, ["DestinationPrefix"]);
    if (prefix && prefix !== "0.0.0.0/0") {
      throw new PsError("Sui PC NetLab si può rimuovere solo la rotta 0.0.0.0/0.", "NotImplemented");
    }
    const d = me(ctx);
    const targets = param(args, ["InterfaceAlias", "Alias"])
      ? [pickIface(ctx, args)]
      : nics(d).filter((i) => i.gateway);
    if (!targets.length) throw new PsError("Nessuna rotta predefinita da rimuovere.", "ObjectNotFound");
    for (const i of targets) setState(ctx, updateIface(ctx.state, ctx.deviceId, i.id, { gateway: null }));
    return { objects: [] };
  },
});

def({
  name: "Get-NetNeighbor",
  synopsis: "Cache ARP (indirizzi MAC dei vicini imparati con il traffico).",
  syntax: "Get-NetNeighbor [-IPAddress <ip>] [-AddressFamily IPv4]",
  run(ctx, args) {
    const d = me(ctx);
    const ipf = param(args, ["IPAddress"]);
    const rows: Obj[] = (d.arpTable ?? [])
      .filter((e) => !ipf || e.ip === ipf)
      .map((e) => {
        const iface = d.interfaces.find((i) => i.id === e.ifaceId);
        return {
          ifIndex: iface ? ifIndex(d, iface) : 0,
          IPAddress: e.ip,
          LinkLayerAddress: macDash(e.mac),
          State: e.type === "static" ? "Permanent" : "Reachable",
          PolicyStore: "ActiveStore",
        };
      });
    for (const i of nics(d)) {
      if (!i.ip || !i.mask) continue;
      const ip = parseIp(i.ip)!;
      const mask = parseMask(i.mask)!;
      rows.push({
        ifIndex: ifIndex(d, i),
        IPAddress: formatIp(((ip & mask) | (~mask >>> 0)) >>> 0),
        LinkLayerAddress: "FF-FF-FF-FF-FF-FF",
        State: "Permanent",
        PolicyStore: "ActiveStore",
      });
    }
    return { objects: rows };
  },
});

def({
  name: "Remove-NetNeighbor",
  synopsis: "Svuota la cache ARP (come arp -d *).",
  syntax: "Remove-NetNeighbor [-IPAddress <ip>] [-Confirm:$false]",
  run(ctx, args) {
    const d = me(ctx);
    const ipf = param(args, ["IPAddress"]);
    setState(
      ctx,
      updateDevice(ctx.state, ctx.deviceId, {
        arpTable: ipf ? (d.arpTable ?? []).filter((e) => e.ip !== ipf) : [],
      }),
    );
    return { objects: [] };
  },
});

// ---- DNS ----

def({
  name: "Get-DnsClientServerAddress",
  synopsis: "Server DNS configurati su ogni scheda.",
  syntax: "Get-DnsClientServerAddress [-InterfaceAlias <nome>] [-AddressFamily IPv4]",
  run(ctx, args) {
    const d = me(ctx);
    const list = param(args, ["InterfaceAlias", "Alias"]) ? [pickIface(ctx, args)] : nics(d);
    return {
      objects: list.map((i) => ({
        InterfaceAlias: i.name,
        "Interface Index": ifIndex(d, i),
        AddressFamily: "IPv4",
        ServerAddresses: i.dnsServers ?? [],
      })),
    };
  },
});

def({
  name: "Set-DnsClientServerAddress",
  synopsis: "Imposta (o azzera) i server DNS di una scheda.",
  syntax:
    "Set-DnsClientServerAddress -InterfaceAlias <nome> -ServerAddresses <ip>[,<ip>] | -ResetServerAddresses",
  run(ctx, args) {
    const iface = pickIface(ctx, args, true);
    if (flag(args, ["ResetServerAddresses"])) {
      setState(ctx, updateIface(ctx.state, ctx.deviceId, iface.id, { dnsServers: [] }));
      return { objects: [] };
    }
    const list = listValue(param(args, ["ServerAddresses"]));
    if (!list.length) throw new PsError("Specifica -ServerAddresses oppure -ResetServerAddresses.", "InvalidArgument");
    const bad = list.find((x) => !isValidIp(x));
    if (bad) throw new PsError(`Indirizzo DNS non valido: ${bad}`, "InvalidArgument");
    setState(ctx, updateIface(ctx.state, ctx.deviceId, iface.id, { dnsServers: list }));
    return { objects: [] };
  },
});

def({
  name: "Resolve-DnsName",
  synopsis: "Interroga il DNS (record A) usando i server della scheda.",
  syntax: "Resolve-DnsName [-Name] <nome> [-Type A] [-Server <ip>]",
  run(ctx, args) {
    const name = param(args, ["Name"], 0);
    if (!name) throw new PsError("Specifica il nome da risolvere.", "InvalidArgument");
    if (isValidIp(name)) {
      const dev = deviceByIp(ctx.state, name);
      if (!dev) throw new PsError(`${name} : Nome DNS inesistente`, "ResourceUnavailable", "DNS_ERROR_RCODE_NAME_ERROR,Microsoft.DnsClient.Commands.ResolveDnsName");
      return { objects: [{ Name: name.split(".").reverse().join(".") + ".in-addr.arpa", Type: "PTR", TTL: 300, Section: "Answer", NameHost: dev.name }] };
    }
    const ip = resolveTarget(ctx, name);
    if (!ip) {
      throw new PsError(
        `${name} : Nome DNS inesistente`,
        "ResourceUnavailable",
        "DNS_ERROR_RCODE_NAME_ERROR,Microsoft.DnsClient.Commands.ResolveDnsName",
      );
    }
    return { objects: [{ Name: name, Type: "A", TTL: 300, Section: "Answer", IPAddress: ip }] };
  },
});

def({
  name: "Get-DnsClientCache",
  synopsis: "Nomi risolti di recente da questo PC.",
  syntax: "Get-DnsClientCache",
  run(ctx) {
    return {
      objects: ctx.session.dnsCache.map((c) => ({
        Entry: c.name,
        RecordName: c.name,
        RecordType: "A",
        Status: "Success",
        Section: "Answer",
        TimeToLive: c.ttl,
        DataLength: 4,
        Data: c.ip,
        __view: "table",
        __table: ["Entry", "RecordName", "RecordType", "Status", "Section", "TimeToLive", "DataLength", "Data"],
      })),
    };
  },
});

def({
  name: "Clear-DnsClientCache",
  synopsis: "Svuota la cache DNS del PC (come ipconfig /flushdns).",
  syntax: "Clear-DnsClientCache",
  run(ctx) {
    ctx.session.dnsCache = [];
    return { objects: [] };
  },
});

// ---- Prove di connessione ----

def({
  name: "Test-Connection",
  synopsis: "Ping in stile PowerShell (4 richieste ICMP).",
  syntax: "Test-Connection [-ComputerName] <ip|nome> [-Count <n>] [-Quiet]",
  run(ctx, args) {
    const target = param(args, ["ComputerName", "TargetName", "Destination"], 0);
    if (!target) throw new PsError("Specifica -ComputerName.", "InvalidArgument");
    const count = Math.min(10, Math.max(1, Number(param(args, ["Count"]) ?? "4") || 4));
    const ip = resolveTarget(ctx, target);
    const quiet = flag(args, ["Quiet"]);
    if (!ip) {
      if (quiet) return { objects: [scalar(false)] };
      throw new PsError(
        `Verifica della connessione al computer '${target}' non riuscita: Impossibile risolvere il nome host.`,
        "ResourceUnavailable",
        "TestConnectionException,Microsoft.PowerShell.Commands.TestConnectionCommand",
      );
    }
    const { result, state } = runPing(ctx.state, ctx.deviceId, ip, count);
    setState(ctx, state);
    if (quiet) return { objects: [scalar(result.ok)] };
    if (!result.ok) {
      throw new PsError(
        `Verifica della connessione al computer '${target}' non riuscita: Errore dovuto alla mancanza di risorse\n  Motivo (NetLab): ${result.reason ?? "nessuna risposta"}`,
        "ResourceUnavailable",
        "TestConnectionException,Microsoft.PowerShell.Commands.TestConnectionCommand",
      );
    }
    const d = me(ctx);
    const rtt = result.rttMs || 1;
    return {
      objects: Array.from({ length: count }, (_, k) => ({
        Source: d.name,
        Destination: target,
        IPV4Address: ip,
        IPV6Address: "",
        Bytes: 32,
        "Time(ms)": Math.max(0, rtt + (k % 2)),
        __view: "table",
      })),
    };
  },
});

def({
  name: "Test-NetConnection",
  aliases: ["tnc"],
  synopsis: "Prova ping, porta TCP (-Port) o percorso (-TraceRoute) verso un host.",
  syntax:
    "Test-NetConnection [[-ComputerName] <ip|nome>] [-Port <n> | -CommonTCPPort HTTP|RDP|SMB|WINRM] [-TraceRoute] [-InformationLevel Detailed|Quiet]",
  run(ctx, args) {
    const target = param(args, ["ComputerName", "RemoteAddress"], 0) ?? "internetbeacon.msedge.net";
    const level = param(args, ["InformationLevel"]) ?? "";
    const common = param(args, ["CommonTCPPort"]);
    const portRaw = param(args, ["Port", "RemotePort"]) ?? (common ? String(PORT_NAMES[common.toLowerCase()] ?? "") : undefined);
    const port = portRaw ? Number(portRaw) : undefined;
    const trace = flag(args, ["TraceRoute"]);
    const d = me(ctx);
    const warn: string[] = [];
    const ip = resolveTarget(ctx, target);
    if (!ip) {
      warn.push(`AVVISO: Name resolution of ${target} failed`);
      if (/quiet/i.test(level)) return { objects: [scalar(false)], warn };
      return {
        warn,
        objects: [{ ComputerName: target, RemoteAddress: "", InterfaceAlias: "", SourceAddress: "", PingSucceeded: false, __view: "list" }],
      };
    }
    const src = nics(d).find((i) => i.ip && i.connectedLinkId) ?? nics(d).find((i) => i.ip);
    if (port !== undefined) {
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new PsError("Porta non valida.", "InvalidArgument");
      const { result, state } = runPing(ctx.state, ctx.deviceId, ip, 1, { proto: "tcp", port });
      setState(ctx, state);
      const open = result.ok && portOpen(deviceByIp(ctx.state, ip), port);
      if (!open) {
        warn.push(`AVVISO: TCP connect to (${ip} : ${port}) failed`);
        if (!result.ok) warn.push(`AVVISO: Ping to ${ip} failed with status: TimedOut`);
      }
      if (/quiet/i.test(level)) return { objects: [scalar(open)], warn };
      return {
        warn,
        objects: [
          {
            ComputerName: target,
            RemoteAddress: ip,
            RemotePort: port,
            InterfaceAlias: src?.name ?? "",
            SourceAddress: src?.ip ?? "",
            TcpTestSucceeded: open,
            __view: "list",
          },
        ],
      };
    }
    const { result, state } = runPing(ctx.state, ctx.deviceId, ip, 1);
    setState(ctx, state);
    if (!result.ok) warn.push(`AVVISO: Ping to ${ip} failed with status: TimedOut`);
    if (/quiet/i.test(level)) return { objects: [scalar(result.ok)], warn };
    const o: Obj = {
      ComputerName: target,
      RemoteAddress: ip,
      InterfaceAlias: src?.name ?? "",
      SourceAddress: src?.ip ?? "",
      PingSucceeded: result.ok,
      "PingReplyDetails (RTT)": result.ok ? `${result.rttMs || 1} ms` : "0 ms",
      __view: "list",
    };
    if (trace) o.TraceRoute = result.ok ? result.hops.slice(1).map((h) => h.ip) : [];
    if (/detailed/i.test(level)) {
      o.NameResolutionResults = ip;
      o.NetRoute_NextHop = src?.gateway ?? "0.0.0.0";
    }
    if (!result.ok && result.reason) warn.push(`Motivo (NetLab): ${result.reason}`);
    return { objects: [o], warn };
  },
});

def({
  name: "Invoke-WebRequest",
  aliases: ["iwr", "curl", "wget"],
  synopsis: "Scarica una pagina dal server web (HTTP) e mostra codice e contenuto.",
  syntax: "Invoke-WebRequest [-Uri] <http://host/pagina> [-UseBasicParsing]",
  run(ctx, args) {
    const raw = param(args, ["Uri"], 0);
    if (!raw) throw new PsError("Specifica -Uri.", "InvalidArgument");
    const clean = raw.replace(/^https?:\/\//i, "").replace(/\/$/, "");
    const host = clean.split("/")[0]!;
    const path = clean.includes("/") ? clean.slice(host.length + 1) : undefined;
    const ip = resolveTarget(ctx, host);
    if (!ip) throw new PsError(`Impossibile risolvere il nome remoto: '${host}'`, "InvalidOperation", "WebCmdletWebResponseException");
    const { result, state } = runPing(ctx.state, ctx.deviceId, ip, 1, { proto: "tcp", port: 80 });
    setState(ctx, state);
    if (!result.ok) {
      throw new PsError(
        `Impossibile connettersi al server remoto\n  Motivo (NetLab): ${result.reason ?? "nessuna risposta"}`,
        "InvalidOperation",
        "WebCmdletWebResponseException,Microsoft.PowerShell.Commands.InvokeWebRequestCommand",
      );
    }
    const page = fetchHttp(ctx.state, ctx.deviceId, ip, { reachable: true, path });
    if (!page.ok) {
      throw new PsError(
        `Il server remoto ha restituito un errore: ${page.output.split("\n")[0]}`,
        "InvalidOperation",
        "WebCmdletWebResponseException,Microsoft.PowerShell.Commands.InvokeWebRequestCommand",
      );
    }
    const content = page.output;
    return {
      objects: [
        {
          StatusCode: 200,
          StatusDescription: "OK",
          Content: content.length > 120 ? `${content.slice(0, 117)}...` : content,
          RawContent: `HTTP/1.1 200 OK\r\nServer: NetLab-HTTP\r\nContent-Type: text/html\r\n\r\n${content.slice(0, 60)}...`,
          Headers: ["[Server, NetLab-HTTP]", "[Content-Type, text/html]"],
          RawContentLength: content.length,
          __full: content,
          __view: "list",
          __list: ["StatusCode", "StatusDescription", "Content", "RawContent", "Headers", "RawContentLength"],
        },
      ],
    };
  },
});

def({
  name: "Invoke-RestMethod",
  aliases: ["irm"],
  synopsis: "Come Invoke-WebRequest ma restituisce solo il contenuto.",
  syntax: "Invoke-RestMethod [-Uri] <http://host/pagina>",
  run(ctx, args, input) {
    const r = byName("Invoke-WebRequest")!.run(ctx, args, input);
    return { text: String(r.objects?.[0]?.__full ?? "") };
  },
});

def({
  name: "Get-NetTCPConnection",
  synopsis: "Porte TCP in ascolto su questo dispositivo (servizi attivi).",
  syntax: "Get-NetTCPConnection [-State Listen] [-LocalPort <n>]",
  run(ctx, args) {
    const d = me(ctx);
    const ports = [135, 445];
    for (const p of [21, 25, 53, 80, 110, 443]) if (portOpen(d, p)) ports.push(p);
    const lp = param(args, ["LocalPort"]);
    return {
      objects: ports
        .filter((p) => !lp || String(p) === lp)
        .sort((a, b) => a - b)
        .map((p) => ({
          LocalAddress: "0.0.0.0",
          LocalPort: p,
          RemoteAddress: "0.0.0.0",
          RemotePort: 0,
          State: "Listen",
          AppliedSetting: "",
          OwningProcess: p === 135 || p === 445 ? 4 : 1200 + p,
          __view: "table",
        })),
    };
  },
});

def({
  name: "Get-NetConnectionProfile",
  synopsis: "Profilo di rete delle schede collegate.",
  syntax: "Get-NetConnectionProfile",
  run(ctx) {
    const d = me(ctx);
    return {
      objects: nics(d)
        .filter((i) => adapterStatus(ctx.state, d, i) === "Up")
        .map((i) => ({
          Name: "Rete",
          InterfaceAlias: i.name,
          InterfaceIndex: ifIndex(d, i),
          NetworkCategory: "Private",
          IPv4Connectivity: i.gateway ? "Internet" : i.ip ? "LocalNetwork" : "NoTraffic",
          IPv6Connectivity: "NoTraffic",
          __view: "list",
        })),
    };
  },
});

// ---- Firewall ----

function fw(ctx: Ctx) {
  return me(ctx).hostFirewall ?? defaultHostFirewall();
}

def({
  name: "Get-NetFirewallProfile",
  synopsis: "Stato del firewall di Windows (Domain, Private, Public).",
  syntax: "Get-NetFirewallProfile [-Name Domain|Private|Public]",
  run(ctx) {
    const f = fw(ctx);
    return {
      objects: ["Domain", "Private", "Public"].map((n) => ({
        Name: n,
        Enabled: f.enabled,
        DefaultInboundAction: f.defaultDeny ? "Block" : "NotConfigured",
        DefaultOutboundAction: "NotConfigured",
        __table: ["Name", "Enabled", "DefaultInboundAction", "DefaultOutboundAction"],
      })),
    };
  },
});

def({
  name: "Set-NetFirewallProfile",
  synopsis: "Attiva o disattiva il firewall di Windows.",
  syntax: "Set-NetFirewallProfile [-Profile Domain,Public,Private] -Enabled True|False [-DefaultInboundAction Block|Allow]",
  run(ctx, args) {
    const f = fw(ctx);
    const en = param(args, ["Enabled"]);
    const inbound = param(args, ["DefaultInboundAction"]);
    const next = {
      ...f,
      enabled: en === undefined ? f.enabled : /^(\$?true|1)$/i.test(en),
      defaultDeny: inbound === undefined ? f.defaultDeny : /^block$/i.test(inbound),
    };
    setState(ctx, updateDevice(ctx.state, ctx.deviceId, { hostFirewall: next }));
    return { objects: [] };
  },
});

def({
  name: "Get-NetFirewallRule",
  synopsis: "Regole del firewall di Windows.",
  syntax: "Get-NetFirewallRule [-DisplayName <nome>]",
  run(ctx, args) {
    const name = param(args, ["DisplayName", "Name"], 0);
    const rules = fw(ctx).rules.filter((r) => !name || (r.description ?? r.id).toLowerCase().includes(name.toLowerCase().replace(/\*/g, "")));
    return {
      objects: rules.map((r) => ({
        Name: r.id,
        DisplayName: r.description ?? r.id,
        Enabled: r.enabled,
        Direction: r.direction === "in" ? "Inbound" : "Outbound",
        Action: r.action === "allow" ? "Allow" : "Block",
        Protocol: r.proto === "any" ? "Any" : r.proto === "icmp" ? "ICMPv4" : r.proto.toUpperCase(),
        LocalPort: r.port ?? "Any",
        RemoteAddress: r.remoteIp ?? "Any",
        __table: ["DisplayName", "Enabled", "Direction", "Action", "Protocol", "LocalPort"],
      })),
    };
  },
});

def({
  name: "New-NetFirewallRule",
  synopsis: "Crea una regola del firewall (porta, protocollo, azione).",
  syntax:
    "New-NetFirewallRule -DisplayName <nome> -Direction Inbound|Outbound -Action Allow|Block [-Protocol TCP|UDP|ICMPv4|Any] [-LocalPort <n>] [-RemoteAddress <ip>]",
  run(ctx, args) {
    const name = param(args, ["DisplayName", "Name"]);
    if (!name) throw new PsError("Specifica -DisplayName.", "InvalidArgument");
    const dir = (param(args, ["Direction"]) ?? "Inbound").toLowerCase().startsWith("out") ? "out" : "in";
    const action = (param(args, ["Action"]) ?? "Allow").toLowerCase().startsWith("block") ? "deny" : "allow";
    const protoRaw = (param(args, ["Protocol"]) ?? "Any").toLowerCase();
    const proto: HostFirewallRule["proto"] = protoRaw.startsWith("icmp") ? "icmp" : protoRaw === "tcp" ? "tcp" : protoRaw === "udp" ? "udp" : "any";
    const portRaw = param(args, ["LocalPort", "RemotePort"]);
    const port = portRaw && /^\d+$/.test(portRaw) ? Number(portRaw) : undefined;
    const remote = param(args, ["RemoteAddress"]);
    const f = fw(ctx);
    const rule: HostFirewallRule = {
      id: `ps-${Date.now().toString(36)}`,
      enabled: !/false/i.test(param(args, ["Enabled"]) ?? "true"),
      action,
      direction: dir,
      proto,
      ...(port !== undefined ? { port } : {}),
      ...(remote && isValidIp(remote) ? { remoteIp: remote } : {}),
      description: name,
    };
    // Su Windows una regola Block vince sulle Allow: in NetLab la mettiamo in cima
    const rules = action === "deny" ? [rule, ...f.rules] : [...f.rules, rule];
    setState(ctx, updateDevice(ctx.state, ctx.deviceId, { hostFirewall: { ...f, rules } }));
    const warn = f.enabled ? [] : ["AVVISO (NetLab): il firewall è disattivato. Attivalo con Set-NetFirewallProfile -Enabled True."];
    return {
      warn,
      objects: [
        {
          Name: rule.id,
          DisplayName: name,
          Enabled: rule.enabled,
          Direction: dir === "in" ? "Inbound" : "Outbound",
          Action: action === "allow" ? "Allow" : "Block",
          PrimaryStatus: "OK",
          __view: "list",
        },
      ],
    };
  },
});

def({
  name: "Remove-NetFirewallRule",
  synopsis: "Elimina una regola del firewall.",
  syntax: "Remove-NetFirewallRule -DisplayName <nome>",
  run(ctx, args) {
    const name = param(args, ["DisplayName", "Name"], 0);
    if (!name) throw new PsError("Specifica -DisplayName.", "InvalidArgument");
    const f = fw(ctx);
    const keep = f.rules.filter((r) => (r.description ?? r.id).toLowerCase() !== name.toLowerCase() && r.id !== name);
    if (keep.length === f.rules.length) throw new PsError(`Nessuna regola con nome '${name}'.`, "ObjectNotFound");
    setState(ctx, updateDevice(ctx.state, ctx.deviceId, { hostFirewall: { ...f, rules: keep } }));
    return { objects: [] };
  },
});

for (const [verb, en] of [
  ["Enable", true],
  ["Disable", false],
] as const) {
  def({
    name: `${verb}-NetFirewallRule`,
    synopsis: `${en ? "Attiva" : "Disattiva"} una regola del firewall.`,
    syntax: `${verb}-NetFirewallRule -DisplayName <nome>`,
    run(ctx, args) {
      const name = param(args, ["DisplayName", "Name"], 0);
      if (!name) throw new PsError("Specifica -DisplayName.", "InvalidArgument");
      const f = fw(ctx);
      let hit = false;
      const rules = f.rules.map((r) => {
        if ((r.description ?? r.id).toLowerCase() === name.toLowerCase() || r.id === name) {
          hit = true;
          return { ...r, enabled: en };
        }
        return r;
      });
      if (!hit) throw new PsError(`Nessuna regola con nome '${name}'.`, "ObjectNotFound");
      setState(ctx, updateDevice(ctx.state, ctx.deviceId, { hostFirewall: { ...f, rules } }));
      return { objects: [] };
    },
  });
}

// ---- Sistema ----

const SERVICE_MAP: {
  name: string;
  display: string;
  get: (d: Device) => boolean;
  set?: (d: Device, on: boolean) => Partial<Device>;
  serverOnly?: boolean;
}[] = [
  { name: "Dhcp", display: "Client DHCP", get: () => true },
  { name: "Dnscache", display: "Client DNS", get: () => true },
  { name: "LanmanServer", display: "Server", get: () => true },
  { name: "LanmanWorkstation", display: "Workstation", get: () => true },
  {
    name: "MpsSvc",
    display: "Windows Defender Firewall",
    get: (d) => Boolean(d.hostFirewall?.enabled),
    set: (d, on) => ({ hostFirewall: { ...(d.hostFirewall ?? defaultHostFirewall()), enabled: on } }),
  },
  { name: "Spooler", display: "Spooler di stampa", get: () => true },
  { name: "TermService", display: "Servizi Desktop remoto", get: () => true },
  { name: "W32Time", display: "Ora di Windows", get: () => true },
  { name: "WinRM", display: "Gestione remota Windows (WS-Management)", get: () => false },
  ...(
    [
      ["W3SVC", "Servizio Pubblicazione sul Web (IIS)", "http"],
      ["FTPSVC", "Servizio FTP Microsoft", "ftp"],
      ["SMTPSVC", "Protocollo SMTP (posta)", "email"],
      ["DNS", "Server DNS", "dns"],
      ["DHCPServer", "Server DHCP", "dhcp"],
      ["NTP", "Server NTP", "ntp"],
      ["TFTP", "Server TFTP", "tftp"],
      ["Syslog", "Server Syslog", "syslog"],
      ["IAS", "Server dei criteri di rete (AAA/RADIUS)", "aaa"],
    ] as const
  ).map(([name, display, svc]) => ({
    name,
    display,
    serverOnly: true,
    get: (d: Device) => Boolean((d.services?.[svc] as { enabled?: boolean } | undefined)?.enabled),
    set: (d: Device, on: boolean) => {
      const cur = (d.services?.[svc] ?? {}) as Record<string, unknown>;
      return { services: { ...(d.services ?? {}), [svc]: { ...cur, enabled: on } } } as Partial<Device>;
    },
  })),
];

function servicesFor(d: Device) {
  return SERVICE_MAP.filter((s) => !s.serverOnly || d.type === "server" || d.type === "meraki_server");
}

def({
  name: "Get-Service",
  aliases: ["gsv"],
  synopsis: "Elenca i servizi; sul server comprende Web, FTP, DNS, DHCP, posta…",
  syntax: "Get-Service [[-Name] <nome>]",
  run(ctx, args) {
    const d = me(ctx);
    const name = param(args, ["Name", "DisplayName"], 0);
    const re = name ? new RegExp(`^${name.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`, "i") : null;
    const list = servicesFor(d).filter((s) => !re || re.test(s.name) || re.test(s.display));
    if (name && !list.length) {
      throw new PsError(`Impossibile trovare il servizio con nome '${name}'.`, "ObjectNotFound", "NoServiceFoundForGivenName");
    }
    return {
      objects: list.map((s) => ({
        Status: s.get(d) ? "Running" : "Stopped",
        Name: s.name,
        DisplayName: s.display,
      })),
    };
  },
});

for (const [verb, on] of [
  ["Start", true],
  ["Stop", false],
  ["Restart", true],
] as const) {
  def({
    name: `${verb}-Service`,
    synopsis:
      verb === "Stop"
        ? "Ferma un servizio (es. Stop-Service W3SVC spegne il sito web del server)."
        : `${verb === "Start" ? "Avvia" : "Riavvia"} un servizio.`,
    syntax: `${verb}-Service [-Name] <nome>`,
    run(ctx, args) {
      const d = me(ctx);
      const name = param(args, ["Name"], 0);
      if (!name) throw new PsError("Specifica il nome del servizio.", "InvalidArgument");
      const s = servicesFor(d).find((x) => x.name.toLowerCase() === name.toLowerCase());
      if (!s) throw new PsError(`Impossibile trovare il servizio con nome '${name}'.`, "ObjectNotFound", "NoServiceFoundForGivenName");
      if (!s.set) {
        if (!on) throw new PsError(`Il servizio '${s.display} (${s.name})' non può essere arrestato in NetLab.`, "CloseError");
        return { objects: [] };
      }
      setState(ctx, updateDevice(ctx.state, ctx.deviceId, s.set(d, on)));
      return { objects: [] };
    },
  });
}

const PROCESSES = [
  ["System", 4, 0.9],
  ["svchost", 812, 3.2],
  ["svchost", 1044, 1.1],
  ["lsass", 680, 0.4],
  ["explorer", 4320, 12.6],
  ["powershell", 6120, 1.8],
  ["spoolsv", 2280, 0.3],
  ["msedge", 7012, 25.4],
] as const;

def({
  name: "Get-Process",
  aliases: ["ps", "gps"],
  synopsis: "Elenca i processi in esecuzione.",
  syntax: "Get-Process [[-Name] <nome>]",
  run(ctx, args) {
    const name = param(args, ["Name"], 0)?.toLowerCase();
    const list = PROCESSES.filter(([n, id]) => !ctx.session.killed.has(String(id)) && (!name || n === name || name.replace(/\*/g, "") === "" || n.startsWith(name.replace(/\*/g, ""))));
    if (name && !list.length) {
      throw new PsError(`Impossibile trovare un processo con nome "${name}".`, "ObjectNotFound", "NoProcessFoundForGivenName");
    }
    return {
      objects: list.map(([n, id, cpu]) => ({
        Handles: 200 + ((id * 7) % 900),
        "NPM(K)": 10 + (id % 40),
        "PM(K)": 2000 + ((id * 13) % 90000),
        "WS(K)": 4000 + ((id * 17) % 120000),
        "CPU(s)": cpu,
        Id: id,
        SI: id === 4 ? 0 : 1,
        ProcessName: n,
        __view: "table",
      })),
    };
  },
});

def({
  name: "Stop-Process",
  aliases: ["kill", "spps"],
  synopsis: "Termina un processo per nome o Id.",
  syntax: "Stop-Process [-Name <nome> | -Id <n>]",
  run(ctx, args) {
    const id = param(args, ["Id"], 0);
    const name = param(args, ["Name"])?.toLowerCase();
    const hits = PROCESSES.filter(([n, pid]) => String(pid) === id || n === name);
    if (!hits.length) throw new PsError("Processo non trovato.", "ObjectNotFound");
    if (hits.some(([n]) => n === "System" || n === "lsass")) {
      throw new PsError("Impossibile arrestare il processo: accesso negato.", "CloseError");
    }
    for (const [, pid] of hits) ctx.session.killed.add(String(pid));
    return { objects: [] };
  },
});

def({
  name: "Get-ComputerInfo",
  synopsis: "Informazioni sul computer e sul sistema operativo.",
  syntax: "Get-ComputerInfo",
  run(ctx) {
    const d = me(ctx);
    const server = d.type === "server" || d.type === "meraki_server";
    return {
      objects: [
        {
          CsName: d.name,
          CsDomain: "WORKGROUP",
          WindowsProductName: server ? "Windows Server 2022 Standard" : "Windows 10 Pro",
          WindowsVersion: server ? "2009" : "22H2",
          OsArchitecture: "64 bit",
          OsLanguage: "it-IT",
          CsNumberOfLogicalProcessors: 4,
          CsTotalPhysicalMemory: 8589934592,
          OsLastBootUpTime: new Date(Date.now() - 3_600_000).toLocaleString("it-IT"),
          __view: "list",
        },
      ],
    };
  },
});

def({
  name: "Rename-Computer",
  synopsis: "Cambia il nome del dispositivo nel lab.",
  syntax: "Rename-Computer -NewName <nome> [-Restart]",
  run(ctx, args) {
    const name = param(args, ["NewName"], 0);
    if (!name || !/^[A-Za-z0-9-]{1,15}$/.test(name)) {
      throw new PsError("Nome non valido: massimo 15 caratteri tra lettere, numeri e trattino.", "InvalidArgument");
    }
    if (ctx.state.devices.some((x) => x.id !== ctx.deviceId && x.name.toLowerCase() === name.toLowerCase())) {
      throw new PsError(`Nel lab esiste già un dispositivo chiamato ${name}.`, "ResourceExists");
    }
    setState(ctx, updateDevice(ctx.state, ctx.deviceId, { name }));
    return { objects: [], warn: flag(args, ["Restart"]) ? [] : ["AVVISO: Le modifiche avranno effetto dopo il riavvio del computer."] };
  },
});

def({
  name: "Restart-Computer",
  synopsis: "Riavvia il dispositivo (le schede in DHCP chiedono di nuovo l’indirizzo).",
  syntax: "Restart-Computer [-Force]",
  run(ctx) {
    setState(ctx, setDevicePower(ctx.state, ctx.deviceId, false));
    setState(ctx, setDevicePower(ctx.state, ctx.deviceId, true));
    for (const i of nics(me(ctx))) {
      if (i.dhcpClient && i.connectedLinkId) setState(ctx, requestDhcp(ctx.state, ctx.deviceId, i.id).state);
    }
    ctx.session.dnsCache = [];
    return { text: "Riavvio completato." };
  },
});

def({
  name: "Stop-Computer",
  synopsis: "Spegne il dispositivo (riaccendilo dalla scheda Physical).",
  syntax: "Stop-Computer [-Force]",
  run(ctx) {
    setState(ctx, setDevicePower(ctx.state, ctx.deviceId, false));
    return { text: "Arresto in corso… Il dispositivo è spento: riaccendilo da Physical → Accendi." };
  },
});

def({
  name: "Get-Date",
  synopsis: "Data e ora correnti.",
  syntax: "Get-Date [-Format <formato>]",
  run(ctx) {
    const d = me(ctx);
    const t = d.clockIso ? new Date(d.clockIso) : new Date();
    return {
      text: t.toLocaleString("it-IT", { weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" }),
    };
  },
});

def({
  name: "Get-Host",
  synopsis: "Versione della console di PowerShell.",
  syntax: "Get-Host",
  run() {
    return {
      objects: [
        { Name: "ConsoleHost", Version: "5.1.19041.4648", InstanceId: "6c2a5f1e-netlab", UI: "System.Management.Automation.Internal.Host.InternalHostUserInterface", CurrentCulture: "it-IT", CurrentUICulture: "it-IT", __view: "list" },
      ],
    };
  },
});

def({
  name: "Write-Output",
  aliases: ["echo", "write"],
  synopsis: "Scrive un valore in uscita.",
  syntax: "Write-Output <testo>",
  run(ctx, args) {
    return { text: args.positional.map((p) => expandString(ctx, unquote(p))).join(" ") };
  },
});

def({
  name: "Write-Host",
  synopsis: "Scrive un testo sulla console.",
  syntax: "Write-Host <testo> [-ForegroundColor <colore>]",
  run(ctx, args) {
    return { text: args.positional.map((p) => expandString(ctx, unquote(p))).join(" ") };
  },
});

def({
  name: "Clear-Host",
  aliases: ["cls", "clear"],
  synopsis: "Pulisce lo schermo.",
  syntax: "Clear-Host",
  run() {
    return { clear: true };
  },
});

def({
  name: "Get-History",
  aliases: ["h", "history", "ghy"],
  synopsis: "Comandi eseguiti in questa sessione.",
  syntax: "Get-History",
  run(ctx) {
    return {
      objects: ctx.session.history.map((c, i) => ({ Id: i + 1, CommandLine: c })),
    };
  },
});

def({
  name: "Get-Alias",
  aliases: ["gal"],
  synopsis: "Elenca gli alias (es. ls → Get-ChildItem).",
  syntax: "Get-Alias [[-Name] <alias>]",
  run(_ctx, args) {
    const name = param(args, ["Name"], 0)?.toLowerCase();
    const rows: Obj[] = [];
    for (const c of CMDLETS) {
      for (const a of c.aliases ?? []) {
        if (!name || a === name) rows.push({ CommandType: "Alias", Name: `${a} -> ${c.name}`, Version: "", Source: "" });
      }
    }
    return { objects: rows.sort((a, b) => String(a.Name).localeCompare(String(b.Name))) };
  },
});

// ---- File ----

def({
  name: "Get-Location",
  aliases: ["pwd", "gl"],
  synopsis: "Cartella corrente.",
  syntax: "Get-Location",
  run(ctx) {
    return { objects: [{ Path: displayPath(ctx.deviceId, ctx.session.cwd) }] };
  },
});

def({
  name: "Set-Location",
  aliases: ["cd", "sl", "chdir"],
  synopsis: "Cambia cartella.",
  syntax: "Set-Location [-Path] <cartella>",
  run(ctx, args) {
    const p = param(args, ["Path", "LiteralPath"], 0) ?? "~";
    const target = resolvePath(ctx, p);
    const node = nodeAt(ctx, target);
    if (!node?.dir) {
      throw new PsError(
        `Impossibile trovare il percorso '${target}' perché non esiste.`,
        "ObjectNotFound",
        "PathNotFound,Microsoft.PowerShell.Commands.SetLocationCommand",
      );
    }
    ctx.session.cwd = target;
    return { objects: [] };
  },
});

def({
  name: "Get-ChildItem",
  aliases: ["ls", "dir", "gci"],
  synopsis: "Elenca file e cartelle.",
  syntax: "Get-ChildItem [[-Path] <cartella>]",
  run(ctx, args) {
    const dir = resolvePath(ctx, param(args, ["Path", "LiteralPath"], 0));
    const node = nodeAt(ctx, dir);
    if (!node) {
      throw new PsError(`Impossibile trovare il percorso '${dir}' perché non esiste.`, "ObjectNotFound", "PathNotFound,Microsoft.PowerShell.Commands.GetChildItemCommand");
    }
    const items = node.dir ? childrenOf(ctx, dir) : [dir];
    const objs = items.map((p) => {
      const n = nodeAt(ctx, p)!;
      return {
        Mode: n.dir ? "d-----" : "-a----",
        LastWriteTime: fmtDate(n.mtime),
        Length: n.dir ? "" : n.content.length,
        Name: leaf(p),
        FullName: p,
        __dir: displayPath(ctx.deviceId, node.dir ? dir : parentOf(dir)),
        __table: ["Mode", "LastWriteTime", "Length", "Name"],
      };
    });
    return { objects: objs };
  },
});

def({
  name: "New-Item",
  aliases: ["ni"],
  synopsis: "Crea un file o una cartella.",
  syntax: "New-Item [-Path] <percorso> [-ItemType File|Directory] [-Value <testo>]",
  run(ctx, args) {
    const raw = param(args, ["Path"], 0);
    const name = param(args, ["Name"]);
    if (!raw && !name) throw new PsError("Specifica -Path.", "InvalidArgument");
    const path = resolvePath(ctx, name ? `${raw ?? "."}\\${name}` : raw);
    const type = (param(args, ["ItemType", "Type"]) ?? "File").toLowerCase();
    if (nodeAt(ctx, path)) throw new PsError(`Un elemento con il nome specificato ${path} esiste già.`, "ResourceExists", "NewItemIOError");
    if (!nodeAt(ctx, parentOf(path))?.dir) throw new PsError(`Impossibile trovare una parte del percorso '${path}'.`, "ObjectNotFound");
    addNode(ctx, path, type.startsWith("dir"), param(args, ["Value"]) ?? "");
    return byName("Get-ChildItem")!.run(ctx, { named: new Map(), positional: [path] }, []);
  },
});

def({
  name: "mkdir",
  aliases: ["md"],
  synopsis: "Crea una cartella.",
  syntax: "mkdir <nome>",
  run(ctx, args) {
    const p = param(args, ["Path", "Name"], 0);
    if (!p) throw new PsError("Specifica il nome della cartella.", "InvalidArgument");
    return byName("New-Item")!.run(ctx, { named: new Map([["itemtype", "Directory"]]), positional: [p] }, []);
  },
});

def({
  name: "Remove-Item",
  aliases: ["rm", "del", "erase", "rd", "rmdir", "ri"],
  synopsis: "Elimina file o cartelle.",
  syntax: "Remove-Item [-Path] <percorso> [-Recurse]",
  run(ctx, args) {
    const path = resolvePath(ctx, param(args, ["Path", "LiteralPath"], 0));
    const node = nodeAt(ctx, path);
    if (!node) throw new PsError(`Impossibile trovare il percorso '${path}' perché non esiste.`, "ObjectNotFound", "PathNotFound");
    if (/^c:\\(windows|users)?$|^c:\\users\\studente$/i.test(path)) throw new PsError("Accesso negato.", "PermissionDenied");
    const prefix = key(`${path}\\`);
    const kids = [...ctx.session.fs.keys()].filter((k) => k.startsWith(prefix));
    if (node.dir && kids.length && !flag(args, ["Recurse"])) {
      throw new PsError(`L'elemento in ${path} contiene elementi figlio: usa -Recurse.`, "InvalidOperation");
    }
    for (const k of kids) ctx.session.fs.delete(k);
    ctx.session.fs.delete(key(path));
    if (key(ctx.session.cwd).startsWith(key(path))) ctx.session.cwd = parentOf(path);
    return { objects: [] };
  },
});

def({
  name: "Get-Content",
  aliases: ["cat", "type", "gc"],
  synopsis: "Mostra il contenuto di un file.",
  syntax: "Get-Content [-Path] <file>",
  run(ctx, args) {
    const path = resolvePath(ctx, param(args, ["Path", "LiteralPath"], 0));
    const node = nodeAt(ctx, path);
    if (!node || node.dir) throw new PsError(`Impossibile trovare il percorso '${path}' perché non esiste.`, "ObjectNotFound", "PathNotFound,Microsoft.PowerShell.Commands.GetContentCommand");
    return { objects: node.content.split(/\r?\n/).map((l) => scalar(l)) };
  },
});

for (const [name, append] of [
  ["Set-Content", false],
  ["Add-Content", true],
] as const) {
  def({
    name,
    aliases: append ? ["ac"] : [],
    synopsis: append ? "Aggiunge testo in fondo a un file." : "Scrive (sovrascrive) un file.",
    syntax: `${name} [-Path] <file> [-Value] <testo>`,
    run(ctx, args) {
      const path = resolvePath(ctx, param(args, ["Path"], 0));
      const value = param(args, ["Value"], 1) ?? "";
      const node = nodeAt(ctx, path);
      if (node?.dir) throw new PsError(`'${path}' è una cartella.`, "InvalidOperation");
      if (!nodeAt(ctx, parentOf(path))?.dir) throw new PsError(`Impossibile trovare una parte del percorso '${path}'.`, "ObjectNotFound");
      const content = append && node ? `${node.content}${node.content ? "\r\n" : ""}${value}` : value;
      addNode(ctx, path, false, content);
      return { objects: [] };
    },
  });
}

def({
  name: "Copy-Item",
  aliases: ["copy", "cp", "cpi"],
  synopsis: "Copia un file.",
  syntax: "Copy-Item [-Path] <origine> [-Destination] <destinazione>",
  run(ctx, args) {
    const from = resolvePath(ctx, param(args, ["Path"], 0));
    let to = resolvePath(ctx, param(args, ["Destination"], 1));
    const node = nodeAt(ctx, from);
    if (!node || node.dir) throw new PsError(`Impossibile trovare il percorso '${from}' perché non esiste.`, "ObjectNotFound");
    if (nodeAt(ctx, to)?.dir) to = `${to}\\${leaf(from)}`;
    addNode(ctx, to, false, node.content);
    return { objects: [] };
  },
});

def({
  name: "Move-Item",
  aliases: ["move", "mv", "mi"],
  synopsis: "Sposta o rinomina un file.",
  syntax: "Move-Item [-Path] <origine> [-Destination] <destinazione>",
  run(ctx, args) {
    const r = byName("Copy-Item")!.run(ctx, args, []);
    const from = resolvePath(ctx, param(args, ["Path"], 0));
    ctx.session.fs.delete(key(from));
    return r;
  },
});

def({
  name: "Rename-Item",
  aliases: ["ren", "rni"],
  synopsis: "Rinomina un file.",
  syntax: "Rename-Item [-Path] <file> [-NewName] <nome>",
  run(ctx, args) {
    const from = resolvePath(ctx, param(args, ["Path"], 0));
    const nn = param(args, ["NewName"], 1);
    if (!nn) throw new PsError("Specifica -NewName.", "InvalidArgument");
    const node = nodeAt(ctx, from);
    if (!node || node.dir) throw new PsError(`Impossibile trovare il percorso '${from}' perché non esiste.`, "ObjectNotFound");
    ctx.session.fs.delete(key(from));
    addNode(ctx, `${parentOf(from)}\\${nn}`, false, node.content);
    return { objects: [] };
  },
});

def({
  name: "Test-Path",
  synopsis: "True se il percorso esiste.",
  syntax: "Test-Path [-Path] <percorso>",
  run(ctx, args) {
    return { objects: [scalar(Boolean(nodeAt(ctx, resolvePath(ctx, param(args, ["Path"], 0)))))] };
  },
});

// ---- Aiuto ----

def({
  name: "Get-Command",
  aliases: ["gcm"],
  synopsis: "Elenca i comandi disponibili (filtri -Verb, -Noun o con *).",
  syntax: "Get-Command [[-Name] <pattern>] [-Verb <verbo>] [-Noun <nome>]",
  run(_ctx, args) {
    const pattern = param(args, ["Name"], 0);
    const verb = param(args, ["Verb"])?.toLowerCase();
    const noun = param(args, ["Noun"])?.toLowerCase();
    const re = pattern ? new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`, "i") : null;
    const list = CMDLETS.filter((c) => {
      const [v, n] = c.name.toLowerCase().split("-");
      if (verb && v !== verb.replace(/\*/g, "")) return false;
      if (noun && !(n ?? "").includes(noun.replace(/\*/g, ""))) return false;
      if (re && !re.test(c.name)) return false;
      return true;
    });
    return {
      objects: list
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((c) => ({
          CommandType: c.name.includes("-") ? "Cmdlet" : "Function",
          Name: c.name,
          Version: "1.0.0.0",
          Source: /Net|Dns/.test(c.name) ? "NetTCPIP" : "Microsoft.PowerShell.Management",
        })),
    };
  },
});

def({
  name: "Get-Help",
  aliases: ["help", "man"],
  synopsis: "Aiuto su un comando: Get-Help <comando>.",
  syntax: "Get-Help [[-Name] <comando>]",
  run(_ctx, args) {
    const name = param(args, ["Name"], 0);
    if (!name) {
      return {
        text: [
          "",
          "ARGOMENTO",
          "    PowerShell in NetLab",
          "",
          "DESCRIZIONE BREVE",
          "    I cmdlet hanno la forma Verbo-Nome (Get-NetIPAddress). Maiuscole e",
          "    minuscole sono indifferenti; Tab completa i nomi.",
          "",
          "RETE",
          "    Get-NetIPConfiguration (gip)   IP, gateway e DNS di ogni scheda",
          "    Get-NetAdapter                 schede, stato, MAC, velocità",
          "    New-NetIPAddress -InterfaceAlias FastEthernet0 -IPAddress 192.168.1.10 -PrefixLength 24 -DefaultGateway 192.168.1.1",
          "    Set-NetIPInterface -InterfaceAlias FastEthernet0 -Dhcp Enabled",
          "    Set-DnsClientServerAddress -InterfaceAlias FastEthernet0 -ServerAddresses 192.168.1.100",
          "    Test-Connection 192.168.1.1     ping in stile PowerShell",
          "    Test-NetConnection www.lab -Port 80     prova una porta TCP",
          "    Resolve-DnsName www.lab         interroga il DNS",
          "    Get-NetRoute | Get-NetNeighbor  routing e cache ARP",
          "    Invoke-WebRequest http://www.lab",
          "",
          "SISTEMA E FILE",
          "    Get-Service / Stop-Service W3SVC   (sul server: spegne il web)",
          "    Get-ChildItem (ls) · Set-Location (cd) · Get-Content (cat) · New-Item",
          "",
          "PIPELINE",
          "    Get-NetAdapter | Where-Object Status -eq Up | Select-Object Name, MacAddress",
          "    Get-Service | Sort-Object Status | Format-Table",
          "",
          "Anche i comandi classici funzionano: ping, ipconfig, tracert, arp -a, nslookup.",
          "Get-Command elenca tutto · Get-Help <comando> per i dettagli.",
        ].join("\n"),
      };
    }
    const c = byName(name);
    if (!c) {
      throw new PsError(`Get-Help non trova nessun argomento della Guida per "${name}".`, "ResourceUnavailable", "HelpNotFound");
    }
    return {
      text: [
        "",
        "NOME",
        `    ${c.name}`,
        "",
        "SINTASSI",
        `    ${c.syntax}`,
        "",
        "DESCRIZIONE",
        `    ${c.synopsis}`,
        ...(c.aliases?.length ? ["", "ALIAS", `    ${c.aliases.join(", ")}`] : []),
        "",
      ].join("\n"),
    };
  },
});

// ---------------------------------------------------------------------------
// Pipeline: filtri e formattazione
// ---------------------------------------------------------------------------

function compare(left: unknown, op: string, rightRaw: string): boolean {
  const right = /^\$true$/i.test(rightRaw)
    ? true
    : /^\$false$/i.test(rightRaw)
      ? false
      : /^\$null$/i.test(rightRaw)
        ? null
        : unquote(rightRaw);
  const l = left === undefined ? null : left;
  const ls = show(l).toLowerCase();
  const rs = right === null ? "" : show(right).toLowerCase();
  const ln = Number(l);
  const rn = Number(right);
  const numeric = !Number.isNaN(ln) && !Number.isNaN(rn) && ls !== "" && rs !== "";
  switch (op.toLowerCase()) {
    case "-eq":
      return right === null ? l === null || ls === "" : ls === rs;
    case "-ne":
      return right === null ? !(l === null || ls === "") : ls !== rs;
    case "-gt":
      return numeric ? ln > rn : ls > rs;
    case "-lt":
      return numeric ? ln < rn : ls < rs;
    case "-ge":
      return numeric ? ln >= rn : ls >= rs;
    case "-le":
      return numeric ? ln <= rn : ls <= rs;
    case "-like":
    case "-notlike": {
      const re = new RegExp(`^${rs.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i");
      return op.toLowerCase() === "-like" ? re.test(ls) : !re.test(ls);
    }
    case "-match":
      try {
        return new RegExp(rs, "i").test(ls);
      } catch {
        return false;
      }
    default:
      throw new PsError(`Operatore non supportato: ${op}`, "InvalidArgument");
  }
}

function whereFilter(objs: Obj[], argText: string): Obj[] {
  let text = argText.trim();
  if (text.startsWith("{") && text.endsWith("}")) text = text.slice(1, -1).trim();
  // condizioni unite da -and / -or (valutate da sinistra a destra)
  const parts = text.split(/\s+(-and|-or)\s+/i);
  const conds: { join?: string; prop: string; op: string; value: string; not?: boolean }[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const t = tokenize(parts[i]!);
    const join = i > 0 ? parts[i - 1]!.toLowerCase() : undefined;
    const prop = (t[0] ?? "").replace(/^\$_\./, "").replace(/^\$psitem\./i, "");
    if (t.length === 1) {
      conds.push({ join, prop, op: "-ne", value: "$null" });
      continue;
    }
    conds.push({ join, prop, op: t[1] ?? "-eq", value: t.slice(2).join(" ") || "$null" });
  }
  return objs.filter((o) => {
    let acc = true;
    conds.forEach((c, i) => {
      const v = c.prop === "$_" ? (o.__value ?? show(o)) : getProp(o, c.prop);
      const r = compare(v, c.op, c.value);
      acc = i === 0 ? r : c.join === "-or" ? acc || r : acc && r;
    });
    return acc;
  });
}

function propsArg(args: Args, names: string[]): string[] {
  const named = param(args, names);
  const raw = named ?? args.positional.join(" ");
  return raw
    .split(",")
    .map((x) => unquote(x.trim()))
    .filter(Boolean);
}

type Stage = (ctx: Ctx, args: Args, input: Obj[], rawArgs: string) => Output;

const PIPE: Record<string, Stage> = {
  "where-object": (_c, _a, input, raw) => ({ objects: whereFilter(input, raw) }),
  "select-object": (_c, args, input) => {
    const first = param(args, ["First"]);
    const last = param(args, ["Last"]);
    const expand = param(args, ["ExpandProperty"]);
    let list = input;
    if (first !== undefined) list = list.slice(0, Number(first));
    if (last !== undefined) list = list.slice(-Number(last));
    if (expand) {
      return {
        objects: list.flatMap((o) => {
          const v = getProp(o, expand);
          return Array.isArray(v) ? v.map((x) => scalar(x)) : [scalar(v)];
        }),
      };
    }
    const props = propsArg(
      { named: new Map([...args.named].filter(([k]) => !["first", "last", "f", "l"].includes(k))), positional: args.positional },
      ["Property"],
    );
    if (!props.length || props[0] === "*") return { objects: list.map((o) => ({ ...o, __view: (o.__view as string) ?? undefined })) };
    return {
      objects: list.map((o) => {
        const out: Obj = {};
        for (const p of props) {
          const k = Object.keys(o).find((x) => x.toLowerCase() === p.toLowerCase()) ?? p;
          out[k] = getProp(o, p);
        }
        if (props.length > 4) out.__view = "list";
        return out;
      }),
    };
  },
  "sort-object": (_c, args, input) => {
    const props = propsArg({ named: new Map([...args.named].filter(([k]) => !k.startsWith("desc"))), positional: args.positional }, ["Property"]);
    const desc = flag(args, ["Descending"]);
    const list = [...input].sort((a, b) => {
      for (const p of props.length ? props : ["__value"]) {
        const x = getProp(a, p) ?? a.__value;
        const y = getProp(b, p) ?? b.__value;
        const nx = Number(x);
        const ny = Number(y);
        const c = !Number.isNaN(nx) && !Number.isNaN(ny) ? nx - ny : show(x).localeCompare(show(y));
        if (c) return desc ? -c : c;
      }
      return 0;
    });
    return { objects: list };
  },
  "measure-object": (_c, args, input) => {
    const prop = param(args, ["Property"], 0);
    const out: Obj = { Count: input.length, Average: "", Sum: "", Maximum: "", Minimum: "", Property: prop ?? "", __view: "list" };
    if (prop) {
      const nums = input.map((o) => Number(getProp(o, prop))).filter((n) => !Number.isNaN(n));
      if (flag(args, ["Sum"]) || flag(args, ["Average"]) || flag(args, ["Maximum"]) || flag(args, ["Minimum"]) || nums.length) {
        out.Sum = nums.reduce((a, b) => a + b, 0);
        out.Average = nums.length ? Math.round((Number(out.Sum) / nums.length) * 100) / 100 : "";
        out.Maximum = nums.length ? Math.max(...nums) : "";
        out.Minimum = nums.length ? Math.min(...nums) : "";
      }
    }
    return { objects: [out] };
  },
  "format-table": (_c, args, input) => {
    const props = propsArg({ named: new Map([...args.named].filter(([k]) => !k.startsWith("auto"))), positional: args.positional }, ["Property"]);
    return { text: formatTable(input, props.length && props[0] !== "*" ? props : props[0] === "*" ? propsOf(input[0] ?? {}) : undefined) };
  },
  "format-list": (_c, args, input) => {
    const props = propsArg(args, ["Property"]);
    return { text: formatList(input, props.length ? props : ["*"]) };
  },
  "select-string": (_c, args, input, raw) => {
    const pattern = param(args, ["Pattern"], 0) ?? unquote(raw);
    const lines = textOf(input).split("\n");
    let re: RegExp;
    try {
      re = new RegExp(pattern, "i");
    } catch {
      re = new RegExp(pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&"), "i");
    }
    return { text: lines.filter((l) => re.test(l)).join("\n") };
  },
  "out-string": (_c, _a, input) => ({ text: textOf(input) }),
  "out-host": (_c, _a, input) => ({ objects: input }),
  "out-null": () => ({ text: "" }),
  "foreach-object": (_c, args, input, raw) => {
    let text = raw.trim();
    if (text.startsWith("{") && text.endsWith("}")) text = text.slice(1, -1).trim();
    const m = /^\$_\.(\w[\w() .-]*)$/.exec(text);
    if (m) return { objects: input.map((o) => scalar(getProp(o, m[1]!))) };
    if (text === "$_") return { objects: input };
    void args;
    throw new PsError("ForEach-Object in NetLab supporta solo { $_.Proprietà }.", "NotImplemented");
  },
};

const PIPE_ALIASES: Record<string, string> = {
  where: "where-object",
  "?": "where-object",
  select: "select-object",
  sort: "sort-object",
  measure: "measure-object",
  ft: "format-table",
  fl: "format-list",
  sls: "select-string",
  findstr: "select-string",
  "%": "foreach-object",
  foreach: "foreach-object",
  oh: "out-host",
};

/** Testo di oggetti già in uscita (per Select-String / findstr / Out-String). */
function textOf(input: Obj[]): string {
  if (input.length && input.every((o) => "__text" in o)) return input.map((o) => String(o.__text)).join("\n");
  return render({ objects: input });
}

// ---------------------------------------------------------------------------
// Esecuzione
// ---------------------------------------------------------------------------

function byName(name: string): Cmdlet | undefined {
  const n = name.toLowerCase();
  return CMDLETS.find((c) => c.name.toLowerCase() === n || c.aliases?.includes(n));
}

/** Eseguibili di Windows che PowerShell lancia così come sono. */
const NATIVE = new Set([
  "ping",
  "ipconfig",
  "tracert",
  "arp",
  "nslookup",
  "netstat",
  "route",
  "hostname",
  "ftp",
  "print",
  "lpr",
  "http",
  "ntp",
  "w32tm",
  "getmac",
  "telnet",
  "ssh",
]);

function expandString(ctx: Ctx, s: string): string {
  return s.replace(/\$env:(\w+)/gi, (_m, v: string) => envVar(ctx, v) ?? "").replace(/\$(\w+)/g, (m, v: string) => {
    const val = ctx.session.vars.get(v.toLowerCase());
    return val === undefined ? m : show(val);
  });
}

function envVar(ctx: Ctx, name: string): string | undefined {
  const d = getDevice(ctx.state, ctx.deviceId);
  const map: Record<string, string> = {
    computername: d?.name ?? "",
    username: "Studente",
    userprofile: HOME,
    userdomain: d?.name ?? "",
    os: "Windows_NT",
    windir: "C:\\Windows",
    systemroot: "C:\\Windows",
    homedrive: "C:",
    path: "C:\\Windows\\system32;C:\\Windows;C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\",
  };
  return map[name.toLowerCase()];
}

function evalVariable(ctx: Ctx, expr: string): Output | null {
  const t = expr.trim();
  if (/^\$psversiontable$/i.test(t)) {
    return {
      objects: [
        ["PSVersion", "5.1.19041.4648"],
        ["PSEdition", "Desktop"],
        ["PSCompatibleVersions", "{1.0, 2.0, 3.0, 4.0...}"],
        ["BuildVersion", "10.0.19041.4648"],
        ["CLRVersion", "4.0.30319.42000"],
        ["WSManStackVersion", "3.0"],
        ["PSRemotingProtocolVersion", "2.3"],
        ["SerializationVersion", "1.1.0.1"],
      ].map(([Name, Value]) => ({ Name, Value })),
    };
  }
  const env = /^\$env:(\w+)$/i.exec(t);
  if (env) return { text: envVar(ctx, env[1]!) ?? "" };
  if (/^\$true$/i.test(t)) return { objects: [scalar(true)] };
  if (/^\$false$/i.test(t)) return { objects: [scalar(false)] };
  if (/^\$null$/i.test(t)) return { text: "" };
  if (/^\$pwd$/i.test(t)) return { objects: [{ Path: displayPath(ctx.deviceId, ctx.session.cwd) }] };
  if (/^\$home$/i.test(t)) return { text: HOME };
  const m = /^\$(\w+)(?:\.(\w+))?$/.exec(t);
  if (m) {
    const v = ctx.session.vars.get(m[1]!.toLowerCase());
    if (v === undefined) return { text: "" };
    const objs = (Array.isArray(v) ? v : [v]) as Obj[];
    if (m[2]) {
      const vals = objs.map((o) => (typeof o === "object" && o ? getProp(o, m[2]!) : undefined));
      if (m[2].toLowerCase() === "count") return { objects: [scalar(objs.length)] };
      return { objects: vals.map((x) => scalar(x)) };
    }
    return { objects: objs.map((o) => (typeof o === "object" && o ? o : scalar(o))) };
  }
  return null;
}

function runPipeline(ctx: Ctx, text: string): Output {
  const stages = splitOutside(text, "|").filter(Boolean);
  let current: Output = { objects: [] };
  const warn: string[] = [];
  stages.forEach((stage, idx) => {
    const tokens = tokenize(stage);
    const head = (tokens[0] ?? "").toLowerCase();
    const rest = stage.slice(stage.indexOf(tokens[0] ?? "") + (tokens[0] ?? "").length).trim();
    const args = parseArgs(tokens.slice(1));
    if (idx === 0) {
      // (comando).Proprietà  oppure  (comando)
      const sub = /^\((.+)\)(?:\.(\w+))?$/.exec(stage.trim());
      if (sub) {
        const inner = runPipeline(ctx, sub[1]!);
        if (inner.warn?.length) warn.push(...inner.warn);
        const objs = inner.objects ?? [];
        if (!sub[2]) {
          current = inner;
          return;
        }
        if (sub[2].toLowerCase() === "count") {
          current = { objects: [scalar(objs.length)] };
          return;
        }
        current = {
          objects: objs.flatMap((o) => {
            const v = getProp(o, sub[2]!);
            return Array.isArray(v) ? v.map((x) => scalar(x)) : [scalar(v)];
          }),
        };
        return;
      }
      const v = head.startsWith("$") ? evalVariable(ctx, stage) : null;
      if (v) {
        current = v;
        return;
      }
      if (/^['"].*['"]$/.test(stage) || /^-?\d+(\.\d+)?$/.test(stage)) {
        current = { objects: [scalar(/^-?\d/.test(stage) ? Number(stage) : expandString(ctx, unquote(stage)))] };
        return;
      }
      if (NATIVE.has(head.replace(/\.exe$/, ""))) {
        const native = head.replace(/\.exe$/, "");
        let line = stage.replace(/^\S+/, native);
        if (native === "getmac") {
          const d = me(ctx);
          current = {
            text: [
              "",
              "Indirizzo fisico    Nome trasporto",
              "=================== ==========================================================",
              ...nics(d).map((i) => `${macDash(i.mac).padEnd(19)} ${i.ip ? `\\Device\\Tcpip_{${i.name}}` : "Supporto disconnesso"}`),
            ].join("\n"),
          };
          return;
        }
        if (native === "tracert") line = stage.replace(/^\S+/, "tracert");
        const r = runPcCommand(line, { state: ctx.state, deviceId: ctx.deviceId, setState: (s) => setState(ctx, s) });
        if (r.clear) {
          current = { clear: true };
          return;
        }
        current = { objects: r.output.split("\n").map((l) => ({ __text: l, __value: l })) };
        return;
      }
      const c = byName(head);
      if (!c) {
        throw Object.assign(
          new PsError(
            `Termine '${tokens[0]}' non riconosciuto come nome di cmdlet, funzione, programma eseguibile o file script. Controllare l'ortografia del nome o verificare che il percorso sia incluso e corretto, quindi riprovare.`,
            `ObjectNotFound: (${tokens[0]}:String) [], CommandNotFoundException`,
            "CommandNotFoundException",
          ),
          { cmd: tokens[0] },
        );
      }
      const out = c.run(ctx, args, []);
      if (out.warn) warn.push(...out.warn);
      current = { ...out, warn: [] };
      return;
    }
    const name = PIPE_ALIASES[head] ?? head;
    const fn = PIPE[name];
    const input: Obj[] =
      current.objects ??
      (current.text !== undefined ? current.text.split("\n").map((l) => ({ __text: l, __value: l })) : []);
    if (!fn) {
      throw Object.assign(
        new PsError(
          `Il comando '${tokens[0]}' non accetta input dalla pipeline in NetLab. Usa Where-Object, Select-Object, Sort-Object, Format-Table, Format-List, Measure-Object o Select-String.`,
          "InvalidArgument",
          "InputObjectNotBound",
        ),
        { cmd: tokens[0] },
      );
    }
    current = fn(ctx, args, input, rest);
  });
  return { ...current, warn: [...warn, ...(current.warn ?? [])] };
}

/** Raggruppa per cartella l’uscita di Get-ChildItem, come la console vera. */
function renderOutput(out: Output): string {
  if (out.text !== undefined) return out.text;
  const objs = out.objects ?? [];
  if (objs.length && objs.every((o) => "__dir" in o) && !objs.some((o) => o.__view === "list")) {
    const dir = String(objs[0]!.__dir);
    return [``, `    Directory: ${dir}`, formatTable(objs)].join("\n");
  }
  if (objs.length && objs.every((o) => "__text" in o)) return objs.map((o) => String(o.__text)).join("\n");
  return render(out);
}

export function runPowerShell(raw: string, base: CommandContext): CommandResult {
  const line = raw.trim();
  const sess = session(base.deviceId);
  if (!line) return { output: "" };
  sess.history.push(line);
  const ctx: Ctx = { ...base, session: sess, line };
  const outputs: string[] = [];
  for (const statement of splitOutside(line, ";").filter(Boolean)) {
    try {
      // assegnazione: $x = …
      const assign = /^\$(\w+)\s*=\s*(.+)$/.exec(statement);
      if (assign) {
        const out = runPipeline(ctx, assign[2]!);
        const value =
          out.objects && out.objects.length === 1 && "__value" in out.objects[0]!
            ? out.objects[0]!.__value
            : out.objects ?? out.text ?? "";
        sess.vars.set(assign[1]!.toLowerCase(), value);
        if (out.warn?.length) outputs.push(out.warn.join("\n"));
        continue;
      }
      const out = runPipeline(ctx, statement);
      if (out.clear) return { output: "", clear: true };
      const body = renderOutput(out);
      const parts = [...(out.warn ?? []), body].filter((x) => x !== "");
      if (parts.length) outputs.push(parts.join("\n"));
    } catch (e) {
      if (e instanceof PsError) {
        const cmd = (e as PsError & { cmd?: string }).cmd ?? tokenize(statement)[0] ?? "";
        outputs.push(formatError(statement, cmd, e));
        break;
      }
      outputs.push(`Errore interno: ${(e as Error).message}`);
      break;
    }
  }
  return { output: outputs.join("\n") };
}

export const PS_COMPLETIONS: string[] = [
  ...new Set([
    ...CMDLETS.map((c) => c.name),
    "Where-Object",
    "Select-Object",
    "Sort-Object",
    "Measure-Object",
    "Format-Table",
    "Format-List",
    "Select-String",
    "Out-String",
    "ForEach-Object",
    "-InterfaceAlias",
    "-IPAddress",
    "-PrefixLength",
    "-DefaultGateway",
    "-ServerAddresses",
    "-ComputerName",
    "-Port",
    "-Count",
    "-Quiet",
    "-TraceRoute",
    "-InformationLevel",
    "-AddressFamily",
    "-Dhcp",
    "-Property",
    "-First",
    "-ExpandProperty",
    "-Descending",
    "$PSVersionTable",
    "$env:COMPUTERNAME",
    "ping",
    "ipconfig",
    "ipconfig /all",
    "tracert",
    "arp -a",
    "nslookup",
    "getmac",
  ]),
];
