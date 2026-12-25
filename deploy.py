"""
Lastrivon ERP -- deploy lastrivon-erp/ to the CloudPanel VPS behind
https://www.erp.lastrivon.tech (host and site user come from deploy_config.json).

Production shape:
  - Next.js 16 (`next start`), PM2 process `lastrivon-erp`, 127.0.0.1:3333.
    CloudPanel's nginx vhost for the site proxies to that port.
  - Code lives in ~/apps/lastrivon-erp (outside the web root ~/htdocs/<domain>,
    so nginx never serves source, .env or uploads as static files).
  - Data lives in ~/data and survives every deploy:
      ~/data/.env           DATABASE_URL, JWT_SECRET, APP_ORIGIN, TRUST_PROXY
      ~/data/lastrivon.db   SQLite database (schema via `prisma migrate deploy`)
      ~/data/uploads/       document attachments (symlinked as <app>/uploads)
    The first deploy writes ~/data/.env with a random JWT_SECRET and seeds the
    demo data into a new database; later deploys never touch either.

  The build runs in a staging dir while the live app keeps serving, then the
  staging dir is swapped in. The previous release is kept in ~/backups/releases
  for --rollback, and the database is copied to ~/backups/db before migrating.

Database safety:
  - Migration guard (deploy, --preflight, --reseed-only), before anything is
    changed: reads _prisma_migrations of the live DB read-only and compares it
    with <source>/prisma/migrations. Rows with rolled_back_at set are ignored, as
    Prisma does. Aborts on a failed migration (finished_at and rolled_back_at
    both NULL), on an applied migration the source has no folder for, and on an
    applied migration whose stored checksum matches neither sha256 of the source
    file's raw bytes nor sha256 with CRLF normalised to LF (Prisma accepts both).
    The sha256 of the live release's copy of each applied migration calibrates
    which hash Prisma stored.
  - Rehearsal: the pending migrations are first applied to a copy of the fresh
    backup (~/backups/db/rehearse-<stamp>.db) by the staging release's prisma,
    run from a new empty directory (no .env there, so prisma.config.ts loads
    nothing) with --config <staging>/prisma.config.ts (schema and migrations
    resolve against the config file) and DATABASE_URL=file:<copy>; the staging
    .env is moved aside while it runs. The copy must pass integrity_check and
    foreign_key_check, keep every table of the backup with no rows lost (rows
    may be added: migrations can carry data fix-ups) and record every source
    migration as finished; the live DB's _prisma_migrations must be unchanged.
    A failed rehearsal keeps the copy and aborts before the live DB is touched
    (the live app keeps serving).
  - If the real migration fails, or leaves a migration unfinished or the DB
    failing integrity_check: pm2 stop, the backup is copied back, pm2 start (the
    old release is still in place), health check, abort.
  - If the new release fails its health check after migrations were applied,
    the previous release goes back together with the pre-migration backup
    (with pm2 stopped): the old release may not read the migrated data, for
    example enum values a migration remapped. Writes made after the backup are
    lost in that case.
  - --rollback alone never touches the database; it warns when the database
    has migrations the restored release does not know and names the newest
    backup.

Demo seed (fresh install, --reseed-only):
  - prisma/seed.ts copies the PDFs named in prisma/fixtures/uploads/pdf_manifest.json
    into <release>/uploads (-> ~/data/uploads) and attaches them to jobcards, with
    assignments; without the manifest it skips that block silently.
  - SKIP_DIRS applies at every depth, so every 'uploads' directory (runtime user
    files) stays here -- except exactly prisma/fixtures/uploads, which is packed. If
    that directory exists, the tarball must hold pdf_manifest.json and every file it
    names, or the deploy aborts before anything is uploaded.
  - Before each seed (fresh install, rehearsal, live) the release being seeded must
    have the manifest and every file it names on the server, or it aborts before the
    database is touched (--reseed-only checks before the backup and before pm2 stop).
  - After the seed rehearsal and after the live seed, Attachment and Assignment are
    counted read-only (at least SEED_ATTACHMENTS / SEED_ASSIGNMENTS, what seed.ts makes
    of the manifest) and every Attachment's file must be in ~/data/uploads. A failed
    rehearsal aborts before the live seed; a failed live check is a failed reseed (pm2
    stop, the pre-reseed backup goes back, pm2 start, health check, abort). A fresh
    install aborts before the release swap instead (there is no backup).
  - The seed's output is logged without npm's warn/notice lines, last 200 lines: its
    summary (one line per table) comes last and stays complete.

Run:
  python deploy.py                # build in staging, migrate, swap, restart, health check
  python deploy.py --check        # read-only status of the live site
  python deploy.py --preflight    # readiness report, migration guard, rehearsal mechanics test
  python deploy.py --rollback     # put the previous release back
  python deploy.py --reseed-only  # fresh demo data for the live release (backup + rehearsal first)

Environment:
  DEPLOY_SOURCE              source tree to deploy (default: lastrivon-erp/ next to this script)
  DEPLOY_CONFIG              credentials file (default: deploy_config.json next to this script)
  DEPLOY_BUILD_NODE_OPTIONS  NODE_OPTIONS for the remote `next build`, e.g. --max-old-space-size=3072

Credentials come from deploy_config.json next to this script (gitignored; or the
file named by DEPLOY_CONFIG). Keys used here: host, site_user, site_password,
site_domain, app_port, host_key_sha256 (checked before the password is sent).
"""

import base64
import hashlib
import io
import json
import os
import posixpath
import re
import shlex
import socket
import sys
import tarfile
import time

import paramiko

def local_dir(value):
    """A local path as an absolute path. On Windows a Git Bash style /c/Users/... (which reaches
    Python unconverted when it is set from PowerShell or cmd) is read as C:/Users/..."""
    value = os.path.expanduser(value)
    if os.name == "nt":
        m = re.match(r"^/([A-Za-z])(/.*)?$", value)
        if m:
            value = f"{m.group(1).upper()}:{m.group(2) or '/'}"
    return os.path.abspath(value)


HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_ROOT = os.path.join(HERE, "lastrivon-erp")
LOCAL_ROOT = local_dir((os.environ.get("DEPLOY_SOURCE") or "").strip() or DEFAULT_ROOT)
CONFIG_PATH = os.environ.get("DEPLOY_CONFIG") or os.path.join(HERE, "deploy_config.json")
BUILD_NODE_OPTIONS = os.environ.get("DEPLOY_BUILD_NODE_OPTIONS", "").strip()

ARGS = sys.argv[1:]
CHECK_ONLY = "--check" in ARGS
ROLLBACK = "--rollback" in ARGS
PREFLIGHT = "--preflight" in ARGS
RESEED_ONLY = "--reseed-only" in ARGS
MODES = ("--check", "--preflight", "--rollback", "--reseed-only")

if not os.path.isfile(CONFIG_PATH):
    print(f"[ERROR] {CONFIG_PATH} not found.", flush=True)
    sys.exit(1)
with open(CONFIG_PATH, "r", encoding="utf-8") as _f:
    CFG = json.load(_f)

HOST = CFG["host"]
SITE_USER = CFG["site_user"]
SITE_PASSWORD = CFG["site_password"]
SITE_DOMAIN = CFG["site_domain"]
APP_PORT = int(CFG.get("app_port", 3333))
HOST_KEY_SHA256 = CFG["host_key_sha256"].strip().removeprefix("SHA256:").rstrip("=")
PM2_NAME = CFG.get("pm2_name", "lastrivon-erp")
KEEP_RELEASES = int(CFG.get("keep_releases", 3))

HOME = f"/home/{SITE_USER}"
APP = f"{HOME}/apps/lastrivon-erp"
STAGING = f"{HOME}/apps/.staging-lastrivon-erp"
DATA = f"{HOME}/data"
DB_FILE = f"{DATA}/lastrivon.db"
RELEASES = f"{HOME}/backups/releases"
DB_BACKUPS = f"{HOME}/backups/db"
NVM_INIT = f'export NVM_DIR="{HOME}/.nvm"; [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"'

# paramiko exec timeouts in seconds. They bound the wait for *any* output, and npm
# install / next build print nothing until they finish (piped through tail); each
# can take 20+ minutes on the VPS.
EXEC_TIMEOUT = 3600
BUILD_TIMEOUT = 5400

# What gets uploaded from lastrivon-erp/. Local databases, node_modules, builds,
# uploads (except the seed's fixtures), tests and e2e stay on this machine.
UPLOAD_DIRS = ["src", "prisma", "public"]
UPLOAD_FILES = ["package.json", "package-lock.json", "next.config.ts", "tsconfig.json",
                "postcss.config.mjs", "eslint.config.mjs", "next-env.d.ts", "prisma.config.ts"]
SKIP_DIRS = {"node_modules", ".next", "__pycache__", "uploads"}
SKIP_EXTS = {".log", ".pid", ".tsbuildinfo", ".db", ".db-journal", ".db-wal", ".db-shm"}
# The seed's drawing fixtures (pdf_manifest.json and the PDFs it names): the one 'uploads'
# directory that is uploaded. Every other one holds runtime user files.
FIXTURES_DIR = "prisma/fixtures/uploads"
FIXTURE_MANIFEST = FIXTURES_DIR + "/pdf_manifest.json"
# What the drawings block of prisma/seed.ts creates from that manifest: 7 attach() calls and
# 11 assignment.create() calls. A seeded database must have at least these.
SEED_ATTACHMENTS = 7
SEED_ASSIGNMENTS = 11
# Output of `npx prisma db seed` for the log: npm's own warn/notice lines dropped, the last 200
# lines kept. The seed ends with its summary ("Seed complete: {", one line per table, ~45
# lines), so the summary stays complete.
SEED_LOG = "2>&1 | sed -E '/^npm (warn|WARN|notice)/d' | tail -n 200"
# Banner line of prisma/schema.prisma -- proves the source (and a remote release) is this app.
APP_MARKER = "Lastrivon ERP"
# Name of the failed-migration row --preflight plants in its temporary copy (never elsewhere).
PROBE_MIGRATION = "99999999999999_deploy_rehearsal_probe"
ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")


def p(text=""):
    try:
        print(text, flush=True)
    except UnicodeEncodeError:
        enc = sys.stdout.encoding or "ascii"
        print(str(text).encode(enc, "replace").decode(enc), flush=True)


def banner(title):
    p("\n" + "=" * 64 + f"\n{title}\n" + "=" * 64)


def q(value):
    """Quote one word for the remote POSIX shell."""
    return shlex.quote(str(value))


