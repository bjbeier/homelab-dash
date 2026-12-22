import asyncio
import hashlib
import hmac
import json
import os
import re
import secrets
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional
from urllib.parse import urljoin, urlparse

import httpx
from bs4 import BeautifulSoup
from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles
from itsdangerous import BadSignature, SignatureExpired, URLSafeTimedSerializer
from pydantic import BaseModel

DATA_DIR = Path(os.environ.get("DATA_DIR", "/app/data"))
ICONS_DIR = DATA_DIR / "icons"
SERVICES_FILE = DATA_DIR / "services.json"
CONFIG_FILE = DATA_DIR / "config.json"
STATIC_DIR = Path(__file__).parent / "static"

DATA_DIR.mkdir(parents=True, exist_ok=True)
ICONS_DIR.mkdir(parents=True, exist_ok=True)

SESSION_COOKIE = "homelab_dash_session"
SESSION_MAX_AGE = 60 * 60 * 24 * 14  # 14 days

_host_cache: Dict[str, Any] = {"ts": 0.0, "data": None}
_status_cache: Dict[str, Any] = {"ts": 0.0, "data": {}}
_prev_cpu_sample: Optional[tuple[int, int]] = None

SELFHST_CDN = "https://cdn.jsdelivr.net/gh/selfhst/icons/svg/{slug}.svg"
SIMPLEICONS_CDN = "https://cdn.simpleicons.org/{slug}/10b981"


def default_services_seed() -> Dict[str, Any]:
    return {
        "categories": [
            {"id": "infra", "name": "Infrastructure & Ops", "collapsed": False},
            {"id": "apps", "name": "Applications", "collapsed": False},
            {"id": "media", "name": "Media & Utilities", "collapsed": False},
        ],
        "services": [],
    }


def default_config_seed() -> Dict[str, Any]:
    return {
        "branding": {
            "brand_mono": "<HomeLab/>",
            "brand_sub": "Dashboard",
            "terminal_user": "admin",
        },
        "auth": {
            "enabled": False,
            "password_hash": "",
            "salt": "",
            "session_secret": secrets.token_hex(32),
        },
        "uptime_kuma": {
            "enabled": False,
            "url": "",
            "status_slug": "homelab",
        },
        "servers": [
            {
                "id": "local-host",
                "name": "LocalHost",
                "ip": "127.0.0.1",
                "os": "Linux / Docker Host",
                "mode": "local_docker",
                "docker_url": "/var/run/docker.sock",
                "glances_url": "",
                "ping_port": 80,
            }
        ],
    }


def load_json(path: Path, default_fn) -> Dict[str, Any]:
    if not path.exists():
        data = default_fn()
        save_json(path, data)
        return data
    with path.open("r", encoding="utf-8") as f:
        return json.load(f)


