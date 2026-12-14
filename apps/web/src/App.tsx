import { useState } from "react";
import { api, session } from "./api";
import { Login } from "./Login";
import { Inspections } from "./Inspections";
import { PurchaseReturns } from "./PurchaseReturns";
import { Jobs } from "./Jobs";
import { Masters, MASTER_TABS } from "./Masters";
import { Admin } from "./Admin";
import { Boms } from "./Boms";
import { Inward } from "./Inward";
import { PurchaseOrders } from "./PurchaseOrders";

type Screen = "inspections" | "inward" | "orders" | "returns" | "jobs" | "masters" | "admin" | "boms";

export function App() {
  const [signedIn, setSignedIn] = useState(session.token !== null);
  const [screen, setScreen] = useState<Screen>("inspections");
  const [mastersOpen, setMastersOpen] = useState(false);
  const [masterKey, setMasterKey] = useState(MASTER_TABS[0].key);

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

  const items: { key: Screen; label: string }[] = [
    { key: "inspections", label: "Inspections" },
    { key: "inward", label: "Inward" },
    { key: "orders", label: "Purchase orders" },
    { key: "returns", label: "Purchase returns" },
    { key: "jobs", label: "Shop floor" },
  ];
  const after: { key: Screen; label: string }[] = [
    { key: "admin", label: "Admin" },
    { key: "boms", label: "BOMs" },
  ];

  return (
    <div className="shell">
      <aside className="side">
        <strong className="brand">TForge</strong>
        <nav>
          {items.map((it) => (
            <button key={it.key} className={screen === it.key ? "side-item active" : "side-item"} onClick={() => setScreen(it.key)}>
              {it.label}
            </button>
          ))}
          <button
            className={screen === "masters" ? "side-item active" : "side-item"}
            onClick={() => {
              if (screen === "masters") setMastersOpen(!mastersOpen);
              else { setScreen("masters"); setMastersOpen(true); }
            }}
          >
            Masters {mastersOpen ? "▾" : "▸"}
          </button>
          {mastersOpen && MASTER_TABS.map((t) => (
            <button
              key={t.key}
              className={screen === "masters" && masterKey === t.key ? "side-sub active" : "side-sub"}
              onClick={() => { setScreen("masters"); setMasterKey(t.key); }}
            >
              {t.title}
            </button>
          ))}
          {after.map((it) => (
            <button key={it.key} className={screen === it.key ? "side-item active" : "side-item"} onClick={() => setScreen(it.key)}>
              {it.label}
            </button>
          ))}
        </nav>
        <button className="link side-out" onClick={signOut}>Sign out</button>
      </aside>
      <main>
        {screen === "inspections" ? <Inspections /> : screen === "inward" ? <Inward /> : screen === "orders" ? <PurchaseOrders /> : screen === "returns" ? <PurchaseReturns />
          : screen === "jobs" ? <Jobs /> : screen === "masters" ? <Masters key={masterKey} resKey={masterKey} /> : screen === "admin" ? <Admin /> : <Boms />}
      </main>
    </div>
  );
}