def run(ssh, command, timeout=EXEC_TIMEOUT, check=False, quiet=False):
    if not quiet:
        p(f"\n[CMD] {command}")
    _, stdout, stderr = ssh.exec_command(f"{NVM_INIT}; set -o pipefail; {command}", timeout=timeout)
    try:
        out = stdout.read().decode("utf-8", "replace")
        err = stderr.read().decode("utf-8", "replace")
    except socket.timeout:
        raise RuntimeError(f"remote command printed nothing for {timeout}s: {command}") from None
    code = stdout.channel.recv_exit_status()
    if not quiet:
        if out.strip():
            p(out.rstrip())
        if err.strip():
            p(err.rstrip())
        p(f"[exit {code}]")
    if code == -1:
        raise RuntimeError(f"remote command ended without an exit status (connection lost or killed): {command}")
    if check and code != 0:
        raise RuntimeError(f"remote command failed ({code}): {command}")
    return out, err, code


def fingerprint(key):
    return base64.b64encode(hashlib.sha256(key.asbytes()).digest()).decode().rstrip("=")


class PinnedHostKey(paramiko.MissingHostKeyPolicy):
    # Consulted before authentication: a server with the wrong key never gets the password.
    def missing_host_key(self, client, hostname, key):
        fp = fingerprint(key)
        if fp != HOST_KEY_SHA256:
            raise paramiko.SSHException(f"host key mismatch for {hostname}: server presented SHA256:{fp}")


def connect():
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(PinnedHostKey())
    c.connect(HOST, username=SITE_USER, password=SITE_PASSWORD, timeout=30,
              look_for_keys=False, allow_agent=False)
    # Keepalives hold the session open through 20+ minutes of silent npm install / next build.
    c.get_transport().set_keepalive(30)
    return c


def alive(ssh):
    t = ssh.get_transport()
    return t is not None and t.is_active()


def source_tarball():
    """lastrivon-erp/ source as an in-memory .tar.gz (one upload instead of hundreds). Raises, before
    anything is uploaded, when the seed's drawing fixtures are not packed complete."""
    with open(os.path.join(LOCAL_ROOT, "prisma", "schema.prisma"), encoding="utf-8") as f:
        if APP_MARKER not in f.readline():
            raise RuntimeError(f"{LOCAL_ROOT}/prisma/schema.prisma is not {APP_MARKER}")
    buf = io.BytesIO()
    count = 0
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for name in UPLOAD_FILES:
            local = os.path.join(LOCAL_ROOT, name)
            if os.path.isfile(local):
                tar.add(local, arcname=name)
                count += 1
        for top in UPLOAD_DIRS:
            for root, dirs, files in os.walk(os.path.join(LOCAL_ROOT, top)):
                rel = os.path.relpath(root, LOCAL_ROOT).replace(os.sep, "/")
                # SKIP_DIRS at every depth; the only 'uploads' that passes is exactly FIXTURES_DIR.
                dirs[:] = [d for d in dirs if d not in SKIP_DIRS or f"{rel}/{d}" == FIXTURES_DIR]
                for fn in files:
                    if os.path.splitext(fn)[1] in SKIP_EXTS or fn.endswith(SKIP_EXTS_SUFFIX):
                        continue
                    local = os.path.join(root, fn)
                    tar.add(local, arcname=os.path.relpath(local, LOCAL_ROOT).replace(os.sep, "/"))
                    count += 1
    data = buf.getvalue()
    fixtures = os.path.join(LOCAL_ROOT, *FIXTURES_DIR.split("/"))
    if os.path.isdir(fixtures):
        problems = fixture_problems(*tar_fixtures(data))
        if problems:
            raise RuntimeError(f"drawing fixtures in {fixtures} incomplete as packed: {'; '.join(problems)} -- "
                               f"the seed would skip or break its drawings; nothing was uploaded")
    return data, count


SKIP_EXTS_SUFFIX = (".db-journal", ".db-wal", ".db-shm")


def migration_entry(name, sql):
    """One source migration: sha256 of the raw bytes and of the bytes with CRLF -> LF (the two Prisma
    accepts), plus sha256 with every line ending as CRLF (only to explain a mismatch)."""
    if sql is None:
        return {"name": name, "raw": None, "lf": None, "crlf": None}
    lf = sql.replace(b"\r\n", b"\n")
    return {"name": name, "raw": hashlib.sha256(sql).hexdigest(), "lf": hashlib.sha256(lf).hexdigest(),
            "crlf": hashlib.sha256(lf.replace(b"\n", b"\r\n")).hexdigest()}


def local_migrations():
    """<LOCAL_ROOT>/prisma/migrations/<name>/migration.sql on disk, sorted by folder name."""
    base = os.path.join(LOCAL_ROOT, "prisma", "migrations")
    found = []
    if os.path.isdir(base):
        for name in sorted(os.listdir(base)):
            folder = os.path.join(base, name)
            if not os.path.isdir(folder):
                continue
            sql = None
            if os.path.isfile(os.path.join(folder, "migration.sql")):
                with open(os.path.join(folder, "migration.sql"), "rb") as f:
                    sql = f.read()
            found.append(migration_entry(name, sql))
    return found


def tar_migrations(data):
    """The migrations inside the packed tarball -- exactly the bytes [2] uploads."""
    found = {}
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tar:
        for member in tar.getmembers():
            parts = member.name.split("/")
            if len(parts) < 4 or parts[:2] != ["prisma", "migrations"]:
                continue  # also skips prisma/migrations/migration_lock.toml
            found.setdefault(parts[2], None)
            if len(parts) == 4 and parts[3] == "migration.sql" and member.isfile():
                found[parts[2]] = tar.extractfile(member).read()
    return [migration_entry(name, found[name]) for name in sorted(found)]


def tar_fixtures(data):
    """(text of pdf_manifest.json or None, names of the files next to it) inside the packed tarball."""
    manifest, names = None, set()
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tar:
        for member in tar.getmembers():
            if member.isfile() and posixpath.dirname(member.name) == FIXTURES_DIR:
                names.add(posixpath.basename(member.name))
                if member.name == FIXTURE_MANIFEST:
                    manifest = tar.extractfile(member).read().decode("utf-8", "replace")
    return manifest, names


def fixture_problems(manifest, names):
    """What keeps prisma/seed.ts from attaching its drawings. `manifest` is the text of
    pdf_manifest.json (None: there is none), `names` the files next to it. The seed reads a list of
    {storedName, filename, pages, size} and copies each storedName into <release>/uploads."""
    if manifest is None:
        return [f"no {FIXTURE_MANIFEST}"]
    try:
        entries = json.loads(manifest)
    except ValueError as e:
        return [f"{FIXTURE_MANIFEST} is not valid JSON ({e})"]
    if not isinstance(entries, list) or not entries:
        return [f"{FIXTURE_MANIFEST} names no files"]
    problems = []
    for entry in entries:
        name = entry.get("storedName") if isinstance(entry, dict) else None
        if not isinstance(name, str) or name in ("", ".", "..") or posixpath.basename(name) != name:
            problems.append(f"{FIXTURE_MANIFEST} has an entry without a plain storedName: {str(entry)[:80]}")
        elif name not in names:
            problems.append(f"{FIXTURES_DIR}/{name} is missing (named in pdf_manifest.json)")
    return problems


# -- scripts for python3 on the server (sent over stdin) -----------------------

# Writes ~/data/.env once, with a fresh random JWT_SECRET.
WRITE_ENV_PY = r'''
import os, secrets, sys
path, db, origin = sys.argv[1:4]
if os.path.exists(path):
    sys.exit(0)
body = (
    f'DATABASE_URL="file:{db}"\n'
    f'JWT_SECRET="{secrets.token_urlsafe(48)}"\n'
    f'APP_ORIGIN="{origin}"\n'
    'TRUST_PROXY="true"\n'
    'NEXT_PUBLIC_DEMO_LOGIN="false"\n'
)
fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
os.write(fd, body.encode()); os.close(fd)
print("wrote", path)
'''

# Consistent online copy of the SQLite database (source opened read-only), verified
# with integrity_check before it gets its final name.
BACKUP_DB_PY = r'''
import os, sqlite3, sys
from urllib.parse import quote
os.umask(0o077)
src, dest = sys.argv[1:3]
tmp = dest + ".tmp"
a = sqlite3.connect("file:" + quote(src) + "?mode=ro", uri=True, timeout=30)
b = sqlite3.connect(tmp)
a.backup(b)
a.close()
check = [r[0] for r in b.execute("PRAGMA integrity_check(5)")]
b.close()
if os.path.exists(tmp + "-wal") and os.path.getsize(tmp + "-wal") > 0:
    sys.exit("backup left a non-empty WAL file; not trusting " + tmp)
for extra in (tmp + "-wal", tmp + "-shm"):
    if os.path.exists(extra):
        os.remove(extra)
if check != ["ok"]:
    os.remove(tmp)
    sys.exit("backup failed integrity_check: " + "; ".join(check))
os.chmod(tmp, 0o600); os.rename(tmp, dest)
print("backup", dest, os.path.getsize(dest), "bytes, integrity ok")
'''

# Read-only: _prisma_migrations rows of the live DB, plus sha256 of the live release's
# copy of every migration named there (calibrates which hash Prisma stored).
GUARD_PY = r'''
import hashlib, json, os, sqlite3, sys
from urllib.parse import quote
db, app = sys.argv[1:3]
res = {"exists": os.path.exists(db), "size": 0, "tables": 0, "has_table": False, "rows": []}
if res["exists"]:
    res["size"] = os.path.getsize(db)
if res["size"] > 0:
    con = sqlite3.connect("file:" + quote(db) + "?mode=ro", uri=True, timeout=30)
    try:
        names = [r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'")]
        res["tables"] = len([n for n in names if not n.startswith("sqlite_")])
        res["has_table"] = "_prisma_migrations" in names
        if res["has_table"]:
            for name, checksum, fin, rb in con.execute(
                    "SELECT migration_name, checksum, finished_at, rolled_back_at FROM _prisma_migrations "
                    "ORDER BY started_at, migration_name"):
                res["rows"].append({"name": name, "checksum": checksum,
                                    "finished": fin is not None, "rolled_back": rb is not None})
    finally:
        con.close()
mig = os.path.join(app, "prisma", "migrations")
res["release_dirs"] = (sorted(d for d in os.listdir(mig) if os.path.isdir(os.path.join(mig, d)))
                       if os.path.isdir(mig) else None)
res["release_hashes"] = {}
for r in res["rows"]:
    n = r["name"]
    f = os.path.join(mig, n, "migration.sql")
    h = None
    if n and "/" not in n and n not in (".", "..") and os.path.isfile(f):
        with open(f, "rb") as fh:
            h = hashlib.sha256(fh.read()).hexdigest()
    res["release_hashes"][n] = h
print(json.dumps(res))
'''

