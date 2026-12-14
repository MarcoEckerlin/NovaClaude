#!/usr/bin/env python3
"""Claude-Home-Systemagent fuer Debian-basierte Systeme (VMs, Hypervisor, Bare Metal).

Meldet Inventardaten an den zentralen Server und fuehrt dort angelegte Auftraege aus.
Nur Python-Standardbibliothek. Konfiguration: /etc/sysagent/agent.json
"""
import json
import os
import platform
import re
import shutil
import socket
import ssl
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

VERSION = "1.1.1"
CONF_DIR = "/etc/sysagent"
CONF = os.path.join(CONF_DIR, "agent.json")
CERT = os.path.join(CONF_DIR, "server.pem")
REPORT_EVERY = 60
SLOW_EVERY = 1800  # apt-Updates zaehlen ist teuer

conf = {}
slow_cache = {"t": 0, "data": {}}
cpu_prev = {"t": None}


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def sh(cmd, timeout=30):
    try:
        r = subprocess.run(cmd, shell=isinstance(cmd, str), capture_output=True, text=True, timeout=timeout)
        return r.returncode, r.stdout
    except Exception as e:  # noqa: BLE001
        return -1, str(e)


def have(name):
    return shutil.which(name) is not None


def read(path, default=""):
    try:
        with open(path) as f:
            return f.read().strip()
    except OSError:
        return default


def jcmd(cmd, timeout=30):
    code, out = sh(cmd, timeout)
    if code != 0:
        return None
    try:
        return json.loads(out)
    except ValueError:
        return None


# ---------- Fakten ----------

def os_release():
    d = {}
    for line in read("/etc/os-release").splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            d[k] = v.strip('"')
    return d


def cpu_info():
    model, cores = "", os.cpu_count() or 0
    for line in read("/proc/cpuinfo").splitlines():
        if line.startswith("model name"):
            model = line.split(":", 1)[1].strip()
            break
    return {"model": model, "threads": cores, "load": list(os.getloadavg())}


def mem_info():
    m = {}
    for line in read("/proc/meminfo").splitlines():
        k, v = line.split(":", 1)
        m[k] = int(v.split()[0]) * 1024
    return {"total": m.get("MemTotal", 0), "available": m.get("MemAvailable", 0),
            "swapTotal": m.get("SwapTotal", 0), "swapFree": m.get("SwapFree", 0)}


PSEUDO = {"proc", "sysfs", "devtmpfs", "devpts", "tmpfs", "cgroup", "cgroup2", "overlay", "squashfs", "securityfs",
          "pstore", "debugfs", "tracefs", "configfs", "fusectl", "mqueue", "hugetlbfs", "autofs", "binfmt_misc",
          "efivarfs", "bpf", "nsfs", "ramfs", "rpc_pipefs", "nfsd", "fuse.lxcfs", "zfs"}


def disks():
    out, seen = [], set()
    for line in read("/proc/mounts").splitlines():
        p = line.split()
        if len(p) < 3 or p[2] in PSEUDO or p[0] in seen or p[1].startswith(("/snap", "/var/lib/docker")):
            continue
        try:
            st = os.statvfs(p[1])
        except OSError:
            continue
        if st.f_blocks == 0:
            continue
        seen.add(p[0])
        out.append({"dev": p[0], "mount": p[1], "fs": p[2], "size": st.f_blocks * st.f_frsize,
                    "free": st.f_bavail * st.f_frsize})
    return out


def block_devices():
    d = jcmd(["lsblk", "-J", "-b", "-d", "-o", "NAME,SIZE,MODEL,SERIAL,ROTA,TYPE"])
    return [b for b in (d or {}).get("blockdevices", []) if b.get("type") == "disk"]


def network():
    ifs = []
    for i in jcmd(["ip", "-j", "addr"]) or []:
        if i.get("ifname") == "lo":
            continue
        ifs.append({"name": i.get("ifname"), "mac": (i.get("address") or "").lower(), "state": i.get("operstate"),
                    "addrs": [f"{a['local']}/{a['prefixlen']}" for a in i.get("addr_info", []) if a.get("scope") == "global"]})
    gw = ""
    r = jcmd(["ip", "-j", "route", "show", "default"])
    if r:
        gw = r[0].get("gateway", "")
    return {"interfaces": ifs, "gateway": gw, "dns": re.findall(r"^nameserver\s+(\S+)", read("/etc/resolv.conf"), re.M)}


