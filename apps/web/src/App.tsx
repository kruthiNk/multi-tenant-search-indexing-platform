import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { Session, User } from '@supabase/supabase-js';
import { api, supabase } from './client';
import type { Category, Membership, Mode, NewDocument, SearchHit } from './client';

const label = (c: string) => c.replace('_', ' ').replace(/^./, (s) => s.toUpperCase());
const message = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong. Try again.');
type Status = { busy?: boolean; error?: string; ok?: string };

function useAction() {
  const [status, setStatus] = useState<Status>({});
  async function run(task: () => Promise<string | void>) {
    setStatus({ busy: true });
    try { setStatus({ ok: (await task()) || undefined }); }
    catch (e) { setStatus({ error: message(e) }); }
  }
  return [status, run] as const;
}

function Note({ busy, error, ok }: Status) {
  if (error) return <p className="note error" role="alert">{error}</p>;
  if (busy || ok) return <p className="note" role="status">{busy ? 'Working…' : ok}</p>;
  return null;
}

export default function App() {
  const [session, setSession] = useState<Session | null | undefined>();
  useEffect(() => {
    const { data } = supabase.auth.onAuthStateChange((_event, s) => setSession(s));
    return () => data.subscription.unsubscribe();
  }, []);
  if (session === undefined) return <p className="center" role="status">Loading…</p>;
  return session ? <Home key={session.user.id} user={session.user} /> : <Auth />;
}

function Auth() {
  const [signUp, setSignUp] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [status, run] = useAction();
  function submit(e: FormEvent) {
    e.preventDefault();
    run(async () => {
      const credentials = { email, password };
      const { data, error } = signUp
        ? await supabase.auth.signUp(credentials)
        : await supabase.auth.signInWithPassword(credentials);
      if (error) throw error;
      if (signUp && !data.session) return 'Check your email to confirm your account, then sign in.';
    });
  }
  return (
    <main className="auth">
      <h1>Your team’s documents, searchable in one place</h1>
      <form onSubmit={submit} className="panel">
        <h2>{signUp ? 'Create an account' : 'Sign in'}</h2>
        <label>Email<input type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></label>
        <label>Password<input type="password" autoComplete={signUp ? 'new-password' : 'current-password'} minLength={6} required value={password} onChange={(e) => setPassword(e.target.value)} /></label>
        <button disabled={status.busy}>{signUp ? 'Create account' : 'Sign in'}</button>
        <button type="button" className="link" onClick={() => setSignUp(!signUp)}>
          {signUp ? 'I already have an account' : 'Create a new account'}
        </button>
        <Note {...status} />
      </form>
    </main>
  );
}

function Home({ user }: { user: User }) {
  const [tenants, setTenants] = useState<Membership[]>([]);
  const [tenantId, setTenantId] = useState('');
  const [categories, setCategories] = useState<Category[]>([]);
  const [categoryError, setCategoryError] = useState('');
  const [name, setName] = useState('');
  const [uploading, setUploading] = useState(false);
  const [loading, run] = useAction();
  const [creating, create] = useAction();
  const [leaving, leave] = useAction();

  const load = useCallback(() => run(async () => {
    const t = await api.tenants();
    setTenants(t.tenants);
    setTenantId((id) => id || t.tenants[0]?.tenant.id || '');
  }), []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (!tenantId) {
      setCategories([]);
      setCategoryError('');
      return;
    }
    let active = true;
    setCategoryError('');
    api.categories(tenantId)
      .then(({ data }) => { if (active) setCategories(data); })
      .catch((error: unknown) => {
        if (active) {
          setCategories([]);
          setCategoryError(message(error));
        }
      });
    return () => { active = false; };
  }, [tenantId]);

  function addWorkspace(e: FormEvent) {
    e.preventDefault();
    create(async () => {
      const clean = name.trim();
      if (!clean) throw new Error('Enter a workspace name.');
      const { tenant } = await api.createTenant(clean);
      setTenants((list) => [...list, { role: 'owner', tenant }]);
      setTenantId(tenant.id);
      setName('');
      return `Created ${tenant.name}.`;
    });
  }
  const current = tenants.find((t) => t.tenant.id === tenantId);

  return (
    <>
      <header>
        <strong>{current?.tenant.name ?? 'Workspace'}</strong>
        <span>{user.user_metadata.display_name || user.email}</span>
        <button className="link" disabled={uploading} onClick={() => leave(async () => {
          const { error } = await supabase.auth.signOut();
          if (error) throw error;
        })}>Sign out</button>
      </header>
      <Note {...leaving} />
      <div className="layout">
        <aside>
          <section>
            <h2>Workspace</h2>
            <Note busy={loading.busy} error={loading.error} />
            {loading.error && <button onClick={load}>Retry</button>}
            {tenants.length > 0 && (
              <label>Current workspace
                <select value={tenantId} disabled={uploading} onChange={(e) => setTenantId(e.target.value)}>
                  {tenants.map((t) => <option key={t.tenant.id} value={t.tenant.id}>{t.tenant.name} ({t.role})</option>)}
                </select>
              </label>
            )}
            <form onSubmit={addWorkspace}>
              <label>New workspace name<input required minLength={1} maxLength={100} value={name} onChange={(e) => setName(e.target.value)} /></label>
              <button disabled={creating.busy || loading.busy || uploading}>Create workspace</button>
              <Note {...creating} />
            </form>
          </section>
          <Profile user={user} />
        </aside>
        <main>
          {categoryError && <p className="note error" role="alert">{categoryError}</p>}
          {current ? (
            <div key={tenantId}>
              <Search tenantId={tenantId} categories={categories} />
              <Upload tenantId={tenantId} categories={categories} locked={uploading} setLocked={setUploading} />
              <Bulk tenantId={tenantId} categories={categories} locked={uploading} setLocked={setUploading} />
            </div>
          ) : !loading.busy && !loading.error && <p className="center">Create your first workspace to add and search documents.</p>}
        </main>
      </div>
    </>
  );
}

