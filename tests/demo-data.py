#!/usr/bin/env python3
"""Fill a test VictoriaMetrics with 24 hours of made-up metrics.

  ./tests/demo-data.py http://127.0.0.1:8428 [--problems]

Only for a test server: the data looks like real measurements.
"""
import math
import random
import sys
import time
import urllib.request

APPS = ["argocd-cert", "cert-manager", "cluster-issuer", "longhorn-ui", "metrics", "adblocker",
        "reloader", "sealed-secrets", "traefik", "controller", "whoami"]
CLUSTERS = {"dev": ["k8s-dev-ctl", "k8s-dev-01", "k8s-dev-02", "k8s-dev-03"],
            "standalone": ["monitor-pi", "netboot-server"]}
GB = 1000 ** 3


def lines(now, problems):
    rng = random.Random(1)
    times = [now - age for age in range(86400, 600, -300)] + [now - age for age in range(600, -1, -30)]

    def series(name, labels, function):
        text = ",".join(f'{key}="{value}"' for key, value in labels.items())
        for at in times:
            value = function(at)
            if value is not None:
                yield f"{name}{{{text}}} {value} {int(at * 1000)}"

    for cluster, nodes in CLUSTERS.items():
        for index, node in enumerate(nodes):
            base = {"cluster": cluster, "node": node}
            broken = problems and node == "k8s-dev-02"
            hot = problems and node == "k8s-dev-03"
            load = (0.34, 0.22, 0.41, 0.28)[index] * (1 if cluster == "dev" else 0.4)
            wave = lambda at, i=index: math.sin(at / 9000 + i) * 0.4 + rng.uniform(-0.2, 0.2)
            alive = lambda at, value, off=broken: None if off and at > now - 1200 else value
            yield from series("up", {"job": "node-exporter", **base}, lambda at, off=broken: 0 if off and at > now - 1200 else 1)
            yield from series("node_thermal_zone_temp", {**base, "type": "cpu-thermal", "zone": "0"},
                              lambda at, o=load, h=hot: alive(at, round((76 if h and at > now - 7200 else 44 + o * 25) + wave(at) * 4, 1)))
            total = {"idle": 0.0}

            def idle(at, o=load, t=total):
                step = at - t.get("at", at)
                t["at"] = at
                t["idle"] += step * (1 - max(0.02, o * (1 + wave(at))))
                return alive(at, round(t["idle"], 2))
            yield from series("node_cpu_seconds_total", {**base, "cpu": "0", "mode": "idle"}, idle)
            memory = (8 if node.endswith("ctl") else 4) * GB
            yield from series("node_memory_MemTotal_bytes", base, lambda at, m=memory: alive(at, m))
            yield from series("node_memory_MemAvailable_bytes", base, lambda at, m=memory, o=load: alive(at, int(m * (0.62 - o * 0.5))))
            disk = {**base, "mountpoint": "/", "fstype": "ext4", "device": "/dev/sda2"}
            yield from series("node_filesystem_size_bytes", disk, lambda at: alive(at, 118 * GB))
            yield from series("node_filesystem_avail_bytes", disk, lambda at, i=index: alive(at, (92 - i * 7) * GB))
            yield from series("node_boot_time_seconds", base, lambda at, i=index: alive(at, now - 86400 * (2 + i)))
            if cluster == "dev":
                yield from series("longhorn_node_storage_usage_bytes", base, lambda at, i=index: (26 + i * 5) * GB)
                yield from series("longhorn_node_storage_capacity_bytes", base, lambda at: 118 * GB)

    for app in APPS:
        health = "Degraded" if problems and app == "controller" else "Healthy"
        sync = "OutOfSync" if problems and app == "whoami" else "Synced"
        yield from series("argocd_app_info", {"cluster": "dev", "name": app, "health_status": health, "sync_status": sync}, lambda at: 1)
    for pvc in ("adblocker-data", "controller-data", "controller-db"):
        bad = problems and pvc == "controller-db"
        for item in ("healthy", "degraded", "faulted", "unknown"):
            value = int(item == ("degraded" if bad else "healthy"))
            yield from series("longhorn_volume_robustness", {"cluster": "dev", "pvc": pvc, "volume": f"pvc-{pvc}", "state": item}, lambda at, v=value: v)


def main():
    url = sys.argv[1]
    body = "\n".join(lines(time.time(), "--problems" in sys.argv)).encode() + b"\n"
    request = urllib.request.Request(f"{url}/api/v1/import/prometheus", data=body, method="POST")
    urllib.request.urlopen(request).close()
    print(f"{body.count(10)} samples")


if __name__ == "__main__":
    main()