def dmi():
    base = "/sys/class/dmi/id/"
    keys = ["sys_vendor", "product_name", "product_serial", "product_uuid", "board_vendor", "board_name", "bios_version", "chassis_type"]
    return {k: read(base + k) for k in keys}


def failed_units():
    code, out = sh(["systemctl", "--failed", "--plain", "--no-legend", "--no-pager"])
    return [l.split()[0] for l in out.splitlines() if l.strip()] if code == 0 else []


def docker():
    if not have("docker"):
        return None
    code, out = sh(["docker", "ps", "-a", "--format", "{{json .}}"], 20)
    if code != 0:
        return None
    res = []
    for l in out.splitlines():
        try:
            c = json.loads(l)
            res.append({"name": c.get("Names"), "image": c.get("Image"), "state": c.get("State"), "status": c.get("Status")})
        except ValueError:
            pass
    return res


def proxmox_guests():
    """Gaeste dieses Proxmox-Hosts samt MAC-Adressen und SMBIOS-UUID, fuer die Zuordnung VM -> Hypervisor."""
    node = socket.gethostname()
    guests = []
    for kind, tool in (("qemu", "qm"), ("lxc", "pct")):
        lst = jcmd(["pvesh", "get", f"/nodes/{node}/{kind}", "--output-format", "json"], 40) or []
        for g in lst:
            vmid = str(g.get("vmid"))
            cfg = jcmd(["pvesh", "get", f"/nodes/{node}/{kind}/{vmid}/config", "--output-format", "json"], 20) or {}
            macs, uuid = [], ""
            for k, v in cfg.items():
                if re.fullmatch(r"net\d+", k):
                    m = re.search(r"([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})", str(v))
                    if m:
                        macs.append(m.group(1).lower())
                if k == "smbios1":
                    m = re.search(r"uuid=([0-9a-fA-F-]{36})", str(v))
                    if m:
                        uuid = m.group(1).lower()
            guests.append({"type": kind, "vmid": vmid, "name": g.get("name"), "status": g.get("status"),
                           "cpus": g.get("cpus") or g.get("maxcpu"), "mem": g.get("maxmem"), "disk": g.get("maxdisk"),
                           "macs": macs, "uuid": uuid, "tags": g.get("tags", "")})
    return guests


def libvirt_guests():
    guests = []
    code, out = sh(["virsh", "-q", "list", "--all", "--name"], 20)
    if code != 0:
        return guests
    for name in [n for n in out.splitlines() if n.strip()]:
        _, uuid = sh(["virsh", "domuuid", name])
        _, state = sh(["virsh", "domstate", name])
        _, ifl = sh(["virsh", "-q", "domiflist", name])
        macs = re.findall(r"([0-9a-f]{2}(?::[0-9a-f]{2}){5})", ifl.lower())
        guests.append({"type": "libvirt", "vmid": name, "name": name, "status": state.strip(), "macs": macs, "uuid": uuid.strip().lower()})
    return guests


def hypervisor():
    if have("pvesh") and os.path.isdir("/etc/pve"):
        _, ver = sh(["pveversion"])
        return {"type": "proxmox", "version": ver.strip(), "node": socket.gethostname(), "guests": proxmox_guests()}
    if have("virsh"):
        return {"type": "libvirt", "guests": libvirt_guests()}
    return None


def cpu_percent():
    """CPU-Auslastung seit der letzten Meldung aus /proc/stat."""
    try:
        v = [int(x) for x in read("/proc/stat").splitlines()[0].split()[1:]]
    except (ValueError, IndexError):
        return None
    idle, total = v[3] + (v[4] if len(v) > 4 else 0), sum(v[:8])
    prev = cpu_prev.get("t")
    cpu_prev["t"] = (idle, total)
    if not prev or total == prev[1]:
        return None
    return round(100 * (1 - (idle - prev[0]) / (total - prev[1])), 1)


def listening():
    code, out = sh(["ss", "-H", "-tulpn"])
    res = []
    for l in out.splitlines() if code == 0 else []:
        p = l.split()
        if len(p) < 5:
            continue
        addr, _, port = p[4].rpartition(":")
        m = re.search(r'\("([^"]+)",pid=(\d+)', l)
        res.append({"proto": p[0], "addr": addr.strip("[]"), "port": int(port) if port.isdigit() else port,
                    "process": m.group(1) if m else "", "pid": int(m.group(2)) if m else None})
    seen, uniq = set(), []
    for r in sorted(res, key=lambda r: (r["port"] if isinstance(r["port"], int) else 0, r["proto"])):
        k = (r["proto"], r["addr"], r["port"])
        if k not in seen:
            seen.add(k)
            uniq.append(r)
    return uniq[:200]


