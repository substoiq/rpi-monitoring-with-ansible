[English](README.md) | **Nederlands**

# Monitoring voor Raspberry Pi-clusters met Ansible

Maakt van één Raspberry Pi een lichte monitoringserver voor Kubernetes-clusters en andere Raspberry Pi's, met een overzicht op een touchscreen.

- **VictoriaMetrics** bewaart de metingen (werkt als Prometheus, gebruikt minder geheugen)
- **vmalert** controleert de regels voor meldingen
- **Grafana** toont uitgebreide dashboards op `https://<monitoring_hostname>`
- **Scherm**: status van nodes, apps en opslag; tik op een node voor de laatste 24 uur
- **Historie** kun je exporteren en importeren, zodat je kunt overstappen op een andere Raspberry Pi

```
 cluster (vmagent) ──https + wachtwoord──┐
                                         ▼
 andere Raspberry Pi's ◄──leest── monitoringserver ──► scherm
 (node-exporter)                         ▲
                                         └── browser: Grafana
```

De server draait buiten de clusters. Hij blijft werken, en waarschuwt, als een cluster uitvalt.

## Hardware

| Onderdeel | Opmerking |
|---|---|
| Raspberry Pi 4 of 5, 4 GB | 2 GB kan ook, zonder scherm |
| SSD, 120 GB, op een blauwe USB 3-poort | Geen SD-kaart of USB-stick: de database schrijft de hele dag |
| Officiële voeding (Pi 4: 5,1 V, 3 A) | De Pi voedt ook de SSD en het scherm |
| Netwerkkabel | Of wifi, zie [Wifi gebruiken](#wifi-gebruiken) |
| Raspberry Pi Touch Display 7" (800x480) | Optioneel: `kiosk_enabled: false` |

**Scherm aansluiten** (eerst de stroom eraf): de lintkabel van de printplaat van het scherm naar de **DSI**-poort van de Pi, en twee draden van die printplaat naar de GPIO-pinnen: `5V` op pin 2, `GND` op pin 6.

## Installeren

1. Installeer **Raspberry Pi OS Lite (64-bit, Trixie)** met SSH-toegang. Geef de Pi een vast IP-adres.
2. Zet `monitoring_hostname` in je DNS, met dat adres.
3. Op je computer:

   ```bash
   brew install ansible                                  # macOS
   ansible-galaxy collection install -r requirements.yml
   cp inventory/example.yml inventory/home.yml           # invullen; staat niet in git
   ansible-playbook -i inventory/home.yml site.yml       # met -K als sudo een wachtwoord vraagt
   ```

4. Vertrouw de root-CA eenmalig: `local/ca/ca.crt`. Op macOS:

   ```bash
   sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain local/ca/ca.crt
   ```

   Heb je al een root-CA? Zet `monitoring_ca_dir` op de map ervan (`ca.crt` en `ca.key`).

5. Log in op Grafana als `admin`; het wachtwoord staat in `local/grafana-admin.txt`.

`site.yml` opnieuw draaien kan altijd veilig. **Maak een back-up van `local/`** (wachtwoorden en root-CA); die map staat nooit in git.

## Dashboards in Grafana

| Dashboard | Toont |
|---|---|
| **Overview** (startpagina) | Status van nodes, apps en meldingen; trends van CPU, temperatuur, geheugen, opslag en netwerk |
| **Nodes** | Trends per Raspberry Pi |
| **Cluster** | Eén cluster: apps, opslag, namespaces |

De bestanden staan in `roles/grafana/files/dashboards/`. Draai na een wijziging `site.yml`. De kleurgrenzen in de dashboards staan vast; `monitoring_limits` verandert ze niet.

## Een cluster aansluiten

Zet de naam in `monitoring_clusters` en draai `site.yml`. Laat daarna [vmagent](https://docs.victoriametrics.com/victoriametrics/vmagent/) in het cluster de metingen versturen:

| Instelling | Waarde |
|---|---|
| URL | `https://<monitoring_hostname>/ingest/api/v1/write` |
| Gebruiker | de naam van het cluster; de server gebruikt die ook als label `cluster` |
| Wachtwoord | `local/ingest-<cluster>.txt` |
| CA | `ca.crt` van de root-CA |

Wat het scherm nodig heeft:

| Toont | Bron | Eis |
|---|---|---|
| Nodes | node-exporter op elke node | `job="node-exporter"` en `node="<naam van de node>"` |
| Apps | Argo CD, service `argocd-metrics`, poort 8082 | |
| Opslag | Longhorn, service `longhorn-backend`, poort 9500 | |
| Meldingen over pods en nodes | kube-state-metrics | `honor_labels: true` |

De melding "Cluster sends no metrics" begint 5 minuten nadat je de naam toevoegt, tot de eerste metingen binnenkomen.

## Wifi gebruiken

Alleen voor de monitoringserver, te kiezen in de inventory. Voor de eerste keer `site.yml` is de kabel nodig.

1. Lees het MAC-adres van de wifi: `ssh <pi> cat /sys/class/net/wlan0/address`. Geef dat in je router een eigen vast
   adres en een eigen naam, bijvoorbeeld `rpi4-monitor-wifi`.
2. Zet dit bij `vars` in de inventory en draai `site.yml`, met de kabel aangesloten:

   ```yaml
    wifi_enabled: true          # false: alleen kabel
    wifi_ssid: "MijnNetwerk"
    wifi_password: "geheim"
    wifi_country: NL
   ```

3. Laat `monitoring_hostname` in je DNS naar het wifi-adres wijzen. Aan de clusters verandert niets.
4. Laat Ansible voortaan de wifi-naam gebruiken:

   ```yaml
        rpi4-monitor:
          ansible_host: rpi4-monitor-wifi
          ansible_ssh_common_args: "-o HostKeyAlias=rpi4-monitor"   # dezelfde SSH-sleutel als via de kabel
   ```

5. Controleer met `ansible -i inventory/home.yml all -m ping` en haal de kabel eruit.

Terug naar de kabel: sluit hem aan, haal de twee regels van stap 4 weg, laat de DNS-naam naar het kabeladres wijzen, zet
`wifi_enabled: false` en draai `site.yml`. Het wifi-wachtwoord staat op de Pi en in je eigen inventory, nooit in git.

## Dimmen en inbranden

Na 5 minuten zonder aanraking dimt het scherm naar 10% en toont het een zwarte pagina met alleen de tijd, de datum en de
status van de clusters. Die pagina verspringt elke minuut. De eerste aanraking maakt het scherm alleen wakker. Aanpassen kan met de
instellingen `kiosk_dim_...`.

## Overstappen op een andere Raspberry Pi

```bash
ansible-playbook -i inventory/home.yml history-export.yml    # maakt local/history/<bestand>
# Zet de nieuwe Raspberry Pi in de inventory (groep monitoring_server)
# en laat monitoring_hostname in je DNS naar hem wijzen
ansible-playbook -i inventory/home.yml site.yml
ansible-playbook -i inventory/home.yml history-import.yml -e history_file=local/history/<bestand>
```

- **Met wifi:** de nieuwe Raspberry Pi heeft voor de eerste keer `site.yml` de kabel nodig. Laat `ansible_host` en
  `ansible_ssh_common_args` dan nog weg, en ga daarna verder met stap 3 van [Wifi gebruiken](#wifi-gebruiken).
- Aan de clusters verandert niets: ze versturen naar de naam, niet naar het adres. Niet verstuurde metingen bewaren ze een tijd en sturen ze later na.
- Alleen de laatste dagen exporteren: `-e history_days=7`. Twee keer importeren kan geen kwaad.
- Gebruik aan beide kanten dezelfde `victoriametrics_version`; het exportformaat kan per versie verschillen.
- Gegevens ouder dan `victoriametrics_retention` worden niet bewaard. Dashboards die je zelf in Grafana hebt gemaakt, zitten niet in de export.

## Instellingen

Alle instellingen staan in `roles/*/defaults/main.yml` en kun je overschrijven in de inventory. De handigste:

| Instelling | Standaard | Betekenis |
|---|---|---|
| `victoriametrics_retention` | `30d` | Hoe lang de historie bewaard blijft |
| `monitoring_limits` | 70 / 80 °C, ... | Grenzen voor kleuren en meldingen |
| `kiosk_enabled` | `true` | Scherm aan of uit |
| `kiosk_rotation` | `0` | `180` als het scherm ondersteboven zit |
| `kiosk_dim_after` | `300` | Seconden zonder aanraking voordat het scherm dimt; `0`: nooit |
| `kiosk_brightness` | `100` | Helderheid tijdens gebruik, in procenten |
| `kiosk_dim_brightness` | `10` | Helderheid als het gedimd is, in procenten; `0`: licht uit |
| `wifi_enabled` | `false` | Wifi voor de monitoringserver, met `wifi_ssid`, `wifi_password` en `wifi_country` |
| `kiosk_display_overlay` | leeg | Driver voor een DSI-scherm dat niet wordt herkend |
| `victoriametrics_version`, `grafana_version` | vastgezet | Aanpassen om te upgraden, daarna `site.yml` draaien |

## Indeling van de repository

```
site.yml                Alles installeren of bijwerken
history-export.yml      Historie opslaan op je computer
history-import.yml      Opgeslagen historie toevoegen aan een server
roles/monitoring/       Gedeelde instellingen, controles en de eindtest
roles/node_exporter/    Meet een Raspberry Pi
roles/victoriametrics/  Database, lijst van Raspberry Pi's, regels voor meldingen
roles/grafana/          Grafana met dashboards
roles/web/              nginx, https-certificaat en de schermpagina (files/display/)
roles/kiosk/            Browser op volledig scherm, dimmen
roles/wifi/             Wifi voor de monitoringserver (optioneel)
roles/history/          Export en import
tests/run-tests.sh      Tests zonder Raspberry Pi
```

## Problemen oplossen

| Probleem | Oorzaak en oplossing |
|---|---|
| `No display found` | Kabel of stroomdraden van het scherm zitten los, of `kiosk_enabled` moet `false` zijn |
| `your computer cannot reach https://...` | De DNS-regel voor `monitoring_hostname` ontbreekt of klopt niet |
| Scherm is donker | Raak het aan: het dimt na 5 minuten. Verandert de helderheid niet: `sudo journalctl -u display-dimmer -b` op de Pi |
| Scherm blijft zwart | `sudo journalctl -u kiosk -b` op de Pi |
| Scherm meldt *No connection to the database* | `sudo journalctl -u victoria-metrics -n 50` op de Pi |
| `Connect to the wifi network` mislukt | `wifi_ssid` of `wifi_password` klopt niet, of er is geen bereik: `nmcli device wifi list` op de Pi |
| *Power supply is too weak* | Gebruik de officiële voeding |
| De schermpagina op je computer bekijken | `ssh -L 8080:127.0.0.1:8080 <gebruiker>@<pi>`, open dan `http://127.0.0.1:8080` |

## Licentie

[MIT](LICENSE)