def save_json(path: Path, data: Dict[str, Any]) -> None:
    tmp = path.with_suffix(".tmp")
    with tmp.open("w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
    tmp.replace(path)


def load_services_data() -> Dict[str, Any]:
    """Load services.json and ensure categories/services have valid string IDs and required keys."""
    data = load_json(SERVICES_FILE, default_services_seed)
    changed = False

    if not isinstance(data, dict):
        data = default_services_seed()
        save_json(SERVICES_FILE, data)
        return data

    categories = data.get("categories")
    if not isinstance(categories, list):
        categories = default_services_seed()["categories"]
        data["categories"] = categories
        changed = True

    seen_cat_ids = set()
    normalized_cats = []
    for cat in categories:
        if not isinstance(cat, dict):
            changed = True
            continue
        cid = str(cat.get("id") or "").strip()
        if not cid or cid in seen_cat_ids:
            cid = f"cat-{uuid.uuid4().hex[:6]}"
            cat["id"] = cid
            changed = True
        elif cat.get("id") != cid:
            cat["id"] = cid
            changed = True
        seen_cat_ids.add(cid)
        if not cat.get("name"):
            cat["name"] = cid
            changed = True
        if "collapsed" not in cat:
            cat["collapsed"] = False
            changed = True
        normalized_cats.append(cat)
    if len(normalized_cats) != len(categories):
        data["categories"] = normalized_cats

    services = data.get("services")
    if not isinstance(services, list):
        services = []
        data["services"] = services
        changed = True

    default_cat_id = data["categories"][0]["id"] if data["categories"] else "apps"
    seen_svc_ids = set()
    normalized_svcs = []
    for svc in services:
        if not isinstance(svc, dict):
            changed = True
            continue
        sid = str(svc.get("id") or "").strip()
        if not sid or sid in seen_svc_ids:
            sid = f"svc-{uuid.uuid4().hex[:8]}"
            svc["id"] = sid
            changed = True
        elif svc.get("id") != sid:
            svc["id"] = sid
            changed = True
        seen_svc_ids.add(sid)

        if not svc.get("name"):
            svc["name"] = "Unnamed Service"
            changed = True
        if not svc.get("category_id"):
            svc["category_id"] = default_cat_id
            changed = True
        if not svc.get("type"):
            svc["type"] = "container"
            changed = True
        normalized_svcs.append(svc)
    if len(normalized_svcs) != len(services):
        data["services"] = normalized_svcs

    if changed:
        save_json(SERVICES_FILE, data)
    return data


def hash_password(password: str, salt: Optional[str] = None) -> tuple[str, str]:
    if salt is None:
        salt = secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 200_000)
    return dk.hex(), salt


def verify_password(password: str, stored_hash: str, salt: str) -> bool:
    if not stored_hash or not salt:
        return False
    dk, _ = hash_password(password, salt)
    return hmac.compare_digest(dk, stored_hash)


def get_serializer(config: Dict[str, Any]) -> URLSafeTimedSerializer:
    secret = config.get("auth", {}).get("session_secret") or "fallback-dev-secret"
    return URLSafeTimedSerializer(secret, salt="homelab-auth")


def require_auth(request: Request) -> None:
    config = load_json(CONFIG_FILE, default_config_seed)
    if not config.get("auth", {}).get("enabled"):
        return
    token = request.cookies.get(SESSION_COOKIE)
    if not token:
        raise HTTPException(status_code=401, detail="Authentication required")
    serializer = get_serializer(config)
    try:
        serializer.loads(token, max_age=SESSION_MAX_AGE)
    except (BadSignature, SignatureExpired):
        raise HTTPException(status_code=401, detail="Session expired or invalid")


app = FastAPI(title="HomeLab Dashboard")


# --- Pydantic Models ---
class LoginRequest(BaseModel):
    password: str


class PasswordSettingsRequest(BaseModel):
    enabled: bool
    new_password: Optional[str] = None
    confirm_password: Optional[str] = None


class ServiceModel(BaseModel):
    id: Optional[str] = None
    name: str
    role: str = ""
    category_id: str
    type: str = "container"  # container | host
    host_id: str = "local-host"
    container_name: str = ""
    public_url: str = ""
    local_url: str = ""
    homepage_url: str = ""
    icon_url: str = ""


class ReorderRequest(BaseModel):
    services: List[Dict[str, str]]


class CategoryRequest(BaseModel):
    name: str


class CollapseAllRequest(BaseModel):
    collapsed: bool


class ServerRequest(BaseModel):
    id: Optional[str] = None
    name: str
    ip: str
    os: str = "Linux / Docker"
    mode: str = "remote_docker"  # local_docker | remote_docker | glances | ping_only
    docker_url: str = ""
    glances_url: str = ""
    ping_port: int = 80


class UptimeKumaRequest(BaseModel):
    enabled: bool
    url: str
    status_slug: str


class IconResolveRequest(BaseModel):
    name: str
    homepage_url: str = ""


# --- Auth Endpoints ---
@app.get("/api/health")
def health():
    return {"status": "ok"}