def neighbors():
    out = []
    for n in jcmd(["ip", "-j", "neigh"]) or []:
        if n.get("lladdr") and ":" not in n.get("dst", "") and "FAILED" not in n.get("state", []):
            out.append({"ip": n["dst"], "mac": n["lladdr"].lower(), "dev": n.get("dev"), "state": (n.get("state") or [""])[0]})
    return out


def routes():
    return [{"dst": r.get("dst"), "gw": r.get("gateway"), "dev": r.get("dev"), "src": r.get("prefsrc"), "metric": r.get("metric")}
            for r in jcmd(["ip", "-j", "route"]) or []]


def net_io():
    res = {}
    for l in read("/proc/net/dev").splitlines()[2:]:
        name, _, rest = l.partition(":")
        v = rest.split()
        if len(v) >= 16 and name.strip() != "lo":
            res[name.strip()] = {"rx": int(v[0]), "tx": int(v[8]), "rxErr": int(v[2]), "txErr": int(v[10]), "rxDrop": int(v[3])}
    for name in res:
        sp = read(f"/sys/class/net/{name}/speed")
        res[name]["speed"] = int(sp) if sp.lstrip("-").isdigit() and int(sp) > 0 else None
        res[name]["mtu"] = int(read(f"/sys/class/net/{name}/mtu", "0") or 0)
    return res


def temps():
    res = []
    base = "/sys/class/thermal"
    if os.path.isdir(base):
        for z in sorted(os.listdir(base)):
            t = read(f"{base}/{z}/temp")
            if z.startswith("thermal_zone") and t.lstrip("-").isdigit():
                res.append({"name": read(f"{base}/{z}/type", z), "c": int(t) / 1000})
    return res


def sessions():
    code, out = sh(["who"])
    users = [" ".join(l.split()) for l in out.splitlines()] if code == 0 else []
    code, out = sh(["last", "-n", "8", "-w", "--time-format", "iso"])
    last = [l for l in out.splitlines() if l.strip() and not l.startswith(("wtmp", "reboot"))][:8] if code == 0 else []
    return {"current": users, "last": last}


def time_info():
    code, out = sh(["timedatectl", "show"])
    d = dict(l.split("=", 1) for l in out.splitlines() if "=" in l) if code == 0 else {}
    return {"timezone": d.get("Timezone"), "ntp": d.get("NTPSynchronized") == "yes"}


def top_procs():
    code, out = sh(["ps", "-eo", "pid,user,pcpu,pmem,rss,etimes,comm", "--sort=-pcpu", "--no-headers"])
    res = []
    for l in out.splitlines()[:12] if code == 0 else []:
        p = l.split(None, 6)
        if len(p) == 7:
            res.append({"pid": int(p[0]), "user": p[1], "cpu": float(p[2]), "mem": float(p[3]), "rss": int(p[4]) * 1024, "age": int(p[5]), "cmd": p[6]})
    return res


def storage_extra():
    res = {}
    md = read("/proc/mdstat")
    if "active" in md:
        res["mdstat"] = md
    if have("zpool"):
        _, out = sh(["zpool", "list", "-H", "-o", "name,size,alloc,free,health"])
        res["zpools"] = [dict(zip(["name", "size", "alloc", "free", "health"], l.split("\t"))) for l in out.splitlines() if l]
    return res


def service_counts():
    code, out = sh(["systemctl", "list-units", "--type=service", "--no-legend", "--plain", "--no-pager", "--all"])
    c = {"running": 0, "failed": 0, "total": 0}
    for l in out.splitlines() if code == 0 else []:
        p = l.split()
        if len(p) >= 4:
            c["total"] += 1
            c["running"] += p[3] == "running"
            c["failed"] += p[2] == "failed"
    return c


