import { useCallback, useState } from "react";
import { createRoot } from "react-dom/client";
import type { StackwickClient } from "./api";
import { SignIn } from "./sign-in";
import { SessionWorkspace } from "./workspace";
import "./dashboard.css";

function Dashboard() {
  const [session, setSession] = useState<{
    api: StackwickClient;
    expiresAt: string;
  } | null>(null);
  const exit = useCallback((api: StackwickClient) => {
    setSession((current) => (current?.api === api ? null : current));
  }, []);
  return session ? (
    <SessionWorkspace {...session} onExit={exit} />
  ) : (
    <SignIn onSignIn={(api, expiresAt) => setSession({ api, expiresAt })} />
  );
}

const root = document.getElementById("dashboard-root");
if (!root) throw new Error("Dashboard root is missing");
createRoot(root).render(<Dashboard />);