@app.get("/api/auth/status")
def auth_status(request: Request):
    config = load_json(CONFIG_FILE, default_config_seed)
    enabled = bool(config.get("auth", {}).get("enabled", False))
    authenticated = not enabled
    if enabled:
        token = request.cookies.get(SESSION_COOKIE)
        if token:
            try:
                get_serializer(config).loads(token, max_age=SESSION_MAX_AGE)
                authenticated = True
            except (BadSignature, SignatureExpired):
                authenticated = False
    return {
        "auth_enabled": enabled,
        "authenticated": authenticated,
        "branding": config.get("branding", default_config_seed()["branding"]),
    }


@app.post("/api/auth/login")
def login(payload: LoginRequest, response: Response):
    config = load_json(CONFIG_FILE, default_config_seed)
    auth = config.get("auth", {})
    if not auth.get("enabled"):
        return {"ok": True}
    if not verify_password(payload.password, auth.get("password_hash", ""), auth.get("salt", "")):
        raise HTTPException(status_code=401, detail="Invalid password")
    token = get_serializer(config).dumps({"user": "admin"})
    response.set_cookie(
        key=SESSION_COOKIE,
        value=token,
        httponly=True,
        samesite="lax",
        max_age=SESSION_MAX_AGE,
    )
    return {"ok": True}


@app.post("/api/auth/logout")
def logout(response: Response):
    response.delete_cookie(SESSION_COOKIE)
    return {"ok": True}


@app.post("/api/auth/password", dependencies=[Depends(require_auth)])
def update_password(payload: PasswordSettingsRequest, response: Response):
    config = load_json(CONFIG_FILE, default_config_seed)
    auth = config.setdefault("auth", {})
    if payload.enabled:
        if payload.new_password:
            if payload.confirm_password is not None and payload.new_password != payload.confirm_password:
                raise HTTPException(status_code=400, detail="Passwords do not match.")
            pw_hash, salt = hash_password(payload.new_password)
            auth["password_hash"] = pw_hash
            auth["salt"] = salt
        elif not auth.get("password_hash"):
            raise HTTPException(status_code=400, detail="Please enter a password to enable login protection.")
        auth["enabled"] = True
        save_json(CONFIG_FILE, config)
        token = get_serializer(config).dumps({"user": "admin"})
        response.set_cookie(
            key=SESSION_COOKIE,
            value=token,
            httponly=True,
            samesite="lax",
            max_age=SESSION_MAX_AGE,
        )
    else:
        auth["enabled"] = False
        save_json(CONFIG_FILE, config)
        response.delete_cookie(SESSION_COOKIE)
    return {"ok": True, "auth_enabled": auth["enabled"]}


# --- Dashboard & CRUD Endpoints ---
@app.get("/api/dashboard", dependencies=[Depends(require_auth)])
def get_dashboard():
    data = load_services_data()
    config = load_json(CONFIG_FILE, default_config_seed)
    return {
        "branding": config.get("branding", default_config_seed()["branding"]),
        "categories": data.get("categories", []),
        "services": data.get("services", []),
        "servers": config.get("servers", []),
        "uptime_kuma": config.get("uptime_kuma", {}),
        "auth_enabled": bool(config.get("auth", {}).get("enabled", False)),
    }


@app.post("/api/services", dependencies=[Depends(require_auth)])
def create_service(service: ServiceModel):
    data = load_services_data()
    item = service.model_dump()
    item["id"] = item["id"] or f"svc-{uuid.uuid4().hex[:8]}"
    data["services"].append(item)
    save_json(SERVICES_FILE, data)
    _status_cache["ts"] = 0.0
    return item


@app.put("/api/services/{service_id}", dependencies=[Depends(require_auth)])
def update_service(service_id: str, service: ServiceModel):
    data = load_services_data()
    for idx, existing in enumerate(data["services"]):
        if str(existing.get("id")) == service_id:
            updated = {**existing, **service.model_dump(), "id": service_id}
            data["services"][idx] = updated
            save_json(SERVICES_FILE, data)
            _status_cache["ts"] = 0.0
            return updated
    raise HTTPException(status_code=404, detail="Service not found")