function Profile({ user }: { user: User }) {
  const [name, setName] = useState<string>(user.user_metadata.display_name ?? '');
  const [status, run] = useAction();
  return (
    <section>
      <h2>Profile</h2>
      <p>{user.email}</p>
      <form onSubmit={(e) => {
        e.preventDefault();
        run(async () => {
          const { error } = await supabase.auth.updateUser({ data: { display_name: name.trim() } });
          if (error) throw error;
          return 'Profile saved.';
        });
      }}>
        <label>Display name<input value={name} maxLength={120} onChange={(e) => setName(e.target.value)} /></label>
        <button disabled={status.busy}>Save profile</button>
        <Note {...status} />
      </form>
    </section>
  );
}

type Scoped = { tenantId: string; categories: Category[] };

function CategorySelect({ value, onChange, categories, all }: { value: string; onChange: (id: string) => void; categories: Category[]; all?: boolean }) {
  return (
    <label>Category
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        {all && <option value="">All categories</option>}
        {!all && <option value="">Uncategorized</option>}
        {categories.map((c) => <option key={c.id} value={c.id}>{label(c.name)}</option>)}
      </select>
    </label>
  );
}

function Search({ tenantId, categories }: Scoped) {
  const [q, setQ] = useState('');
  const [mode, setMode] = useState<Mode>('keyword');
  const [categoryId, setCategoryId] = useState('');
  const [limit, setLimit] = useState(10);
  const [results, setResults] = useState<SearchHit[]>();
  const [status, run] = useAction();
  const active = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => active.current?.abort(), []);

  function submit(e: FormEvent) {
    e.preventDefault();
    active.current?.abort();
    const controller = (active.current = new AbortController());
    setResults(undefined);
    run(async () => {
      try {
        if (!q.trim()) throw new Error('Enter something to search for.');
        const response = await api.search({ tenantId, q: q.trim(), mode, categoryId: categoryId || undefined, limit }, controller.signal);
        if (!controller.signal.aborted) setResults(response.data.hits);
        if (response.data.degraded) {
          return response.data.degraded === 'embedding_not_configured'
            ? 'Semantic search is not configured; showing keyword matches.'
            : 'Semantic search is temporarily unavailable; showing keyword matches.';
        }
      } catch (err) {
        if (!controller.signal.aborted) throw err;
      }
    });
  }

  return (
    <section>
      <h2>Search documents</h2>
      <form onSubmit={submit}>
        <label>Search for<input type="search" required value={q} onChange={(e) => setQ(e.target.value)} /></label>
        <fieldset>
          <legend>Search type</legend>
          {(['keyword', 'semantic', 'hybrid'] as Mode[]).map((m) => (
            <label key={m}><input type="radio" name="mode" checked={mode === m} onChange={() => setMode(m)} />{label(m)}</label>
          ))}
        </fieldset>
        <div className="row">
          <CategorySelect all value={categoryId} onChange={setCategoryId} categories={categories} />
          <label>Maximum results<input type="number" min={1} max={50} required value={limit} onChange={(e) => setLimit(Number(e.target.value))} /></label>
        </div>
        <button disabled={status.busy}>Search</button>
      </form>
      <Note {...status} />
      {!results && !status.busy && !status.error && <p>Enter a query to find documents in this workspace.</p>}
      {results?.length === 0 && <p>No matches. Try other words, another category or a different search type.</p>}
      {results && results.length > 0 && <p role="status">{results.length} result{results.length > 1 && 's'}</p>}
      {results?.map((hit) => (
        <article key={hit.documentId}>
          <h3>{hit.title}</h3>
          <small>{label(categories.find((c) => c.id === hit.categoryId)?.name ?? 'uncategorized')}, updated {new Date(hit.updatedAt).toLocaleDateString()}, score {hit.score.toFixed(3)}</small>
        </article>
      ))}
    </section>
  );
}

