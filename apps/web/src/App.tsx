import { useEffect, useState } from "react";
import { api, session } from "./api";
import { Login } from "./Login";
import { Inspections } from "./Inspections";
import { PurchaseReturns } from "./PurchaseReturns";
import { Jobs } from "./Jobs";
import { MaterialIssue } from "./MaterialIssue";
import { ProductionOrders } from "./ProductionOrders";
import { StockMoves } from "./StockMoves";
import { JobCost } from "./JobCost";
import { ItemCostTime } from "./ItemCostTime";
import { TallyExport } from "./TallyExport";
import { OwnerDashboard } from "./OwnerDashboard";
import { Masters, MASTER_TABS } from "./Masters";
import { Admin } from "./Admin";
import { Boms } from "./Boms";
import { Inward } from "./Inward";
import { PurchaseOrders } from "./PurchaseOrders";
import { Invoices, Outstanding, Receipts, SalesOrders } from "./Sales";

type Screen = "owner" | "stock-moves" | "inspections" | "inward" | "orders" | "returns" | "jobs" | "material-issue" | "prod-orders" | "job-cost" | "item-cost-time" | "tally-export" | "masters" | "admin" | "boms" | "sales-orders" | "receipts" | "outstanding" | "invoices";

// An open screen. Each open tab stays loaded while it is hidden, so typed entries survive switching.
type Tab = { screen: Screen; masterKey?: string };
const MAX_TABS = 7;
const TABS_KEY = "tforge.tabs";
const ACTIVE_KEY = "tforge.activeTab";

function tabKey(t: Tab): string {
  return t.masterKey ? `masters:${t.masterKey}` : t.screen;
}

// Restores the saved tabs after a page reload. The installed owner app (/?screen=owner) opens the dashboard.
function initialTabs(): { tabs: Tab[]; active: string } {
  let tabs: Tab[] = [];
  let active = "";
  try {
    const parsed = JSON.parse(localStorage.getItem(TABS_KEY) ?? "[]");
    if (Array.isArray(parsed)) tabs = parsed.filter((t) => t && typeof t.screen === "string").slice(-MAX_TABS);
    active = localStorage.getItem(ACTIVE_KEY) ?? "";
  } catch {
    tabs = [];
  }
  if (new URLSearchParams(window.location.search).get("screen") === "owner") {
    if (!tabs.some((t) => tabKey(t) === "owner")) tabs = [...tabs.slice(-(MAX_TABS - 1)), { screen: "owner" }];
    active = "owner";
  }
  if (tabs.length === 0) tabs = [{ screen: "inspections" }];
  if (!tabs.some((t) => tabKey(t) === active)) active = tabKey(tabs[tabs.length - 1]);
  return { tabs, active };
}

