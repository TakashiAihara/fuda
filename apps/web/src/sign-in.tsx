import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { signIn } from './sign-in.ts';

/** What is shown until fuda has been given its token. Asked for once a browser. */
export function SignIn() {
  const client = useQueryClient();
  const [token, setToken] = useState('');
  const [asking, setAsking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const open = async (event: FormEvent) => {
    event.preventDefault();
    if (asking) return;

    setAsking(true);
    setProblem(null);
    const said = await signIn(token.trim());
    setAsking(false);
    setProblem(said);
    // Everything that was refused meanwhile, and who the person is.
    if (said === null) await client.resetQueries();
  };

  return (
    <main className="sign-in">
      <form onSubmit={(event) => void open(event)}>
        <h1>fuda</h1>
        <label htmlFor="token">Token</label>
        <input
          id="token"
          className="field"
          type="password"
          autoComplete="current-password"
          autoFocus
          required
          value={token}
          onChange={(event) => setToken(event.target.value)}
          aria-describedby="token-note"
        />
        <p id="token-note">The server&rsquo;s FUDA_TOKEN. This browser is asked for it once.</p>
        {problem === null ? null : <p role="alert">{problem}</p>}
        <button className="btn primary" disabled={asking}>
          Open
        </button>
      </form>
    </main>
  );
}