def slow_facts():
    if time.time() - slow_cache["t"] < SLOW_EVERY:
        return slow_cache["data"]
    upd, sec = None, None
    if have("apt-get"):
        code, out = sh("LANG=C apt-get -s -o Debug::NoLocking=1 upgrade", 120)
        if code == 0:
            lines = [l for l in out.splitlines() if l.startswith("Inst ")]
            upd, sec = len(lines), len([l for l in lines if "security" in l.lower()])
            pk = []
            for l in lines[:400]:
                m = re.match(r"Inst (\S+) (?:\[([^\]]+)\] )?\((\S+) ([^)]*)\)", l)
                if m:
                    pk.append({"name": m.group(1), "from": m.group(2) or "", "to": m.group(3), "repo": m.group(4).split(",")[0], "security": "security" in l.lower()})
            slow_cache["upgradable"] = pk
    slow_cache.update(t=time.time(), data={"updates": upd, "securityUpdates": sec, "upgradable": slow_cache.get("upgradable", []),
                                           "packages": len(read("/var/lib/dpkg/status").split("\n\nPackage: ")) if os.path.exists("/var/lib/dpkg/status") else None})
    return slow_cache["data"]


def facts():
    osr = os_release()
    _, virt = sh(["systemd-detect-virt"])
    f = {
        "agentVersion": VERSION,
        "hostname": socket.gethostname(),
        "fqdn": socket.getfqdn(),
        "machineId": read("/etc/machine-id"),
        "os": {"name": osr.get("PRETTY_NAME", platform.system()), "id": osr.get("ID"), "version": osr.get("VERSION_ID"),
               "kernel": platform.release(), "arch": platform.machine()},
        "virt": virt.strip() or "none",
        "uptime": float(read("/proc/uptime", "0").split()[0]),
        "cpu": cpu_info(), "mem": mem_info(), "disks": disks(), "blockDevices": block_devices(),
        "net": network(), "dmi": dmi(), "failedUnits": failed_units(),
        "rebootRequired": os.path.exists("/var/run/reboot-required"),
        "docker": docker(), "hypervisor": hypervisor(),
        "cpuPct": cpu_percent(), "ports": listening(), "neighbors": neighbors(), "routes": routes(), "netIo": net_io(),
        "temps": temps(), "sessions": sessions(), "time": time_info(), "procs": top_procs(), "services": service_counts(),
        "storage": storage_extra(), "bootTime": time.time() - float(read("/proc/uptime", "0").split()[0]),
    }
    f.update(slow_facts())
    return f


# ---------- Kommunikation ----------

def ctx():
    c = ssl.create_default_context(cafile=CERT)
    c.check_hostname = False  # Zertifikat ist gepinnt, Name egal
    return c


def call(path, body=None, timeout=40):
    data = json.dumps(body or {}).encode()
    req = urllib.request.Request(conf["server"].rstrip("/") + path, data=data, method="POST",
                                 headers={"Content-Type": "application/json", "X-Agent-Id": conf.get("id", ""),
                                          "Authorization": "Bearer " + conf.get("secret", "")})
    with urllib.request.urlopen(req, timeout=timeout, context=ctx()) as r:
        return json.loads(r.read() or b"{}")


def save_conf():
    os.makedirs(CONF_DIR, exist_ok=True)
    tmp = CONF + ".tmp"
    with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
        json.dump(conf, f, indent=2)
    os.replace(tmp, CONF)


def enroll():
    r = call("/agent/v1/enroll", {"token": conf.get("enrollToken", ""), "hostname": socket.gethostname(),
                                  "machineId": read("/etc/machine-id"), "uuid": read("/sys/class/dmi/id/product_uuid").lower()})
    conf["id"], conf["secret"] = r["id"], r["secret"]
    save_conf()  # enrollToken bleibt, damit sich der Agent nach dem Entfernen selbst neu registrieren kann
    log("registriert als", conf["id"])


