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

export function App() {
  const [signedIn, setSignedIn] = useState(session.token !== null);
  // The installed owner app opens straight to the dashboard (start_url /?screen=owner).
  const [screen, setScreen] = useState<Screen>(() => (new URLSearchParams(window.location.search).get("screen") === "owner" ? "owner" : "inspections"));
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [masterKey, setMasterKey] = useState(MASTER_TABS[0].key);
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
      .then((me) => { setUsername(me.username); setPerms(new Set(me.permissions)); })
      .catch(() => { setUsername(null); setPerms(new Set()); });
  }, [signedIn]);

  if (!signedIn) {
    return <Login onSignedIn={() => setSignedIn(true)} />;
  }

  async function signOut() {
    try {
      await api("POST", "/auth/logout", {});
    } finally {
      session.clear();
      setSignedIn(false);
    }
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
                    className={screen === "masters" && masterKey === t.key ? "side-sub active" : "side-sub"}
                    onClick={() => { setScreen("masters"); setMasterKey(t.key); }}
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
                      className={screen === it.screen ? "side-sub active" : "side-sub"}
                      onClick={() => setScreen(it.screen as Screen)}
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
        {screen === "owner" ? <OwnerDashboard /> : screen === "stock-moves" ? <StockMoves /> : screen === "inspections" ? <Inspections /> : screen === "inward" ? <Inward /> : screen === "orders" ? <PurchaseOrders /> : screen === "returns" ? <PurchaseReturns />
          : screen === "jobs" ? <Jobs /> : screen === "material-issue" ? <MaterialIssue /> : screen === "prod-orders" ? <ProductionOrders perms={perms} /> : screen === "job-cost" ? <JobCost /> : screen === "item-cost-time" ? <ItemCostTime /> : screen === "tally-export" ? <TallyExport /> : screen === "masters" ? <Masters key={masterKey} resKey={masterKey} perms={perms} /> : screen === "admin" ? <Admin />
          : screen === "sales-orders" ? <SalesOrders /> : screen === "receipts" ? <Receipts /> : screen === "outstanding" ? <Outstanding /> : screen === "invoices" ? <Invoices />
          : <Boms />}
      </main>
    </div>
  );
}