# Read-only state of one SQLite file; argv[2] picks the parts:
#   migrations  -> digest of every _prisma_migrations row, finished and failed names
#   tables      -> row count of every table
#   integrity   -> PRAGMA integrity_check
#   fk          -> PRAGMA foreign_key_check (count and table names only)
#   seed        -> User/Party/Item counts, max(Party.id), max(User.createdAt)
#   drawings    -> Attachment/Assignment counts; with argv[3] (an uploads dir) also the stored files
#                  of Attachment rows that are no regular file there (count, up to 10 names)
DB_STATE_PY = r'''
import hashlib, json, os, sqlite3, sys
from urllib.parse import quote
path, what = sys.argv[1], set(sys.argv[2].split(","))
if not os.path.isfile(path):
    sys.exit("no such database file: " + path)
con = sqlite3.connect("file:" + quote(path) + "?mode=ro", uri=True, timeout=30)
qi = lambda n: '"' + n.replace('"', '""') + '"'
res = {}
try:
    names = [r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")]
    if "migrations" in what:
        rows, finished, failed = [], [], []
        if "_prisma_migrations" in names:
            rows = con.execute("SELECT * FROM _prisma_migrations ORDER BY id").fetchall()
            finished = [r[0] for r in con.execute("SELECT migration_name FROM _prisma_migrations "
                                                  "WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL")]
            failed = [r[0] for r in con.execute("SELECT migration_name FROM _prisma_migrations "
                                                "WHERE finished_at IS NULL AND rolled_back_at IS NULL")]
        res["mig_count"] = len(rows)
        res["mig_digest"] = hashlib.sha256(json.dumps(rows, default=str).encode()).hexdigest()
        res["finished"] = sorted(set(finished))
        res["failed"] = sorted(set(failed))
    if "tables" in what:
        res["tables"] = dict((n, con.execute("SELECT COUNT(*) FROM " + qi(n)).fetchone()[0])
                             for n in names if not n.startswith("sqlite_"))
    if "integrity" in what:
        res["integrity"] = [r[0] for r in con.execute("PRAGMA integrity_check(20)")]
    if "fk" in what:
        fk = con.execute("PRAGMA foreign_key_check").fetchall()
        res["fk_count"] = len(fk)
        res["fk_tables"] = sorted(set(r[0] for r in fk))[:20]
    if "seed" in what:
        def scalar(sql):
            try:
                return con.execute(sql).fetchone()[0]
            except sqlite3.Error:
                return None
        res["party_max_id"] = scalar('SELECT MAX(id) FROM "Party"')
        res["parties"] = scalar('SELECT COUNT(*) FROM "Party"')
        res["users"] = scalar('SELECT COUNT(*) FROM "User"')
        res["items"] = scalar('SELECT COUNT(*) FROM "Item"')
        res["user_max_created"] = scalar('SELECT MAX(createdAt) FROM "User"')
    if "drawings" in what:
        count = lambda t: con.execute("SELECT COUNT(*) FROM " + qi(t)).fetchone()[0] if t in names else None
        res["attachments"], res["assignments"] = count("Attachment"), count("Assignment")
        if len(sys.argv) > 3:
            up = sys.argv[3]
            stored = ([r[0] for r in con.execute('SELECT "storedName" FROM "Attachment"')]
                      if "Attachment" in names else [])
            gone = sorted(set(str(n) for n in stored if not n or os.path.basename(n) != n
                              or not os.path.isfile(os.path.join(up, n))))
            res["files_missing"], res["files_missing_names"] = len(gone), gone[:10]
finally:
    con.close()
print(json.dumps(res))
'''

# Read-only: the seed's drawing fixtures in a release -- the text of pdf_manifest.json and the
# regular files next to it (fixture_problems() judges them).
FIXTURES_PY = r'''
import json, os, sys
d = os.path.join(sys.argv[1], "prisma", "fixtures", "uploads")
res = {"manifest": None, "files": []}
if os.path.isdir(d):
    res["files"] = sorted(n for n in os.listdir(d) if os.path.isfile(os.path.join(d, n)))
m = os.path.join(d, "pdf_manifest.json")
if os.path.isfile(m):
    with open(m, encoding="utf-8", errors="replace") as fh:
        res["manifest"] = fh.read()
print(json.dumps(res))
'''

# --preflight only: plants a failed migration row in a rehearsal copy (refuses any other file).
PROBE_PY = r'''
import datetime, os, sqlite3, sys, uuid
path, backups, name = sys.argv[1:4]
real = os.path.realpath(path)
if os.path.dirname(real) != os.path.realpath(backups) or not os.path.basename(real).startswith("rehearse-"):
    sys.exit("refusing: " + path + " is not a rehearsal copy in " + backups)
con = sqlite3.connect(real, timeout=30)
now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000+00:00")
con.execute("INSERT INTO _prisma_migrations (id, checksum, finished_at, migration_name, logs, rolled_back_at, "
            "started_at, applied_steps_count) VALUES (?, ?, NULL, ?, NULL, NULL, ?, 0)",
            (str(uuid.uuid4()), "0" * 64, name, now))
con.commit()
con.close()
print("probe row", name, "planted in", path)
'''

# Read-only activity summary: aggregates only, never row contents.
ACTIVITY_PY = r'''
import datetime, json, sqlite3, sys
from urllib.parse import quote
db = sys.argv[1]
con = sqlite3.connect("file:" + quote(db) + "?mode=ro", uri=True, timeout=30)
qi = lambda n: '"' + n.replace('"', '""') + '"'
NORM = ("CASE WHEN typeof(createdAt) IN ('integer', 'real') "
        "THEN strftime('%Y-%m-%dT%H:%M:%SZ', createdAt / 1000, 'unixepoch') ELSE createdAt END")
try:
    names = [r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")]
    cols = lambda t: set(r[1] for r in con.execute("PRAGMA table_info(" + qi(t) + ")"))
    counts = dict((n, con.execute("SELECT COUNT(*) FROM " + qi(n)).fetchone()[0]) for n in names)
    journal = con.execute("PRAGMA journal_mode").fetchone()[0]
    audit = None
    if "AuditLog" in names and "createdAt" in cols("AuditLog"):
        today = datetime.datetime.now(datetime.timezone.utc).date()
        days = [(today - datetime.timedelta(days=i)).isoformat() for i in range(13, -1, -1)]
        per = dict(con.execute("SELECT d, COUNT(*) FROM (SELECT substr(" + NORM + ", 1, 10) AS d FROM AuditLog) "
                               "WHERE d >= ? GROUP BY d", (days[0],)).fetchall())
        audit = [[d, per.get(d, 0)] for d in days]
    newest = []
    for t in ("User", "Party", "SalesOrder", "SalesInvoice", "PurchaseOrder", "Jobcard"):
        if t in names and "createdAt" in cols(t):
            newest.append([t, True, con.execute("SELECT MAX(" + NORM + ") FROM " + qi(t)).fetchone()[0], None])
        elif t in names and "date" in cols(t):
            # No createdAt column: report the newest document date instead (still an aggregate).
            newest.append([t, False, None, con.execute("SELECT MAX(" + NORM.replace("createdAt", '"date"') + ") FROM "
                                                       + qi(t)).fetchone()[0]])
        else:
            newest.append([t, False, None, None])
finally:
    con.close()
print(json.dumps({"journal": journal, "counts": counts, "audit": audit, "newest": newest}))
'''

# Key NAMES of ~/data/.env and whether its DATABASE_URL is file:<DB_FILE>. Never values.
ENV_KEYS_PY = r'''
import json, os, re, stat, sys
path, expected = sys.argv[1:3]
res = {"exists": os.path.isfile(path), "names": [], "database_url_matches": None, "mode": None}
if res["exists"]:
    res["mode"] = "%o" % stat.S_IMODE(os.stat(path).st_mode)
    with open(path, encoding="utf-8", errors="replace") as fh:
        for line in fh:
            m = re.match(r"\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$", line)
            if not m:
                continue
            res["names"].append(m.group(1))
            if m.group(1) == "DATABASE_URL":
                v = m.group(2)
                if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
                    v = v[1:-1]
                else:
                    v = re.split(r"\s+#", v, 1)[0]
                res["database_url_matches"] = (v == expected)
print(json.dumps(res))
'''

# node -e: does process.loadEnvFile (prisma.config.ts) leave an existing DATABASE_URL alone?
LOADENV_JS = (
    "const fs=require('fs'),path=require('path');"
    "const f=path.join(process.argv[1],'.env');"
    "fs.writeFileSync(f,'DATABASE_URL=\"file:/nonexistent/from-env-file.db\"\\n"
    "LOADENV_PROBE_FILE_ONLY=\"from-file\"\\n',{mode:0o600});"
    "process.loadEnvFile(f);"
    "console.log(JSON.stringify({db:process.env.DATABASE_URL,"
    "fileOnly:process.env.LOADENV_PROBE_FILE_ONLY,node:process.version}));"
)
LOADENV_EXPECT = "file:/nonexistent/from-environment.db"


def run_py(ssh, script, *args, timeout=EXEC_TIMEOUT, quiet=False):
    _, stdout, stderr = ssh.exec_command("python3 - " + " ".join(q(a) for a in args), timeout=timeout)
    stdout.channel.sendall(script.encode())
    stdout.channel.shutdown_write()
    try:
        out, err = stdout.read().decode("utf-8", "replace"), stderr.read().decode("utf-8", "replace")
    except socket.timeout:
        raise RuntimeError(f"remote python printed nothing for {timeout}s") from None
    if stdout.channel.recv_exit_status() != 0:
        raise RuntimeError(f"remote python failed: {(out + err).strip()[-500:]}")
    if out.strip() and not quiet:
        p("  " + out.strip())
    return out


def run_json(ssh, script, *args):
    out = run_py(ssh, script, *args, quiet=True)
    try:
        return json.loads(out.strip().splitlines()[-1])
    except (ValueError, IndexError):
        raise RuntimeError(f"remote python printed no JSON: {out.strip()[-300:]}") from None


def db_state(ssh, path, what, *extra):
    return run_json(ssh, DB_STATE_PY, path, what, *extra)


def require_fixtures(ssh, release, consequence):
    """The seed's drawing fixtures in `release` on the server (read-only). Raises unless
    pdf_manifest.json and every file it names are there (`consequence` says what was not done);
    returns the number of files the manifest names."""
    info = run_json(ssh, FIXTURES_PY, release)
    problems = fixture_problems(info["manifest"], set(info["files"]))
    if problems:
        for x in problems:
            p(f"[FIXTURES] {release}: {x}")
        raise RuntimeError(f"{release} lacks the seed's drawing fixtures ({len(problems)} problem(s), first: "
                           f"{problems[0]}) -- {consequence}")
    n = len(json.loads(info["manifest"]))
    p(f"[FIXTURES] {release}/{FIXTURE_MANIFEST} and the {n} files it names are in place")
    return n


