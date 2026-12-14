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

  return (
    <div className="shell">
      <header className="top">
        <strong>TForge</strong>
        <nav>
          <button className={screen === "inspections" ? "tab active" : "tab"} onClick={() => setScreen("inspections")}>
            Inspections
          </button>
          <button className={screen === "inward" ? "tab active" : "tab"} onClick={() => setScreen("inward")}>
            Inward
          </button>
          <button className={screen === "returns" ? "tab active" : "tab"} onClick={() => setScreen("returns")}>
            Purchase returns
          </button>
          <button className={screen === "jobs" ? "tab active" : "tab"} onClick={() => setScreen("jobs")}>
            Shop floor
          </button>
          <button className={screen === "masters" ? "tab active" : "tab"} onClick={() => setScreen("masters")}>
            Masters
          </button>
          <button className={screen === "admin" ? "tab active" : "tab"} onClick={() => setScreen("admin")}>
            Admin
          </button>
          <button className={screen === "boms" ? "tab active" : "tab"} onClick={() => setScreen("boms")}>
            BOMs
          </button>
        </nav>
        <button className="link" onClick={signOut}>Sign out</button>
      </header>
      <main>
        {screen === "inspections" ? <Inspections /> : screen === "inward" ? <Inward /> : screen === "returns" ? <PurchaseReturns />
          : screen === "jobs" ? <Jobs /> : screen === "masters" ? <Masters /> : screen === "admin" ? <Admin /> : <Boms />}
      </main>
    </div>
  );
}
