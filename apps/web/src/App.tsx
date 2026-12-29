import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { Session, User } from '@supabase/supabase-js';
import * as XLSX from 'xlsx';
import { api, supabase } from './client';
import type { Category, Membership, Mode, NewDocument, SearchHit, StorageUsage } from './client';

// ---------------------------------------------------------------------------
// Types & constants
// ---------------------------------------------------------------------------
type Status = { busy?: boolean; error?: string; ok?: string };

type DocRecord = {
  id: string;
  tenant_id: string;
  category_id: string | null;
  title: string;
  metadata?: Record<string, unknown> | null;
  storage_path?: string | null;
  mime_type?: string | null;
  file_size?: number | null;
  created_at: string;
  updated_at: string;
};

type UserProfile = {
  user_id: string;
  first_name?: string | null;
  last_name?: string | null;
  country?: string | null;
  company_name?: string | null;
  job_level?: string | null;
  functional_role?: string | null;
  description?: string | null;
  avatar_url?: string | null;
  website_url?: string | null;
  linkedin_url?: string | null;
  twitter_url?: string | null;
  storage_used_bytes?: number;
  storage_quota_bytes?: number;
};

type OpenedDoc = { title: string; content: string; updated_at: string };

type BucketSlug = 'resumes' | 'text-files' | 'xlsx' | 'csv' | 'docs' | 'pics-vids';

type CategoryCardDef = {
  slug: BucketSlug;
  title: string;
  description: string;
};

type TrackedUpload = {
  key: string;
  title: string;
  status: 'uploading' | 'queued' | 'indexed' | 'skipped' | 'error';
  detail?: string;
  docId?: string;
};

const DEFAULT_QUOTA_BYTES = 1024 * 1024 * 1024; // 1 GB

const CATEGORY_CARDS: CategoryCardDef[] = [
  { slug: 'resumes', title: 'Resumes', description: 'CVs, resumes, and candidate profiles' },
  { slug: 'text-files', title: 'Text Files', description: 'Plain text (.txt) and Markdown (.md)' },
  { slug: 'xlsx', title: 'XLSX (Excel Sheets)', description: 'Spreadsheets and workbooks (.xlsx, .xls)' },
  { slug: 'csv', title: 'CSV Files', description: 'Tabular comma-separated datasets' },
  { slug: 'docs', title: 'Docs', description: 'PDFs, Word documents, and presentations' },
  { slug: 'pics-vids', title: 'Pics / Vids', description: 'Images, screenshots, and video files' },
];

const JOB_LEVELS = [
  'Intern',
  'Entry Level',
  'Mid Level',
  'Senior',
  'Lead / Staff',
  'Manager',
  'Director',
  'VP / Head',
  'Executive / C-Suite',
  'Founder',
];

const FUNCTIONAL_ROLES = [
  'Engineering',
  'Product',
  'Operations',
  'Growth / Marketing',
  'Sales / Partnerships',
  'Design',
  'Data / Analytics',
  'Finance',
  'HR / People',
  'Legal',
  'Customer Experience',
  'Other',
];

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------
const label = (c: string) => c.replace(/_/g, ' ').replace(/^./, (s) => s.toUpperCase());
const message = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong. Try again.');
const titleFrom = (file: File) => (file.name.replace(/\.[^.]+$/, '') || file.name).slice(0, 300);
const jsonByteSize = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / Math.pow(1024, idx);
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

function extOf(doc: Pick<DocRecord, 'storage_path' | 'metadata'>): string {
  const filename = typeof doc.metadata?.filename === 'string' ? doc.metadata.filename : '';
  const source = doc.storage_path || filename || '';
  const match = source.match(/\.([a-z0-9]+)$/i);
  return match ? match[1].toLowerCase() : '';
}

function classifyDoc(doc: DocRecord, categoryMap: Map<string, string>): BucketSlug {
  const catName = (doc.category_id ? categoryMap.get(doc.category_id) : '')?.toLowerCase() ?? '';
  const ext = extOf(doc);
  const mime = (doc.mime_type ?? '').toLowerCase();
  const titleLower = doc.title.toLowerCase();

  if (catName.includes('resume') || catName.includes('cv')) return 'resumes';
  if (catName.includes('csv')) return 'csv';
  if (catName.includes('xlsx') || catName.includes('excel') || catName.includes('sheet')) return 'xlsx';
  if (catName.includes('text') || catName.includes('markdown') || catName.includes('note')) return 'text-files';
  if (catName.includes('pic') || catName.includes('vid') || catName.includes('image') || catName.includes('video') || catName.includes('media')) {
    return 'pics-vids';
  }

  if (ext === 'csv' || mime.includes('csv')) return 'csv';
  if (ext === 'xlsx' || ext === 'xls' || mime.includes('spreadsheet') || mime.includes('excel')) return 'xlsx';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'mp4', 'mov', 'webm', 'avi', 'mkv'].includes(ext) || mime.startsWith('image/') || mime.startsWith('video/')) {
    return 'pics-vids';
  }
  if (['txt', 'md', 'log', 'json'].includes(ext) || mime.startsWith('text/plain') || mime.includes('markdown')) {
    return 'text-files';
  }
  if (titleLower.includes('resume') || titleLower.includes('curriculum vitae')) return 'resumes';
  return 'docs';
}

function bucketLabel(slug: BucketSlug): string {
  return CATEGORY_CARDS.find((c) => c.slug === slug)?.title ?? 'Docs';
}

function userDisplayName(user: User, profile: UserProfile | null): string {
  const fromProfile = [profile?.first_name, profile?.last_name].filter(Boolean).join(' ').trim();
  if (fromProfile) return fromProfile;
  const metaName =
    (typeof user.user_metadata?.display_name === 'string' && user.user_metadata.display_name.trim()) ||
    [user.user_metadata?.first_name, user.user_metadata?.last_name].filter(Boolean).join(' ').trim();
  return metaName || user.email?.split('@')[0] || 'Account';
}

function initialsOf(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('') || 'U';
}

async function readText(file: File): Promise<string> {
  const isExcel = /\.(xlsx|xls)$/i.test(file.name);
  const isText = /\.(txt|md|csv)$/i.test(file.name);
  if (!isExcel && !isText) throw new Error('use a .txt, .md, .csv, .xlsx or .xls file');

  let text: string;
  if (isExcel) {
    if (file.size > 5_000_000) throw new Error('Excel file is over the 5 MB limit');
    const buffer = await file.arrayBuffer();
    const workbook = XLSX.read(buffer, { type: 'array' });
    const firstSheetName = workbook.SheetNames[0];
    if (!firstSheetName) throw new Error('Excel file has no sheets');
    text = XLSX.utils.sheet_to_csv(workbook.Sheets[firstSheetName]);
  } else {
    if (file.size > 400_000) throw new Error('over the 100,000 character limit');
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
    } catch {
      throw new Error('could not be read as UTF-8 text');
    }
  }

  if (!text.trim()) throw new Error('file is empty');
  if (text.length > 100_000) throw new Error('over the 100,000 character limit');
  return text;
}

