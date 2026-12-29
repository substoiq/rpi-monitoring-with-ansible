**English** | [Nederlands](README.nl.md)

# Monitoring for Raspberry Pi clusters with Ansible

Turns one Raspberry Pi into a light monitoring server for Kubernetes clusters and other Raspberry Pis, with an overview on a touch screen.

- **VictoriaMetrics** stores the metrics (works like Prometheus, needs less memory)
- **vmalert** checks the alert rules
- **Grafana** shows detailed dashboards on `https://<monitoring_hostname>`
- **Display**: status of nodes, apps and storage; tap a node for its last 24 hours
- **History** can be exported and imported, so you can move to another Raspberry Pi

```
 cluster (vmagent) ──https + password──┐
                                       ▼
 other Raspberry Pis ◄──reads── monitoring server ──► display
 (node-exporter)                       ▲
                                       └── browser: Grafana
```

The server runs outside the clusters. It keeps working, and warns, when a cluster is down.

## Hardware

| Part | Notes |
|---|---|
| Raspberry Pi 4 or 5, 4 GB | 2 GB also works without the display |
| SSD, 120 GB, on a blue USB 3 port | No SD card or USB stick: the database writes all day |
| Official power supply (Pi 4: 5.1 V, 3 A) | The Pi also powers the SSD and the display |
| Ethernet cable | Or wifi, see [Use wifi](#use-wifi) |
| Raspberry Pi Touch Display 7" (800x480) | Optional: `kiosk_enabled: false` |

**Connect the display** (power off first): the ribbon cable from the display board to the **DSI** port of the Pi, and two wires from the display board to the GPIO header: `5V` to pin 2, `GND` to pin 6.

## Install

1. Install **Raspberry Pi OS Lite (64-bit, Trixie)** with SSH access. Give the Pi a fixed IP address.
2. Add `monitoring_hostname` to your DNS, pointing to that address.
3. On your computer:

   ```bash
   brew install ansible                                  # macOS
   ansible-galaxy collection install -r requirements.yml
   cp inventory/example.yml inventory/home.yml           # fill it in; ignored by git
   ansible-playbook -i inventory/home.yml site.yml       # add -K when sudo asks for a password
   ```

4. Trust the root CA once: `local/ca/ca.crt`. On macOS:

   ```bash
   sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain local/ca/ca.crt
   ```

   Do you already have a root CA? Set `monitoring_ca_dir` to its folder (`ca.crt` and `ca.key`).

5. Log in to Grafana as `admin`; the password is in `local/grafana-admin.txt`.

Running `site.yml` again is safe. **Back up `local/`** (passwords and root CA); it is never in git.

## Dashboards in Grafana

| Dashboard | Shows |
|---|---|
| **Overview** (home page) | Status of nodes, apps and alerts; trends of CPU, temperature, memory, storage and network |
| **Nodes** | Trends per Raspberry Pi |
| **Cluster** | One cluster: apps, storage, namespaces |

The files are in `roles/grafana/files/dashboards/`. After a change, run `site.yml`. The colour limits in the dashboards are fixed; `monitoring_limits` does not change them.

## Connect a cluster

Add the name to `monitoring_clusters` and run `site.yml`. Then let [vmagent](https://docs.victoriametrics.com/victoriametrics/vmagent/) in the cluster send its metrics:

| Setting | Value |
|---|---|
| URL | `https://<monitoring_hostname>/ingest/api/v1/write` |
| User | the name of the cluster; the server also uses it as the label `cluster` |
| Password | `local/ingest-<cluster>.txt` |
| CA | `ca.crt` of the root CA |

What the display needs:

| Shows | Source | Requirement |
|---|---|---|
| Nodes | node-exporter on every node | `job="node-exporter"` and `node="<node name>"` |
| Apps | Argo CD, service `argocd-metrics`, port 8082 | |
| Storage | Longhorn, service `longhorn-backend`, port 9500 | |
| Alerts for pods and nodes | kube-state-metrics | `honor_labels: true` |

The alert "Cluster sends no metrics" starts 5 minutes after you add the name, until the first metrics arrive.

## Use wifi

Only for the monitoring server, chosen in the inventory. The cable is needed for the first run of `site.yml`.

1. Read the wifi MAC address: `ssh <pi> cat /sys/class/net/wlan0/address`. Give it its own fixed address and name in your
   router, for example `rpi4-monitor-wifi`.
2. Add to `vars` in the inventory and run `site.yml`, with the cable connected:

   ```yaml
    wifi_enabled: true          # false: cable only
    wifi_ssid: "MyNetwork"
    wifi_password: "secret"
    wifi_country: NL
   ```

3. Point `monitoring_hostname` in your DNS to the wifi address. Nothing changes on the clusters.
4. Let Ansible use the wifi name from now on:

   ```yaml
        rpi4-monitor:
          ansible_host: rpi4-monitor-wifi
          ansible_ssh_common_args: "-o HostKeyAlias=rpi4-monitor"   # same SSH key as over the cable
   ```

5. Check with `ansible -i inventory/home.yml all -m ping` and take the cable out.

Back to the cable: connect it, remove the two lines of step 4, point the DNS name to the cable address, set
`wifi_enabled: false` and run `site.yml`. The wifi password is stored on the Pi and in your own inventory, never in git.

## Dimming and burn-in

After 5 minutes without a touch the display dims to 10% and shows a black page with only the time, the date and the state of
the clusters. That page moves every minute. The first touch only wakes the display. Change it with the `kiosk_dim_...` settings.

## Move to another Raspberry Pi

```bash
ansible-playbook -i inventory/home.yml history-export.yml    # writes local/history/<file>
# Put the new Raspberry Pi in the inventory (group monitoring_server)
# and point monitoring_hostname in your DNS to it
ansible-playbook -i inventory/home.yml site.yml
ansible-playbook -i inventory/home.yml history-import.yml -e history_file=local/history/<file>
```

- **With wifi:** the new Raspberry Pi needs the cable for its first `site.yml`. Leave out `ansible_host` and
  `ansible_ssh_common_args` in that run, then continue with step 3 of [Use wifi](#use-wifi).
- Nothing changes on the clusters: they send to the name, not to the address. They keep unsent metrics for a while and send them later.
- Export only the last days with `-e history_days=7`. Importing twice does no harm.
- Keep the same `victoriametrics_version` on both sides; the export format can change between versions.
- Data older than `victoriametrics_retention` is not kept. Dashboards that you made yourself in Grafana are not part of the export.

## Settings

All settings are in `roles/*/defaults/main.yml` and can be overridden in the inventory. The most useful ones:

| Setting | Default | Meaning |
|---|---|---|
| `victoriametrics_retention` | `30d` | How long history is kept |
| `monitoring_limits` | 70 / 80 °C, ... | Limits for colours and alerts |
| `kiosk_enabled` | `true` | Display on or off |
| `kiosk_rotation` | `0` | `180` when the display is upside down |
| `kiosk_dim_after` | `300` | Seconds without a touch before the display dims; `0`: never |
| `kiosk_brightness` | `100` | Brightness during use, percent |
| `kiosk_dim_brightness` | `10` | Brightness when dimmed, percent; `0`: light off |
| `wifi_enabled` | `false` | Wifi for the monitoring server, with `wifi_ssid`, `wifi_password` and `wifi_country` |
| `kiosk_display_overlay` | empty | Driver for a DSI display that is not detected |
| `victoriametrics_version`, `grafana_version` | pinned | Change to upgrade, then run `site.yml` |

## Repository layout

```
site.yml                Install or update everything
history-export.yml      Save the history on your computer
history-import.yml      Add saved history to a server
roles/monitoring/       Shared settings, checks and the final test
roles/node_exporter/    Measures a Raspberry Pi
roles/victoriametrics/  Database, list of Raspberry Pis, alert rules
roles/grafana/          Grafana with dashboards
roles/web/              nginx, https certificate and the display page (files/display/)
roles/kiosk/            Full-screen browser on the display, dimming
roles/wifi/             Wifi for the monitoring server (optional)
roles/history/          Export and import
tests/run-tests.sh      Tests without a Raspberry Pi
```

## Troubleshooting

| Problem | Cause and solution |
|---|---|
| `No display found` | Cable or power wires of the display are loose, or `kiosk_enabled` must be `false` |
| `your computer cannot reach https://...` | DNS entry for `monitoring_hostname` is missing or wrong |
| Display is dark | Touch it: it dims after 5 minutes. Brightness does not change: `sudo journalctl -u display-dimmer -b` on the Pi |
| Display stays black | `sudo journalctl -u kiosk -b` on the Pi |
| Display says *No connection to the database* | `sudo journalctl -u victoria-metrics -n 50` on the Pi |
| `Connect to the wifi network` fails | Wrong `wifi_ssid` or `wifi_password`, or no signal: `nmcli device wifi list` on the Pi |
| *Power supply is too weak* | Use the official power supply |
| Look at the display page on your computer | `ssh -L 8080:127.0.0.1:8080 <user>@<pi>`, then open `http://127.0.0.1:8080` |

## License

[MIT](LICENSE)