@app.delete("/api/services/{service_id}", dependencies=[Depends(require_auth)])
def delete_service(service_id: str):
    data = load_services_data()
    before = len(data["services"])
    data["services"] = [s for s in data["services"] if str(s.get("id")) != service_id]
    if len(data["services"]) == before:
        raise HTTPException(status_code=404, detail="Service not found")
    save_json(SERVICES_FILE, data)
    _status_cache["ts"] = 0.0
    return {"ok": True}


@app.post("/api/services/reorder", dependencies=[Depends(require_auth)])
def reorder_services(payload: ReorderRequest):
    data = load_services_data()
    by_id = {str(s.get("id")): s for s in data["services"]}
    new_list = []
    seen = set()
    for entry in payload.services:
        sid = entry.get("id")
        if sid in by_id and sid not in seen:
            svc = by_id[sid]
            if entry.get("category_id"):
                svc["category_id"] = entry["category_id"]
            new_list.append(svc)
            seen.add(sid)
    for s in data["services"]:
        if str(s.get("id")) not in seen:
            new_list.append(s)
    data["services"] = new_list
    save_json(SERVICES_FILE, data)
    return {"ok": True}


@app.post("/api/categories", dependencies=[Depends(require_auth)])
def create_category(payload: CategoryRequest):
    data = load_services_data()
    cat = {"id": f"cat-{uuid.uuid4().hex[:6]}", "name": payload.name.strip(), "collapsed": False}
    data["categories"].append(cat)
    save_json(SERVICES_FILE, data)
    return cat


@app.post("/api/categories/collapse-all", dependencies=[Depends(require_auth)])
def collapse_all_categories(payload: CollapseAllRequest):
    data = load_services_data()
    for cat in data["categories"]:
        cat["collapsed"] = bool(payload.collapsed)
    save_json(SERVICES_FILE, data)
    return {"ok": True, "collapsed": bool(payload.collapsed)}


@app.post("/api/categories/{cat_id}/toggle", dependencies=[Depends(require_auth)])
def toggle_category(cat_id: str):
    data = load_services_data()
    for cat in data["categories"]:
        if cat["id"] == cat_id:
            cat["collapsed"] = not bool(cat.get("collapsed", False))
            save_json(SERVICES_FILE, data)
            return cat
    raise HTTPException(status_code=404, detail="Category not found")


@app.delete("/api/categories/{cat_id}", dependencies=[Depends(require_auth)])
def delete_category(cat_id: str):
    data = load_services_data()
    if any(s.get("category_id") == cat_id for s in data["services"]):
        raise HTTPException(status_code=400, detail="Move or delete services in this category first.")
    data["categories"] = [c for c in data["categories"] if c["id"] != cat_id]
    save_json(SERVICES_FILE, data)
    return {"ok": True}


@app.post("/api/servers", dependencies=[Depends(require_auth)])
def upsert_server(payload: ServerRequest):
    config = load_json(CONFIG_FILE, default_config_seed)
    srv = payload.model_dump()
    srv["id"] = srv["id"] or re.sub(r"[^a-z0-9]+", "-", srv["name"].lower()).strip("-") or f"srv-{uuid.uuid4().hex[:6]}"
    servers = config.setdefault("servers", [])
    for idx, existing in enumerate(servers):
        if existing["id"] == srv["id"]:
            servers[idx] = srv
            save_json(CONFIG_FILE, config)
            _host_cache["ts"] = 0.0
            return srv
    servers.append(srv)
    save_json(CONFIG_FILE, config)
    _host_cache["ts"] = 0.0
    return srv


@app.delete("/api/servers/{server_id}", dependencies=[Depends(require_auth)])
def delete_server(server_id: str):
    config = load_json(CONFIG_FILE, default_config_seed)
    config["servers"] = [s for s in config.get("servers", []) if s["id"] != server_id]
    save_json(CONFIG_FILE, config)
    _host_cache["ts"] = 0.0
    return {"ok": True}