def run_job(job):
    kind, out, code = job.get("kind"), "", 0
    t = int(job.get("timeout") or 900)
    try:
        if kind == "shell":
            code, out = run_capture(job["command"], t)
        elif kind == "update":
            code, out = run_capture("export DEBIAN_FRONTEND=noninteractive; apt-get update && apt-get -y "
                                    "-o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold full-upgrade "
                                    "&& apt-get -y autoremove", t)
            slow_cache["t"] = 0
        elif kind == "reboot":
            out = "Neustart in 5 Sekunden"
            threading.Timer(5, lambda: sh(["systemctl", "reboot"])).start()
        elif kind == "shutdown":
            out = "Herunterfahren in 5 Sekunden"
            threading.Timer(5, lambda: sh(["systemctl", "poweroff"])).start()
        elif kind == "agent-update":
            out = "Agent aktualisiert sich"
            threading.Timer(2, self_update).start()
        elif kind == "facts":
            slow_cache["t"] = 0
            out = "Fakten werden neu gemeldet"
        elif kind == "write-file":
            os.makedirs(os.path.dirname(job["path"]), exist_ok=True)
            with open(job["path"], "w") as f:
                f.write(job["content"])
            os.chmod(job["path"], int(job.get("mode", "644"), 8))
            out = "geschrieben: " + job["path"]
        elif kind == "authorize-key":
            home = os.path.expanduser("~root")
            os.makedirs(home + "/.ssh", mode=0o700, exist_ok=True)
            ak = home + "/.ssh/authorized_keys"
            cur = read(ak)
            if job["key"].strip() not in cur:
                with open(ak, "a") as f:
                    f.write(("\n" if cur and not cur.endswith("\n") else "") + job["key"].strip() + "\n")
            os.chmod(ak, 0o600)
            out = "Schluessel eingetragen"
        else:
            code, out = 2, "unbekannter Auftrag: " + str(kind)
    except Exception as e:  # noqa: BLE001
        code, out = 1, str(e)
    return code, out[-65536:]


def run_capture(cmd, timeout):
    try:
        r = subprocess.run(["bash", "-lc", cmd], capture_output=True, text=True, timeout=timeout)
        return r.returncode, (r.stdout + r.stderr)
    except subprocess.TimeoutExpired as e:
        return 124, f"{e.stdout or ''}{e.stderr or ''}\nZeitueberschreitung nach {timeout}s"


def handle(job):
    log("Auftrag", job.get("id"), job.get("kind"))
    code, out = run_job(job)
    for _ in range(5):
        try:
            call("/agent/v1/result", {"jobId": job["id"], "code": code, "output": out})
            break
        except Exception as e:  # noqa: BLE001
            log("Ergebnis senden fehlgeschlagen:", e)
            time.sleep(10)
    if job.get("kind") == "facts":
        report()


def self_update():
    req = urllib.request.Request(conf["server"].rstrip("/") + "/agent/v1/sysagent.py",
                                 headers={"X-Agent-Id": conf["id"], "Authorization": "Bearer " + conf["secret"]})
    with urllib.request.urlopen(req, timeout=60, context=ctx()) as r:
        code = r.read()
    compile(code, "sysagent.py", "exec")
    me = os.path.abspath(__file__)
    with open(me + ".new", "wb") as f:
        f.write(code)
    os.chmod(me + ".new", 0o755)
    os.replace(me + ".new", me)
    log("aktualisiert, starte neu")
    os._exit(0)  # systemd startet neu


def report():
    r = call("/agent/v1/report", {"facts": facts()}, timeout=60)
    if r.get("agentVersion") and r["agentVersion"] != VERSION:
        self_update()


def poll_loop():
    while True:
        try:
            r = call("/agent/v1/poll", {}, timeout=60)
            for job in r.get("jobs", []):
                threading.Thread(target=handle, args=(job,), daemon=True).start()
        except urllib.error.HTTPError as e:
            if e.code == 401:
                log("vom Server abgemeldet – registriere neu")
                conf.pop("id", None)
                conf.pop("secret", None)
                save_conf()
                os._exit(3 if not conf.get("enrollToken") else 0)
            time.sleep(15)
        except Exception as e:  # noqa: BLE001
            log("Abruf fehlgeschlagen:", e)
            time.sleep(15)


def main():
    global conf
    conf = json.loads(read(CONF, "{}") or "{}")
    if not conf.get("server"):
        sys.exit("keine Serveradresse in " + CONF)
    while not conf.get("id"):
        try:
            enroll()
        except Exception as e:  # noqa: BLE001
            log("Registrierung fehlgeschlagen:", e)
            if isinstance(e, urllib.error.HTTPError) and e.code in (401, 403):
                sys.exit(2)
            time.sleep(30)
    threading.Thread(target=poll_loop, daemon=True).start()
    while True:
        try:
            report()
        except Exception as e:  # noqa: BLE001
            log("Meldung fehlgeschlagen:", e)
        time.sleep(REPORT_EVERY)


if __name__ == "__main__":
    main()