export function App() {
  const [signedIn, setSignedIn] = useState(session.token !== null);
  const [init] = useState(initialTabs);
  const [tabs, setTabs] = useState<Tab[]>(init.tabs);
  const [activeKey, setActiveKey] = useState<string>(init.active);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  // Warehouses are hidden for companies that switch them off (Admin → company). Loaded at sign-in.
  const [useWarehouses, setUseWarehouses] = useState(true);
  // The signed-in user's name, shown under Sign out. Loaded at sign-in.
  const [username, setUsername] = useState<string | null>(null);
  // What this user may do, from /auth/me. Screens hide tabs and buttons the user lacks.
  const [perms, setPerms] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!signedIn) return;
    api<{ use_warehouses: boolean }>("GET", "/company").then((c) => setUseWarehouses(c.use_warehouses)).catch(() => setUseWarehouses(true));
    api<{ username: string; permissions: string[] }>("GET", "/auth/me")
      .then((me) => {
        const p = new Set(me.permissions);
        setUsername(me.username);
        setPerms(p);
        // Users without an inspection permission get no Inspections tab, so they do not see its error at sign-in.
        if (!p.has("INSPECTION.CREATE") && !p.has("INSPECTION.POST")) {
          setTabs((prev) => prev.filter((t) => t.screen !== "inspections"));
        }
      })
      .catch(() => { setUsername(null); setPerms(new Set()); });
  }, [signedIn]);

  // If the active tab was closed or removed, make the last open tab active.
  useEffect(() => {
    if (tabs.length > 0 && !tabs.some((t) => tabKey(t) === activeKey)) setActiveKey(tabKey(tabs[tabs.length - 1]));
  }, [tabs, activeKey]);

  // Keep the open tabs and the active tab across a page reload.
  useEffect(() => {
    try {
      localStorage.setItem(TABS_KEY, JSON.stringify(tabs));
      localStorage.setItem(ACTIVE_KEY, activeKey);
    } catch {
      // Storage may be blocked; the tabs still work for this visit.
    }
  }, [tabs, activeKey]);

  if (!signedIn) {
    return <Login onSignedIn={() => setSignedIn(true)} />;
  }

  async function signOut() {
    try {
      await api("POST", "/auth/logout", {});
    } finally {
      session.clear();
      try {
        localStorage.removeItem(TABS_KEY);
        localStorage.removeItem(ACTIVE_KEY);
      } catch {
        // ignore
      }
      setTabs([{ screen: "inspections" }]);
      setActiveKey("inspections");
      setSignedIn(false);
    }
  }

  function openTab(t: Tab) {
    const key = tabKey(t);
    setTabs((prev) => {
      if (prev.some((x) => tabKey(x) === key)) return prev;
      let next = [...prev, t];
      // Over the limit, the oldest tab that is not the one being opened is closed.
      while (next.length > MAX_TABS) next = next.filter((_, i) => i !== next.findIndex((x) => tabKey(x) !== key));
      return next;
    });
    setActiveKey(key);
  }

  function closeTab(key: string) {
    const remaining = tabs.filter((x) => tabKey(x) !== key);
    setTabs(remaining);
    if (activeKey === key) setActiveKey(remaining.length ? tabKey(remaining[remaining.length - 1]) : "");
  }

  // The menu follows the module groups of the plan. A group opens and closes; "coming soon" items are shown but cannot be opened.
  const groups: { name: string; items: { label: string; screen?: Screen; soon?: boolean }[]; masters?: boolean }[] = [
    { name: "Masters", items: [], masters: true },
    { name: "Owner", items: [{ label: "Production status", screen: "owner" }] },
    { name: "Purchase", items: [
      { label: "Inward (goods receipt)", screen: "inward" },
      { label: "Purchase orders", screen: "orders" },
      { label: "Purchase returns", screen: "returns" },
    ] },
    { name: "Inventory", items: [
      { label: "Inspections", screen: "inspections" },
      { label: "Stock adjustments and transfers", screen: "stock-moves" },
      { label: "Material issue to shop floor", screen: "material-issue" },
      { label: "Stock reports", soon: true },
    ] },
    { name: "Sales", items: [
      { label: "Sales orders", screen: "sales-orders" },
      { label: "Receipts", screen: "receipts" },
      { label: "Outstanding", screen: "outstanding" },
      { label: "Invoices and returns", screen: "invoices" },
    ] },
    { name: "Production", items: [
      { label: "Production orders", screen: "prod-orders" },
      { label: "Routed processes", screen: "jobs" },
      { label: "Job cost report", screen: "job-cost" },
      { label: "Cost and time by item", screen: "item-cost-time" },
      { label: "BOMs", screen: "boms" },
    ] },
    { name: "Reports", items: [{ label: "Tally export", screen: "tally-export" }, { label: "Coming soon", soon: true }] },
    { name: "Utilities", items: [{ label: "Admin", screen: "admin" }] },
  ];

  function tabTitle(t: Tab): string {
    if (t.masterKey) return MASTER_TABS.find((m) => m.key === t.masterKey)?.title ?? "Masters";
    for (const g of groups) {
      const hit = g.items.find((it) => it.screen === t.screen);
      if (hit) return hit.label;
    }
    return t.screen;
  }

  function screenFor(t: Tab) {
    const s = t.screen;
    if (s === "owner") return <OwnerDashboard />;
    if (s === "stock-moves") return <StockMoves />;
    if (s === "inspections") return <Inspections />;
    if (s === "inward") return <Inward />;
    if (s === "orders") return <PurchaseOrders />;
    if (s === "returns") return <PurchaseReturns />;
    if (s === "jobs") return <Jobs />;
    if (s === "material-issue") return <MaterialIssue />;
    if (s === "prod-orders") return <ProductionOrders perms={perms} />;
    if (s === "job-cost") return <JobCost />;
    if (s === "item-cost-time") return <ItemCostTime />;
    if (s === "tally-export") return <TallyExport />;
    if (s === "masters") return <Masters key={t.masterKey} resKey={t.masterKey ?? MASTER_TABS[0].key} perms={perms} />;
    if (s === "admin") return <Admin />;
    if (s === "sales-orders") return <SalesOrders />;
    if (s === "receipts") return <Receipts />;
    if (s === "outstanding") return <Outstanding />;
    if (s === "invoices") return <Invoices />;
    return <Boms />;
  }

  const activeTab = tabs.find((t) => tabKey(t) === activeKey);

  return (
    <div className="shell">
      <aside className="side">
        <div className="brand-block">
          <div className="brand">
            <svg className="brand-icon" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M3 21V10l5 3V10l5 3V7h4v14z" />
              <path d="M2 21h20" />
            </svg>
            <span className="brand-t">T</span><span className="brand-name">Forge</span>
          </div>
          <div className="brand-rule" />
          <div className="brand-sub">PRODUCTION ERP</div>
        </div>
        <nav>
          {groups.map((g) => {
            const isOpen = open[g.name] === true;
            return (
              <div key={g.name} className="side-group">
                <button className="side-item side-head" onClick={() => setOpen({ ...open, [g.name]: !isOpen })}>
                  {g.name} {isOpen ? "▾" : "▸"}
                </button>
                {isOpen && g.masters && MASTER_TABS.filter((t) => useWarehouses || t.key !== "warehouses").map((t) => (
                  <button
                    key={t.key}
                    className={activeTab?.screen === "masters" && activeTab.masterKey === t.key ? "side-sub active" : "side-sub"}
                    onClick={() => openTab({ screen: "masters", masterKey: t.key })}
                  >
                    {t.title}
                  </button>
                ))}
                {isOpen && !g.masters && g.items.map((it) => (
                  it.soon ? (
                    <button key={it.label} className="side-sub soon" disabled>
                      {it.label}
                    </button>
                  ) : (
                    <button
                      key={it.label}
                      className={activeTab?.screen === it.screen ? "side-sub active" : "side-sub"}
                      onClick={() => openTab({ screen: it.screen as Screen })}
                    >
                      {it.label}
                    </button>
                  )
                ))}
              </div>
            );
          })}
        </nav>
        <button className="link side-out" onClick={signOut}>Sign out</button>
        <div className="side-user">{username ?? ""}</div>
        <div className="side-foot">
          <div className="powered-row">
            <span className="powered">POWERED BY</span>
            <span className="tl-pill"><b>Trust</b><span>line</span></span>
          </div>
          <span className="build">build 2026-12-14</span>
        </div>
      </aside>
      <main>
        <div className="tabbar" role="tablist">
          {tabs.map((t) => {
            const key = tabKey(t);
            const on = key === activeKey;
            return (
              <div key={key} className={on ? "tab on" : "tab"}>
                <button type="button" role="tab" aria-selected={on} className="tab-label" onClick={() => setActiveKey(key)}>
                  {tabTitle(t)}
                </button>
                <button type="button" className="tab-close" aria-label={`Close ${tabTitle(t)}`} title="Close" onClick={() => closeTab(key)}>×</button>
              </div>
            );
          })}
        </div>
        {tabs.map((t) => {
          const key = tabKey(t);
          return (
            <div key={key} className="tab-page" style={{ display: key === activeKey ? "block" : "none" }}>
              {screenFor(t)}
            </div>
          );
        })}
        {tabs.length === 0 && <p>Choose a screen from the menu.</p>}
      </main>
    </div>
  );
}