@app.post("/api/settings/uptime-kuma", dependencies=[Depends(require_auth)])
def update_uptime_kuma(payload: UptimeKumaRequest):
    config = load_json(CONFIG_FILE, default_config_seed)
    config["uptime_kuma"] = payload.model_dump()
    save_json(CONFIG_FILE, config)
    _status_cache["ts"] = 0.0
    return {"ok": True}


# --- Host & Docker Telemetry ---
def read_local_host_metrics() -> Dict[str, Any]:
    global _prev_cpu_sample
    proc_root = Path("/host/proc") if Path("/host/proc/meminfo").exists() else Path("/proc")
    cpu_pct = None
    ram_pct = None
    ram_used_gb = None
    ram_total_gb = None
    uptime_str = ""

    try:
        with (proc_root / "stat").open("r") as f:
            line = f.readline().split()
        vals = [int(x) for x in line[1:8]]
        idle = vals[3] + (vals[4] if len(vals) > 4 else 0)
        total = sum(vals)
        if _prev_cpu_sample is not None:
            prev_idle, prev_total = _prev_cpu_sample
            diff_total = total - prev_total
            diff_idle = idle - prev_idle
            if diff_total > 0:
                cpu_pct = round((1.0 - diff_idle / diff_total) * 100.0, 1)
        _prev_cpu_sample = (idle, total)
    except Exception:
        pass

    try:
        meminfo = {}
        with (proc_root / "meminfo").open("r") as f:
            for line in f:
                parts = line.split(":")
                if len(parts) == 2:
                    meminfo[parts[0].strip()] = int(parts[1].strip().split()[0])
        total_kb = meminfo.get("MemTotal", 0)
        avail_kb = meminfo.get("MemAvailable", meminfo.get("MemFree", 0))
        if total_kb > 0:
            used_kb = total_kb - avail_kb
            ram_pct = round((used_kb / total_kb) * 100.0, 1)
            ram_used_gb = round(used_kb / (1024 * 1024), 1)
            ram_total_gb = round(total_kb / (1024 * 1024), 1)
    except Exception:
        pass

    disk_pct = None
    try:
        st = os.statvfs("/")
        total_b = st.f_blocks * st.f_frsize
        free_b = st.f_bavail * st.f_frsize
        used_b = total_b - free_b
        if total_b > 0:
            disk_pct = round((used_b / total_b) * 100.0, 1)
    except Exception:
        pass

    try:
        with (proc_root / "uptime").open("r") as f:
            secs = int(float(f.read().split()[0]))
        days, rem = divmod(secs, 86400)
        hours, rem = divmod(rem, 3600)
        mins, _ = divmod(rem, 60)
        uptime_str = f"{days}d {hours}h" if days else f"{hours}h {mins}m"
    except Exception:
        pass

    return {
        "cpu_pct": cpu_pct,
        "ram_pct": ram_pct,
        "ram_used_gb": ram_used_gb,
        "ram_total_gb": ram_total_gb,
        "disk_pct": disk_pct,
        "uptime": uptime_str,
    }


def make_docker_client(docker_url: str) -> httpx.AsyncClient:
    if docker_url.startswith("/") or docker_url.startswith("unix://"):
        sock = docker_url.replace("unix://", "")
        transport = httpx.AsyncHTTPTransport(uds=sock)
        return httpx.AsyncClient(transport=transport, base_url="http://docker", timeout=4.0)
    base = docker_url.rstrip("/")
    if not base.startswith("http"):
        base = f"http://{base}"
    return httpx.AsyncClient(base_url=base, timeout=4.0)


async def fetch_docker_summary(docker_url: str) -> Dict[str, Any]:
    try:
        async with make_docker_client(docker_url) as client:
            resp = await client.get("/containers/json?all=1")
            if resp.status_code != 200:
                return {"available": False, "running": 0, "total": 0}
            containers = resp.json()
            running = sum(1 for c in containers if c.get("State") == "running")
            return {"available": True, "running": running, "total": len(containers)}
    except Exception:
        return {"available": False, "running": 0, "total": 0}