async function readText(file: File) {
  if (!/\.(txt|md|csv)$/i.test(file.name)) throw new Error('use a .txt, .md or .csv file');
  if (file.size > 400_000) throw new Error('over the 100,000 character limit');
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()); }
  catch { throw new Error('could not be read as UTF-8 text'); }
  if (!text.trim()) throw new Error('file is empty');
  if (text.length > 100_000) throw new Error('over the 100,000 character limit');
  return text;
}
const titleFrom = (file: File) => (file.name.replace(/\.[^.]+$/, '') || file.name).slice(0, 300);

type Uploader = Scoped & { locked: boolean; setLocked: (v: boolean) => void };

function Upload({ tenantId, categories, locked, setLocked }: Uploader) {
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [source, setSource] = useState('');
  const [status, run] = useAction();

  function pick(input: HTMLInputElement) {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    run(async () => {
      const text = await readText(file).catch((e) => { throw new Error(`${file.name}: ${message(e)}.`); });
      setContent(text);
      setSource(file.name);
      setTitle((t) => t || titleFrom(file));
      return `Loaded ${file.name}. Review it, then add the document.`;
    });
  }
  function submit(e: FormEvent) {
    e.preventDefault();
    setLocked(true);
    run(async () => {
      if (!title.trim() || !content.trim()) throw new Error('Add a title and some content.');
      const { data: d } = await api.addDocument(tenantId, {
        title: title.trim(),
        content,
        category_id: categoryId || null,
        metadata: source ? { filename: source } : {},
      });
      setTitle(''); setContent(''); setSource('');
      return `Added “${d.title}”.`;
    }).finally(() => setLocked(false));
  }

  return (
    <section>
      <h2>Add a document</h2>
      <form onSubmit={submit}>
        <label>Fill from a file (optional)<input type="file" accept=".txt,.md,.csv" onChange={(e) => pick(e.target)} /></label>
        <label>Title<input required maxLength={300} value={title} onChange={(e) => setTitle(e.target.value)} /></label>
        <label>Content<textarea required maxLength={100000} rows={6} value={content} onChange={(e) => setContent(e.target.value)} /></label>
        <CategorySelect value={categoryId} onChange={setCategoryId} categories={categories} />
        <button disabled={locked || status.busy}>Add document</button>
        <Note {...status} />
      </form>
    </section>
  );
}

const size = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;

function Bulk({ tenantId, categories, locked, setLocked }: Uploader) {
  const [files, setFiles] = useState<File[]>([]);
  const [categoryId, setCategoryId] = useState('');
  const [skipped, setSkipped] = useState<string[]>([]);
  const [status, run] = useAction();
  const input = useRef<HTMLInputElement>(null);

  function submit(e: FormEvent) {
    e.preventDefault();
    setLocked(true);
    setSkipped([]);
    run(async () => {
      type Item = { file: File; doc: NewDocument };
      const batches: Item[][] = [];
      const bad: string[] = [];
      let batch: Item[] = [];
      let bytes = 0;
      for (const file of files) {
        try {
          const doc: NewDocument = {
            title: titleFrom(file),
            content: await readText(file),
            category_id: categoryId || null,
            metadata: { filename: file.name },
          };
          const n = size(doc) + 1;
          if (batch.length === 500 || (batch.length && bytes + n > 1_400_000)) {
            batches.push(batch); batch = []; bytes = 0;
          }
          batch.push({ file, doc }); bytes += n;
        } catch (err) { bad.push(`${file.name}: ${message(err)}`); }
      }
      if (batch.length) batches.push(batch);
      setSkipped(bad);
      if (!batches.length) throw new Error('No files could be imported.');

      let accepted = 0;
      for (let i = 0; i < batches.length; i++) {
        try { accepted += (await api.addDocuments(tenantId, batches[i].map((x) => x.doc))).accepted; }
        catch (err) {
          setFiles(batches.slice(i).flat().map((x) => x.file));
          if (input.current) input.current.value = '';
          throw new Error(`${accepted} accepted before an error: ${message(err)} Unconfirmed files remain queued. If the connection dropped, search before retrying to avoid duplicates.`);
        }
      }
      setFiles([]);
      if (input.current) input.current.value = '';
      return `${accepted} document${accepted === 1 ? '' : 's'} accepted.`;
    }).finally(() => setLocked(false));
  }

  return (
    <section>
      <h2>Import several files</h2>
      <form onSubmit={submit}>
        <label>Text files<input ref={input} type="file" multiple accept=".txt,.md,.csv" onChange={(e) => setFiles(Array.from(e.target.files ?? []))} /></label>
        <CategorySelect value={categoryId} onChange={setCategoryId} categories={categories} />
        <p>{files.length ? `${files.length} file${files.length > 1 ? 's' : ''} queued.` : 'No files chosen. Each file becomes one document.'}</p>
        <button disabled={locked || !files.length}>Import files</button>
        <Note {...status} />
        {skipped.length > 0 && <div className="note error"><p>Skipped files:</p><ul>{skipped.map((s, i) => <li key={i}>{s}</li>)}</ul></div>}
      </form>
    </section>
  );
}