def drawing_problems(st, label):
    """Post-seed check of `st` (db_state part "drawings" with the uploads dir): the drawings block of
    prisma/seed.ts ran and every Attachment's stored file is in DATA/uploads."""
    problems = []
    for key, table, want in (("attachments", "Attachment", SEED_ATTACHMENTS),
                             ("assignments", "Assignment", SEED_ASSIGNMENTS)):
        if (st.get(key) or 0) < want:
            problems.append(f"{label} has {st.get(key)} {table} rows after the seed, expected at least {want}")
    if st.get("files_missing") is None:
        problems.append(f"{label}: the Attachment files in {DATA}/uploads were not checked")
    elif st["files_missing"]:
        problems.append(f"{st['files_missing']} Attachment file(s) of {label} missing from {DATA}/uploads: "
                        + ", ".join(st["files_missing_names"]))
    return problems


def http_status(ssh, url, insecure=False, cookie=None, redirect=False):
    hdr = f"-H 'Cookie: {cookie}' " if cookie else ""
    # redirect=True: "<code> <Location>" (curl does not follow it).
    fmt = "%{http_code} %{redirect_url}" if redirect else "%{http_code}"
    out, _, _ = run(ssh, f"curl -s{'k' if insecure else ''} -o /dev/null -w '{fmt}' {hdr}"
                         f"--max-time 25 {url} || true", quiet=True)
    return out.strip() or "no response"


def health(ssh):
    for _ in range(10):
        time.sleep(3)
        if http_status(ssh, f"http://127.0.0.1:{APP_PORT}/login") == "200":
            break
    login = http_status(ssh, f"http://127.0.0.1:{APP_PORT}/login")
    # A dummy session cookie must be rejected (401): proves JWT_SECRET is loaded and the DB answers.
    me = http_status(ssh, f"http://127.0.0.1:{APP_PORT}/api/auth/me", cookie="lastrivon_session=health.check")
    # Certificate verified (Let's Encrypt is issued); informational only, not part of the verdict.
    public = http_status(ssh, f"https://{SITE_DOMAIN}/login")
    p(f"[local]  GET 127.0.0.1:{APP_PORT}/login -> {login}")
    p(f"[local]  GET /api/auth/me (dummy session) -> {me}  (expect 401)")
    p(f"[public] GET https://{SITE_DOMAIN}/login -> {public}")
    if SITE_DOMAIN.startswith("www."):
        # Informational too: the bare host must redirect to www, by the CloudPanel vhost (301) or by the
        # app (308), which fires only if nginx forwards the browser's Host header to the app.
        bare = SITE_DOMAIN[len("www."):]
        p(f"[public] GET https://{bare}/login -> {http_status(ssh, f'https://{bare}/login', redirect=True)}  "
          f"(expect 301 or 308 to https://{SITE_DOMAIN}/login)")
    return login == "200" and me == "401"


def pm2_exists(ssh):
    return run(ssh, f"pm2 describe {q(PM2_NAME)} >/dev/null 2>&1", quiet=True)[2] == 0


def pm2_start(ssh):
    env = f"NODE_ENV=production TZ=Asia/Kolkata PORT={APP_PORT}"
    if pm2_exists(ssh):
        run(ssh, f"cd {q(APP)} && {env} pm2 restart {q(PM2_NAME)} --update-env 2>&1 | cat", check=True)
    else:
        run(ssh, f"cd {q(APP)} && {env} pm2 start node_modules/next/dist/bin/next --name {q(PM2_NAME)} "
                 f"--cwd {q(APP)} -- start -p {APP_PORT} -H 127.0.0.1 2>&1 | cat", check=True)
    run(ssh, "pm2 save 2>&1 | cat")
    # Bring the app back after a reboot (site users cannot run `pm2 startup`).
    line = f"@reboot bash -lc '{NVM_INIT}; pm2 resurrect' >/dev/null 2>&1"
    run(ssh, f"(crontab -l 2>/dev/null | grep -q 'pm2 resurrect') || "
             f"((crontab -l 2>/dev/null; echo \"{line}\") | crontab -)")


# -- migration guard ------------------------------------------------------------
def checksum_matches(stored, hexdigest):
    """Prisma's comparison: lower-case sha256 hex, also in its old format without zero padding."""
    if not stored or not hexdigest:
        return False
    digest = bytes.fromhex(hexdigest)
    stored = stored.strip().lower()
    return stored == digest.hex() or stored == "".join(f"{b:x}" for b in digest)


def mismatch_reason(stored, local, release_hash):
    if local["raw"] is None:
        return "the source folder has no migration.sql"
    if checksum_matches(stored, local.get("crlf")):
        return ("line endings only: the applied file had CRLF where the source has LF; deploy from a copy that "
                "keeps the CRLF bytes (for example the working tree) instead of an LF checkout")
    if release_hash is None:
        return "the live release has no copy of this migration -- cannot calibrate"
    if checksum_matches(stored, release_hash):
        return ("the live release copy is what was applied and the source file differs from it: "
                "the migration was edited after it was applied (never edit an applied migration)")
    if release_hash in (local["raw"], local["lf"]):
        return ("source and live release copy have the same content, yet the stored checksum matches "
                "neither: Prisma stored a hash computed differently")
    return "stored checksum, source file and live release copy all differ"


def migration_guard(ssh, local, source_label="on disk"):
    """Live _prisma_migrations (read-only) against the source migrations `local`.

    Returns a dict: ok, fresh, applied, pending (Prisma's order), failed, release_dirs,
    release_unapplied, mismatches, problems. Rows with rolled_back_at set are ignored.
    """
    names = [m["name"] for m in local]
    by_name = {m["name"]: m for m in local}
    g = {"ok": True, "fresh": False, "applied": [], "pending": [], "failed": [], "release_dirs": None,
         "release_unapplied": [], "mismatches": [], "problems": []}
    p(f"[GUARD] source            : {os.path.join(LOCAL_ROOT, 'prisma', 'migrations')}, "
      f"{len(local)} migrations ({source_label})")
    info = run_json(ssh, GUARD_PY, DB_FILE, APP)
    g["release_dirs"] = info["release_dirs"]
    if not info["exists"] or not info["size"]:
        p(f"[GUARD] live database     : {DB_FILE} does not exist (fresh install) -- guard skipped")
        g["fresh"] = True
        g["pending"] = names
        return g
    p(f"[GUARD] live database     : {DB_FILE} ({info['size']} bytes, {info['tables']} tables), read-only")
    if not info["has_table"] and info["tables"]:
        g["problems"].append(f"the live database has {info['tables']} tables but no _prisma_migrations table")
    rows = info["rows"]
    active = [r for r in rows if not r["rolled_back"]]
    applied = [r for r in active if r["finished"]]
    g["failed"] = [r["name"] for r in active if not r["finished"]]
    g["applied"] = [r["name"] for r in applied]
    p(f"[GUARD] _prisma_migrations: {len(applied)} applied, {len(g['failed'])} failed, "
      f"{len(rows) - len(active)} rolled back (ignored)")
    for name in g["failed"]:
        g["problems"].append(f"failed migration in the live database (finished_at and rolled_back_at NULL): {name}")
    calibrated = by_raw = by_lf = 0
    for r in applied:
        name, stored = r["name"], r["checksum"]
        release_hash = info["release_hashes"].get(name)
        if checksum_matches(stored, release_hash):
            calibrated += 1
        m = by_name.get(name)
        if m is None:
            g["problems"].append(f"applied migration has no folder in the source: {name}")
            continue
        if checksum_matches(stored, m["raw"]):
            by_raw += 1
            continue
        if checksum_matches(stored, m["lf"]):
            by_lf += 1
            continue
        g["mismatches"].append(name)
        g["problems"].append(f"stored checksum matches neither source hash: {name}")
        p(f"[GUARD] MISMATCH {name}: stored={(stored or '-')[:12]} local_raw={(m['raw'] or '-')[:12]} "
          f"local_lf={(m['lf'] or '-')[:12]} live_release={(release_hash or '-')[:12]}")
        p(f"          {mismatch_reason(stored, m, release_hash)}")
    p(f"[GUARD] calibration       : stored checksum == sha256(raw bytes of the live release copy) "
      f"for {calibrated}/{len(applied)} applied migrations")
    p(f"[GUARD] source checksums  : {by_raw + by_lf}/{len(applied)} applied migrations match "
      f"(raw bytes {by_raw}, CRLF->LF {by_lf})")
    active_names = {r["name"] for r in active}
    g["pending"] = [n for n in names if n not in active_names]
    for n in g["pending"]:
        if by_name[n]["raw"] is None:
            g["problems"].append(f"pending migration folder has no migration.sql: {n}")
    if g["release_dirs"] is not None:
        g["release_unapplied"] = [d for d in g["release_dirs"] if d not in set(g["applied"])]
        if g["release_unapplied"]:
            p(f"[GUARD] note              : the live release has {len(g['release_unapplied'])} migration(s) "
              f"the live database has not applied: {', '.join(g['release_unapplied'])}")
    p(f"[GUARD] pending           : {len(g['pending'])}" + (", in order:" if g["pending"] else ""))
    for n in g["pending"]:
        p(f"          {n}")
    g["ok"] = not g["problems"]
    for x in g["problems"]:
        p(f"[GUARD] ABORT: {x}")
    if g["ok"]:
        p("[GUARD] OK")
    return g


# -- rehearsal mechanism ------------------------------------------------------------
def prisma_migrate(ssh, release, db_path, tag):
    """`prisma migrate deploy` of `release` against the SQLite file `db_path`, and only that file.

    It runs in a new empty directory under ~/backups/db: prisma.config.ts loads <cwd>/.env and
    there is none. The release's own prisma binary gets --config <release>/prisma.config.ts and
    Prisma resolves `schema` and `migrations.path` against that file's directory. DATABASE_URL
    names the target explicitly, so nothing in the process knows the live path unless it is the
    target. Returns (output, exit code, physical cwd).
    """
    cwd = f"{DB_BACKUPS}/{tag}.cwd"
    cmd = (f"mkdir -m 700 {q(cwd)} && cd {q(cwd)} && test ! -e .env && echo \"[cwd] $(pwd -P)\" && "
           f"DATABASE_URL={q('file:' + db_path)} NO_COLOR=1 {q(release + '/node_modules/.bin/prisma')} "
           f"migrate deploy --config {q(release + '/prisma.config.ts')} 2>&1 | tail -n 200")
    try:
        out, _, code = run(ssh, cmd)
    finally:
        run(ssh, f"rm -rf {q(cwd)}", quiet=True)
    m = re.search(r"^\[cwd\] (\S+)\s*$", out, re.M)
    return out, code, (m.group(1) if m else cwd)