async def check_tcp_reachable(ip: str, port: int = 80) -> bool:
    try:
        _, writer = await asyncio.wait_for(asyncio.open_connection(ip, port), timeout=1.5)
        writer.close()
        await writer.wait_closed()
        return True
    except Exception:
        return False


@app.get("/api/telemetry/hosts", dependencies=[Depends(require_auth)])
async def get_hosts_telemetry():
    now = time.time()
    if _host_cache["data"] is not None and (now - _host_cache["ts"]) < 15.0:
        return _host_cache["data"]

    config = load_json(CONFIG_FILE, default_config_seed)
    results = []
    for srv in config.get("servers", []):
        entry: Dict[str, Any] = {
            "id": srv["id"],
            "name": srv["name"],
            "ip": srv["ip"],
            "os": srv.get("os", ""),
            "mode": srv.get("mode", "ping_only"),
            "online": True,
            "metrics": {},
            "docker": None,
        }
        mode = srv.get("mode")
        if mode == "local_docker":
            entry["metrics"] = read_local_host_metrics()
            docker_url = srv.get("docker_url") or "/var/run/docker.sock"
            if Path(docker_url.replace("unix://", "")).exists() or docker_url.startswith("http"):
                entry["docker"] = await fetch_docker_summary(docker_url)
        elif mode == "remote_docker" and srv.get("docker_url"):
            entry["docker"] = await fetch_docker_summary(srv["docker_url"])
            entry["online"] = entry["docker"]["available"]
        elif mode == "glances" and srv.get("glances_url"):
            try:
                async with httpx.AsyncClient(timeout=3.0) as client:
                    base = srv["glances_url"].rstrip("/")
                    cpu_r = await client.get(f"{base}/api/4/cpu")
                    mem_r = await client.get(f"{base}/api/4/mem")
                    if cpu_r.status_code == 200 and mem_r.status_code == 200:
                        entry["metrics"]["cpu_pct"] = round(cpu_r.json().get("total", 0), 1)
                        mem_j = mem_r.json()
                        entry["metrics"]["ram_pct"] = round(mem_j.get("percent", 0), 1)
            except Exception:
                entry["online"] = False
        else:
            port = int(srv.get("ping_port") or 80)
            entry["online"] = await check_tcp_reachable(srv["ip"], port)
        results.append(entry)

    payload = {"hosts": results, "cached_at": int(now)}
    _host_cache["ts"] = now
    _host_cache["data"] = payload
    return payload


