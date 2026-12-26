import { type FormEvent, useState } from "react";
import {
  adminCollection,
  createStackwickClient,
  StackwickApiError,
  type StackwickClient,
} from "./api";

export function SignIn({
  onSignIn,
}: {
  onSignIn: (api: StackwickClient, expiresAt: string) => void;
}) {
  const [api] = useState(() =>
    createStackwickClient({ baseUrl: window.location.origin }),
  );
  const [setup, setSetup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState("");
  const [error, setError] = useState<Error | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const credentials = { email, password: String(form.get("password")) };
    setError(null);
    setBusy(true);
    try {
      if (setup) {
        await api.createRecord(adminCollection, {
          ...credentials,
          name: String(form.get("name")),
        });
        setSetup(false);
      }
      const { expiresAt } = await api.authWithPassword(
        adminCollection,
        credentials,
      );
      onSignIn(api, expiresAt);
    } catch (failure) {
      if (
        setup &&
        failure instanceof StackwickApiError &&
        failure.status === 401
      ) {
        setSetup(false);
        setError(
          new Error("First-admin setup is closed. Sign in to continue."),
        );
      } else {
        setError(
          failure instanceof Error ? failure : new Error("Request failed."),
        );
      }
    } finally {
      setBusy(false);
    }
  }

  const messages =
    error instanceof StackwickApiError ? error.messages : undefined;
  return (
    <>
      <header className="topbar">
        <strong>Stackwick</strong>
      </header>
      <main className="sign-in">
        <h1>{setup ? "Create first admin" : "Sign in"}</h1>
        <p>
          {setup
            ? "Set up access to this Stackwick instance."
            : "Access your Stackwick workspace."}
        </p>
        <form key={String(setup)} onSubmit={submit}>
          <fieldset disabled={busy}>
            {setup && (
              <div className="field">
                <label htmlFor="sign-in-name">Name</label>
                <input
                  id="sign-in-name"
                  name="name"
                  autoComplete="name"
                  required
                />
              </div>
            )}
            <div className="field">
              <label htmlFor="sign-in-email">Email</label>
              <input
                id="sign-in-email"
                name="email"
                type="email"
                autoComplete="username"
                required
                value={email}
                onChange={(event) => setEmail(event.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="sign-in-password">Password</label>
              <input
                id="sign-in-password"
                name="password"
                type="password"
                autoComplete={setup ? "new-password" : "current-password"}
                required
              />
            </div>
            {error && (
              <ul role="alert" className="errors">
                {Array.from(new Set(messages ?? [error.message]), (message) => (
                  <li key={message}>{message}</li>
                ))}
              </ul>
            )}
            <button type="submit" className="primary">
              {busy ? "Working…" : setup ? "Create admin" : "Sign in"}
            </button>
            <button
              type="button"
              className="quiet sign-in-switch"
              onClick={() => {
                setSetup(!setup);
                setError(null);
              }}
            >
              {setup ? "Back to sign in" : "Create first admin"}
            </button>
          </fieldset>
        </form>
      </main>
    </>
  );
}
