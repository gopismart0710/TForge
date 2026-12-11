# Deploying TForge to the test server (tforge.trustline.solutions)

Written for copy-paste in a terminal. Do one step at a time, and paste back the output if anything looks different.
Nothing here puts a password in this document: you create the password on the server yourself.

## Step 1: Check the server

    cat /etc/os-release | head -2
    docker --version
    docker compose version
    docker network ls
    docker ps --format '{{.Names}}'
    ls /opt/trustline/trustline-stack/

Expected: Docker and Docker Compose are installed, a network named `trustline_default` exists, and `trustline-caddy-1` is listed.

## Step 2: Point the address at the server

At the company that manages the trustline.solutions domain, add an **A record**:
- Name: `tforge`
- Value: `217.216.59.157`

Check after a few minutes:

    nslookup tforge.trustline.solutions

## Step 3: Create a read-only key for GitHub

    sudo mkdir -p /opt/tforge
    sudo chown $USER /opt/tforge
    ssh-keygen -t ed25519 -f ~/.ssh/tforge_deploy -N ""
    cat ~/.ssh/tforge_deploy.pub

Copy the line that starts with `ssh-ed25519`. In GitHub, open the repository `gopismart0710/TForge` → **Settings** → **Deploy keys** → **Add deploy key**, paste it, leave "Allow write access" **unticked**, and save.

Then tell the server to use that key for GitHub:

    printf 'Host github.com\n  IdentityFile ~/.ssh/tforge_deploy\n  IdentitiesOnly yes\n' >> ~/.ssh/config
    ssh -T git@github.com

## Step 4: Download the code

    cd /opt/tforge
    git clone git@github.com:gopismart0710/TForge.git .
    git log -1 --oneline

## Step 5: Create the database password

    cd /opt/tforge
    cp .env.example .env
    sed -i "s/change-this-to-a-long-random-value/$(openssl rand -hex 24)/" .env
    grep -c POSTGRES_PASSWORD .env

The password is now in `/opt/tforge/.env` only. Do not copy it anywhere else.

## Step 6: Build and start

    cd /opt/tforge
    docker compose up -d --build
    docker compose ps
    docker compose logs app --tail 20

Expected in the logs: `TForge API listening on port 3000`.

## Step 7: Connect the address to the web server

Open the shared Caddy configuration:

    nano /opt/trustline/trustline-stack/Caddyfile

Add this at the end, then save (Ctrl+O, Enter, Ctrl+X):

    tforge.trustline.solutions {
        reverse_proxy tforge-app:3000
    }

Restart Caddy (the service name may differ; check with `docker compose ls` first):

    cd /opt/trustline/trustline-stack
    docker compose restart caddy

## Step 8: Create the first company and admin user

Replace the values in capitals before running. The admin password must be at least 12 characters.

    cd /opt/tforge
    docker compose exec -e COMPANY_CODE=TEST -e COMPANY_NAME="Test Company" -e STATE_CODE=33 -e ADMIN_USER=admin -e ADMIN_PASSWORD='CHOOSE-A-LONG-PASSWORD' app node --experimental-strip-types scripts/create-company.ts

Expected: `Created company TEST with plant P1, financial year 2026-27 and admin user admin.`

## Step 9: Open the application

Open https://tforge.trustline.solutions in a browser. Company code: `TEST`. User: `admin`. Password: the one you set in Step 8.

## If something goes wrong

Paste the output of these back to me:

    cd /opt/tforge && docker compose ps && docker compose logs app --tail 50