@app.get("/api/telemetry/container/{host_id}/{container_name}", dependencies=[Depends(require_auth)])
async def get_container_telemetry(host_id: str, container_name: str):
    config = load_json(CONFIG_FILE, default_config_seed)
    srv = next((s for s in config.get("servers", []) if s["id"] == host_id), None)
    if not srv or not srv.get("docker_url"):
        raise HTTPException(status_code=404, detail="No Docker socket configured for this host")

    docker_url = srv["docker_url"]
    try:
        async with make_docker_client(docker_url) as client:
            list_resp = await client.get("/containers/json?all=1")
            if list_resp.status_code != 200:
                raise HTTPException(status_code=502, detail="Unable to query Docker API")
            containers = list_resp.json()

            target_q = container_name.lower().strip()
            match = None
            for c in containers:
                names = [n.lstrip("/").lower() for n in c.get("Names", [])]
                if target_q in names:
                    match = c
                    break
            if not match:
                for c in containers:
                    names = [n.lstrip("/").lower() for n in c.get("Names", [])]
                    if any(target_q in n for n in names):
                        match = c
                        break
            if not match:
                raise HTTPException(status_code=404, detail=f"Container '{container_name}' not found on {srv['name']}")

            cid = match["Id"]
            inspect_resp, stats_resp = await asyncio.gather(
                client.get(f"/containers/{cid}/json"),
                client.get(f"/containers/{cid}/stats?stream=false"),
            )
            insp = inspect_resp.json() if inspect_resp.status_code == 200 else {}
            stats = stats_resp.json() if stats_resp.status_code == 200 else {}

            cpu_pct = 0.0
            try:
                cpu_delta = stats["cpu_stats"]["cpu_usage"]["total_usage"] - stats["precpu_stats"]["cpu_usage"]["total_usage"]
                sys_delta = stats["cpu_stats"]["system_cpu_usage"] - stats["precpu_stats"]["system_cpu_usage"]
                online_cpus = stats["cpu_stats"].get("online_cpus") or len(stats["cpu_stats"]["cpu_usage"].get("percpu_usage", [1]))
                if sys_delta > 0 and cpu_delta >= 0:
                    cpu_pct = round((cpu_delta / sys_delta) * online_cpus * 100.0, 2)
            except Exception:
                pass

            mem_used_mb = 0.0
            mem_limit_mb = 0.0
            mem_pct = 0.0
            try:
                mem_usage = stats["memory_stats"].get("usage", 0)
                cache = stats["memory_stats"].get("stats", {}).get("inactive_file", 0)
                mem_used = max(0, mem_usage - cache)
                mem_limit = stats["memory_stats"].get("limit", 1)
                mem_used_mb = round(mem_used / (1024 * 1024), 1)
                mem_limit_mb = round(mem_limit / (1024 * 1024), 1)
                mem_pct = round((mem_used / mem_limit) * 100.0, 1) if mem_limit else 0.0
            except Exception:
                pass

            rx_mb = 0.0
            tx_mb = 0.0
            try:
                nets = stats.get("networks", {})
                rx_bytes = sum(v.get("rx_bytes", 0) for v in nets.values())
                tx_bytes = sum(v.get("tx_bytes", 0) for v in nets.values())
                rx_mb = round(rx_bytes / (1024 * 1024), 2)
                tx_mb = round(tx_bytes / (1024 * 1024), 2)
            except Exception:
                pass

            state = insp.get("State", {})
            health = state.get("Health", {}).get("Status")
            return {
                "id": cid[:12],
                "name": insp.get("Name", "").lstrip("/") or container_name,
                "host": srv["name"],
                "image": insp.get("Config", {}).get("Image", match.get("Image", "")),
                "state": state.get("Status", match.get("State", "unknown")),
                "health": health,
                "status_text": match.get("Status", ""),
                "started_at": state.get("StartedAt", ""),
                "restart_count": insp.get("RestartCount", 0),
                "cpu_pct": cpu_pct,
                "mem_used_mb": mem_used_mb,
                "mem_limit_mb": mem_limit_mb,
                "mem_pct": mem_pct,
                "net_rx_mb": rx_mb,
                "net_tx_mb": tx_mb,
            }
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Docker telemetry error: {exc}")


# --- Uptime Kuma Status (Cached 45s) ---
@app.get("/api/status", dependencies=[Depends(require_auth)])
async def get_services_status():
    now = time.time()
    if _status_cache["data"] and (now - _status_cache["ts"]) < 45.0:
        return {"statuses": _status_cache["data"], "source": "cache"}

    config = load_json(CONFIG_FILE, default_config_seed)
    data = load_services_data()
    uk = config.get("uptime_kuma", {})
    statuses: Dict[str, str] = {}

    if uk.get("enabled") and uk.get("url") and uk.get("status_slug"):
        base = uk["url"].rstrip("/")
        slug = uk["status_slug"].strip("/")
        try:
            async with httpx.AsyncClient(timeout=4.0, verify=False) as client:
                page_r, hb_r = await asyncio.gather(
                    client.get(f"{base}/api/status-page/{slug}"),
                    client.get(f"{base}/api/status-page/heartbeat/{slug}"),
                )
                if page_r.status_code == 200 and hb_r.status_code == 200:
                    page_j = page_r.json()
                    hb_j = hb_r.json().get("heartbeatList", {})
                    monitors = {}
                    for grp in page_j.get("publicGroupList", []):
                        for m in grp.get("monitorList", []):
                            mid = str(m.get("id"))
                            beats = hb_j.get(mid, [])
                            latest = beats[-1].get("status") if beats else None
                            state = "online" if latest == 1 else ("offline" if latest == 0 else "unknown")
                            monitors[m.get("name", "").lower()] = state

                    for svc in data.get("services", []):
                        sname = svc["name"].lower()
                        matched = monitors.get(sname)
                        if not matched:
                            for mname, mstate in monitors.items():
                                if sname in mname or mname in sname:
                                    matched = mstate
                                    break
                        if matched:
                            statuses[svc["id"]] = matched
        except Exception:
            pass

    _status_cache["ts"] = now
    _status_cache["data"] = statuses
    return {"statuses": statuses, "source": "uptime_kuma"}


