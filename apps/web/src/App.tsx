import { useState } from "react";
import { api, session } from "./api";
import { Login } from "./Login";
import { Inspections } from "./Inspections";
import { PurchaseReturns } from "./PurchaseReturns";
import { Jobs } from "./Jobs";
import { Masters } from "./Masters";
import { Admin } from "./Admin";
import { Boms } from "./Boms";
import { Inward } from "./Inward";

type Screen = "inspections" | "inward" | "returns" | "jobs" | "masters" | "admin" | "boms";

export function App() {
  const [signedIn, setSignedIn] = useState(session.token !== null);
  const [screen, setScreen] = useState<Screen>("inspections");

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
    { key: "returns", label: "Purchase returns" },
    { key: "jobs", label: "Shop floor" },
    { key: "masters", label: "Masters" },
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
        </nav>
        <button className="link side-out" onClick={signOut}>Sign out</button>
      </aside>
      <main>
        {screen === "inspections" ? <Inspections /> : screen === "inward" ? <Inward /> : screen === "returns" ? <PurchaseReturns />
          : screen === "jobs" ? <Jobs /> : screen === "masters" ? <Masters /> : screen === "admin" ? <Admin /> : <Boms />}
      </main>
    </div>
  );
}