def check_prisma_output(out, code, release, db_path, cwd, n_migrations, expect):
    """Prove from prisma's own report which schema, migrations and database it used."""
    text = ANSI_RE.sub("", out)
    problems = []
    if code != 0:
        problems.append(f"prisma migrate deploy exited {code}")
    want = posixpath.join(release, "prisma", "schema.prisma")
    m = re.search(r"Prisma schema loaded from (\S+)", text)
    got = posixpath.normpath(posixpath.join(cwd, m.group(1))) if m else None
    if got != want:
        problems.append(f"prisma loaded the schema from {got}, expected {want}")
    m = re.search(r"(\d+) migrations? found in prisma/migrations", text)
    found = int(m.group(1)) if m else 0
    if found != n_migrations:
        problems.append(f"prisma found {found} migrations, expected the {n_migrations} in {release}/prisma/migrations")
    target = posixpath.basename(db_path)
    if f'SQLite database "{target}"' not in text:
        problems.append(f"prisma did not name {target} as its datasource")
    if expect:
        missing = [n for n in expect if n not in text]
        if "have been applied" not in text or missing:
            problems.append("prisma did not report as applied: " + ", ".join(missing or expect))
    elif "No pending migrations to apply." not in text:
        problems.append("prisma did not report 'No pending migrations to apply.'")
    return problems


def verify_migrated_copy(before, after, local_names, pending):
    """Problems of a migrated rehearsal copy. Every table of the backup must still exist and must
    not have lost rows. A table may gain rows: migrations can carry data fix-ups (for example
    20261224010000_round2_planning_quality_finance_service adds 5 ledger accounts to Account with
    INSERT ... WHERE NOT EXISTS); grown_tables() lists them for the report."""
    problems = []
    if after.get("integrity") != ["ok"]:
        problems.append("integrity_check: " + "; ".join(after.get("integrity") or ["no result"])[:300])
    if after.get("fk_count"):
        problems.append(f"foreign_key_check: {after['fk_count']} violation(s) in {', '.join(after['fk_tables'])}")
    for table, count in sorted(before["tables"].items()):
        if table == "_prisma_migrations":
            continue
        now = after["tables"].get(table)
        if now is None:
            problems.append(f"table {table} is gone (the backup has {count} rows)")
        elif now < count:
            problems.append(f"table {table}: {count} rows in the backup, {now} after migrating (rows lost)")
    unfinished = [n for n in local_names if n not in after["finished"]]
    if unfinished:
        problems.append("not recorded as finished: " + ", ".join(unfinished))
    if after["failed"]:
        problems.append("failed migration rows: " + ", ".join(after["failed"]))
    if after["mig_count"] != before["mig_count"] + len(pending):
        problems.append(f"_prisma_migrations has {after['mig_count']} rows, expected "
                        f"{before['mig_count']} + {len(pending)}")
    return problems


def grown_tables(before, after):
    """[(table, rows in the backup, rows after migrating)] for the tables the migrations added rows to."""
    return [(t, c, after["tables"][t]) for t, c in sorted(before["tables"].items())
            if t != "_prisma_migrations" and after["tables"].get(t, c) > c]


def copy_files(path):
    return " ".join(q(path + s) for s in ("", ".tmp", "-wal", "-shm", "-journal"))


def keep_copy(ssh, path):
    run(ssh, f"for f in {copy_files(path)}; do [ -e \"$f\" ] && chmod 600 \"$f\"; done; true", quiet=True)


def drop_copy(ssh, path):
    run(ssh, f"rm -f {copy_files(path)}", check=True, quiet=True)


def rehearse_migrations(ssh, backup, stamp, local_names, pending):
    """[5b] Apply the pending migrations to a copy of `backup`; raise unless the copy checks out."""
    copy = f"{DB_BACKUPS}/rehearse-{stamp}.db"
    p(f"\n[REHEARSAL] prisma migrate deploy from {STAGING} against a copy of the backup")
    p(f"[REHEARSAL] copy: {copy}")
    run(ssh, f"cp {q(backup)} {q(copy)} && chmod 600 {q(copy)}", check=True)
    live_before = db_state(ssh, DB_FILE, "migrations")
    before = db_state(ssh, backup, "migrations,tables")
    problems, after = [], None
    env_file, env_hold = f"{STAGING}/.env", f"{STAGING}/.env.rehearsal-hold"
    try:
        # The staging .env (a copy of ~/data/.env, DATABASE_URL = the live DB) is moved aside while
        # prisma runs, so not even a config that loaded the .env next to itself could find the live path.
        run(ssh, f"mv {q(env_file)} {q(env_hold)}", check=True, quiet=True)
        try:
            out, code, cwd = prisma_migrate(ssh, STAGING, copy, f"rehearse-{stamp}")
        finally:
            run(ssh, f"mv {q(env_hold)} {q(env_file)}", check=True, quiet=True)
        problems += check_prisma_output(out, code, STAGING, copy, cwd, len(local_names), pending)
        after = db_state(ssh, copy, "migrations,tables,integrity,fk")
        problems += verify_migrated_copy(before, after, local_names, pending)
    except Exception as e:
        problems.append(f"rehearsal error: {e}")
    # Always compared, whatever happened above: the rehearsal must not have reached the live DB.
    try:
        live_after = db_state(ssh, DB_FILE, "migrations")
    except Exception as e:
        raise RuntimeError(f"could not re-read the live database after the rehearsal ({e}): check "
                           f"{DB_FILE} against the backup {backup} before anything else; copy kept at {copy}, "
                           f"staging kept at {STAGING}") from None
    live_changed = live_after["mig_digest"] != live_before["mig_digest"]
    if live_changed:
        problems.append("the LIVE database's _prisma_migrations changed during the rehearsal")
    if problems:
        keep_copy(ssh, copy)
        p("[REHEARSAL] FAILED:")
        for x in problems:
            p(f"  - {x}")
        if live_changed:
            restore_db(ssh, backup, "the rehearsal changed the live database")
        raise RuntimeError(f"migration rehearsal failed ({len(problems)} problem(s)) -- the live database was not "
                           f"touched; copy kept at {copy}, staging kept at {STAGING}")
    drop_copy(ssh, copy)
    new_tables = sorted(set(after["tables"]) - set(before["tables"]))
    grown = grown_tables(before, after)
    p(f"[REHEARSAL] OK: {len(pending)} migration(s) applied to the copy; integrity ok, foreign keys ok, "
      f"all {len(before['tables'])} tables kept with no rows lost, {len(new_tables)} new; "
      f"live _prisma_migrations unchanged; copy deleted")
    if grown:
        p("[REHEARSAL] rows added by the migrations: "
          + ", ".join(f"{t} {a} -> {b}" for t, a, b in grown))