# --- Official Icon Resolver ---
@app.post("/api/icons/resolve", dependencies=[Depends(require_auth)])
async def resolve_icon(payload: IconResolveRequest):
    slug = re.sub(r"[^a-z0-9]+", "-", payload.name.lower()).strip("-")
    candidates: List[str] = []

    hp = payload.homepage_url.strip()
    if hp:
        parsed = urlparse(hp)
        if "github.com" in parsed.netloc.lower():
            parts = [p for p in parsed.path.split("/") if p]
            if len(parts) >= 2:
                repo_slug = parts[1].lower()
                candidates.append(SELFHST_CDN.format(slug=repo_slug))
            if len(parts) >= 1:
                owner = parts[0]
                candidates.append(f"https://github.com/{owner}.png?size=128")
        else:
            try:
                async with httpx.AsyncClient(timeout=5.0, follow_redirects=True, verify=False) as client:
                    r = await client.get(hp, headers={"User-Agent": "Mozilla/5.0"})
                    if r.status_code == 200:
                        soup = BeautifulSoup(r.text, "html.parser")
                        for rel in (["apple-touch-icon"], ["icon"], ["shortcut", "icon"]):
                            tag = soup.find("link", rel=lambda v: v and all(x in v for x in rel))
                            if tag and tag.get("href"):
                                candidates.append(urljoin(str(r.url), tag["href"]))
                        og = soup.find("meta", property="og:image")
                        if og and og.get("content"):
                            candidates.append(urljoin(str(r.url), og["content"]))
                        candidates.append(f"{parsed.scheme}://{parsed.netloc}/favicon.ico")
            except Exception:
                pass

    if slug:
        candidates.append(SELFHST_CDN.format(slug=slug))
        candidates.append(SIMPLEICONS_CDN.format(slug=slug.replace("-", "")))

    if hp:
        domain = urlparse(hp).netloc
        if domain:
            candidates.append(f"https://www.google.com/s2/favicons?domain={domain}&sz=128")

    async with httpx.AsyncClient(timeout=5.0, follow_redirects=True, verify=False) as client:
        for url in candidates:
            try:
                resp = await client.get(url, headers={"User-Agent": "Mozilla/5.0"})
                ct = resp.headers.get("content-type", "").lower()
                if resp.status_code == 200 and len(resp.content) > 64 and ("image" in ct or "svg" in ct or url.endswith((".svg", ".png", ".ico"))):
                    ext = ".svg" if ("svg" in ct or url.endswith(".svg")) else ".png"
                    if url.endswith(".ico") and "svg" not in ct:
                        ext = ".ico"
                    fname = f"{slug or uuid.uuid4().hex[:8]}-{hashlib.md5(url.encode()).hexdigest()[:6]}{ext}"
                    dest = ICONS_DIR / fname
                    dest.write_bytes(resp.content)
                    return {"icon_url": f"/api/icons/cached/{fname}", "source_url": url}
            except Exception:
                continue

    return {"icon_url": "", "source_url": ""}


@app.get("/api/icons/cached/{filename}")
def get_cached_icon(filename: str):
    safe_name = Path(filename).name
    target = ICONS_DIR / safe_name
    if not target.exists():
        raise HTTPException(status_code=404, detail="Icon not found")
    return FileResponse(target)


# --- Static Frontend ---
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/")
def serve_index():
    return HTMLResponse((STATIC_DIR / "index.html").read_text(encoding="utf-8"))