async function resizeAvatarToDataUrl(file: File): Promise<string> {
  if (!file.type.startsWith('image/')) throw new Error('Choose an image file.');
  const src = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Could not read image.'));
    reader.readAsDataURL(file);
  });
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('Could not decode image.'));
    el.src = src;
  });
  const max = 200;
  const scale = Math.min(1, max / Math.max(img.width, img.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(img.width * scale));
  canvas.height = Math.max(1, Math.round(img.height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas unavailable.');
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.82);
}

// ---------------------------------------------------------------------------
// Hooks & tiny UI primitives
// ---------------------------------------------------------------------------
function usePathname() {
  const [pathname, setPathname] = useState(() => window.location.pathname || '/');
  useEffect(() => {
    const onPop = () => setPathname(window.location.pathname || '/');
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const navigate = useCallback((to: string, replace = false) => {
    if (window.location.pathname === to) return;
    if (replace) window.history.replaceState({}, '', to);
    else window.history.pushState({}, '', to);
    setPathname(to);
  }, []);
  return { pathname, navigate };
}

function useAction() {
  const [status, setStatus] = useState<Status>({});
  const run = useCallback(async (task: () => Promise<string | void>) => {
    setStatus({ busy: true });
    try {
      setStatus({ ok: (await task()) || undefined });
    } catch (e) {
      setStatus({ error: message(e) });
    }
  }, []);
  return [status, run] as const;
}

function Note({ busy, error, ok }: Status) {
  if (error) return <p className="od-note od-note-error" role="alert">{error}</p>;
  if (busy || ok) return <p className="od-note" role="status">{busy ? 'Working…' : ok}</p>;
  return null;
}

function Avatar({ url, name, size = 32 }: { url?: string | null; name: string; size?: number }) {
  if (url) {
    return (
      <img
        src={url}
        alt={name}
        className="od-avatar"
        style={{ width: size, height: size }}
      />
    );
  }
  return (
    <span
      className="od-avatar od-avatar-fallback"
      style={{ width: size, height: size, fontSize: Math.max(11, Math.round(size * 0.38)) }}
    >
      {initialsOf(name)}
    </span>
  );
}

function CategoryIcon({ slug }: { slug: BucketSlug }) {
  const props = { width: 22, height: 22, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };
  switch (slug) {
    case 'resumes':
      return <svg {...props}><rect x="5" y="3" width="14" height="18" rx="2" /><circle cx="12" cy="9" r="2.5" /><path d="M8.5 16.5c.8-1.8 2.1-2.5 3.5-2.5s2.7.7 3.5 2.5" /></svg>;
    case 'text-files':
      return <svg {...props}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6M8 13h8M8 17h6" /></svg>;
    case 'xlsx':
      return <svg {...props}><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M3 9h18M3 15h18M9 9v12" /></svg>;
    case 'csv':
      return <svg {...props}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6M8 14h2M14 14h2M8 18h2M14 18h2" /></svg>;
    case 'pics-vids':
      return <svg {...props}><rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="8.5" cy="9.5" r="1.5" /><path d="m21 15-4.5-4.5L7 20" /></svg>;
    default:
      return <svg {...props}><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" /><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" /></svg>;
  }
}

function Modal({ doc, onClose }: { doc: OpenedDoc; onClose: () => void }) {
  return (
    <div className="od-backdrop" onClick={onClose}>
      <div className="od-modal" onClick={(e) => e.stopPropagation()}>
        <div className="od-modal-head">
          <div>
            <h3>{doc.title}</h3>
            <small>Updated {new Date(doc.updated_at).toLocaleString()}</small>
          </div>
          <button type="button" className="od-btn od-btn-ghost" onClick={onClose}>Close</button>
        </div>
        <pre className="od-modal-body">{doc.content}</pre>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Root app
// ---------------------------------------------------------------------------
export default function App() {
  const [session, setSession] = useState<Session | null | undefined>();
  const { pathname, navigate } = usePathname();

  useEffect(() => {
    const { data } = supabase.auth.onAuthStateChange((_event, s) => setSession(s));
    return () => data.subscription.unsubscribe();
  }, []);

  if (session === undefined) {
    return (
      <>
        <style>{OPUSDAY_CSS}</style>
        <div className="od-loading" role="status">Loading OpusDay…</div>
      </>
    );
  }

  return (
    <>
      <style>{OPUSDAY_CSS}</style>
      {session ? (
        <AuthenticatedApp
          key={session.user.id}
          user={session.user}
          pathname={pathname}
          navigate={navigate}
        />
      ) : (
        <AuthRouter pathname={pathname} navigate={navigate} />
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Auth (/login & /signup)
// ---------------------------------------------------------------------------
function AuthRouter({ pathname, navigate }: { pathname: string; navigate: (to: string, replace?: boolean) => void }) {
  const isSignup = pathname === '/signup';

  useEffect(() => {
    if (pathname !== '/login' && pathname !== '/signup') {
      navigate('/login', true);
    }
  }, [pathname, navigate]);

  return isSignup ? (
    <SignUpPage onSwitch={() => navigate('/login')} />
  ) : (
    <LoginPage onSwitch={() => navigate('/signup')} />
  );
}

function LoginPage({ onSwitch }: { onSwitch: () => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [status, run] = useAction();

  function submit(e: FormEvent) {
    e.preventDefault();
    run(async () => {
      const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
      if (error) throw error;
    });
  }

  return (
    <main className="od-auth">
      <div className="od-auth-card">
        <div className="od-brand-lg">OpusDay</div>
        <p className="od-auth-sub">Sign in to your workspace to search, organize, and manage files.</p>
        <form onSubmit={submit} className="od-form">
          <label className="od-field">
            <span>Email</span>
            <input
              type="email"
              autoComplete="email"
              required
              placeholder="you@company.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </label>
          <label className="od-field">
            <span>Password</span>
            <input
              type="password"
              autoComplete="current-password"
              minLength={6}
              required
              placeholder="Enter your password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>
          <button className="od-btn od-btn-primary od-btn-block" disabled={status.busy}>
            {status.busy ? 'Signing in…' : 'Sign in'}
          </button>
          <Note {...status} />
        </form>
        <button type="button" className="od-auth-switch" onClick={onSwitch}>
          Sign Up if you're a new user
        </button>
      </div>
    </main>
  );
}

function SignUpPage({ onSwitch }: { onSwitch: () => void }) {
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [email, setEmail] = useState('');
  const [country, setCountry] = useState('India');
  const [companyName, setCompanyName] = useState('');
  const [password, setPassword] = useState('');
  const [status, run] = useAction();

  function submit(e: FormEvent) {
    e.preventDefault();
    run(async () => {
      const cleanFirst = firstName.trim();
      const cleanLast = lastName.trim();
      const cleanCompany = companyName.trim();
      const cleanCountry = country.trim();
      if (!cleanCompany) throw new Error('Enter your company name.');

      const { data, error } = await supabase.auth.signUp({
        email: email.trim(),
        password,
        options: {
          data: {
            first_name: cleanFirst,
            last_name: cleanLast,
            display_name: `${cleanFirst} ${cleanLast}`.trim(),
            country: cleanCountry,
            company_name: cleanCompany,
          },
        },
      });
      if (error) throw error;

      if (data.session && data.user) {
        await api.createTenant(cleanCompany).catch(() => undefined);
        await api.updateProfile({
          first_name: cleanFirst,
          last_name: cleanLast,
          country: cleanCountry,
          company_name: cleanCompany,
        }).catch(() => undefined);
        return;
      }

      return 'Account created! Check your email to confirm, then sign in — your workspace will be provisioned automatically.';
    });
  }

  return (
    <main className="od-auth">
      <div className="od-auth-card od-auth-card-wide">
        <div className="od-brand-lg">OpusDay</div>
        <p className="od-auth-sub">Create your account and workspace in one step.</p>
        <form onSubmit={submit} className="od-form">
          <div className="od-grid-2">
            <label className="od-field">
              <span>First Name</span>
              <input required placeholder="Lucifer" value={firstName} onChange={(e) => setFirstName(e.target.value)} />
            </label>
            <label className="od-field">
              <span>Last Name</span>
              <input required placeholder="Sunborn" value={lastName} onChange={(e) => setLastName(e.target.value)} />
            </label>
          </div>
          <label className="od-field">
            <span>Email</span>
            <input type="email" autoComplete="email" required placeholder="you@company.com" value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <div className="od-grid-2">
            <label className="od-field">
              <span>Country / Region</span>
              <input required placeholder="India" value={country} onChange={(e) => setCountry(e.target.value)} />
            </label>
            <label className="od-field">
              <span>Company Name</span>
              <input required maxLength={100} placeholder="Acme Labs" value={companyName} onChange={(e) => setCompanyName(e.target.value)} />
            </label>
          </div>
          <label className="od-field">
            <span>Password</span>
            <input type="password" autoComplete="new-password" minLength={6} required placeholder="At least 6 characters" value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
          <button className="od-btn od-btn-primary od-btn-block" disabled={status.busy}>
            {status.busy ? 'Creating workspace…' : 'Create account'}
          </button>
          <Note {...status} />
        </form>
        <button type="button" className="od-auth-switch" onClick={onSwitch}>
          Already have an account? Sign in
        </button>
      </div>
    </main>
  );
}

// ---------------------------------------------------------------------------
// Authenticated App Shell
// ---------------------------------------------------------------------------
function AuthenticatedApp({
  user,
  pathname,
  navigate,
}: {
  user: User;
  pathname: string;
  navigate: (to: string, replace?: boolean) => void;
}) {
  const [tenants, setTenants] = useState<Membership[]>([]);
  const [tenantId, setTenantId] = useState('');
  const [categories, setCategories] = useState<Category[]>([]);
  const [docs, setDocs] = useState<DocRecord[]>([]);
  const [docsLoading, setDocsLoading] = useState(false);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [storage, setStorage] = useState<StorageUsage | null>(null);
  const [profileWarning, setProfileWarning] = useState('');
  const [opening, setOpening] = useState(false);
  const [opened, setOpened] = useState<OpenedDoc | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [loadStatus, runLoad] = useAction();
  const [createStatus, runCreate] = useAction();
  const [newWorkspaceName, setNewWorkspaceName] = useState('');
  const menuRef = useRef<HTMLDivElement>(null);
  const bootstrappedRef = useRef(false);

  // Redirect /login or /signup to / once signed in
  useEffect(() => {
    if (pathname === '/login' || pathname === '/signup') {
      navigate('/', true);
    }
  }, [pathname, navigate]);

  // Close profile dropdown on outside click
  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  // Load tenants (and auto-provision first workspace from signup metadata if needed)
  const loadTenants = useCallback(() => runLoad(async () => {
    const res = await api.tenants();
    let list = res.tenants;

    if (list.length === 0 && !bootstrappedRef.current) {
      const pendingCompany = typeof user.user_metadata?.company_name === 'string'
        ? user.user_metadata.company_name.trim()
        : '';
      if (pendingCompany) {
        bootstrappedRef.current = true;
        try {
          const { tenant } = await api.createTenant(pendingCompany);
          list = [{ role: 'owner', tenant }];
        } catch {
          // Leave list empty so user can create manually
        }
      }
    }

    setTenants(list);
    setTenantId((prev) => (list.some((t) => t.tenant.id === prev) ? prev : list[0]?.tenant.id || ''));
  }), [runLoad, user.user_metadata]);

  useEffect(() => { loadTenants(); }, [loadTenants]);

  // Load profile
  const loadProfile = useCallback(async () => {
    setProfileWarning('');
    try {
      const res = await api.profile();
      setStorage(res.storage);

      const hasProfileData = Boolean(
        res.profile.first_name || res.profile.last_name || res.profile.company_name,
      );
      if (hasProfileData) {
        setProfile(res.profile);
      } else {
        const seed = {
          first_name: (user.user_metadata?.first_name as string) ?? '',
          last_name: (user.user_metadata?.last_name as string) ?? '',
          country: (user.user_metadata?.country as string) ?? '',
          company_name: (user.user_metadata?.company_name as string) ?? '',
        };
        setProfile({ user_id: user.id, ...seed });
        if (seed.first_name || seed.company_name) {
          await api.updateProfile(seed).catch(() => undefined);
        }
      }
    } catch {
      setProfileWarning('Profile API unavailable — make sure apps/api is running and 0003_opusday_profiles_and_storage.sql has been applied.');
    }
  }, [user.id, user.user_metadata]);

  useEffect(() => { void loadProfile(); }, [loadProfile]);

  // Load categories for active tenant
  useEffect(() => {
    if (!tenantId) {
      setCategories([]);
      return;
    }
    let active = true;
    api.categories(tenantId)
      .then(({ data }) => { if (active) setCategories(data); })
      .catch(() => { if (active) setCategories([]); });
    return () => { active = false; };
  }, [tenantId]);

  // Load documents for active tenant (strictly tenant_id scoped + RLS)
  const refreshDocs = useCallback(async () => {
    if (!tenantId) {
      setDocs([]);
      return;
    }
    setDocsLoading(true);
    try {
      const collected: DocRecord[] = [];
      let offset = 0;
      let hasMore = true;
      while (hasMore && offset < 500) {
        const res = await api.documents(tenantId, {
          sort: 'newest',
          limit: 100,
          offset,
        });
        collected.push(...res.data);
        hasMore = res.pagination.has_more;
        offset += res.data.length;
        if (res.data.length === 0) break;
      }
      setDocs(collected);
    } catch {
      setDocs([]);
    } finally {
      setDocsLoading(false);
    }
  }, [tenantId]);

  useEffect(() => { void refreshDocs(); }, [refreshDocs]);

  const categoryMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of categories) map.set(c.id, c.name);
    return map;
  }, [categories]);

  const openDocument = useCallback(async (documentId: string) => {
    if (!tenantId) return;
    setOpening(true);
    const popup = window.open('about:blank', '_blank');
    try {
      const known = docs.find((d) => d.id === documentId);
      if (known && !known.storage_path) {
        const { data } = await api.getDocument(tenantId, documentId);
        if (popup) popup.close();
        setOpened({ title: data.title, content: data.content, updated_at: data.updated_at });
        return;
      }

      try {
        const dl = await api.downloadDocument(tenantId, documentId);
        const isOffice =
          /\.(xlsx|xls|docx|doc|pptx|ppt)(\?|$)/i.test(dl.url) ||
          /officedocument|msword|ms-excel|ms-powerpoint/i.test(dl.mime_type ?? '');
        const targetUrl = isOffice
          ? `https://view.officeapps.live.com/op/view.aspx?src=${encodeURIComponent(dl.url)}`
          : dl.url;

        if (popup) popup.location.href = targetUrl;
        else window.location.href = targetUrl;
        return;
      } catch (err) {
        if (/does not have an attached file/i.test(message(err))) {
          const { data } = await api.getDocument(tenantId, documentId);
          if (popup) popup.close();
          setOpened({ title: data.title, content: data.content, updated_at: data.updated_at });
          return;
        }
        throw err;
      }
    } catch (err) {
      if (popup) popup.close();
      alert(message(err));
    } finally {
      setOpening(false);
    }
  }, [tenantId, docs]);

  async function handleSignOut() {
    setMenuOpen(false);
    const { error } = await supabase.auth.signOut();
    if (error) alert(message(error));
  }

  function createWorkspace(e: FormEvent) {
    e.preventDefault();
    runCreate(async () => {
      const clean = newWorkspaceName.trim();
      if (!clean) throw new Error('Enter a workspace name.');
      const { tenant } = await api.createTenant(clean);
      setTenants((prev) => [...prev, { role: 'owner', tenant }]);
      setTenantId(tenant.id);
      setNewWorkspaceName('');
      return `Created workspace "${tenant.name}".`;
    });
  }

  const displayName = userDisplayName(user, profile);
  const currentTenant = tenants.find((t) => t.tenant.id === tenantId);
  
  const storageUsedBytes = storage?.used_bytes ?? docs.reduce((sum, d) => sum + (Number(d.file_size) || 0), 0);
  const quotaBytes = storage?.quota_bytes ?? (Number(profile?.storage_quota_bytes) || DEFAULT_QUOTA_BYTES);

  const navItems = [
    { label: 'Home', path: '/' },
    { label: 'Categories', path: '/categories' },
    { label: 'Upload', path: '/upload' },
    { label: 'Profile', path: '/profile' },
  ];

  const categoryDetailMatch = pathname.match(/^\/categories\/([^/]+)$/);
  const activeBucketSlug = categoryDetailMatch ? (decodeURIComponent(categoryDetailMatch[1]) as BucketSlug) : null;

  const isNavActive = (path: string) => {
    if (path === '/') return pathname === '/';
    return pathname === path || pathname.startsWith(`${path}/`);
  };

  return (
    <div className="od-shell">
      {/* Top Header Line */}
      <header className="od-topbar">
        <button type="button" className="od-brand" onClick={() => navigate('/')}>
          OpusDay
        </button>
        {tenants.length > 0 && (
          <div className="od-workspace-pill">
            <span className="od-ws-label">Workspace</span>
            <select
              aria-label="Current workspace"
              value={tenantId}
              onChange={(e) => setTenantId(e.target.value)}
            >
              {tenants.map((t) => (
                <option key={t.tenant.id} value={t.tenant.id}>
                  {t.tenant.name} ({t.role})
                </option>
              ))}
            </select>
          </div>
        )}
      </header>

      {/* Navigation Bar directly beneath OpusDay */}
      <nav className="od-navbar" aria-label="Main navigation">
        <div className="od-nav-links">
          {navItems.map((item) => (
            <button
              key={item.path}
              type="button"
              className={`od-nav-btn ${isNavActive(item.path) ? 'is-active' : ''}`}
              onClick={() => navigate(item.path)}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="od-user-menu" ref={menuRef}>
          <button
            type="button"
            className="od-user-trigger"
            onClick={() => setMenuOpen((o) => !o)}
            aria-expanded={menuOpen}
          >
            <Avatar url={profile?.avatar_url} name={displayName} size={28} />
            <span className="od-user-name">{displayName}</span>
            <span className="od-caret" aria-hidden="true">▾</span>
          </button>

          {menuOpen && (
            <div className="od-dropdown" role="menu">
              <div className="od-dropdown-head">
                <Avatar url={profile?.avatar_url} name={displayName} size={36} />
                <div className="od-dropdown-meta">
                  <strong>{displayName}</strong>
                  <small>{user.email}</small>
                </div>
              </div>
              <div className="od-dropdown-sep" />
              <button
                type="button"
                role="menuitem"
                className="od-dropdown-item"
                onClick={() => { setMenuOpen(false); navigate('/profile'); }}
              >
                Manage Account
              </button>
              <button
                type="button"
                role="menuitem"
                className="od-dropdown-item od-dropdown-danger"
                onClick={handleSignOut}
              >
                Log Out
              </button>
            </div>
          )}
        </div>
      </nav>

      {/* Main Content */}
      <main className="od-main">
        {loadStatus.error && (
          <div className="od-card od-mb">
            <Note error={loadStatus.error} />
            <button type="button" className="od-btn od-btn-primary" onClick={loadTenants}>Retry</button>
          </div>
        )}

        {!currentTenant && !loadStatus.busy && !loadStatus.error ? (
          <div className="od-card od-empty-ws">
            <h2>Create your first workspace</h2>
            <p>A workspace isolates your documents, categories, and search index.</p>
            <form onSubmit={createWorkspace} className="od-inline-form">
              <input
                required
                minLength={1}
                maxLength={100}
                placeholder="Company or project name"
                value={newWorkspaceName}
                onChange={(e) => setNewWorkspaceName(e.target.value)}
              />
              <button className="od-btn od-btn-primary" disabled={createStatus.busy}>
                Create workspace
              </button>
            </form>
            <Note {...createStatus} />
          </div>
        ) : currentTenant && pathname === '/categories' ? (
          <CategoriesPage
            docs={docs}
            categoryMap={categoryMap}
            onSelectCategory={(slug) => navigate(`/categories/${slug}`)}
          />
        ) : currentTenant && activeBucketSlug ? (
          <CategoryDetailPage
            slug={activeBucketSlug}
            docs={docs}
            categoryMap={categoryMap}
            loading={docsLoading}
            onBack={() => navigate('/categories')}
            onOpen={openDocument}
          />
        ) : currentTenant && pathname === '/upload' ? (
          <UploadPage
            tenantId={tenantId}
            categories={categories}
            onUploaded={async () => { await Promise.all([refreshDocs(), loadProfile()]); }}
          />
        ) : pathname === '/profile' ? (
          <ProfilePage
            user={user}
            profile={profile}
            profileWarning={profileWarning}
            storageUsedBytes={storageUsedBytes}
            quotaBytes={quotaBytes}
            tenants={tenants}
            tenantId={tenantId}
            onSelectTenant={setTenantId}
            onCreateWorkspace={createWorkspace}
            newWorkspaceName={newWorkspaceName}
            setNewWorkspaceName={setNewWorkspaceName}
            createStatus={createStatus}
            onProfileSaved={loadProfile}
            onSignOut={handleSignOut}
          />
        ) : currentTenant ? (
          <HomePage
            tenantId={tenantId}
            docs={docs}
            docsLoading={docsLoading}
            categoryMap={categoryMap}
            onOpen={openDocument}
            onGoUpload={() => navigate('/upload')}
          />
        ) : (
          <p className="od-muted">Loading workspace…</p>
        )}
      </main>

      {opening && <div className="od-toast" role="status">Opening document…</div>}
      {opened && <Modal doc={opened} onClose={() => setOpened(null)} />}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Home Page (/)
// ---------------------------------------------------------------------------
function HomePage({
  tenantId,
  docs,
  docsLoading,
  categoryMap,
  onOpen,
  onGoUpload,
}: {
  tenantId: string;
  docs: DocRecord[];
  docsLoading: boolean;
  categoryMap: Map<string, string>;
  onOpen: (documentId: string) => void;
  onGoUpload: () => void;
}) {
  const [q, setQ] = useState('');
  const [mode, setMode] = useState<Mode>('keyword');
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [searchStatus, setSearchStatus] = useState<Status>({});
  const [recency, setRecency] = useState<'all' | '24h' | '7d' | '30d'>('all');
  const [bucketFilter, setBucketFilter] = useState<'all' | BucketSlug>('all');
  const [minKb, setMinKb] = useState('');
  const [maxKb, setMaxKb] = useState('');
  const abortRef = useRef<AbortController | undefined>(undefined);

  const docsById = useMemo(() => {
    const map = new Map<string, DocRecord>();
    for (const d of docs) map.set(d.id, d);
    return map;
  }, [docs]);

  const runSearch = useCallback(async (rawQuery: string, searchMode: Mode) => {
    abortRef.current?.abort();
    const trimmed = rawQuery.trim();
    if (!trimmed) {
      setHits(null);
      setSearchStatus({});
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setSearchStatus({ busy: true });
    try {
      const response = await api.search(
        { tenantId, q: trimmed, mode: searchMode, limit: 30 },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setHits(response.data.hits);
      if (response.data.degraded) {
        setSearchStatus({
          ok: response.data.degraded === 'embedding_not_configured'
            ? 'Semantic search is not configured; showing keyword matches.'
            : 'Semantic search is temporarily unavailable; showing keyword matches.',
        });
      } else {
        setSearchStatus({});
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        setSearchStatus({ error: message(err) });
      }
    }
  }, [tenantId]);

  // Debounced live search
  useEffect(() => {
    if (!q.trim()) {
      abortRef.current?.abort();
      setHits(null);
      setSearchStatus({});
      return;
    }
    const timer = window.setTimeout(() => { void runSearch(q, mode); }, 320);
    return () => window.clearTimeout(timer);
  }, [q, mode, runSearch]);

  useEffect(() => () => abortRef.current?.abort(), []);

  const passesFilters = useCallback((doc: DocRecord | undefined, updatedAt: string): boolean => {
    if (recency !== 'all') {
      const ts = new Date(doc?.created_at ?? updatedAt).getTime();
      const windowMs =
        recency === '24h' ? 86_400_000 : recency === '7d' ? 7 * 86_400_000 : 30 * 86_400_000;
      if (Date.now() - ts > windowMs) return false;
    }
    if (bucketFilter !== 'all') {
      if (!doc || classifyDoc(doc, categoryMap) !== bucketFilter) return false;
    }
    const minBytes = minKb.trim() ? Number(minKb) * 1024 : null;
    const maxBytes = maxKb.trim() ? Number(maxKb) * 1024 : null;
    const fsize = doc?.file_size ?? 0;
    if (minBytes !== null && Number.isFinite(minBytes) && fsize < minBytes) return false;
    if (maxBytes !== null && Number.isFinite(maxBytes) && fsize > maxBytes) return false;
    return true;
  }, [recency, bucketFilter, minKb, maxKb, categoryMap]);

  const filteredRecent = useMemo(
    () => docs.filter((d) => passesFilters(d, d.created_at)),
    [docs, passesFilters],
  );

  // Strictly preserve Elasticsearch _score order when query is active
  const filteredHits = useMemo(() => {
    if (!hits) return null;
    return hits.filter((hit) => passesFilters(docsById.get(hit.documentId), hit.updatedAt));
  }, [hits, docsById, passesFilters]);

  const totalSizeBytes = useMemo(
    () => filteredRecent.reduce((sum, d) => sum + (Number(d.file_size) || 0), 0),
    [filteredRecent],
  );

  const isSearching = q.trim().length > 0;
  const filtersActive = recency !== 'all' || bucketFilter !== 'all' || Boolean(minKb) || Boolean(maxKb);

  return (
    <div className="od-home-grid">
      {/* Side Filter Panel */}
      <aside className="od-filter-panel">
        <div className="od-panel-head">
          <h3>Filters</h3>
          {filtersActive && (
            <button
              type="button"
              className="od-link-btn"
              onClick={() => { setRecency('all'); setBucketFilter('all'); setMinKb(''); setMaxKb(''); }}
            >
              Reset
            </button>
          )}
        </div>

        <div className="od-stat-box">
          <div>
            <span className="od-stat-num">{isSearching ? (filteredHits?.length ?? 0) : filteredRecent.length}</span>
            <span className="od-stat-label">{isSearching ? 'Matching files' : 'Total files'}</span>
          </div>
          <div>
            <span className="od-stat-num">{formatBytes(totalSizeBytes)}</span>
            <span className="od-stat-label">Workspace size</span>
          </div>
        </div>

        <label className="od-field">
          <span>Uploaded</span>
          <select value={recency} onChange={(e) => setRecency(e.target.value as typeof recency)}>
            <option value="all">All time</option>
            <option value="24h">Last 24 hours</option>
            <option value="7d">Last 7 days</option>
            <option value="30d">Last 30 days</option>
          </select>
        </label>

        <label className="od-field">
          <span>Category / Type</span>
          <select value={bucketFilter} onChange={(e) => setBucketFilter(e.target.value as typeof bucketFilter)}>
            <option value="all">All types</option>
            {CATEGORY_CARDS.map((c) => (
              <option key={c.slug} value={c.slug}>{c.title}</option>
            ))}
          </select>
        </label>

        <div className="od-field">
          <span>File size (KB)</span>
          <div className="od-grid-2">
            <input
              type="number"
              min={0}
              placeholder="Min"
              value={minKb}
              onChange={(e) => setMinKb(e.target.value)}
            />
            <input
              type="number"
              min={0}
              placeholder="Max"
              value={maxKb}
              onChange={(e) => setMaxKb(e.target.value)}
            />
          </div>
        </div>
      </aside>

      {/* Main Search + Recent Uploads */}
      <section className="od-home-main">
        <form
          className="od-search-box"
          onSubmit={(e) => { e.preventDefault(); void runSearch(q, mode); }}
        >
          <div className="od-search-input-wrap">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" />
            </svg>
            <input
              type="search"
              placeholder="Search documents, filenames, or content…"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
            {q && (
              <button type="button" className="od-clear-btn" onClick={() => setQ('')} aria-label="Clear search">
                ×
              </button>
            )}
          </div>
          <div className="od-search-controls">
            <div className="od-segmented" role="group" aria-label="Search mode">
              {(['keyword', 'semantic', 'hybrid'] as Mode[]).map((m) => (
                <button
                  key={m}
                  type="button"
                  className={mode === m ? 'is-active' : ''}
                  onClick={() => setMode(m)}
                >
                  {label(m)}
                </button>
              ))}
            </div>
            <button type="submit" className="od-btn od-btn-primary" disabled={searchStatus.busy || !q.trim()}>
              Search
            </button>
          </div>
        </form>

        <Note {...searchStatus} />

        {isSearching ? (
          <div className="od-list-section">
            <div className="od-section-head">
              <h2>Search results</h2>
              {filteredHits && <span className="od-muted">{filteredHits.length} ranked by relevance</span>}
            </div>

            {filteredHits && filteredHits.length === 0 && !searchStatus.busy && (
              <div className="od-empty-state">
                <p>No matches found. Try another term, search mode, or relax your filters.</p>
              </div>
            )}

            <div className="od-doc-list">
              {filteredHits?.map((hit) => {
                const doc = docsById.get(hit.documentId);
                const bucket = doc ? classifyDoc(doc, categoryMap) : 'docs';
                return (
                  <button
                    key={hit.documentId}
                    type="button"
                    className="od-doc-row"
                    onClick={() => onOpen(hit.documentId)}
                  >
                    <div className="od-doc-icon"><CategoryIcon slug={bucket} /></div>
                    <div className="od-doc-info">
                      <strong>{hit.title}</strong>
                      <small>
                        {bucketLabel(bucket)}
                        {doc?.file_size ? ` · ${formatBytes(doc.file_size)}` : ''}
                        {` · Updated ${new Date(hit.updatedAt).toLocaleDateString()}`}
                      </small>
                    </div>
                    <span className="od-score-badge">score {hit.score.toFixed(3)}</span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="od-list-section">
            <div className="od-section-head">
              <h2>Recent Uploads</h2>
              <button type="button" className="od-link-btn" onClick={onGoUpload}>+ Upload files</button>
            </div>

            {docsLoading && <p className="od-muted">Loading recent uploads…</p>}

            {!docsLoading && filteredRecent.length === 0 && (
              <div className="od-empty-state">
                <p>{docs.length === 0 ? 'No files uploaded yet.' : 'No files match the active filters.'}</p>
                {docs.length === 0 && (
                  <button type="button" className="od-btn od-btn-primary" onClick={onGoUpload}>
                    Upload your first document
                  </button>
                )}
              </div>
            )}

            <div className="od-doc-list">
              {filteredRecent.map((doc) => {
                const bucket = classifyDoc(doc, categoryMap);
                return (
                  <button
                    key={doc.id}
                    type="button"
                    className="od-doc-row"
                    onClick={() => onOpen(doc.id)}
                  >
                    <div className="od-doc-icon"><CategoryIcon slug={bucket} /></div>
                    <div className="od-doc-info">
                      <strong>{doc.title}</strong>
                      <small>
                        {bucketLabel(bucket)}
                        {doc.file_size ? ` · ${formatBytes(doc.file_size)}` : ''}
                        {` · ${new Date(doc.created_at).toLocaleString()}`}
                      </small>
                    </div>
                    <span className="od-open-hint">Open ↗</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Categories (/categories & /categories/:category)
// ---------------------------------------------------------------------------
function CategoriesPage({
  docs,
  categoryMap,
  onSelectCategory,
}: {
  docs: DocRecord[];
  categoryMap: Map<string, string>;
  onSelectCategory: (slug: BucketSlug) => void;
}) {
  const counts = useMemo(() => {
    const tally = new Map<BucketSlug, number>();
    for (const d of docs) {
      const slug = classifyDoc(d, categoryMap);
      tally.set(slug, (tally.get(slug) ?? 0) + 1);
    }
    return tally;
  }, [docs, categoryMap]);

  return (
    <section>
      <div className="od-section-head">
        <div>
          <h2>Categories</h2>
          <p className="od-muted">Browse your workspace files grouped by type.</p>
        </div>
      </div>

      <div className="od-cat-grid">
        {CATEGORY_CARDS.map((card) => (
          <button
            key={card.slug}
            type="button"
            className="od-cat-card"
            onClick={() => onSelectCategory(card.slug)}
          >
            <div className="od-cat-icon"><CategoryIcon slug={card.slug} /></div>
            <h3>{card.title}</h3>
            <p>{card.description}</p>
            <span className="od-cat-count">{counts.get(card.slug) ?? 0} files</span>
          </button>
        ))}
      </div>
    </section>
  );
}

function CategoryDetailPage({
  slug,
  docs,
  categoryMap,
  loading,
  onBack,
  onOpen,
}: {
  slug: BucketSlug;
  docs: DocRecord[];
  categoryMap: Map<string, string>;
  loading: boolean;
  onBack: () => void;
  onOpen: (id: string) => void;
}) {
  const card = CATEGORY_CARDS.find((c) => c.slug === slug);
  const items = useMemo(
    () =>
      docs
        .filter((d) => classifyDoc(d, categoryMap) === slug)
        .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()),
    [docs, categoryMap, slug],
  );

  return (
    <section>
      <div className="od-section-head">
        <div>
          <button type="button" className="od-link-btn" onClick={onBack}>← All Categories</button>
          <h2 style={{ marginTop: 6 }}>{card?.title ?? label(slug)}</h2>
          <p className="od-muted">{items.length} file{items.length === 1 ? '' : 's'} sorted by newest upload</p>
        </div>
      </div>

      {loading && <p className="od-muted">Loading files…</p>}

      {!loading && items.length === 0 ? (
        <div className="od-empty-state">
          <p>No files in this category yet.</p>
        </div>
      ) : (
        <div className="od-doc-list">
          {items.map((doc) => (
            <button key={doc.id} type="button" className="od-doc-row" onClick={() => onOpen(doc.id)}>
              <div className="od-doc-icon"><CategoryIcon slug={slug} /></div>
              <div className="od-doc-info">
                <strong>{doc.title}</strong>
                <small>
                  {doc.file_size ? `${formatBytes(doc.file_size)} · ` : ''}
                  Uploaded {new Date(doc.created_at).toLocaleString()}
                </small>
              </div>
              <span className="od-open-hint">Open ↗</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Upload Page (/upload) — Side-by-side Live Worker & Bulk Imports
// ---------------------------------------------------------------------------
function UploadPage({
  tenantId,
  categories,
  onUploaded,
}: {
  tenantId: string;
  categories: Category[];
  onUploaded: () => Promise<void>;
}) {
  const [locked, setLocked] = useState(false);

  return (
    <section>
      <div className="od-section-head">
        <div>
          <h2>Upload</h2>
          <p className="od-muted">Choose Live Worker for single high-priority files or Bulk Imports for batch queues.</p>
        </div>
      </div>

      <div className="od-upload-grid">
        <LiveWorkerBox tenantId={tenantId} categories={categories} locked={locked} setLocked={setLocked} onUploaded={onUploaded} />
        <BulkImportBox tenantId={tenantId} categories={categories} locked={locked} setLocked={setLocked} onUploaded={onUploaded} />
      </div>
    </section>
  );
}

function StatusList({ items }: { items: TrackedUpload[] }) {
  if (items.length === 0) return null;
  return (
    <div className="od-track-list">
      {items.map((item) => (
        <div key={item.key} className="od-track-row">
          <div className="od-track-meta">
            <strong>{item.title}</strong>
            {item.detail && <small>{item.detail}</small>}
          </div>
          <span className={`od-pill od-pill-${item.status}`}>{item.status}</span>
        </div>
      ))}
    </div>
  );
}

function useIndexPoller(tenantId: string) {
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  return useCallback(async (
    targets: Array<{ key: string; title: string; docId?: string }>,
    onIndexed: (key: string) => void,
  ) => {
    const remaining = new Map(targets.map((t) => [t.key, t]));
    for (let attempt = 0; attempt < 12 && remaining.size > 0 && mountedRef.current; attempt++) {
      await new Promise((r) => window.setTimeout(r, 2500));
      if (!mountedRef.current) return;

      for (const [key, target] of [...remaining.entries()]) {
        try {
          const res = await api.search(
            { tenantId, q: target.title, mode: 'keyword', limit: 15 },
            new AbortController().signal,
          );
          const matched = res.data.hits.some((h) =>
            target.docId ? h.documentId === target.docId : h.title.toLowerCase() === target.title.toLowerCase(),
          );
          if (matched && mountedRef.current) {
            remaining.delete(key);
            onIndexed(key);
          }
        } catch {
          // Ignore transient poll errors
        }
      }
    }
  }, [tenantId]);
}

function LiveWorkerBox({
  tenantId,
  categories,
  locked,
  setLocked,
  onUploaded,
}: {
  tenantId: string;
  categories: Category[];
  locked: boolean;
  setLocked: (v: boolean) => void;
  onUploaded: () => Promise<void>;
}) {
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [tracked, setTracked] = useState<TrackedUpload[]>([]);
  const [status, run] = useAction();
  const pollIndex = useIndexPoller(tenantId);

  function pick(input: HTMLInputElement) {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    setSelectedFile(file);
    setTitle((t) => t || titleFrom(file));

    if (/\.(txt|md|csv|xlsx|xls)$/i.test(file.name)) {
      run(async () => {
        const text = await readText(file).catch(() => '');
        if (text) setContent(text);
        return `Selected ${file.name}. Ready to upload.`;
      });
    } else {
      setContent((c) => c || `Uploaded file: ${file.name} (${file.type || 'document'})`);
      run(async () => `Selected ${file.name}. Ready to upload.`);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    const docTitle = title.trim();
    const jobKey = crypto.randomUUID();
    setLocked(true);
    setTracked((prev) => [{ key: jobKey, title: docTitle || selectedFile?.name || 'Document', status: 'uploading' }, ...prev]);

    run(async () => {
      if (!docTitle || !content.trim()) throw new Error('Add a title and some content.');

      let storage_path: string | null = null;
      let mime_type: string | null = null;
      let file_size: number | null = null;

      if (selectedFile) {
        const safeName = selectedFile.name.replace(/[^\w.\-]/g, '_');
        storage_path = `${tenantId}/${crypto.randomUUID()}-${safeName}`;
        mime_type = selectedFile.type || 'application/octet-stream';
        file_size = selectedFile.size;

        const { error: uploadErr } = await supabase.storage
          .from('documents')
          .upload(storage_path, selectedFile, { contentType: mime_type, upsert: false });
        if (uploadErr) throw uploadErr;
      }

      const { data: d } = await api.addDocument(tenantId, {
        title: docTitle,
        content,
        category_id: categoryId || null,
        metadata: selectedFile ? { filename: selectedFile.name } : {},
        storage_path,
        mime_type,
        file_size,
      });

      setTracked((prev) => prev.map((item) => (
        item.key === jobKey ? { ...item, status: 'queued', docId: d.id, detail: 'Queued for Elasticsearch indexing' } : item
      )));

      setTitle('');
      setContent('');
      setSelectedFile(null);
      void onUploaded();

      void pollIndex([{ key: jobKey, title: d.title, docId: d.id }], (matchedKey) => {
        setTracked((prev) => prev.map((item) => (
          item.key === matchedKey ? { ...item, status: 'indexed', detail: 'Searchable now' } : item
        )));
      });

      return `Added "${d.title}" to the live indexing queue.`;
    }).catch(() => undefined).finally(() => setLocked(false));
  }

  return (
    <div className="od-card od-upload-box">
      <div className="od-box-head">
        <div>
          <h3>Live Worker</h3>
          <small>Single-file, high-priority indexing lane</small>
        </div>
        <span className="od-lane-badge">LIVE</span>
      </div>

      <form onSubmit={submit} className="od-form">
        <label className="od-field">
          <span>Choose file</span>
          <input type="file" onChange={(e) => pick(e.target)} />
        </label>
        {selectedFile && (
          <small className="od-muted">
            Attached: {selectedFile.name} ({formatBytes(selectedFile.size)})
          </small>
        )}
        <label className="od-field">
          <span>Title</span>
          <input required maxLength={300} value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label className="od-field">
          <span>Searchable content / notes</span>
          <textarea required maxLength={100000} rows={4} value={content} onChange={(e) => setContent(e.target.value)} />
        </label>
        <label className="od-field">
          <span>Category</span>
          <select value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
            <option value="">Uncategorized</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{label(c.name)}</option>)}
          </select>
        </label>
        <button className="od-btn od-btn-primary" disabled={locked || status.busy}>
          Upload via Live Worker
        </button>
        <Note {...status} />
      </form>

      <StatusList items={tracked} />
    </div>
  );
}

function BulkImportBox({
  tenantId,
  categories,
  locked,
  setLocked,
  onUploaded,
}: {
  tenantId: string;
  categories: Category[];
  locked: boolean;
  setLocked: (v: boolean) => void;
  onUploaded: () => Promise<void>;
}) {
  const [files, setFiles] = useState<File[]>([]);
  const [categoryId, setCategoryId] = useState('');
  const [tracked, setTracked] = useState<TrackedUpload[]>([]);
  const [status, run] = useAction();
  const inputRef = useRef<HTMLInputElement>(null);
  const pollIndex = useIndexPoller(tenantId);

  function submit(e: FormEvent) {
    e.preventDefault();
    setLocked(true);

    run(async () => {
      type Item = { key: string; file: File; doc: NewDocument };
      const batches: Item[][] = [];
      const skipped: TrackedUpload[] = [];
      const queuedTargets: Array<{ key: string; title: string }> = [];
      let batch: Item[] = [];
      let bytes = 0;

      for (const file of files) {
        const key = crypto.randomUUID();
        try {
          const doc: NewDocument = {
            title: titleFrom(file),
            content: await readText(file),
            category_id: categoryId || null,
            metadata: { filename: file.name },
          };
          const n = jsonByteSize(doc) + 1;
          if (batch.length === 500 || (batch.length && bytes + n > 1_400_000)) {
            batches.push(batch);
            batch = [];
            bytes = 0;
          }
          batch.push({ key, file, doc });
          bytes += n;
        } catch (err) {
          skipped.push({ key, title: file.name, status: 'skipped', detail: message(err) });
        }
      }
      if (batch.length) batches.push(batch);

      const initial: TrackedUpload[] = [
        ...batches.flat().map((x) => ({ key: x.key, title: x.doc.title, status: 'uploading' as const })),
        ...skipped,
      ];
      setTracked(initial);

      if (!batches.length) throw new Error('No files could be imported (use .txt, .md, .csv, .xlsx or .xls).');

      let accepted = 0;
      for (let i = 0; i < batches.length; i++) {
        try {
          accepted += (await api.addDocuments(tenantId, batches[i].map((x) => x.doc))).accepted;
          const okKeys = new Set(batches[i].map((x) => x.key));
          for (const x of batches[i]) queuedTargets.push({ key: x.key, title: x.doc.title });
          setTracked((prev) => prev.map((item) => (
            okKeys.has(item.key) ? { ...item, status: 'queued', detail: 'In bulk indexing lane' } : item
          )));
        } catch (err) {
          setFiles(batches.slice(i).flat().map((x) => x.file));
          if (inputRef.current) inputRef.current.value = '';
          throw new Error(`${accepted} accepted before error: ${message(err)}`);
        }
      }

      setFiles([]);
      if (inputRef.current) inputRef.current.value = '';
      void onUploaded();

      void pollIndex(queuedTargets, (matchedKey) => {
        setTracked((prev) => prev.map((item) => (
          item.key === matchedKey ? { ...item, status: 'indexed', detail: 'Searchable now' } : item
        )));
      });

      return `${accepted} document${accepted === 1 ? '' : 's'} accepted into bulk queue.`;
    }).finally(() => setLocked(false));
  }

  return (
    <div className="od-card od-upload-box">
      <div className="od-box-head">
        <div>
          <h3>Bulk Imports</h3>
          <small>Multi-file / CSV batch ingestion queue (.txt, .md, .csv, .xlsx, .xls)</small>
        </div>
        <span className="od-lane-badge od-lane-bulk">BULK</span>
      </div>

      <form onSubmit={submit} className="od-form">
        <label className="od-field">
          <span>Select multiple files</span>
          <input
            ref={inputRef}
            type="file"
            multiple
            onChange={(e) => setFiles(Array.from(e.target.files ?? []))}
          />
        </label>
        <label className="od-field">
          <span>Category for batch</span>
          <select value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
            <option value="">Uncategorized</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{label(c.name)}</option>)}
          </select>
        </label>
        <p className="od-muted">
          {files.length ? `${files.length} file${files.length > 1 ? 's' : ''} ready to queue.` : 'No files chosen. Each file becomes one indexed document.'}
        </p>
        <button className="od-btn od-btn-primary" disabled={locked || !files.length}>
          Import batch
        </button>
        <Note {...status} />
      </form>

      <StatusList items={tracked} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Profile Page (/profile)
// ---------------------------------------------------------------------------
function ProfilePage({
  user,
  profile,
  profileWarning,
  storageUsedBytes,
  quotaBytes,
  tenants,
  tenantId,
  onSelectTenant,
  onCreateWorkspace,
  newWorkspaceName,
  setNewWorkspaceName,
  createStatus,
  onProfileSaved,
  onSignOut,
}: {
  user: User;
  profile: UserProfile | null;
  profileWarning: string;
  storageUsedBytes: number;
  quotaBytes: number;
  tenants: Membership[];
  tenantId: string;
  onSelectTenant: (id: string) => void;
  onCreateWorkspace: (e: FormEvent) => void;
  newWorkspaceName: string;
  setNewWorkspaceName: (v: string) => void;
  createStatus: Status;
  onProfileSaved: () => Promise<void>;
  onSignOut: () => void;
}) {
  const [firstName, setFirstName] = useState(profile?.first_name ?? '');
  const [lastName, setLastName] = useState(profile?.last_name ?? '');
  const [country, setCountry] = useState(profile?.country ?? '');
  const [companyName, setCompanyName] = useState(profile?.company_name ?? '');
  const [avatarUrl, setAvatarUrl] = useState(profile?.avatar_url ?? '');
  const [description, setDescription] = useState(profile?.description ?? '');
  const [jobLevel, setJobLevel] = useState(profile?.job_level ?? '');
  const [functionalRole, setFunctionalRole] = useState(profile?.functional_role ?? '');
  const [websiteUrl, setWebsiteUrl] = useState(profile?.website_url ?? '');
  const [linkedinUrl, setLinkedinUrl] = useState(profile?.linkedin_url ?? '');
  const [twitterUrl, setTwitterUrl] = useState(profile?.twitter_url ?? '');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [status, run] = useAction();
  const [deleteStatus, runDelete] = useAction();

  useEffect(() => {
    if (!profile) return;
    setFirstName(profile.first_name ?? '');
    setLastName(profile.last_name ?? '');
    setCountry(profile.country ?? '');
    setCompanyName(profile.company_name ?? '');
    setAvatarUrl(profile.avatar_url ?? '');
    setDescription(profile.description ?? '');
    setJobLevel(profile.job_level ?? '');
    setFunctionalRole(profile.functional_role ?? '');
    setWebsiteUrl(profile.website_url ?? '');
    setLinkedinUrl(profile.linkedin_url ?? '');
    setTwitterUrl(profile.twitter_url ?? '');
  }, [profile]);

  const usedPercent = Math.min(100, quotaBytes > 0 ? Number(((storageUsedBytes / quotaBytes) * 100).toFixed(2)) : 0);
  const previewName = `${firstName} ${lastName}`.trim() || user.email || 'Account';

  async function onPickAvatar(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    run(async () => {
      const dataUrl = await resizeAvatarToDataUrl(file);
      setAvatarUrl(dataUrl);
      return 'Photo ready — click Save profile to apply.';
    });
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    run(async () => {
      await api.updateProfile({
        first_name: firstName.trim() || null,
        last_name: lastName.trim() || null,
        country: country.trim() || null,
        company_name: companyName.trim() || null,
        avatar_url: avatarUrl.trim() || null,
        description: description.trim() || null,
        job_level: jobLevel.trim() || null,
        functional_role: functionalRole.trim() || null,
        website_url: websiteUrl.trim() || null,
        linkedin_url: linkedinUrl.trim() || null,
        twitter_url: twitterUrl.trim() || null,
      });

      await supabase.auth.updateUser({
        data: {
          display_name: `${firstName.trim()} ${lastName.trim()}`.trim() || user.email,
          company_name: companyName.trim(),
        },
      });
      await onProfileSaved();
      return 'Profile saved.';
    });
  }

  function handleDeleteAccount() {
    runDelete(async () => {
      await api.deleteProfile();
      await supabase.auth.signOut();
    });
  }

  return (
    <div className="od-profile-grid">
      <section className="od-card">
        <div className="od-profile-hero">
          <Avatar url={avatarUrl} name={previewName} size={64} />
          <div>
            <h2>{previewName}</h2>
            <p className="od-muted">{user.email}</p>
          </div>
        </div>

        {profileWarning && <p className="od-note od-note-error">{profileWarning}</p>}

        <form onSubmit={submit} className="od-form">
          <div className="od-grid-2">
            <label className="od-field">
              <span>First Name</span>
              <input value={firstName} onChange={(e) => setFirstName(e.target.value)} />
            </label>
            <label className="od-field">
              <span>Last Name</span>
              <input value={lastName} onChange={(e) => setLastName(e.target.value)} />
            </label>
          </div>

          <div className="od-grid-2">
            <label className="od-field">
              <span>Company Name</span>
              <input value={companyName} onChange={(e) => setCompanyName(e.target.value)} />
            </label>
            <label className="od-field">
              <span>Country / Region</span>
              <input value={country} onChange={(e) => setCountry(e.target.value)} />
            </label>
          </div>

          <div className="od-grid-2">
            <label className="od-field">
              <span>Profile Picture (upload image)</span>
              <input type="file" accept="image/*" onChange={onPickAvatar} />
            </label>
            <label className="od-field">
              <span>Or Profile Picture URL</span>
              <input placeholder="https://…" value={avatarUrl.startsWith('data:') ? '' : avatarUrl} onChange={(e) => setAvatarUrl(e.target.value)} />
            </label>
          </div>

          <div className="od-grid-2">
            <label className="od-field">
              <span>Job Level</span>
              <select value={jobLevel} onChange={(e) => setJobLevel(e.target.value)}>
                <option value="">Select job level</option>
                {JOB_LEVELS.map((lvl) => <option key={lvl} value={lvl}>{lvl}</option>)}
              </select>
            </label>
            <label className="od-field">
              <span>Functional Role</span>
              <select value={functionalRole} onChange={(e) => setFunctionalRole(e.target.value)}>
                <option value="">Select role</option>
                {FUNCTIONAL_ROLES.map((r) => <option key={r} value={r}>{r}</option>)}
              </select>
            </label>
          </div>

          <label className="od-field">
            <span>Description</span>
            <textarea rows={3} placeholder="Tell your team about yourself or your company…" value={description} onChange={(e) => setDescription(e.target.value)} />
          </label>

          <div className="od-subsection-label">Company Links</div>
          <label className="od-field">
            <span>Website</span>
            <input type="url" placeholder="https://company.com" value={websiteUrl} onChange={(e) => setWebsiteUrl(e.target.value)} />
          </label>
          <div className="od-grid-2">
            <label className="od-field">
              <span>LinkedIn</span>
              <input type="url" placeholder="https://linkedin.com/company/..." value={linkedinUrl} onChange={(e) => setLinkedinUrl(e.target.value)} />
            </label>
            <label className="od-field">
              <span>X / Twitter</span>
              <input type="url" placeholder="https://x.com/..." value={twitterUrl} onChange={(e) => setTwitterUrl(e.target.value)} />
            </label>
          </div>

          <button className="od-btn od-btn-primary" disabled={status.busy}>
            {status.busy ? 'Saving…' : 'Save profile'}
          </button>
          <Note {...status} />
        </form>
      </section>

      <aside className="od-profile-side">
        {/* Storage Usage Bar */}
        <section className="od-card">
          <h3>Storage Usage</h3>
          <p className="od-muted">
            Used ({usedPercent}%) / Given (100%) — {formatBytes(storageUsedBytes)} of {formatBytes(quotaBytes)}
          </p>
          <div className="od-progress-track" role="progressbar" aria-valuenow={usedPercent} aria-valuemin={0} aria-valuemax={100}>
            <div className="od-progress-fill" style={{ width: `${Math.max(usedPercent, storageUsedBytes > 0 ? 2 : 0)}%` }} />
          </div>
        </section>

        {/* Workspaces */}
        <section className="od-card">
          <h3>Workspaces</h3>
          {tenants.length > 0 && (
            <label className="od-field">
              <span>Active workspace</span>
              <select value={tenantId} onChange={(e) => onSelectTenant(e.target.value)}>
                {tenants.map((t) => (
                  <option key={t.tenant.id} value={t.tenant.id}>
                    {t.tenant.name} ({t.role})
                  </option>
                ))}
              </select>
            </label>
          )}
          <form onSubmit={onCreateWorkspace} className="od-form">
            <label className="od-field">
              <span>New workspace name</span>
              <input required minLength={1} maxLength={100} placeholder="Team or project name" value={newWorkspaceName} onChange={(e) => setNewWorkspaceName(e.target.value)} />
            </label>
            <button className="od-btn od-btn-ghost" disabled={createStatus.busy}>Create workspace</button>
            <Note {...createStatus} />
          </form>
        </section>

        {/* Account Actions */}
        <section className="od-card">
          <h3>Account Actions</h3>
          <div className="od-action-stack">
            <button type="button" className="od-btn od-btn-ghost od-btn-block" onClick={onSignOut}>
              Log Out / Sign Out
            </button>
            {!confirmDelete ? (
              <button type="button" className="od-btn od-btn-danger od-btn-block" onClick={() => setConfirmDelete(true)}>
                Delete Account
              </button>
            ) : (
              <div className="od-confirm-box">
                <p>This removes your OpusDay profile data and signs you out. Full Auth deletion requires a service-role backend endpoint.</p>
                <div className="od-grid-2">
                  <button type="button" className="od-btn od-btn-ghost" onClick={() => setConfirmDelete(false)}>Cancel</button>
                  <button type="button" className="od-btn od-btn-danger" disabled={deleteStatus.busy} onClick={handleDeleteAccount}>
                    Confirm delete
                  </button>
                </div>
              </div>
            )}
            <Note {...deleteStatus} />
          </div>
        </section>
      </aside>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Scoped OpusDay CSS
// ---------------------------------------------------------------------------
const OPUSDAY_CSS = `
:root {
  --od-bg: #f4f6f7;
  --od-surface: #ffffff;
  --od-ink: #0f172a;
  --od-muted: #52606d;
  --od-border: #dce2e6;
  --od-accent: #134e4a;
  --od-accent-hover: #0f3f3c;
  --od-accent-soft: #e6f2f0;
  --od-danger: #b42318;
  --od-danger-soft: #fef3f2;
}

* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  background: var(--od-bg);
  color: var(--od-ink);
}

.od-loading {
  min-height: 100vh;
  display: grid;
  place-items: center;
  color: var(--od-muted);
  font-weight: 500;
}

/* Auth */
.od-auth {
  min-height: 100vh;
  display: grid;
  place-items: center;
  padding: 24px;
  background: linear-gradient(160deg, #f4f6f7 0%, #e6f2f0 100%);
}
.od-auth-card {
  width: 100%;
  max-width: 420px;
  background: var(--od-surface);
  border: 1px solid var(--od-border);
  border-radius: 14px;
  padding: 32px;
  box-shadow: 0 12px 32px rgba(15, 23, 42, 0.06);
}
.od-auth-card-wide { max-width: 520px; }
.od-brand-lg {
  font-size: 28px;
  font-weight: 800;
  letter-spacing: -0.02em;
  color: var(--od-accent);
  margin-bottom: 6px;
}
.od-auth-sub { margin: 0 0 20px; color: var(--od-muted); font-size: 14px; }
.od-auth-switch {
  display: block;
  margin: 16px auto 0;
  background: none;
  border: none;
  color: var(--od-accent);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  text-decoration: underline;
  text-underline-offset: 3px;
}

/* Shell Header & Nav */
.od-shell { min-height: 100vh; display: flex; flex-direction: column; }
.od-topbar {
  background: var(--od-surface);
  padding: 12px 24px;
  border-bottom: 1px solid #eef1f3;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.od-brand {
  background: none;
  border: none;
  padding: 0;
  font-size: 22px;
  font-weight: 800;
  letter-spacing: -0.02em;
  color: var(--od-accent);
  cursor: pointer;
}
.od-workspace-pill {
  display: flex;
  align-items: center;
  gap: 8px;
  background: var(--od-bg);
  border: 1px solid var(--od-border);
  border-radius: 999px;
  padding: 4px 10px 4px 12px;
}
.od-ws-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--od-muted); font-weight: 600; }
.od-workspace-pill select {
  border: none;
  background: transparent;
  font-size: 13px;
  font-weight: 600;
  color: var(--od-ink);
  cursor: pointer;
  outline: none;
}

.od-navbar {
  background: var(--od-surface);
  border-bottom: 1px solid var(--od-border);
  padding: 0 24px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  position: sticky;
  top: 0;
  z-index: 50;
}
.od-nav-links { display: flex; gap: 4px; overflow-x: auto; }
.od-nav-btn {
  background: none;
  border: none;
  border-bottom: 2px solid transparent;
  padding: 12px 14px;
  font-size: 14px;
  font-weight: 600;
  color: var(--od-muted);
  cursor: pointer;
  white-space: nowrap;
}
.od-nav-btn:hover { color: var(--od-ink); }
.od-nav-btn.is-active { color: var(--od-accent); border-bottom-color: var(--od-accent); }

/* User Dropdown */
.od-user-menu { position: relative; }
.od-user-trigger {
  display: flex;
  align-items: center;
  gap: 8px;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 999px;
  padding: 4px 10px 4px 4px;
  cursor: pointer;
  color: var(--od-ink);
}
.od-user-trigger:hover { background: var(--od-bg); border-color: var(--od-border); }
.od-user-name { font-size: 13px; font-weight: 600; max-width: 140px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.od-caret { font-size: 11px; color: var(--od-muted); }

.od-avatar { border-radius: 50%; object-fit: cover; flex-shrink: 0; display: inline-flex; }
.od-avatar-fallback {
  align-items: center;
  justify-content: center;
  background: var(--od-accent);
  color: #fff;
  font-weight: 700;
}

.od-dropdown {
  position: absolute;
  right: 0;
  top: calc(100% + 6px);
  width: 240px;
  background: var(--od-surface);
  border: 1px solid var(--od-border);
  border-radius: 12px;
  box-shadow: 0 12px 28px rgba(15, 23, 42, 0.12);
  padding: 8px;
  z-index: 100;
}
.od-dropdown-head { display: flex; align-items: center; gap: 10px; padding: 8px; }
.od-dropdown-meta { min-width: 0; display: flex; flex-direction: column; }
.od-dropdown-meta strong { font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.od-dropdown-meta small { font-size: 12px; color: var(--od-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.od-dropdown-sep { height: 1px; background: var(--od-border); margin: 4px 0; }
.od-dropdown-item {
  width: 100%;
  text-align: left;
  background: none;
  border: none;
  padding: 9px 10px;
  border-radius: 8px;
  font-size: 13px;
  font-weight: 500;
  color: var(--od-ink);
  cursor: pointer;
}
.od-dropdown-item:hover { background: var(--od-bg); }
.od-dropdown-danger { color: var(--od-danger); }
.od-dropdown-danger:hover { background: var(--od-danger-soft); }

/* Main Layout */
.od-main {
  width: 100%;
  max-width: 1240px;
  margin: 0 auto;
  padding: 24px;
  flex: 1;
}
.od-card {
  background: var(--od-surface);
  border: 1px solid var(--od-border);
  border-radius: 12px;
  padding: 20px;
}
.od-mb { margin-bottom: 16px; }
.od-muted { color: var(--od-muted); font-size: 13px; margin: 4px 0 0; }
.od-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 16px;
}
.od-section-head h2 { margin: 0; font-size: 20px; }

/* Home Grid */
.od-home-grid { display: grid; grid-template-columns: 270px 1fr; gap: 20px; align-items: start; }
.od-filter-panel {
  background: var(--od-surface);
  border: 1px solid var(--od-border);
  border-radius: 12px;
  padding: 18px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.od-panel-head { display: flex; justify-content: space-between; align-items: center; }
.od-panel-head h3 { margin: 0; font-size: 15px; }
.od-stat-box {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
  background: var(--od-accent-soft);
  border-radius: 10px;
  padding: 12px;
}
.od-stat-box > div { display: flex; flex-direction: column; }
.od-stat-num { font-size: 17px; font-weight: 800; color: var(--od-accent); }
.od-stat-label { font-size: 11px; color: var(--od-muted); }

/* Search */
.od-search-box {
  background: var(--od-surface);
  border: 1px solid var(--od-border);
  border-radius: 12px;
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin-bottom: 16px;
}
.od-search-input-wrap {
  display: flex;
  align-items: center;
  gap: 10px;
  border: 1px solid var(--od-border);
  border-radius: 10px;
  padding: 0 12px;
  background: #fafbfb;
  color: var(--od-muted);
}
.od-search-input-wrap:focus-within { border-color: var(--od-accent); background: #fff; }
.od-search-input-wrap input {
  flex: 1;
  border: none;
  background: transparent;
  padding: 12px 0;
  font-size: 15px;
  color: var(--od-ink);
  outline: none;
}
.od-clear-btn { background: none; border: none; font-size: 20px; color: var(--od-muted); cursor: pointer; padding: 0 4px; }
.od-search-controls { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
.od-segmented {
  display: inline-flex;
  background: var(--od-bg);
  border-radius: 8px;
  padding: 3px;
  border: 1px solid var(--od-border);
}
.od-segmented button {
  border: none;
  background: transparent;
  padding: 6px 12px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--od-muted);
  cursor: pointer;
}
.od-segmented button.is-active { background: var(--od-surface); color: var(--od-accent); box-shadow: 0 1px 2px rgba(0,0,0,0.08); }

/* Doc rows */
.od-list-section { margin-top: 8px; }
.od-doc-list { display: flex; flex-direction: column; gap: 8px; }
.od-doc-row {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 12px;
  text-align: left;
  background: var(--od-surface);
  border: 1px solid var(--od-border);
  border-radius: 10px;
  padding: 12px 14px;
  cursor: pointer;
  transition: border-color 0.15s, box-shadow 0.15s;
}
.od-doc-row:hover { border-color: var(--od-accent); box-shadow: 0 4px 14px rgba(19, 78, 74, 0.08); }
.od-doc-icon {
  width: 38px;
  height: 38px;
  border-radius: 9px;
  background: var(--od-accent-soft);
  color: var(--od-accent);
  display: grid;
  place-items: center;
  flex-shrink: 0;
}
.od-doc-info { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.od-doc-info strong { font-size: 14px; color: var(--od-ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.od-doc-info small { font-size: 12px; color: var(--od-muted); }
.od-score-badge {
  font-size: 11px;
  font-weight: 700;
  color: var(--od-accent);
  background: var(--od-accent-soft);
  padding: 4px 8px;
  border-radius: 999px;
  white-space: nowrap;
}
.od-open-hint { font-size: 12px; font-weight: 600; color: var(--od-accent); white-space: nowrap; }

.od-empty-state, .od-empty-ws {
  background: var(--od-surface);
  border: 1px dashed var(--od-border);
  border-radius: 12px;
  padding: 36px 20px;
  text-align: center;
}
.od-inline-form { display: flex; gap: 8px; max-width: 420px; margin: 16px auto 0; }
.od-inline-form input { flex: 1; }

/* Categories Grid */
.od-cat-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
.od-cat-card {
  background: var(--od-surface);
  border: 1px solid var(--od-border);
  border-radius: 12px;
  padding: 20px;
  text-align: left;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 8px;
  transition: transform 0.15s, border-color 0.15s, box-shadow 0.15s;
}
.od-cat-card:hover {
  transform: translateY(-2px);
  border-color: var(--od-accent);
  box-shadow: 0 8px 20px rgba(19, 78, 74, 0.08);
}
.od-cat-icon {
  width: 44px;
  height: 44px;
  border-radius: 10px;
  background: var(--od-accent-soft);
  color: var(--od-accent);
  display: grid;
  place-items: center;
}
.od-cat-card h3 { margin: 4px 0 0; font-size: 16px; color: var(--od-ink); }
.od-cat-card p { margin: 0; font-size: 13px; color: var(--od-muted); flex: 1; }
.od-cat-count { font-size: 12px; font-weight: 700; color: var(--od-accent); }

/* Upload Grid */
.od-upload-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 20px; align-items: start; }
.od-box-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; margin-bottom: 14px; }
.od-box-head h3 { margin: 0; font-size: 17px; }
.od-box-head small { color: var(--od-muted); font-size: 12px; }
.od-lane-badge {
  font-size: 11px;
  font-weight: 800;
  letter-spacing: 0.04em;
  padding: 4px 9px;
  border-radius: 999px;
  background: var(--od-accent-soft);
  color: var(--od-accent);
}
.od-lane-bulk { background: #eef2ff; color: #3730a3; }

.od-track-list { margin-top: 16px; border-top: 1px solid var(--od-border); padding-top: 12px; display: flex; flex-direction: column; gap: 8px; }
.od-track-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; background: var(--od-bg); padding: 8px 12px; border-radius: 8px; }
.od-track-meta { min-width: 0; display: flex; flex-direction: column; }
.od-track-meta strong { font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.od-track-meta small { font-size: 11px; color: var(--od-muted); }
.od-pill { font-size: 11px; font-weight: 700; text-transform: uppercase; padding: 3px 8px; border-radius: 999px; }
.od-pill-uploading { background: #e0f2fe; color: #075985; }
.od-pill-queued { background: #fef3c7; color: #92400e; }
.od-pill-indexed { background: #dcfce7; color: #166534; }
.od-pill-skipped, .od-pill-error { background: var(--od-danger-soft); color: var(--od-danger); }

/* Profile */
.od-profile-grid { display: grid; grid-template-columns: 1.7fr 1fr; gap: 20px; align-items: start; }
.od-profile-hero { display: flex; align-items: center; gap: 16px; margin-bottom: 18px; }
.od-profile-hero h2 { margin: 0; font-size: 20px; }
.od-profile-side { display: flex; flex-direction: column; gap: 16px; }
.od-profile-side h3 { margin: 0 0 8px; font-size: 15px; }
.od-subsection-label { font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: var(--od-muted); margin-top: 6px; }
.od-progress-track { height: 10px; background: var(--od-bg); border: 1px solid var(--od-border); border-radius: 999px; overflow: hidden; margin-top: 8px; }
.od-progress-fill { height: 100%; background: var(--od-accent); border-radius: 999px; transition: width 0.25s ease; }
.od-action-stack { display: flex; flex-direction: column; gap: 10px; }
.od-confirm-box { background: var(--od-danger-soft); border: 1px solid #fecdca; border-radius: 8px; padding: 12px; font-size: 12px; color: var(--od-danger); }
.od-confirm-box p { margin: 0 0 10px; }

/* Forms & Buttons */
.od-form { display: flex; flex-direction: column; gap: 12px; }
.od-grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.od-field { display: flex; flex-direction: column; gap: 5px; font-size: 13px; font-weight: 600; color: var(--od-ink); }
.od-field input, .od-field select, .od-field textarea, .od-inline-form input {
  width: 100%;
  border: 1px solid var(--od-border);
  border-radius: 8px;
  padding: 9px 11px;
  font-size: 14px;
  font-family: inherit;
  color: var(--od-ink);
  background: #fff;
}
.od-field input:focus, .od-field select:focus, .od-field textarea:focus {
  outline: none;
  border-color: var(--od-accent);
  box-shadow: 0 0 0 3px rgba(19, 78, 74, 0.12);
}

.od-btn {
  border: 1px solid transparent;
  border-radius: 8px;
  padding: 9px 16px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s;
}
.od-btn:disabled { opacity: 0.6; cursor: not-allowed; }
.od-btn-block { width: 100%; }
.od-btn-primary { background: var(--od-accent); color: #fff; }
.od-btn-primary:hover:not(:disabled) { background: var(--od-accent-hover); }
.od-btn-ghost { background: #fff; color: var(--od-ink); border-color: var(--od-border); }
.od-btn-ghost:hover:not(:disabled) { background: var(--od-bg); }
.od-btn-danger { background: var(--od-danger); color: #fff; }
.od-btn-danger:hover:not(:disabled) { background: #912018; }
.od-link-btn { background: none; border: none; color: var(--od-accent); font-size: 13px; font-weight: 600; cursor: pointer; padding: 0; }
.od-link-btn:hover { text-decoration: underline; }

.od-note {
  margin: 4px 0 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--od-accent-soft);
  color: var(--od-accent);
  font-size: 13px;
}
.od-note-error { background: var(--od-danger-soft); color: var(--od-danger); }

/* Modal & Toast */
.od-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.55);
  display: grid;
  place-items: center;
  padding: 16px;
  z-index: 1000;
}
.od-modal {
  background: #fff;
  color: var(--od-ink);
  border-radius: 12px;
  width: 100%;
  max-width: 760px;
  max-height: 82vh;
  display: flex;
  flex-direction: column;
  padding: 20px 24px;
}
.od-modal-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; border-bottom: 1px solid var(--od-border); padding-bottom: 12px; }
.od-modal-head h3 { margin: 0 0 2px; }
.od-modal-head small { color: var(--od-muted); }
.od-modal-body { white-space: pre-wrap; font-family: inherit; font-size: 14px; line-height: 1.55; overflow: auto; margin: 16px 0 0; }
.od-toast {
  position: fixed;
  bottom: 20px;
  right: 20px;
  background: var(--od-ink);
  color: #fff;
  padding: 10px 16px;
  border-radius: 8px;
  font-size: 13px;
  z-index: 1100;
}

@media (max-width: 960px) {
  .od-home-grid, .od-profile-grid, .od-upload-grid { grid-template-columns: 1fr; }
  .od-cat-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 560px) {
  .od-main { padding: 14px; }
  .od-cat-grid, .od-grid-2 { grid-template-columns: 1fr; }
  .od-navbar, .od-topbar { padding-left: 14px; padding-right: 14px; }
  .od-user-name { display: none; }
}
`;