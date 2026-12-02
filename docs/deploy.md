# Deploying SnapFind to an Oracle Always Free VPS (no Docker)

Everything runs natively under systemd: PostgreSQL + pgvector, the Node API, the Python face service, Caddy (HTTPS + static files), and an hourly rclone backup to Google Drive.
**Nothing here has been run on the real server yet** — the commands are the intended runbook; fix them up on first contact and update this file.

## 0. Before you start

1. **Upgrade the Oracle account to Pay-As-You-Go** (stays $0 inside the Always Free limits). Free-tier accounts can have idle instances reclaimed.
2. Create an **Ampere A1** instance: Ubuntu 22.04 (aarch64), 4 OCPU / 24 GB, ~150 GB boot/block volume.
3. VCN security list: allow inbound TCP **80 and 443** (and 22 from your IP). On the box also open them in iptables (`sudo iptables -I INPUT 6 -p tcp --dport 80 -j ACCEPT`, same for 443, then `sudo netfilter-persistent save`).
4. A domain on Cloudflare: `A photos.example.com → <VPS public IP>`, **DNS only (grey cloud)**. The Cloudflare proxy caps request bodies at 100 MB and forbids serving video on the free plan.
5. Schedule a weekly **boot-volume backup policy** in the Oracle console.

## 1. Packages

```bash
sudo apt update && sudo apt install -y curl git ffmpeg rclone python3-venv python3-pip build-essential debian-keyring debian-archive-keyring apt-transport-https
# Node 22
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs
# PostgreSQL 16 + pgvector (PGDG)
sudo apt install -y postgresql-common && sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh
sudo apt install -y postgresql-16 postgresql-16-pgvector
# Caddy
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update && sudo apt install -y caddy
```

## 2. Users, directories, database

```bash
sudo useradd --system --home /opt/snapfind --shell /usr/sbin/nologin snapfind
sudo mkdir -p /opt/snapfind /etc/snapfind /var/lib/snapfind/media /var/backups/snapfind
sudo chown snapfind: /var/lib/snapfind /var/lib/snapfind/media
sudo -u postgres psql -c "CREATE ROLE snapfind LOGIN PASSWORD 'CHOOSE_A_PASSWORD'" -c "CREATE DATABASE snapfind OWNER snapfind"
sudo -u postgres psql -d snapfind -c "CREATE EXTENSION vector"   # needs superuser; the migration then finds it present
```

## 3. Code, build, config

```bash
sudo git clone <your repo> /opt/snapfind   # or rsync the project
cd /opt/snapfind && sudo npm ci
sudo npm run build:prod -w @snapfind/api && sudo npm run build -w @snapfind/web
sudo cp deploy/env.example /etc/snapfind/snapfind.env     # edit: DATABASE_URL, JWT_SECRET (>= 32 chars: openssl rand -hex 32)
sudo chown root:snapfind /etc/snapfind/snapfind.env && sudo chmod 640 /etc/snapfind/snapfind.env
sudo chmod +x deploy/backup.sh
```

## 4. Face service + model

```bash
cd /opt/snapfind
sudo python3 -m venv venv && sudo venv/bin/pip install -r face/requirements.txt
sudo mkdir -p models && cd models
sudo curl -L -O https://github.com/deepinsight/insightface/releases/download/v0.7/buffalo_l.zip
sudo unzip buffalo_l.zip -d buffalo_l && sudo rm buffalo_l/{1k3d68,2d106det,genderage}.onnx buffalo_l.zip
```

> **Licence:** the `buffalo_l` models are non-commercial. Fine for free college events; replace before any paid use (`face/face/pipeline.py`).

Check the pipeline works on this CPU: `cd /opt/snapfind/face && ../venv/bin/python tests/test_face.py && ../venv/bin/python benchmark.py 50` — record the numbers in `docs/benchmarks.md`.

## 5. Services

```bash
sudo cp deploy/systemd/* /etc/systemd/system/
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile
sudo systemctl edit caddy      # add:  [Service]  Environment=SITE_ADDRESS=photos.example.com
sudo systemctl daemon-reload
sudo systemctl enable --now snapfind-face snapfind-api caddy
journalctl -u snapfind-api -u snapfind-face -f     # migrations run at API start
```

Create the first account (it becomes SUPER_ADMIN; do this immediately, then the endpoint is locked to admins):

```bash
curl -X POST https://photos.example.com/api/auth/register -H 'content-type: application/json' \
  -d '{"email":"you@example.com","password":"a-long-password","name":"You"}'
```

## 6. Google Drive backup

1. On your laptop: `rclone authorize "drive"` → sign in → copy the token JSON it prints. (Keep rclone's default OAuth client, or set your own client to *In production*; a client left in *Testing* expires the token after 7 days and backups silently stop.)
2. On the VPS, create `/etc/snapfind/rclone.conf` (`chmod 660`, `chown root:snapfind`):

   ```ini
   [gdrive]
   type = drive
   scope = drive
   token = <paste token JSON>

   [gdrive-crypt]
   type = crypt
   remote = gdrive:SnapFind/db
   password = <output of: rclone obscure 'a-long-random-password'>
   ```

   **Store that crypt password somewhere off the server.** Without it the database backups can't be read.
3. `sudo systemctl enable --now snapfind-backup.timer` and run once: `sudo systemctl start snapfind-backup.service`. The admin events page shows **Last backup**; red means it is older than 3 h.
4. Free Drive is 15 GB (shared with Gmail) ≈ 2 events of photos. Add Google One storage, or exclude videos in `backup.sh` (`--exclude '*.mp4'`).

The retention job and "Delete event" also run `rclone purge` on the event's Drive folder (`DRIVE_REMOTE`/`<event id>`) and **keep the event if that fails**, so nothing is orphaned.

### Restore drill (do this once before the first event)

```bash
# on a scratch machine or after wiping a scratch DB
rclone --config /etc/snapfind/rclone.conf copy gdrive:SnapFind/media /var/lib/snapfind/media
rclone --config /etc/snapfind/rclone.conf copy gdrive-crypt:db /tmp/restore
gunzip -c /tmp/restore/<latest>.sql.gz | sudo -u postgres psql snapfind_restore
```

## 7. Verify on the real box

```bash
curl -s https://photos.example.com/api/public/events/nope        # {"error":"not found"}
cd /opt/snapfind && npx tsx --env-file=/etc/snapfind/snapfind.env apps/api/scripts/load-test.ts <slug> <selfie.jpg> 100 8 30000
```

Tune `--workers` in `snapfind-face.service` and `FACE_THREADS` until p95 stays under ~5 s at the concurrency you expect (the laptop did ~2.5 searches/s per worker; ARM will be slower). Then record the result in `docs/benchmarks.md`.

## 8. Event day checklist (laptop)

```bash
# once, on the laptop: create the event in /admin, press "Generate" under "Processor upload token", copy it
set SNAPFIND_API=https://photos.example.com
set SNAPFIND_TOKEN=<token>
python face/processor.py process D:\photos\hct-fest --event <event id>
```

- Re-running resumes where it stopped. `VERIFIED … Event is READY` means the server holds every photo and face — **then you can switch the laptop off.**
- Print the QR from the event page. Test a selfie on mobile data **before** the event.
- Delete the event (or let retention do it) when finished — the photographer chose 7/30/90 days or never at creation.
