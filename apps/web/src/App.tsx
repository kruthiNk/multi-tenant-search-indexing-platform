import { useEffect, useMemo, useState } from "react";
import { ArrowDownToLine, ArrowRight, Bell, BriefcaseBusiness, Check, ChevronDown, FileText, LayoutDashboard, LogOut, Search, Settings2, Sparkles, Upload, UserRound, X } from "lucide-react";
import type { Session, User } from "@supabase/supabase-js";
import { apiUrl, supabase } from "./client.js";

type Tenant = { role: string; tenant: { id: string; name: string } };
type Result = { document?: { id?: string; title?: string; content?: string; category?: string; metadata?: Record<string, unknown> }; score?: number };
type Category = "resume" | "business_record" | "general";

const categoryLabels: Record<Category, string> = {
  resume: "People & resumes",
  business_record: "Business records",
  general: "General documents"
};

async function apiRequest<T>(session: Session, path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${apiUrl}/api${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${session.access_token}`,
      ...init?.headers
    }
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? "Request failed");
  return body as T;
}

export function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [tenants, setTenants] = useState<Tenant[]>([]);
  const [tenantId, setTenantId] = useState("");
  const [authMode, setAuthMode] = useState<"login" | "signup">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [tenantName, setTenantName] = useState("");
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<"keyword" | "semantic" | "hybrid">("hybrid");
  const [category, setCategory] = useState<Category | "all">("all");
  const [results, setResults] = useState<Result[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [authPage, setAuthPage] = useState(false);
  const [activePage, setActivePage] = useState<"home" | "profile">("home");
  const [profileName, setProfileName] = useState("");
  const [showUpload, setShowUpload] = useState(false);
  const [uploadCategory, setUploadCategory] = useState<Category>("general");
  const [documentTitle, setDocumentTitle] = useState("");
  const [documentText, setDocumentText] = useState("");

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => setSession(data.session));
    const { data: listener } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      setSession(nextSession);
      setUser(nextSession?.user ?? null);
    });
    return () => listener.subscription.unsubscribe();
  }, []);

  useEffect(() => {
    if (!session) {
      setUser(null);
      setTenants([]);
      setTenantId("");
      return;
    }
    setUser(session.user);
    setProfileName(String(session.user.user_metadata?.display_name ?? ""));
    apiRequest<{ tenants: Tenant[] }>(session, "/tenants")
      .then(({ tenants: values }) => {
        setTenants(values);
        setTenantId((current) => current || values[0]?.tenant.id || "");
      })
      .catch((error: Error) => setMessage(error.message));
  }, [session]);

  const activeTenant = useMemo(() => tenants.find((item) => item.tenant.id === tenantId), [tenants, tenantId]);

  async function submitAuth(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    const result = authMode === "signup"
      ? await supabase.auth.signUp({ email, password })
      : await supabase.auth.signInWithPassword({ email, password });
    setBusy(false);
    if (result.error) {
      setMessage(result.error.message);
      return;
    }
    if (authMode === "signup" && !result.data.session) {
      setMessage("Check your email to confirm your account, then sign in.");
      return;
    }
    setAuthPage(false);
  }

  async function createTenant(event: React.FormEvent) {
    event.preventDefault();
    if (!session) return;
    setBusy(true);
    try {
      const { tenant } = await apiRequest<{ tenant: { id: string; name: string } }>(session, "/tenants", {
        method: "POST",
        body: JSON.stringify({ name: tenantName })
      });
      setTenants((current) => [...current, { role: "owner", tenant }]);
      setTenantId(tenant.id);
      setTenantName("");
      setMessage("Workspace created.");
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function search(event?: React.FormEvent) {
    event?.preventDefault();
    if (!session || !tenantId || !query.trim()) return;
    setBusy(true);
    setMessage("");
    const params = new URLSearchParams({ tenantId, q: query.trim(), mode });
    if (category !== "all") params.set("category", category);
    try {
      const { results: found } = await apiRequest<{ results: Result[] }>(session, `/search?${params}`);
      setResults(found);
    } catch (error) {
      setMessage((error as Error).message);
      setResults([]);
    } finally {
      setBusy(false);
    }
  }

  function downloadDocument(result: Result) {
    if (!result.document?.content || !result.document.title) return;
    const url = URL.createObjectURL(new Blob([result.document.content], { type: "text/plain;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = result.document.title;
    link.click();
    URL.revokeObjectURL(url);
  }

  async function uploadDocument(event: React.FormEvent) {
    event.preventDefault();
    if (!session || !tenantId) return;
    setBusy(true);
    try {
      await apiRequest(session, "/documents", {
        method: "POST",
        body: JSON.stringify({
          tenantId,
          document: { title: documentTitle, content: documentText, category: uploadCategory, metadata: {} }
        })
      });
      setMessage("Document saved and queued for indexing.");
      setDocumentTitle("");
      setDocumentText("");
      setShowUpload(false);
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function uploadFiles(files?: FileList | null) {
    if (!session || !tenantId || !files?.length) return;
    if (files.length > 500) {
      setMessage("Select no more than 500 files at a time.");
      return;
    }
    setBusy(true);
    try {
      const documents = await Promise.all(Array.from(files, async (file) => {
        const content = await file.text();
        if (content.length > 100_000) {
          throw new Error(`${file.name} exceeds the 100,000 character document limit.`);
        }
        return {
          title: file.name,
          content,
          category: uploadCategory,
          metadata: { fileName: file.name }
        };
      }));
      const batches: typeof documents[] = [];
      let batch: typeof documents = [];
      for (const document of documents) {
        const candidate = [...batch, document];
        const body = JSON.stringify({ tenantId, documents: candidate });
        if (candidate.length > 500 || new TextEncoder().encode(body).length > 1_500_000) {
          if (!batch.length) throw new Error(`${document.title} is too large to upload.`);
          batches.push(batch);
          batch = [document];
        } else {
          batch = candidate;
        }
      }
      if (batch.length) batches.push(batch);

      let accepted = 0;
      for (const documentsBatch of batches) {
        const result = await apiRequest<{ accepted: number }>(session, "/documents/bulk", {
          method: "POST",
          body: JSON.stringify({ tenantId, documents: documentsBatch })
        });
        accepted += result.accepted;
      }
      setMessage(`${accepted} document${accepted === 1 ? "" : "s"} queued for indexing.`);
      setShowUpload(false);
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function saveProfile(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    const { data, error } = await supabase.auth.updateUser({
      data: { display_name: profileName.trim() }
    });
    setBusy(false);
    if (error) {
      setMessage(error.message);
      return;
    }
    setUser(data.user);
    setMessage("Profile updated.");
  }

  if (!session || authPage) {
    return (
      <main className="auth-shell">
        <div className="auth-art">
          <div className="brand"><span className="brand-mark">a</span><span>atlas</span></div>
          <div className="auth-art-copy">
            <div className="eyebrow"><span className="eyebrow-dot" />YOUR KNOWLEDGE, CONNECTED</div>
            <h1>Find the signal<br />in your <em>information.</em></h1>
            <p>A smarter home for your team's documents. Search by exact words or just describe what you're looking for.</p>
            <div className="art-stat"><span className="stat-icon"><Sparkles size={16} /></span><span><b>One search. Every answer.</b><small>Across every workspace you belong to.</small></span></div>
          </div>
          <div className="auth-art-footer">BUILT FOR TEAMS THAT THINK AHEAD <span>✳</span> 2025</div>
        </div>
        <section className="auth-panel">
          <div className="auth-topline"><span>WORKSPACE ACCESS</span><button className="text-button" onClick={() => setAuthPage(false)}>← Back to home</button></div>
          <div className="auth-form-wrap">
            <div className="mobile-brand"><span className="brand-mark">a</span> atlas</div>
            <span className="form-kicker">{authMode === "login" ? "WELCOME BACK" : "GET STARTED"}</span>
            <h2>{authMode === "login" ? "Sign in to Atlas" : "Create your account"}</h2>
            <p className="form-subtitle">{authMode === "login" ? "Your team's knowledge is waiting." : "Bring your team's knowledge together."}</p>
            <form onSubmit={submitAuth} className="auth-form">
              <label>Email address<input type="email" autoComplete="email" placeholder="you@company.com" value={email} onChange={(event) => setEmail(event.target.value)} required /></label>
              <label>Password<input type="password" autoComplete={authMode === "login" ? "current-password" : "new-password"} placeholder="At least 8 characters" value={password} onChange={(event) => setPassword(event.target.value)} required minLength={8} /></label>
              <button className="primary-button wide" disabled={busy}>{busy ? "Please wait…" : authMode === "login" ? "Sign in" : "Create account"}<ArrowRight size={16} /></button>
            </form>
            {message && <div className="notice">{message}</div>}
            <div className="auth-switch">{authMode === "login" ? "New to Atlas?" : "Already have an account?"} <button className="text-button strong" onClick={() => { setAuthMode(authMode === "login" ? "signup" : "login"); setMessage(""); }}>{authMode === "login" ? "Create an account" : "Sign in"}</button></div>
            <div className="auth-security"><span className="security-shield">✓</span> Your data is encrypted and private to your workspace.</div>
          </div>
          <div className="auth-bottom">© 2025 Atlas Search <span>Privacy</span><span>Support</span></div>
        </section>
      </main>
    );
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand sidebar-brand"><span className="brand-mark">a</span><span>atlas</span><span className="brand-beta">BETA</span></div>
        <div className="workspace-switcher">
          <div className="workspace-symbol">{activeTenant?.tenant.name.slice(0, 1).toUpperCase() ?? "A"}</div>
          <div className="workspace-info"><b>{activeTenant?.tenant.name ?? "Your workspaces"}</b><small>{activeTenant?.role ?? "Choose a workspace"}</small></div>
          {tenants.length > 1 && <select aria-label="Select workspace" value={tenantId} onChange={(event) => setTenantId(event.target.value)}>{tenants.map((item) => <option key={item.tenant.id} value={item.tenant.id}>{item.tenant.name}</option>)}</select>}
          <ChevronDown size={15} className="muted" />
        </div>
        <div className="side-label">WORKSPACE</div>
        <button className={`nav-item ${activePage === "home" ? "active" : ""}`} onClick={() => setActivePage("home")}><LayoutDashboard size={17} /> Overview</button>
        <button className="nav-item" onClick={() => { setActivePage("home"); setShowUpload(true); }}><FileText size={17} /> Documents <span className="nav-badge">+</span></button>
        <div className="side-label category-heading">YOUR LIBRARY <button title="Add category"><Settings2 size={13} /></button></div>
        {(Object.keys(categoryLabels) as Category[]).map((key, index) => <button key={key} className={`nav-item category-item ${category === key ? "selected" : ""}`} onClick={() => setCategory(category === key ? "all" : key)}><span className={`category-icon category-${index}`}><FileText size={14} /></span>{categoryLabels[key]}{category === key && <Check size={14} className="category-check" />}</button>)}
        <div className="sidebar-bottom">
          <div className="plan-card"><div className="plan-card-title"><span>✦</span> YOUR SEARCH SPACE</div><div className="plan-progress"><span /></div><div className="plan-meta"><span>Starter plan</span><span>Upgrade ↗</span></div></div>
          <button className={`nav-item ${activePage === "profile" ? "active" : ""}`} onClick={() => setActivePage("profile")}><UserRound size={17} /> Profile</button>
          <button className="profile-row" onClick={() => setActivePage("profile")}><div className="avatar">{(user?.email?.[0] ?? "U").toUpperCase()}</div><span className="profile-copy"><b>{profileName || user?.email?.split("@")[0]}</b><small>Personal account</small></span><ChevronDown size={15} /></button>
        </div>
      </aside>

      <main className="main-content">
        <header className="topbar"><div className="breadcrumb">Workspace <span>/</span> <b>{activePage === "profile" ? "Profile" : "Overview"}</b></div><div className="top-actions"><span className="online-indicator"><i /> All systems operational</span><button className="icon-button" aria-label="Notifications"><Bell size={17} /><i /></button><button className="top-avatar" aria-label="Open profile" onClick={() => setActivePage("profile")}>{(user?.email?.[0] ?? "U").toUpperCase()}</button></div></header>
        <div className="content-wrap">
          {activePage === "profile" ? (
            <section className="profile-page">
              <div className="profile-page-heading"><div><div className="date-line">ACCOUNT SETTINGS</div><h1>Your profile</h1><p>Manage your personal account details.</p></div><button className="secondary-button" onClick={() => setActivePage("home")}>Back to workspace</button></div>
              <div className="profile-card">
                <div className="profile-card-title"><div className="large-avatar">{(profileName || user?.email?.[0] || "U").slice(0, 1).toUpperCase()}</div><div><h2>{profileName || user?.email?.split("@")[0]}</h2><p>{user?.email}</p></div></div>
                <form className="profile-form" onSubmit={saveProfile}>
                  <label>Display name<input value={profileName} onChange={(event) => setProfileName(event.target.value)} placeholder="Your name" maxLength={100} /></label>
                  <label>Email address<input value={user?.email ?? ""} readOnly /></label>
                  <div className="profile-form-footer"><span>Email changes are managed through your Supabase account.</span><button className="primary-button" disabled={busy}>Save changes <Check size={14} /></button></div>
                </form>
                <div className="profile-workspaces"><h3>Workspace memberships</h3>{tenants.length ? tenants.map((item) => <div className="membership-row" key={item.tenant.id}><span className="workspace-symbol">{item.tenant.name.slice(0, 1).toUpperCase()}</span><span><b>{item.tenant.name}</b><small>{item.role}</small></span></div>) : <p>You are not a member of any workspace yet.</p>}</div>
                <button className="signout-button" onClick={() => void supabase.auth.signOut()}><LogOut size={15} /> Sign out</button>
              </div>
              {message && <div className="notice notice-main">{message}<button aria-label="Dismiss" onClick={() => setMessage("")}><X size={15} /></button></div>}
            </section>
          ) : <>
          <div className="welcome-row"><div><div className="date-line">{new Intl.DateTimeFormat("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" }).format(new Date()).toUpperCase()} <span className="date-star">✳</span></div><h1>Good morning, {profileName || user?.email?.split("@")[0] || "there"}<span className="wave">✦</span></h1><p>Here's what's happening in your workspace today.</p></div><button className="primary-button" onClick={() => setShowUpload(true)}><Upload size={15} /> Add documents</button></div>
          {!tenants.length ? (
            <section className="empty-workspace"><div className="empty-icon"><BriefcaseBusiness size={22} /></div><h2>Create your first workspace</h2><p>Workspaces keep your documents private and organized by team.</p><form className="inline-form" onSubmit={createTenant}><input placeholder="e.g. Acme Recruiting" value={tenantName} onChange={(event) => setTenantName(event.target.value)} minLength={2} required /><button className="primary-button" disabled={busy}>Create workspace <ArrowRight size={15} /></button></form></section>
          ) : (
            <>
              <section className="hero-search">
                <div className="hero-copy"><div className="hero-kicker"><span className="sparkle">✦</span> YOUR KNOWLEDGE, IN ONE PLACE</div><h2>What are you looking for?</h2><p>Search your team's documents by keyword or meaning.</p></div>
                <form className="search-box" onSubmit={search}><Search size={19} /><input placeholder="Try “senior designer with fintech experience”" value={query} onChange={(event) => setQuery(event.target.value)} /><span className="search-shortcut">⌘ K</span><button type="submit" className="search-submit" disabled={busy}><ArrowRight size={18} /></button></form>
                <div className="search-options"><div className="mode-toggle" aria-label="Search mode">{(["hybrid", "keyword", "semantic"] as const).map((item) => <button key={item} className={mode === item ? "active" : ""} onClick={() => setMode(item)} type="button">{item === "hybrid" ? <><Sparkles size={13} /> Smart</> : item === "keyword" ? "Keyword" : "Semantic"}</button>)}</div><div className="filter-label">FILTER BY <span>{category === "all" ? "All categories" : categoryLabels[category]}</span></div></div>
              </section>
              {message && <div className="notice notice-main">{message}<button aria-label="Dismiss" onClick={() => setMessage("")}><X size={15} /></button></div>}
              <div className="section-heading"><div><h3>{query ? "Search results" : "Your workspace"}</h3><span>{query ? `${results.length} ${results.length === 1 ? "result" : "results"} found` : "A quick look at your knowledge base"}</span></div><button className="filter-button" onClick={() => setCategory(category === "all" ? "resume" : "all")}><Settings2 size={14} /> Filters <span className="filter-dot" /></button></div>
              {results.length ? <div className="results-list">{results.map((result) => <article className="result-card" key={result.document?.id}><div className="result-icon"><FileText size={18} /></div><div className="result-copy"><h4>{result.document?.title}</h4><p>{result.document?.content?.slice(0, 220)}{(result.document?.content?.length ?? 0) > 220 ? "…" : ""}</p><div className="result-meta"><span>{categoryLabels[result.document?.category as Category] ?? result.document?.category}</span><span>Relevance {Math.round((result.score ?? 0) * 100)}%</span></div></div><button className="icon-button" aria-label="Download document" onClick={() => downloadDocument(result)}><ArrowDownToLine size={16} /></button></article>)}</div> : query ? <div className="no-results"><Search size={20} /><b>No matches yet</b><span>Try a different query, category, or search mode.</span></div> : <div className="welcome-grid"><div className="welcome-card welcome-card-large"><div className="welcome-card-top"><span className="welcome-card-icon purple"><Sparkles size={16} /></span><span className="mini-pill">GETTING STARTED</span></div><h3>Make your knowledge<br />work harder.</h3><p>Add your first documents and search across them in one place.</p><button className="card-link" onClick={() => setShowUpload(true)}>Add your first document <ArrowRight size={14} /></button><div className="abstract-lines"><i /><i /><i /></div></div><div className="welcome-card"><div className="welcome-card-top"><span className="welcome-card-icon amber"><BriefcaseBusiness size={16} /></span><span className="mini-pill">TEAM SPACE</span></div><h3>{activeTenant?.tenant.name}</h3><p>Your workspace is private to members you invite.</p><div className="team-avatars"><span>{(user?.email?.[0] ?? "U").toUpperCase()}</span><span>+</span><small>Invite teammates</small></div></div><div className="welcome-card"><div className="welcome-card-top"><span className="welcome-card-icon mint"><UserRound size={16} /></span><span className="mini-pill">YOUR PROFILE</span></div><h3>Personalize your space</h3><p>Manage your account and keep your workspace in order.</p><button className="card-link" onClick={() => setActivePage("profile")}>View account settings <ArrowRight size={14} /></button></div></div>}
              <div className="lower-note"><span className="note-icon">✦</span><span><b>Your workspace is just getting started.</b> Search results appear here as your team adds documents.</span><button onClick={() => setShowUpload(true)}>Add your first document <ArrowRight size={13} /></button></div>
            </>
          )}
          </>}
        </div>
      </main>
      {showUpload && <div className="modal-backdrop" onClick={() => setShowUpload(false)}><section className="upload-modal" onClick={(event) => event.stopPropagation()}><div className="modal-heading"><div><span className="form-kicker">GROW YOUR KNOWLEDGE BASE</span><h2>Add documents</h2></div><button className="icon-button" onClick={() => setShowUpload(false)} aria-label="Close"><X size={18} /></button></div><div className="upload-tabs"><button className="active">Write a document</button><button onClick={() => document.getElementById("file-input")?.click()}><Upload size={14} /> Upload text files</button><input id="file-input" type="file" accept=".txt,.md,.csv" multiple hidden onChange={(event) => void uploadFiles(event.target.files)} /></div><form onSubmit={uploadDocument} className="document-form"><label>Title<input placeholder="Give your document a name" value={documentTitle} onChange={(event) => setDocumentTitle(event.target.value)} required /></label><label>Category<select value={uploadCategory} onChange={(event) => setUploadCategory(event.target.value as Category)}>{Object.entries(categoryLabels).map(([key, value]) => <option value={key} key={key}>{value}</option>)}</select></label><label>Content<textarea rows={7} placeholder="Paste or type your document content…" value={documentText} onChange={(event) => setDocumentText(event.target.value)} required /></label><div className="modal-footer"><span>Bulk text uploads support up to 500 files per selection.</span><button className="primary-button" disabled={busy}>Save document <ArrowRight size={15} /></button></div></form></section></div>}
    </div>
  );
}