def restore_db(ssh, backup, reason):
    """Stop the app, put `backup` back as the live database, start the old release. Always raises."""
    banner("[RESTORE] Database backup goes back")
    p(f"  reason : {reason}")
    p(f"  backup : {backup}")
    errors, restored, healthy, own = [], False, False, None

    def attempt(label, fn, *args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except Exception as e:
            errors.append(f"{label}: {e}")
            p(f"[ERROR] {label}: {e}")
            return None

    try:
        if not alive(ssh):
            own = ssh = connect()
    except Exception as e:
        raise RuntimeError(f"{reason} -- reconnecting for the restore failed ({e}); "
                           f"restore {backup} over {DB_FILE} by hand") from None
    db, tmp = DB_FILE, DB_FILE + ".restore"
    try:
        attempt("pm2 stop", run, ssh, f"pm2 stop {q(PM2_NAME)} 2>&1 | cat", check=True)
        if attempt("copy backup", run, ssh, f"cp {q(backup)} {q(tmp)} && chmod 600 {q(tmp)}", check=True):
            # Stale -wal/-journal files of the failed state would be replayed into the restored file.
            restored = attempt("replace database", run, ssh,
                               f"rm -f {q(db + '-wal')} {q(db + '-shm')} {q(db + '-journal')} && "
                               f"mv -f {q(tmp)} {q(db)} && chmod 600 {q(db)}", check=True) is not None
        if restored:
            now = attempt("check restored database", db_state, ssh, db, "migrations,integrity")
            orig = attempt("read backup", db_state, ssh, backup, "migrations")
            if now and orig:
                same = now["mig_digest"] == orig["mig_digest"]
                p(f"[RESTORE] restored database: integrity_check {'; '.join(now['integrity'])}; "
                  f"_prisma_migrations {'equal to' if same else 'DIFFERENT FROM'} the backup")
                if now["integrity"] != ["ok"] or not same:
                    errors.append("the restored database does not match the backup")
        attempt("pm2 start", pm2_start, ssh)
        healthy = bool(attempt("health", health, ssh))
    finally:
        if own is not None:
            own.close()
    state = ("database restored from " + backup) if restored else ("DATABASE NOT RESTORED -- backup: " + backup)
    state += ", old release " + ("healthy" if healthy else "NOT healthy")
    raise RuntimeError(f"{reason} -- {state}" + (f"; restore problems: {' | '.join(errors)}" if errors else ""))


def loadenv_probe(ssh):
    """Prove on the server that process.loadEnvFile never overrides an existing variable."""
    d = f"{DB_BACKUPS}/loadenv-probe-{time.strftime('%Y%m%d-%H%M%S')}"
    out, _, code = run(ssh, f"mkdir -m 700 {q(d)} && DATABASE_URL={q(LOADENV_EXPECT)} node -e {q(LOADENV_JS)} "
                            f"{q(d)}; rc=$?; rm -rf {q(d)}; exit $rc", quiet=True)
    try:
        r = json.loads(out.strip().splitlines()[-1])
    except (ValueError, IndexError):
        r = None
    ok = code == 0 and bool(r) and r.get("db") == LOADENV_EXPECT and r.get("fileOnly") == "from-file"
    p(f"[LOADENV] node {r.get('node') if r else '?'}: process.loadEnvFile read the file and kept the existing "
      f"DATABASE_URL: {'yes' if ok else 'NO'}" + ("" if ok else f" (exit {code}, result {r})"))
    return ok


def mechanics_test(ssh, guard):
    """--preflight: the deploy rehearsal's mechanism, run by the LIVE release against a temporary
    copy of the live database. Returns a list of failures."""
    if guard["fresh"]:
        p("[MECHANICS] skipped: there is no live database")
        return []
    rel = guard["release_dirs"]
    if rel is None:
        return [f"mechanics test: {APP}/prisma/migrations not found"]
    if guard["failed"] or guard["release_unapplied"]:
        return ["mechanics test refused: the live release has migrations the live database has not applied "
                "(or a failed one), so its migrate deploy would not be a no-op"]
    if run(ssh, f"test -x {q(APP + '/node_modules/.bin/prisma')} && test -f {q(APP + '/prisma.config.ts')} "
                f"&& test -d {q(DB_BACKUPS)}", quiet=True)[2] != 0:
        return [f"mechanics test: no {APP}/node_modules/.bin/prisma, no {APP}/prisma.config.ts or no {DB_BACKUPS}"]
    stamp = time.strftime("%Y%m%d-%H%M%S")
    copy = f"{DB_BACKUPS}/rehearse-preflight-{stamp}.db"
    failures, problems = [], []
    p(f"[MECHANICS] live release {APP} ({len(rel)} migrations, all applied) against a temporary copy")
    p(f"[MECHANICS] copy: {copy}")
    try:
        live_before = db_state(ssh, DB_FILE, "migrations")
        run_py(ssh, BACKUP_DB_PY, DB_FILE, copy)
        before = db_state(ssh, copy, "migrations,tables,fk")
        p(f"[MECHANICS] snapshot of the live database: foreign_key_check {before['fk_count']} violation(s)"
          + (f" in {', '.join(before['fk_tables'])}" if before["fk_count"] else ""))
        if before["fk_count"]:
            failures.append(f"the live database has {before['fk_count']} foreign key violation(s) "
                            f"({', '.join(before['fk_tables'])}): the deploy rehearsal requires none")
        out, code, cwd = prisma_migrate(ssh, APP, copy, f"rehearse-preflight-{stamp}")
        problems += check_prisma_output(out, code, APP, copy, cwd, len(rel), [])
        after = db_state(ssh, copy, "migrations,tables")
        if after["mig_digest"] != before["mig_digest"]:
            problems.append("the copy's _prisma_migrations changed although nothing was pending")
        if after["tables"] != before["tables"]:
            problems.append("the copy's tables or row counts changed although nothing was pending")
        if not problems:
            p(f"[MECHANICS] OK: from an empty cwd prisma loaded {APP}/prisma/schema.prisma via --config, found the "
              f"{len(rel)} migrations next to it, named {posixpath.basename(copy)} as datasource and had nothing to apply")
        p(f"[MECHANICS] probe: a failed migration row {PROBE_MIGRATION} goes into the copy only; prisma must now "
          f"refuse with P3009 naming it (the error below is expected)")
        run_py(ssh, PROBE_PY, copy, DB_BACKUPS, PROBE_MIGRATION)
        out2, code2, _ = prisma_migrate(ssh, APP, copy, f"rehearse-preflight-{stamp}-probe")
        text2 = ANSI_RE.sub("", out2)
        if code2 != 0 and PROBE_MIGRATION in text2:
            p(f"[MECHANICS] OK: prisma refused because of the probe row (P3009 "
              f"{'reported' if 'P3009' in text2 else 'code not shown'}) -- it read the copy, not the live database")
        else:
            problems.append(f"probe: prisma did not refuse the planted failed migration (exit {code2}) -- "
                            f"the copy may not be the database it reads")
        live_after = db_state(ssh, DB_FILE, "migrations")
        if live_after["mig_digest"] != live_before["mig_digest"]:
            problems.append("the LIVE database's _prisma_migrations changed during the test")
        else:
            p(f"[MECHANICS] OK: live _prisma_migrations unchanged ({live_after['mig_count']} rows, "
              f"digest {live_after['mig_digest'][:12]})")
    except Exception as e:
        problems.append(f"error: {e}")
    finally:
        try:
            drop_copy(ssh, copy)
            p("[MECHANICS] temporary copy deleted")
        except Exception as e:
            problems.append(f"could not delete {copy}: {e}")
    failures += [f"mechanics test: {x}" for x in problems]
    try:
        if not loadenv_probe(ssh):
            failures.append("process.loadEnvFile overrides an existing variable -- --reseed-only would refuse")
    except Exception as e:
        failures.append(f"loadEnvFile probe error: {e}")
    return failures


# -- modes ----------------------------------------------------
def check(ssh):
    banner(f"Live status: {SITE_DOMAIN}")
    run(ssh, f"uptime; df -h {HOME} | tail -1; node -v")
    run(ssh, "pm2 list 2>&1 | cat")
    run(ssh, f"cat {APP}/.next/BUILD_ID 2>/dev/null; echo; ls -la --time-style=long-iso {DB_FILE} 2>&1; du -sh {DATA}/uploads 2>/dev/null")
    run(ssh, f"ls -1t {RELEASES} 2>/dev/null | head")
    run(ssh, f"pm2 logs {PM2_NAME} --err --lines 15 --nostream 2>&1 | cat")
    health(ssh)


def env_example_keys(path):
    """(active keys, commented-out optional keys) of a .env.example."""
    active, optional = set(), set()
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            m = re.match(r"\s*(#)?\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=", line)
            if m:
                (optional if m.group(1) else active).add(m.group(2))
    return active, optional - active


def env_report(ssh):
    """Key NAMES of ~/data/.env against the source's .env.example. Never values."""
    info = run_json(ssh, ENV_KEYS_PY, f"{DATA}/.env", f"file:{DB_FILE}")
    if not info["exists"]:
        p(f"[ENV] {DATA}/.env does not exist (the first deploy writes it)")
        return []
    example = os.path.join(LOCAL_ROOT, ".env.example")
    if not os.path.isfile(example):
        fallback = os.path.join(DEFAULT_ROOT, ".env.example")
        p(f"[ENV] {LOCAL_ROOT} has no .env.example (snapshots exclude .env* files); "
          f"using {fallback} instead (read-only)")
        example = fallback
    else:
        p(f"[ENV] reference: {example}")
    active, optional = env_example_keys(example)
    server = set(info["names"])
    missing = sorted(active - server)
    extra = sorted(server - active - optional)
    p(f"[ENV] {DATA}/.env: {len(server)} keys, mode {info['mode']}")
    p(f"[ENV] server keys            : {', '.join(sorted(server)) or '(none)'}")
    p(f"[ENV] missing on the server  : {', '.join(missing) or '(none)'}")
    p(f"[ENV] extra on the server    : {', '.join(extra) or '(none)'}")
    p(f"[ENV] optional, not set      : {', '.join(sorted(optional - server)) or '(none)'}")
    dup = sorted(n for n in server if info["names"].count(n) > 1)
    if dup:
        p(f"[WARN] keys set more than once: {', '.join(dup)}")
    if missing:
        p(f"[WARN] {len(missing)} key(s) of .env.example are missing on the server")
    if info["mode"] != "600":
        p(f"[WARN] {DATA}/.env has mode {info['mode']}, expected 600")
    url = info["database_url_matches"]
    p(f"[ENV] DATABASE_URL points at {DB_FILE}: " + {True: "yes", False: "NO", None: "not set"}[url])
    return [] if url else [f"DATABASE_URL in {DATA}/.env does not point at {DB_FILE}"]


def activity_summary(ssh):
    a = run_json(ssh, ACTIVITY_PY, DB_FILE)
    counts = a["counts"]
    p(f"[DB] journal_mode {a['journal']}, {len(counts)} tables, {sum(counts.values())} rows; "
      f"users: {counts.get('User', 'no User table')}")
    p("[DB] row count of every table:")
    width = max((len(n) for n in counts), default=0)
    for name in sorted(counts):
        p(f"  {name.ljust(width)}  {counts[name]}")
    if a["audit"] is None:
        p("[DB] AuditLog rows per day: no AuditLog table or no createdAt column")
    else:
        p(f"[DB] AuditLog rows per day (UTC), last 14 days: {sum(c for _, c in a['audit'])} in total")
        for day, n in a["audit"]:
            p(f"  {day}  {n}")
    p("[DB] newest createdAt:")
    for table, present, value, newest_date in a["newest"]:
        if present:
            p(f"  {table.ljust(14)} {value or '(no rows)'}")
        elif newest_date is not None:
            p(f"  {table.ljust(14)} (skipped: no createdAt column; newest document date {newest_date})")
        else:
            p(f"  {table.ljust(14)} (skipped: no such table or column)")


def preflight(ssh):
    """Read-only readiness report (the mechanics test's copy is deleted again). Returns failures."""
    failures = []

    def section(title, fn, *args):
        banner(title)
        try:
            return fn(*args)
        except Exception as e:
            failures.append(f"{title}: {e}")
            p(f"[ERROR] {e}")
            return None

    def resources():
        out, _, _ = run(ssh, f"uptime; nproc; free -m; df -h {q(HOME)} | tail -1")
        avail = None
        for line in out.splitlines():
            parts = line.split()
            if parts[:1] == ["Mem:"] and len(parts) >= 7 and parts[6].isdigit():
                avail = int(parts[6])
        if avail is None:
            p("[WARN] could not read the available memory from free -m")
        elif avail < 1500:
            p(f"[WARN] available memory {avail} MB is below 1500 MB: npm install / next build may run out of memory "
              f"(DEPLOY_BUILD_NODE_OPTIONS=--max-old-space-size=..., swap)")
        else:
            p(f"[OK] available memory {avail} MB")
        run(ssh, "node -v; npm -v; pm2 -v")
        run(ssh, "pm2 list 2>&1 | cat")
        run(ssh, f"echo \"BUILD_ID: $(cat {q(APP + '/.next/BUILD_ID')} 2>/dev/null || echo none)\"; "
                 f"for f in {q(DB_FILE)} {q(DB_FILE + '-wal')} {q(DB_FILE + '-shm')} {q(DB_FILE + '-journal')}; do "
                 f"[ -e \"$f\" ] && stat -c '%n  %s bytes  mtime %y' \"$f\"; done; true")

    section(f"Preflight: {SITE_DOMAIN} (nothing is changed on the server)", resources)
    guard = section("Migration guard: source vs live database", migration_guard, ssh, local_migrations())
    if guard is not None and not guard["ok"]:
        failures.append("migration guard: " + "; ".join(guard["problems"]))
    failures += section("Environment keys (names only)", env_report, ssh) or []
    if guard is not None and not guard["fresh"]:
        section("Database activity (read-only, aggregates only)", activity_summary, ssh)
    if guard is not None:
        failures += section("Rehearsal mechanics test (live release -> temporary copy)",
                            mechanics_test, ssh, guard) or []
    banner("[PREFLIGHT] " + ("READY" if not failures else "NOT READY"))
    p(f"  Source   : {LOCAL_ROOT}")
    if guard is not None:
        p(f"  Applied  : {len(guard['applied'])}")
        p(f"  Pending  : {', '.join(guard['pending']) or 'none'}")
    for f in failures:
        p(f"  FAIL     : {f}")
    return failures


def release_migrations(ssh, release):
    """Migration folder names shipped with a release on the server (empty if none can be listed)."""
    out, _, _ = run(ssh, f"ls -1 {q(release + '/prisma/migrations')} 2>/dev/null || true", quiet=True)
    return sorted(n for n in out.split() if re.match(r"^\d{14}_", n))


def warn_migration_gap(ssh):
    """After a release swap: warn when the live DB has migrations the release now in APP lacks."""
    try:
        if run(ssh, f"test -s {q(DB_FILE)}", quiet=True)[2] != 0:
            return
        known = release_migrations(ssh, APP)
        if not known:
            p(f"[WARN] could not list {APP}/prisma/migrations -- database compatibility not checked")
            return
        gap = [n for n in db_state(ssh, DB_FILE, "migrations")["finished"] if n not in known]
        if not gap:
            p("[ROLLBACK] the restored release knows every migration applied to the database")
            return
        newest = run(ssh, f"ls -1t {q(DB_BACKUPS)}/lastrivon-*.db 2>/dev/null | head -1", quiet=True)[0].strip()
        p(f"[WARN] the database has {len(gap)} migration(s) the restored release does not know: {', '.join(gap)}")
        p("[WARN] that release may fail on data those migrations changed. The database was NOT restored. "
          "To go back fully: pm2 stop, copy the backup taken before those migrations over "
          f"{DB_FILE}, pm2 start (writes made since that backup are lost). Newest backup: {newest or 'none'}")
    except Exception as e:
        p(f"[WARN] could not compare the release's migrations with the database: {e}")


def rollback(ssh, prev=None, start=True):
    """Put a previous release back in APP. `prev` names a directory of RELEASES (default: the newest
    one not rolled back). With start=False pm2 stays stopped: the caller restores the database and
    starts the app."""
    banner("Rollback to previous release")
    if not prev:
        out, _, _ = run(ssh, f"ls -1t {q(RELEASES)} 2>/dev/null | grep -v rolledback | head -1", quiet=True)
        prev = out.strip()
    prev = posixpath.basename(prev.rstrip("/")) if prev else ""
    if not prev:
        raise RuntimeError(f"no release in {RELEASES}")
    stamp = time.strftime("%Y%m%d-%H%M%S")
    run(ssh, f"pm2 stop {q(PM2_NAME)} 2>&1 | cat")
    run(ssh, f"mv {q(APP)} {q(RELEASES + '/app-' + stamp + '-rolledback')} && "
             f"mv {q(RELEASES + '/' + prev)} {q(APP)}", check=True)
    p(f"[ROLLBACK] {RELEASES}/{prev} is the live release again")
    if not start:
        return prev
    warn_migration_gap(ssh)
    pm2_start(ssh)
    if not health(ssh):
        raise RuntimeError(f"rolled-back release {prev} is not healthy either -- check pm2 logs {PM2_NAME}")
    return prev


def deploy(ssh):
    stamp = time.strftime("%Y%m%d-%H%M%S")
    # Packed first (locally): the guard checks exactly the migration bytes [2] uploads.
    data, count = source_tarball()
    migs = tar_migrations(data)
    local_names = [m["name"] for m in migs]

    banner("[1] Preflight")
    guard = migration_guard(ssh, migs, "as packed for upload")
    if not guard["ok"]:
        raise RuntimeError("migration guard failed -- nothing was uploaded or changed on the server")
    env = run_json(ssh, ENV_KEYS_PY, f"{DATA}/.env", f"file:{DB_FILE}")
    if env["exists"]:
        if env["database_url_matches"] is not True:
            raise RuntimeError(f"DATABASE_URL in {DATA}/.env does not point at {DB_FILE}: backup, rehearsal and "
                               f"restore would protect the wrong file -- nothing was changed")
        p(f"[ENV] DATABASE_URL in {DATA}/.env points at {DB_FILE}")
    run(ssh, "node -v; npm -v; command -v pm2 >/dev/null || npm install -g pm2 2>&1 | tail -3", check=True)
    run(ssh, f"mkdir -p {q(HOME + '/apps')} {q(DATA + '/uploads')} {q(RELEASES)} {q(DB_BACKUPS)} && "
             f"chmod 700 {q(DATA)} {q(DB_BACKUPS)}", check=True)
    run(ssh, f"df -h {q(HOME)} | tail -1")
    run_py(ssh, WRITE_ENV_PY, f"{DATA}/.env", DB_FILE, f"https://{SITE_DOMAIN}")
    fresh_db = run(ssh, f"test -s {q(DB_FILE)}", quiet=True)[2] != 0
    if fresh_db != guard["fresh"]:
        raise RuntimeError(f"{DB_FILE} appeared or vanished during the preflight -- aborting")
    if fresh_db:
        p("  no database yet -- migrations will create it and the demo data will be seeded")

    banner("[2] Upload source to staging")
    p(f"  {count} files, {len(data) / 1024:.0f} KB packed")
    if count < 100:
        raise RuntimeError(f"only {count} files packed -- aborting")
    # node_modules is carried over from the live release so npm only installs the difference.
    run(ssh, f"rm -rf {q(STAGING)} && mkdir -p {q(STAGING)} && "
             f"if [ -d {q(APP + '/node_modules')} ]; then cp -a {q(APP + '/node_modules')} {q(STAGING + '/')}; fi",
        check=True)
    sftp = ssh.open_sftp()
    try:
        with sftp.open(f"{STAGING}/src.tar.gz", "wb") as rf:
            rf.set_pipelined(True)
            rf.write(data)
    finally:
        sftp.close()
    run(ssh, f"cd {q(STAGING)} && tar -xzf src.tar.gz && rm src.tar.gz && "
             f"head -1 prisma/schema.prisma | grep -q '{APP_MARKER}'", check=True)
    run(ssh, f"cp {q(DATA + '/.env')} {q(STAGING + '/.env')} && chmod 600 {q(STAGING + '/.env')}", check=True)
    if fresh_db:
        # [5] seeds the new database from this release: its drawing fixtures are checked now,
        # before npm install and the build.
        require_fixtures(ssh, STAGING, "nothing was installed or built and no database was created")

    banner("[3] npm install + prisma generate")
    run(ssh, f"cd {q(STAGING)} && npm install --no-audit --no-fund 2>&1 | tail -15", timeout=BUILD_TIMEOUT, check=True)
    run(ssh, f"cd {q(STAGING)} && npx prisma generate 2>&1 | tail -5", check=True)

    banner("[4] next build (staging -- live app keeps running)")
    node_opts = f"NODE_OPTIONS={q(BUILD_NODE_OPTIONS)} " if BUILD_NODE_OPTIONS else ""
    run(ssh, f"cd {q(STAGING)} && NODE_ENV=production {node_opts}npm run build 2>&1 | tail -40",
        timeout=BUILD_TIMEOUT, check=True)
    run(ssh, f"test -f {q(STAGING + '/.next/BUILD_ID')}", check=True)

    banner("[5] Database: " + ("migrate + seed (fresh install)" if fresh_db else "backup + rehearsal + migrate"))
    backup, applied = None, []
    if fresh_db:
        # The seed copies its fixture PDFs into <release>/uploads: make that the persistent dir now,
        # or they land inside the release ([6] links <app>/uploads again after the swap).
        run(ssh, f"ln -sfn {q(DATA + '/uploads')} {q(STAGING + '/uploads')}", check=True)
        _, code, _ = prisma_migrate(ssh, STAGING, DB_FILE, f"migrate-{stamp}")
        if code != 0:
            raise RuntimeError(f"prisma migrate deploy exited {code} on the new database")
        run(ssh, f"cd {q(STAGING)} && npx prisma db seed {SEED_LOG}", check=True)
        st = db_state(ssh, DB_FILE, "migrations,integrity,drawings", f"{DATA}/uploads")
        unfinished = [n for n in local_names if n not in st["finished"]]
        if unfinished or st["failed"] or st["integrity"] != ["ok"]:
            raise RuntimeError(f"new database incomplete: unfinished {unfinished}, failed {st['failed']}, "
                               f"integrity {st['integrity'][:3]}")
        bad = drawing_problems(st, "the new database")
        if bad:
            raise RuntimeError("post-seed check of the new database failed: " + "; ".join(bad)
                               + " -- the new release was not swapped in")
        p(f"[SEED] OK: {st['attachments']} attachments (every file in {DATA}/uploads), "
          f"{st['assignments']} assignments")
        applied = local_names
    else:
        backup = f"{DB_BACKUPS}/lastrivon-{stamp}.db"
        run_py(ssh, BACKUP_DB_PY, DB_FILE, backup)
        rehearse_migrations(ssh, backup, stamp, local_names, guard["pending"])
        p(f"\n[MIGRATE] the live database (backup: {backup})")
        try:
            _, code, _ = prisma_migrate(ssh, STAGING, DB_FILE, f"migrate-{stamp}")
            if code != 0:
                raise RuntimeError(f"prisma migrate deploy exited {code} on the live database")
            st = db_state(ssh, DB_FILE, "migrations,integrity")
            unfinished = [n for n in local_names if n not in st["finished"]]
            if unfinished:
                raise RuntimeError("not recorded as finished on the live database: " + ", ".join(unfinished))
            if st["failed"]:
                raise RuntimeError("failed migration rows on the live database: " + ", ".join(st["failed"]))
            if st["integrity"] != ["ok"]:
                raise RuntimeError("integrity_check on the live database: " + "; ".join(st["integrity"][:3]))
        except Exception as e:
            restore_db(ssh, backup, f"live migration failed: {e}")
        applied = [n for n in guard["pending"] if n in st["finished"]]
        p(f"[MIGRATE] OK: {len(applied)} migration(s) applied; every source migration finished; integrity ok")
    run(ssh, f"chmod 600 {q(DB_FILE)}", check=True)

    banner("[6] Swap release + restart")
    # The new release reads its .env at runtime (the rehearsal moved it aside for a moment).
    run(ssh, f"test -s {q(STAGING + '/.env')}", check=True, quiet=True)
    first = run(ssh, f"test -d {q(APP)}", quiet=True)[2] != 0
    previous = f"{RELEASES}/app-{stamp}"
    if not first:
        run(ssh, f"pm2 stop {q(PM2_NAME)} 2>&1 | cat")
        run(ssh, f"mv {q(APP)} {q(previous)}", check=True)
    run(ssh, f"mv {q(STAGING)} {q(APP)} && ln -sfn {q(DATA + '/uploads')} {q(APP + '/uploads')}", check=True)
    started = True
    try:
        pm2_start(ssh)
    except Exception as e:
        started = False
        p(f"[WARN] starting the new release failed: {e}")

    banner("[7] Health check")
    if not (started and health(ssh)):
        run(ssh, f"pm2 logs {q(PM2_NAME)} --lines 40 --nostream 2>&1 | cat")
        if first:
            raise RuntimeError("first release failed health check (nothing to roll back to)")
        p("[WARN] new release not answering -- rolling back")
        if applied and backup:
            # The previous release may not read the migrated database (20261224000000 remaps
            # LeadStatus values its client does not know), so the pre-migration backup goes back too.
            p(f"[WARN] {len(applied)} migration(s) were applied: the pre-migration backup {backup} goes back "
              f"with the previous release")
            try:
                rollback(ssh, prev=previous, start=False)
            except Exception as e:
                raise RuntimeError(f"new release failed health check and the release swap back failed ({e}); "
                                   f"the database is still migrated -- put {previous} back as {APP}, restore "
                                   f"{backup} over {DB_FILE} and start pm2 by hand") from None
            restore_db(ssh, backup, "deploy rolled back: new release failed health check; previous release put back")
        rollback(ssh, prev=previous)
        raise RuntimeError("deploy rolled back: new release failed health check")

    run(ssh, f"cd {q(RELEASES)} && ls -1t | tail -n +{KEEP_RELEASES + 1} | xargs -r rm -rf")
    run(ssh, f"cd {q(DB_BACKUPS)} && {{ ls -1t lastrivon-*.db 2>/dev/null || true; }} | tail -n +11 | xargs -r rm -f")
    build_id = run(ssh, f"cat {q(APP + '/.next/BUILD_ID')}", quiet=True)[0].strip()
    banner("[SUCCESS]")
    p(f"  URL      : https://{SITE_DOMAIN}")
    p(f"  App      : {APP}  (pm2 {PM2_NAME}, 127.0.0.1:{APP_PORT})")
    p(f"  Data     : {DATA}")
    if not first:
        p(f"  Previous : {previous}  (python deploy.py --rollback)")
    p(f"  Source   : {LOCAL_ROOT}")
    p(f"  Migrated : {', '.join(applied) if applied else 'none (nothing was pending)'}")
    p(f"  Backup   : {backup or 'none (fresh database)'}")
    p(f"  BUILD_ID : {build_id or '?'}")


def reseed_only(ssh):
    banner("Reseed: fresh demo data for the live release")
    guard = migration_guard(ssh, local_migrations())
    if guard["fresh"]:
        raise RuntimeError(f"no live database at {DB_FILE} -- nothing to reseed (run a deploy)")
    if not guard["ok"]:
        raise RuntimeError("migration guard failed -- not reseeding")
    if guard["pending"]:
        raise RuntimeError(f"{len(guard['pending'])} pending migration(s) in {LOCAL_ROOT}: deploy first "
                           f"(or point DEPLOY_SOURCE at the deployed source) -- not reseeding")
    if guard["release_unapplied"]:
        raise RuntimeError("the live release has migrations the live database has not applied -- not reseeding")
    env = run_json(ssh, ENV_KEYS_PY, f"{DATA}/.env", f"file:{DB_FILE}")
    if env["database_url_matches"] is not True:
        raise RuntimeError(f"DATABASE_URL in {DATA}/.env does not point at {DB_FILE} -- not reseeding")
    run(ssh, f"test -x {q(APP + '/node_modules/.bin/prisma')} && test -f {q(APP + '/prisma/seed.ts')}", check=True)
    n_fixtures = require_fixtures(ssh, APP, "not reseeding (deploy a release that ships them first)")
    stamp = time.strftime("%Y%m%d-%H%M%S")
    backup = f"{DB_BACKUPS}/lastrivon-{stamp}.db"

    banner("[1] Backup")
    run_py(ssh, BACKUP_DB_PY, DB_FILE, backup)
    p(f"  backup: {backup}")

    banner("[2] Seed rehearsal on a copy (live app keeps serving)")
    if not loadenv_probe(ssh):
        raise RuntimeError("process.loadEnvFile overrode an existing variable: the seed rehearsal could reach the "
                           "live database -- not reseeding")
    copy = f"{DB_BACKUPS}/rehearse-seed-{stamp}.db"
    p(f"[REHEARSAL] copy: {copy}")
    p(f"[REHEARSAL] the seed also copies the {n_fixtures} files named in {FIXTURE_MANIFEST} into {APP}/uploads "
      f"(the live uploads dir): the same files the live seed copies")
    run(ssh, f"cp {q(backup)} {q(copy)} && chmod 600 {q(copy)}", check=True)
    live_before = db_state(ssh, DB_FILE, "migrations,seed")
    problems, seeded = [], None
    try:
        _, _, code = run(ssh, f"cd {q(APP)} && DATABASE_URL={q('file:' + copy)} npx prisma db seed {SEED_LOG}")
        if code != 0:
            problems.append(f"the seed exited {code}")
        seeded = db_state(ssh, copy, "seed,integrity,drawings", f"{DATA}/uploads")
    except Exception as e:
        problems.append(f"seed rehearsal error: {e}")
    # Always compared, whatever happened above: the rehearsal must not have reached the live DB.
    try:
        live_after = db_state(ssh, DB_FILE, "migrations,seed")
    except Exception as e:
        raise RuntimeError(f"could not re-read the live database after the seed rehearsal ({e}): check "
                           f"{DB_FILE} against the backup {backup} before anything else; copy kept at {copy}") from None
    changed = [k for k in ("mig_digest", "party_max_id", "parties", "users", "user_max_created")
               if live_before.get(k) != live_after.get(k)]
    if changed:
        problems.append("the LIVE database changed during the rehearsal: " + ", ".join(changed))
    if seeded is not None:
        for k in ("users", "parties", "items"):
            if not seeded.get(k):
                problems.append(f"the copy has no {k} after the seed")
        if seeded.get("integrity") != ["ok"]:
            problems.append("integrity_check of the copy: " + "; ".join(seeded.get("integrity") or ["no result"]))
        problems += drawing_problems(seeded, "the copy")
    if problems:
        keep_copy(ssh, copy)
        p("[REHEARSAL] FAILED:")
        for x in problems:
            p(f"  - {x}")
        if changed:
            restore_db(ssh, backup, "the seed rehearsal changed the live database")
        raise RuntimeError(f"seed rehearsal failed -- live database untouched; copy kept at {copy}")
    drop_copy(ssh, copy)
    p(f"[REHEARSAL] OK: the copy got {seeded['users']} users, {seeded['parties']} parties, {seeded['items']} items, "
      f"{seeded['attachments']} attachments (every file in {DATA}/uploads), {seeded['assignments']} assignments; "
      f"live database unchanged (max Party.id {live_after['party_max_id']}, _prisma_migrations digest "
      f"{live_after['mig_digest'][:12]}); copy deleted")

    banner("[3] Seed the live database (app stopped)")
    require_fixtures(ssh, APP, "the live database was not touched")
    try:
        run(ssh, f"pm2 stop {q(PM2_NAME)} 2>&1 | cat", check=True)
        run(ssh, f"cd {q(APP)} && DATABASE_URL={q('file:' + DB_FILE)} npx prisma db seed {SEED_LOG}", check=True)
        run(ssh, f"chmod 600 {q(DB_FILE)}", check=True)
        st = db_state(ssh, DB_FILE, "migrations,seed,integrity,drawings", f"{DATA}/uploads")
        if not (st["users"] and st["parties"] and st["items"]):
            raise RuntimeError(f"the live database has {st['users']} users, {st['parties']} parties, "
                               f"{st['items']} items after the seed")
        if st["integrity"] != ["ok"]:
            raise RuntimeError("integrity_check after the seed: " + "; ".join(st["integrity"][:3]))
        if st["mig_digest"] != live_before["mig_digest"]:
            raise RuntimeError("the seed changed _prisma_migrations")
        bad = drawing_problems(st, "the live database")
        if bad:
            raise RuntimeError("post-seed check of the live database failed: " + "; ".join(bad))
        pm2_start(ssh)
        if not health(ssh):
            raise RuntimeError("health check failed after the reseed")
    except Exception as e:
        restore_db(ssh, backup, f"reseed failed: {e}")
    banner("[SUCCESS] demo data reseeded")
    p(f"  Users/parties/items: {st['users']} / {st['parties']} / {st['items']}")
    p(f"  Drawings : {st['attachments']} attachments (every file in {DATA}/uploads), {st['assignments']} assignments")
    p(f"  Backup   : {backup}")


def main():
    if "-h" in ARGS or "--help" in ARGS:
        p(__doc__.strip())
        return
    unknown = [a for a in ARGS if a not in MODES]
    if unknown:
        p(f"[ERROR] unknown argument(s): {' '.join(unknown)} (known: {' '.join(MODES)})")
        sys.exit(2)
    if sum(a in ARGS for a in MODES) > 1:
        p(f"[ERROR] give at most one of {', '.join(MODES)}")
        sys.exit(2)
    for key in ("site_password", "host_key_sha256"):
        if not CFG.get(key):
            p(f"[ERROR] {key} is empty in {CONFIG_PATH}.")
            sys.exit(1)
    p(f"[CONFIG] {CONFIG_PATH}")
    p(f"[SOURCE] {LOCAL_ROOT}")
    schema = os.path.join(LOCAL_ROOT, "prisma", "schema.prisma")
    if not os.path.isdir(LOCAL_ROOT):
        p(f"[ERROR] source directory {LOCAL_ROOT} not found (DEPLOY_SOURCE).")
        sys.exit(1)
    if not os.path.isfile(schema):
        p(f"[ERROR] {schema} not found.")
        sys.exit(1)
    with open(schema, encoding="utf-8", errors="replace") as f:
        if APP_MARKER not in f.readline():
            p(f"[ERROR] {schema} is not {APP_MARKER}.")
            sys.exit(1)
    p(f"[CONNECT] {SITE_USER}@{HOST}")
    ssh = connect()
    try:
        if CHECK_ONLY:
            check(ssh)
        elif PREFLIGHT:
            if preflight(ssh):
                sys.exit(1)
        elif ROLLBACK:
            rollback(ssh)
        elif RESEED_ONLY:
            reseed_only(ssh)
        else:
            deploy(ssh)
    except Exception as e:
        p(f"\n[ERROR] {e}")
        sys.exit(1)
    finally:
        ssh.close()


if __name__ == "__main__":
    main()
