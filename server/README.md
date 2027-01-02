# Aurora Guard

> **Status: switched off.** Aurora does not contact the guard unless `"guardEnabled": true` is set in
> `aurora-config.json`. To stop the service on the PC, see "Stopping the guard" at the end.

Enforces Aurora's per-account device limits and expiration dates on the Emby server. It applies to Emby's
own apps too, not just Aurora.

- **Store:** `data\limits.json` holds each account's device limit and expiration date. Only this program
  reads it. Emby users can't reach it, unlike the display preferences older versions used.
- **Admin endpoint:** Aurora's **Admin → Users** page reads and saves limits here. Each request carries the
  caller's own Emby token, and the guard checks with Emby that it belongs to an **Emby administrator**. Other
  tokens get `403`.
- **Every minute**, using its own Emby API key, it:
  - disables accounts past their expiration date (`POST /Users/{id}/Policy`, `IsDisabled: true`);
  - re-enables accounts it disabled once their date is extended;
  - signs out devices over an account's limit. The newest devices go first; each gets a message, its
    playback is stopped, and the device is removed so it has to sign in again.

Administrator accounts are never limited or disabled.

## Setup (Windows, on the Emby server PC)

1. **Install Node.js:** the LTS version from <https://nodejs.org>, with the default options.
2. **Copy the files:** copy this `server` folder to the PC, for example to `C:\AuroraGuard`.
3. **Create an API key:** in the Emby dashboard → **Advanced → API Keys → New API Key**, named "Aurora Guard".
4. **Fill in the settings:** copy `config.example.json` to `config.json` and set:
   - `apiKey`: the key from step 3.
   - `embyUrl`: how this PC reaches Emby, usually `http://127.0.0.1:8096`.
   - `pfxPath` / `pfxPassphrase`: the **same .pfx certificate Emby uses** for `https://emby4836.duckdns.org:8920`
     (Emby dashboard → Network → "Custom SSL certificate path"). Aurora only talks to the guard over https.
   - `port`: `8922` (Aurora expects this unless `guardUrl` in `aurora-config.json` says otherwise).
   - Leave `"dryRun": true` for now.
5. **Start it:** open **PowerShell as Administrator** in the folder and run:

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\install-windows.ps1
   ```

   First it **checks the certificate and the Emby API key** and stops with an explanation if either is wrong.
   Then it makes the guard start with Windows and restart if it stops, opens the port in Windows Firewall, and
   limits the folder to Administrators. The guard is started as `node --openssl-legacy-provider aurora-guard.js`:
   the flag lets Node.js open older `.pfx` certificates (RC2 / 3DES encryption, which Windows used to export by
   default) and makes no difference for a modern one.
6. **Forward the port:** on your router, forward TCP port **8922** to this PC, as you did for 8920.
7. **Check it's reachable:** from a phone off Wi-Fi, open <https://emby4836.duckdns.org:8922/health>. You
   should see `{"ok":true,...}`.
8. **Watch a dry run:** open Aurora → **Admin → Users**. The Enforcement section shows the last check. For a
   day, look in `data\guard.log` at the `[dry run] would ...` lines. Make sure nothing there is something you
   don't want.
9. **Turn enforcement on:** set `"dryRun": false` in `config.json` and restart the task (Task Scheduler →
   Aurora Guard → End, then Run).

## Settings (`config.json`)

| Setting | Meaning |
|---|---|
| `embyUrl` | Emby as seen from this PC |
| `apiKey` | Emby API key the guard acts with |
| `port`, `host` | Where the guard listens (default `0.0.0.0:8922`) |
| `pfxPath`, `pfxPassphrase` | https certificate. Without one, the guard only runs on `127.0.0.1` |
| `alertWebhookUrl` | Where alerts go (a Discord webhook, an ntfy.sh topic, or any web address that takes JSON). Blank (the default) = no alerts |
| `alertFormat` | `auto` (default: Discord and ntfy addresses are recognised, anything else gets JSON), or `discord`, `ntfy`, `json` |
| `intervalSeconds` | How often it checks (default 60, minimum 20) |
| `activeWindowMinutes` | A device counts as in use if it talked to Emby this recently (default 5) |
| `defaultLimit` | Device limit for accounts without their own (default 2) |
| `diskPaths`, `diskAlertPercent` | Drives to show free space for (default: the guard's own drive) and the free-space level that sends an alert (default 10) |
| `sharingNetworks`, `sharingSimultaneousMinutes` | When Admin → Sharing flags an account (defaults 4 and 10) |
| `dryRun` | `true`: only log what it would do |
| `exitOnCertError` | `false` (default): if the certificate can't be loaded, keep running the every-minute check without the https endpoint. `true`: stop instead |

## Endpoints

| Endpoint | Who can call it | What it does |
|---|---|---|
| `GET /health` | Anyone | Says the guard is running. No data. |
| `GET /check?userId=&deviceId=&phase=` | The signed-in user, about themselves | Returns whether Aurora should let them in or play, with a message. This is only so Aurora can explain up front; it doesn't enforce anything. |
| `POST /report` | The signed-in customer | Keeps a channel report and, if set up, passes it to the provider. |
| `GET /provider`, `PUT /provider`, `DELETE /provider/key`, `POST /provider/test` | Emby administrators | The provider's API settings; the key is never returned. |
| `GET /reports`, `DELETE /reports` | Emby administrators | The reported channels. |
| `GET /status` | Anyone | Two plain-text lines: `Guard: online` and `Aurora: online/offline`. |
| `GET /status/users` | Emby administrators | Live device counts per account (see above). |
| `GET /plans`, `POST /plans`, `PUT /plans/{id}`, `DELETE /plans/{id}` | Emby administrators | The subscription plans, with this month's and last month's totals and the history. |
| `POST /limits/{userId}/plan` | Emby administrators | Puts a plan on an account: `{planId, mode: "extend" or "today", price?}`. |
| `GET /plans/public?userId=` | The signed-in user | The plans on offer (name, price, length, connections), for the renewal request. |
| `GET /account?userId=` | The signed-in user, about themselves | Their plan: devices allowed and in use, the date access ends, and the state of an extension request. |
| `POST /extension` | The signed-in customer | Asks for an extension (one waiting at a time, 4 a month). Sends an alert. |
| `GET /extensions`, `PUT /extensions/{id}` | Emby administrators | The requests; `{action: "approve", days}` or `{action: "deny", message}`. |
| `GET /connections`, `PUT /connections` | Emby administrators | TV provider streams in use now, today's peak, and `{limit, alertAt}` for the alerts. |
| `GET /channel-status?userId=&channel=` | The signed-in user | How many *other* people reported that channel in the last hour (a number, no names), for the "is it just me?" line in the live player (guard 1.7.0). |
| `GET /sports/games`, `GET /sports/teams?league=`, `GET /sports/aliases`, `GET /sports/day?date=YYYYMMDD`, `GET /sports/game?league=&id=`, `GET /sports/standings?league=` | The signed-in user | Live scores and the day's games for the Sports tab, a league's teams (for the setup), and the admin's name aliases (guard 1.8.0); a later day's games, one game's stats and plays, and a league's standings (guard 1.15.0, asked on demand and cached for 25 seconds to 15 minutes). |
| `GET /resellers`, `POST /resellers`, `PUT /resellers/{id}`, `POST /resellers/{id}/credits`, `GET /resellers/{id}/log`, `POST /resellers/{id}/password` | Emby administrators | Resellers (guard 1.10.0): list them with their credits, add one (this also creates their Emby login), change name, contact, plans they may sell or suspend them, add / remove / set credits with a reason, see the ledger, make a new password. |
| `GET /reseller/me`, `POST /reseller/customers`, `PUT`/`DELETE /reseller/customers/{id}`, `POST /reseller/customers/{id}/renew`, `/password`, `/signout`, `/hold` | The signed-in reseller, for customers they created | The reseller panel: credits, plans with their credit cost, customers; create a customer (an Emby account plus the plan, paid in credits, or a free 2-day trial), renew, edit details, reset the password, sign out devices. Nothing about any other account is reachable. |
| `GET /inbox`, `POST /inbox/read` | The signed-in user | The notification bell (guard 1.11.0): announcements for them, plan-ending notices (7 / 3 / 1 days, ended), new titles this week, replies from support, and the unread count. |
| `GET /support`, `POST /support` (with `userId`) | The signed-in user | Their Get help conversation; sending adds the details Aurora attaches (version, device, connection, what was playing, recent problems). 10 messages an hour. |
| `GET /referral`, `POST /referral/redeem` | The signed-in user | Their referral code and friends; using a friend's code (first 14 days of an account, once) gives both people `referralDays` free days. |
| `GET /stats` | The signed-in user | Their own week: minutes watched, last week, Live TV minutes, most watched. |
| `POST /reseller/credit-request`, `POST /reseller/renew-many` | The reseller | Ask the admin for credits; renew several of their customers at once (all or nothing, checked against their credits first). |
| `GET/POST /announcements`, `DELETE /announcements/{id}` | Emby administrators | Messages for customers: everyone, one plan or one reseller's customers; they expire by themselves. |
| `GET /support`, `POST /support/{id}/reply`, `PUT /support/{id}` | Emby administrators | The support inbox: all conversations with their diagnostics, reply, mark solved or reopen. |
| `GET /credit-requests`, `PUT /credit-requests/{id}`, `GET /admin-inbox` | Emby administrators | Reseller credit requests (approve adds the credits, deny closes it) and one summary of everything waiting for the admin. |
| `GET /maintenance`, `PUT /maintenance` | The signed-in user (read), Emby administrators (write) | Maintenance mode (guard 1.12.0): which parts of Aurora (movies, tv, favorites, livetv, sports, requests, downloads) are switched off for customers, the message and an optional "back around" note. |
| `POST /speedtest/up?userId=` | The signed-in user | The upload half of Settings → Speed test (guard 1.14.0): the app sends a few seconds of data (up to 48 MB accepted, then thrown away) and times it itself. 12 tests an hour per customer. |
| `GET /service-status?userId=` | The signed-in user | The Status page (guard 1.9.0): whether the server answers, channels several other viewers reported in the last 15 minutes (counts and channel names only), the sports feed, the last 24 hours, recent outages and the admin's message. While the server is down it still answers, with the outage only. |
| `PUT /status-note` | Emby administrators | The message shown at the top of every customer's Status page (empty clears it). |
| `GET /sports/status`, `PUT /sports/settings`, `PUT /sports/aliases`, `POST /sports/refresh` | Emby administrators | What the scores feed is doing, which leagues are on, the aliases, and "ask the feed again now" (guard 1.8.0). |
| `GET /usage?days=` | Emby administrators | Minutes watched per day, per account and per title (guard 1.6.0). |
| `GET /sharing`, `DELETE /sharing/{userId}` | Emby administrators | Accounts seen on many networks or playing from two at once; clear one's history (guard 1.6.0). |
| `GET /server` | Emby administrators | Processor, memory, free disk space, streams now, and the last 24 hours (guard 1.6.0). |
| `GET /audit`, `POST /audit` | Emby administrators | Who changed what; the app also writes the account changes it makes straight in Emby (guard 1.6.0). |
| `GET /limits`, `GET /actions` | Emby administrators | Reads the store and the recent actions. |
| `PUT /limits/{userId}` | Emby administrators | Sets `{limit, expires: "YYYY-MM-DD" or null}` and applies it at once. |
| `DELETE /limits/{userId}`, `PUT /limits/{userId}/manual`, `PUT /migrated` | Emby administrators | Housekeeping. |

## Usage, sharing, server health and the audit log (guard 1.6.0)

All four are worked out from the sessions list the guard already reads every minute, so they add no load on Emby, and only
Emby administrators can read them. They appear in Aurora's Admin menu as **Usage**, **Sharing**, **Server health** and **Audit log**.

- **Usage:** every minute something is playing (not paused) adds a minute to that account and that show (series are counted
  by show, channels in Aurora's own live player as "Live: name"). 62 days are kept in `limits.json`.
- **Sharing:** the guard remembers the *network* (first three parts of an address) each account plays from, for 14 days.
  "Likely shared" = playing from two networks outside the home at the same moment for `sharingSimultaneousMinutes` minutes
  in a week (default 10); "Worth a look" = `sharingNetworks` or more networks in a week (default 4). Addresses inside the house count as one.
  It never signs anyone out by itself; the device limit does that.
- **Server health:** processor, memory, free disk space and streams (converting vs direct), one point a minute for 24 hours
  (kept in memory). List the drives to watch in `diskPaths`, for example `["D:\\", "E:\\"]`; an alert goes to `alertWebhookUrl`
  when one has less than `diskAlertPercent` free (default 10). Free space needs Node 18.15 or newer.
- **Audit log:** each change made through the admin endpoints is written with the admin's name (sent by the app) and the time;
  the last 500 are kept.

## Live TV: "is it just me?" (guard 1.7.0)

When a channel stops loading, the Aurora player tells the guard (an automatic "Channel is down" report, once per channel; not
when the provider is only refusing extra connections) and asks how many other people reported it in the last hour. It shows
the answer under the message. So that one bad connection doesn't look like a dead channel, an automatic "Channel is down"
report is **not** passed to the TV provider until a second person reports the same channel within the hour (it shows as
"waiting for a second person" in Admin → Channel reports).

## Sports scores (guard 1.8.0)

The Sports tab (Live TV → Sports) lists games found in the channel guide. The guard adds **live scores and the day's schedule** from
ESPN's public scoreboard feed (NFL, NBA, MLB, NHL, college football and basketball, the big soccer leagues, UFC and Formula 1), kept in
memory and refreshed every minute while a league has a live game (every ten minutes otherwise), so the apps never call the feed
themselves. **This feed is not an official, documented service:** ESPN can change or stop it at any time (the tab then falls back to the
channel guide on its own), and its terms haven't been confirmed for use in an app like this, so it is your call to keep it on.

- Check it works from the PC: `node aurora-guard.js --test-scores` (one line per league).
- Switch it off: `"scoresEnabled": false` in `config.json`, or untick it in Admin → Sports (which also picks the leagues).
- `"scoresBase"` points at another server with the same shape if you use a different provider later.
- **Admin → Sports → Name aliases** tells Aurora that two spellings are the same ("Man City" means "Manchester City", "SNF" means
  "Sunday Night Football"). Games are matched to channels by team name in the guide, then by the TV network the feed names.
- **Reminders** are kept on the customer's account and as notifications on their phone (the Android app); the guard isn't involved.

## Subscription plans (guard 1.5.0)

Admin → **Plans** holds the plans you sell. Each has a name, a price, a length (months or days), a number of **connections**
(devices in use at once) and either all Live TV categories or only the ones you tick. Two starters are added the first time
the guard 1.5.0 runs: **1 Month · 2 Connections ($35)** and **2 Months · 4 Connections ($55)**; add the rest yourself.

Put a plan on a customer in Admin → Users → the customer → **Subscription**, when you create the user, or by approving their
renewal request. One step sets their device limit, their end date (added after the time they have left, or from today, as you
choose), their Live TV categories, and switches the account back on if it had expired. You can charge a different price for
one person (say a discount); the price paid is what goes in the history. Admin → Plans shows what came in this month and last,
and each subscription. Aurora **records** prices; it doesn't take payments.

A customer's plan is a copy: changing or deleting a plan later doesn't change what someone already has. Changing a limit or date
by hand keeps their plan and categories. On the customer's side, Settings → My account shows the plan, and the renewal request
lets them say which plan they want (shown to you, with the price). The categories a plan includes limit what the customer's app
lists; they don't hide the provider's own address from someone who has it.

## Plan details and extension requests (guard 1.4.0)

Settings → **My account** shows each customer their plan: how many devices can be in use at once (the limit set in
Admin → Users), how many are in use now, and the date their access ends, with a **Request an extension** button
(with an optional note on phones). The request appears in Admin → Overview (a banner) and Admin → Users, where you pick
how long to add (7 days to a year) and **Approve** or **Deny**. Approving adds the time to whichever is later, today or
the current end date, so time already paid for is never lost, and switches the account back on if the guard had
switched it off. If `alertWebhookUrl` is set, a new request also sends you an alert. A customer sees "requested",
"approved until ..." or "not approved" in Settings. Nothing new is needed in `config.json`.

An account that has already expired is switched off in Emby, so its owner can't sign in to ask: they need to contact you.
The button is for the days before the end.

## TV provider connections (guard 1.3.0)

Your TV provider (restream) account allows a set number of streams at once; past that every new channel fails, which
looks just like buffering. Every minute the guard counts the streams in use: channels playing in Aurora's own live player
(each device notes its channel in the viewer's Emby settings) plus Emby's own Live TV sessions. Admin → Overview →
**TV provider connections** shows the count, who is using them and today's peak. Enter the number of connections on your
account and a warning level there (for example 60 and 50) and the guard sends an alert to `alertWebhookUrl` when the count
reaches the warning level, and an urgent one when it's full. Each alert is sent once, and again only after the count has
dropped back. Nothing new is needed in `config.json`; the two numbers are kept in `data/limits.json`.

## Alerts, live counts and the status page (guard 1.2.0)

**Alerts.** Put an address in `alertWebhookUrl` in `config.json` (blank = off) and the guard sends a short message when it:
- signs a device out, or switches off an expired account, **for real**. Nothing is sent in dry run. Actions in the same pass
  arrive as one message (at most 12 messages an hour);
- can't load its certificate (sent once, when the guard starts).

Examples: a Discord channel's webhook address (Edit channel → Integrations → Webhooks), or `https://ntfy.sh/your-secret-topic`
(then install the ntfy app and subscribe to that topic). Try it with `node aurora-guard.js --test-alert`. A webhook that is
down, slow or refuses the message never holds up or crashes the guard: the call has a 10-second limit, runs beside the
every-minute check, and a failure is only noted in `guard.log` (at most every 10 minutes). The address itself is never
written to the log, because it contains a secret.

**Live device counts (admins).** `GET /status/users` with an administrator's Emby token (`X-Emby-Token`, like the other
admin endpoints) returns, for every account with a saved limit or a device in use now: its `limit`, `activeDevices` (distinct
devices active in the last `activeWindowMinutes`), `over` (true if more than the limit), the devices, `disabled`/`expires`,
plus `totals`, `dryRun`, the last check, and whether Emby was reachable. Administrators aren't listed (they're never limited).

**Status page (public).** `https://your-address:8922/status` needs no login and shows only two lines:

```
Guard: online
Aurora: online
```

Aurora's Settings page shows customers the same thing as a simple "Aurora: Online / Offline" (guard 1.3.1 or later, which
lets the app read this page; with an older guard, or when the guard can't be reached, the app asks the Emby server instead).

`Aurora` is `online` when the guard's last every-minute check reached Emby with the configured API key (and that check
is recent), otherwise `offline`. For a few seconds after the guard starts it says `checking...`. If the page doesn't
load at all, the guard itself isn't running or can't be reached (for example a certificate problem).

**Which version is running?** `https://your-address:8922/health`, the first line of `node aurora-guard.js --check`, and
the "Aurora Guard 1.5.0 listening…" line in `guard.log` all show it. All of this is backward compatible: a `config.json` with
none of the new settings works exactly as before.

## Channel reports and the TV provider's API (guard 1.1.0)

Customers can report a channel (long-press it on a phone, or press Menu on a TV remote), and Aurora reports a channel by
itself when it keeps buffering. The guard keeps the reports for **Admin → Channel reports** and, if you switch it on
there, passes each one to your TV provider's API.

- **Set it up in Aurora, not in a file:** Admin → Channel reports → the provider's address, how the key is sent
  (header, Bearer, or in the address), the key, and (if the provider needs a particular layout) the body.
  "Send a test report" tries it.
- **The key is write-only.** It is stored in `data\provider.json` on this PC (the folder is limited to
  Administrators). It is never sent to any app: Admin shows only whether a key is set and its last 4 characters.
  To change it, type a new one and Save; "Remove the key" deletes it.
- **Limits:** one report per customer per channel every 10 minutes, and 30 reports an hour per customer.
- **Update the guard:** copy the new `aurora-guard.js` over the old one and restart the task. Older guards don't have
  these endpoints, and the Channel reports tab says so.

## Files

- `data\limits.json`: the store. Back it up if you like; it is rewritten safely, so a crash never leaves
  half a file.
- `data\guard.log`: what it did. It rolls over at 2 MB.

## Certificate problems

If the `.pfx` can't be loaded, the guard never falls back to plain http (admin tokens would cross the internet
unencrypted). It writes **`CERTIFICATE PROBLEM: the https endpoint is NOT running.`** and the reason to
`data\guard.log` (repeated every 10 minutes), and carries on with the every-minute check using the limits
already saved, unless `exitOnCertError` is `true`. Aurora can't reach the guard until it is fixed.

| The log says | Fix |
|---|---|
| uses an older encryption (RC2 / 3DES) | Start with `--openssl-legacy-provider` (the installer does), or re-export the `.pfx` with modern encryption: `openssl pkcs12 -legacy -in old.pfx -nodes -out all.pem` then `openssl pkcs12 -export -in all.pem -out new.pfx` (OpenSSL comes with Git for Windows) |
| the password is wrong | Fix `pfxPassphrase` in `config.json` |
| the file doesn't exist | Fix `pfxPath`. In JSON every backslash is doubled: `"C:\\certs\\emby.pfx"`, or use forward slashes |
| can't be read by the account the guard runs as | The task runs as SYSTEM, which can't open files in a user's own folders. Copy the `.pfx` into this folder and point `pfxPath` at the copy |
| Port ... is already in use | Another copy of the guard (or another program) has the port. Change `port`, or stop the other one |

To test the settings without installing anything: `node --openssl-legacy-provider aurora-guard.js --check`.
It prints `OK`, `WARNING` or `PROBLEM` lines and exits with 0 (fine), 1 (fix something) or 2 (only a warning:
Emby couldn't be reached).

## "Device limit check skipped: Not signed in"

That line in a customer's app log means the guard answered `/check` with "not signed in": it could not confirm the
customer's token with Emby. The check is only a courtesy message, so the customer is not affected, and the guard still
enforces on the server. `data\guard.log` now says why (`Not signed in (/check): ...`, at most once a minute): Emby refused
the token (the device was signed out, or the token is old), or answered for a different account. From version 1.0.1
the guard sends a customer's token to Emby without its own device name, which some Emby versions refused. Update the
PC's copy of `aurora-guard.js` and restart the task to get it.

## Stopping the guard

In PowerShell as Administrator:

```powershell
Stop-ScheduledTask -TaskName 'Aurora Guard'
Disable-ScheduledTask -TaskName 'Aurora Guard'
```

While it is stopped nothing is enforced: no device limits and no expiration dates. Accounts it disabled for
expiry stay disabled until you enable them in Emby (or in Aurora → Admin → Users). Devices it signed out have
to sign in again. To start it again: `Enable-ScheduledTask -TaskName 'Aurora Guard'; Start-ScheduledTask -TaskName 'Aurora Guard'`.


## Resellers (guard 1.10.0)

A reseller is an Emby account (non-administrator) that you have given credits. They sign in to Aurora as usual and open **Reseller panel**
in the profile menu. Credits pay for the plans they sell: **a plan costs its "Reseller credits" (Admin → Plans), or, if that is left blank,
connections × months** (one credit = one connection for one month). A free 2-day trial costs nothing (up to `resellerTrialsPerDay`, default 5, a day).

- **Add one:** Admin → Resellers → Add a reseller (name, login, optional password, starting credits, plans they may sell). The login is created in Emby.
- **Credits:** Admin → Resellers → Credits: Add, Remove or Set to, with a reason. Every change is in the ledger and in Admin → Audit log.
- **What a reseller can do:** create customers (username, password, name, email, phone, note), renew them, edit details, reset a password, sign devices out.
  They can only touch customers they created; they cannot open any other admin page or see other resellers. A suspended reseller can do nothing; their customers keep working.
- **Safety:** one change at a time per reseller (no double-spending), the balance can't go below zero, usernames are checked, the Emby password is set before credits are taken.
- **Config (optional, in config.json):** `"resellerLowCredits": 3` (warn at or under this), `"resellerTrialsPerDay": 5`.
- New customers also get the Aurora settings the first administrator has (Live TV source, Requests, update lock, playback).

## Notifications, announcements, support, referrals (guard 1.11.0)

- **Bell:** every customer gets an inbox: announcements you send, "your plan ends in 7 / 3 / 1 days" with an **Ask for more time** button (this is the
  existing extension request), new titles added in the last week, and replies from support. Admins see their Admin inbox count on the bell instead.
- **Announcements:** Admin → Customers → Announcements. A banner at the top of the app and an entry in the bell. **Info** notices can be dismissed; **Warnings and Outages stay** until they expire or you remove them (customers can't dismiss them; admins can).
  Send to everyone, one plan or one reseller's customers; it disappears after the time you choose.
- **Help & support:** Settings → Help & support. The customer's message arrives in Admin → Support with the diagnostics attached.
- **Refer a friend:** each customer has a code. Config keys (optional): `"referralDays": 7` (0 switches it off) and `"referralMaxPerYear": 10`.
  Free days are added to both end dates; accounts with no end date get nothing to add.
- **Resellers:** Needs renewing list with bulk renew and copyable reminder messages, a monthly report, and **Request credits**
  (approve in Admin → Inbox).

## Maintenance mode (guard 1.12.0)

Admin → Server → **Maintenance mode**: tick the parts you are working on (Movies, TV Shows, Favorites, Live TV, Sports, Requests, Downloads), write a message (blank uses
a friendly default) and an optional "back around" note, and Save. Customers see a "We'll be right back!" page there, can't open the titles or channels inside, and a
wrench marks the tab. You (administrators) always keep full access. It reaches open apps within about two minutes and applies at once when Aurora opens.
This is done by the Aurora app: another Emby app talking to the server directly is not stopped by it.

## Reseller panel updates (guard 1.13.0)

- **Customer list:** search (name, username, email, phone, note, plan), filter (Active, Ending soon, Expired, Trial, On hold), sort, and export (copy / .csv).
- **Renew with any plan** the reseller may sell; **reset password** shows a welcome message to send; **hold** switches a customer's sign-in off (devices are signed
  out, the end date keeps running, and a renewal does not release it); **delete** removes the customer's Emby account (credits are not refunded).
- **Announcements** now reach resellers too, on their panel (Warnings and Outages stick, Info can be dismissed). New audiences: **All resellers**, and a
  reseller also sees what is sent to "one reseller's customers" for their own customers.

## Speed test (guard 1.14.0)

Settings → **Speed test** measures the connection to the Aurora server: ping (10 small requests, with lost replies counted), download (the server's own
bitrate-test address, about 7 seconds) and upload (about 6 seconds of data sent to the guard). It says in plain words what the connection can handle (Live TV,
1080p, 4K), suggests a video quality (**Use it** sets Streaming quality), keeps the last 5 results on the device, and can send the result to support, where it
shows in Admin → Support. Auto quality also starts from what was just measured. About 30 to 60 MB of data is used. With an older guard the upload part is skipped.

## Hardening (guard 1.15.1)

- A crash in one background job or request is logged and the guard carries on (`uncaughtException` / `unhandledRejection` handlers).
- Connections that start a request and never finish it are closed after 15 seconds (headers) / 2 minutes (whole request); bad requests get a 400.
- `/limits/__proto__`, `/limits/constructor` and similar special names are refused with 400 instead of being stored as accounts.
- A request body over 64 KB now gets a clean 400 "too large" instead of a dropped connection.
- Saving `limits.json` retries a few times when Windows (antivirus, backup) holds the file for a moment.

## Website sign-up and discount codes (guard 1.16.0)

Used by the `website/` folder. Public (no sign-in): `GET /site/info` (prices, whether sign-up is open), `GET /discount/check?code=`, `POST /signup`, `POST /admin-login` (an Emby administrator's username and password, answers with a token). Admin: `GET/POST /discounts`, `PUT/DELETE /discounts/CODE`. Sign-up is off until `"signupEnabled": true` is in `config.json` (also `signupTrialDays`, `signupTrialConnections`, `signupMaxPerDay`, `signupPerIpPerDay`). See `website/README.md`.

Guard 1.16.1 adds `POST /site-login` (any Emby account; answers with the token and whether it is an administrator or a reseller), used by the website's reseller page.

## Updating the guard (guard 1.17.0)

Admin → Server has an **Aurora Guard** card. The guard looks for a newer version in the Aurora releases on GitHub once a day (and when you press Check again). When there is one it shows what changed and an **Update now** button. Nothing is installed until an administrator taps it.

Tapping Update now: the guard downloads `aurora-guard.js`, compares it with the checksum published in `aurora-guard.json` (same release), checks it is a newer version, tries it (`--check`: the certificate, the Emby key and the code have to load on this PC), keeps the current file in `backups/` (the last six are kept), replaces the file and restarts itself. If any step fails nothing is changed and Discord is told why. **Go back** puts the kept version back.

- First time: copy this version of `aurora-guard.js` to the PC by hand and restart the task; after that the button does it.
- Only https downloads from GitHub's own addresses are accepted. `"updateCheck": false` stops the daily look; `"updateRepo"` points it at a different repository.
- Every push that changes `server/` publishes a release carrying the guard file (`.github/workflows/aurora-apk.yml`), so a guard-only change also builds the app; the version number in `aurora-guard.js` (`VERSION`) must go up for the guard to offer it.

### Keep-alive

`node aurora-guard.js` now runs as two processes: a small watcher and the real guard. The watcher restarts the guard after an update and also if it ever crashes (after 5 seconds; it gives up after 8 stops in 10 minutes so a real problem stays visible). Stopping the watcher (Stop-ScheduledTask, Ctrl+C, `systemctl stop`) stops the guard too. `--check`, `--test-alert` and `--test-scores` run directly, and `AURORA_GUARD_SUPERVISE=0` turns the watcher off.

## Daily summary (guard 1.18.0)

Each morning the guard sends one message about the day before to the alert webhook (`alertWebhookUrl`): hours watched, viewers, the most streams at once and the TV provider peak, the most watched titles, new sign-ups, plans put on accounts (and the amount), free trials, devices signed out, accounts switched off, channels people reported, whether Emby was reachable, free disk space, and a **Needs attention** list first when something is waiting (accounts ending within a week, support messages, credit and extension requests, resellers low on credits, low disk space). A Discord webhook gets an embed (green for a quiet day, blue normal, amber when something needs you, red when Emby was down or the disk is low); other webhook kinds get the same facts as text. It does not count toward the 12-alerts-an-hour limit.

- On whenever `alertWebhookUrl` is set. In `config.json`: `"dailySummary": false` switches it off, `"dailySummaryHour": 8` sets the hour (the PC's clock), `"dailySummaryMoney": false` leaves the plans-sold amount out.
- The first message comes the day after the guard first runs with it. If the PC was off at the hour, it is sent when the guard next starts that day (once a day); a failed send is tried again after 10 minutes.
- `node --openssl-legacy-provider aurora-guard.js --test-summary` sends yesterday's summary now; Admin → Server has a **Send one now** button (`POST /summary/send`, `GET /summary`).
- It is built from what the guard already keeps (usage, sign-ups, plans, actions, reports, server checks). Peaks are recorded from 1.18.0 on, so the first days may show 0 streams.

## Fixes in 1.18.1

- A paid plan put on a website trial account now ends the trial (it kept showing "Free trial" and could not use or give referral codes).
- Referral codes: a free trial account cannot use a code or be the friend whose code is used, and the first 14 days now start when an account is first seen (they could not be checked before for accounts the guard had no record of).
- A server error from Emby (5xx) while checking who is an administrator no longer counts as "not an administrator".
- Signing in to the admin page with a non-administrator account no longer leaves a signed-in session behind.
- A change to the guard alone (`server/**`) is published by its own workflow as a guard-only release. It does not build a new app, so the phone and TV apps are not asked to update.

## Provider movies and TV (guard 1.19.0)

The admin chooses which customers can browse and play the TV provider's movies and TV shows (an Xtream account set in Admin → Live TV). Their Movies and TV Shows pages then show the provider's titles instead of the Emby library (no labels or buttons); with it off they see the library as before.

- Per customer: Admin → Users → the customer → "Provider movies and TV" (`PUT /limits/<id>/vod` with `{ "on": true }`). For everyone at once: `POST /vod/all`.
- Per plan: tick "Includes the provider's movies and TV shows" on a plan. Putting that plan on an account switches it on (a plan without it leaves the switch alone).
- Administrators always see their own library (the provider's titles are for customers). A bulk change skips administrators and resellers, and turning it off makes no new records.
- Resellers always have it themselves and can switch it for each of their customers (reseller page, or `POST /reseller/customers/<id>/vod`) and when making a customer.
- `GET /account` returns `vod` for the signed-in customer. Every change is written to the audit log.
- The switch is checked by the app. The provider account's login is the same one Live TV already uses, so this is a menu choice and not a lock.

## Fixes in 1.19.1

- `/account` no longer gives administrators the provider flag, so they keep their Emby library on the Movies and TV Shows pages.
- `POST /vod/all` skips administrators and resellers, and creates no record when turning it off.
- A reseller trial made on a plan that includes the provider's titles gets them.

## 1.92.0

**Gentler on the TV provider (1.102.3).** The provider saw Aurora as "compounded http errors, several recoveries". Three changes:
- The server's VLC test opens the stream once: the Guard reads the provider's answer (refused, not found, too many connections) from that connection and VLC plays the same stream through the Guard on this PC (`127.0.0.1` only). Before, a quick check and VLC each opened it, two connections per test. A playlist (`.m3u8`) is still opened by VLC itself, after the check.
- When the provider answers a test with "too many connections" (or refuses it), the server's tests wait an hour (Admin → Channel reports says so). Admin's "Test a channel now" still works.
- In the apps (not the Guard): the website, Windows and iPhone player asks for the plain stream first where it can play it (HLS first only on the iPhone), keeps the format that played, and retries a failed piece once instead of hls.js's 2 to 6 times. The Android player stops at once when the provider refuses a channel (401/403), tries the other format once when it is not found (404/410), and after "too many connections" (429/458) tries once more after 30 seconds, then stops; none of these are reported as a broken channel.

**Waiting reports are tested too (1.102.2).** Reports that came in while nothing tested them (kept "waiting for a second person" by a Guard older than 1.102.0, or made while the VLC tests or "Find problems by itself" were off) are tested when the Guard starts, and when either is switched back on: the last 6 hours, the newest report of each channel once, never "Wrong channel", and not a channel whose message is up or that is being tested. A confirmed one goes to the provider and puts the message up as usual. guard.log says which it tested.

**Password check fixed (1.102.1).** In Content Manager, "Confirm it is you" said "Use your own username and password" even with the right password. Content Manager's sign-in is made by the Guard, and so was the check's, and Emby gives the same user on the same device one session: signing the check out signed the page out, so the Guard could no longer tell who the page was. The check now signs in as a device of its own (`aurora-guard-check`), asks who the page is first, and never signs out the page's session. If Content Manager signed you out after a failed try, sign in again.

**Automatic channel reports, and a message on a broken channel (1.102.0).** Customers no longer have to report a channel that won't play: the Guard finds it, tests it, reports it and tells viewers, by itself. Admin → Channel reports → Automatic channel reports has three switches, all on:
- **Find problems by itself**: when a channel won't play in one customer's app (`/live-fail`, or the Android player's own report when a channel stops loading), or keeps freezing (`/live-fail` with `kind: stalling`), the Guard tests it in VLC at once. One customer is enough because the test decides (2 to 5 can be chosen). Not again while the channel's message is up or a test of it is waiting, and not for 30 minutes after a test found it playing. "Keeps freezing" never counts toward the everyone-sees-it Live TV notice.
- **Send confirmed problems to the provider by itself**: this is the same switch as "Send customers' reports to the provider automatically". Only problems the test confirms go, with its readings, through the safety stop as before (each channel at most once in 6 hours; stops itself after 2 in 10 minutes with a third following, 6 in a day, or 2 answers of "working for us" in a day). The first start on 1.102.0 switches it on once when the Report Center login is saved and the VLC tests are on (and clears the note 1.96.0 left); a safety stop that tripped for a real reason stays until the owner turns it back on.
- **Show a message on the channel until it's fixed**: every app shows, on that channel only, "We know NBC 4 has a problem. Our server tested it and found no picture. We've reported it to our TV provider. This message goes away by itself when it's fixed." (or "We're working on it." when it was not sent). The TV guide tags the channel "Reported". The server tests it again every 30 minutes, and at once after the provider marks it Fixed or "working for us": when it plays, the message goes for everyone (viewers on it see "NBC 4 is working again"); still broken after "Fixed", it is sent again by itself (twice at most, through the safety stop), or the owner is told. A message that can't be tested for 6 hours is taken down.
- The list of messages showing now is under the switches, with **Test again** and **Take the message down** (written to the Audit log). Apps read `GET /live-notices` (signed-in customers: the channels with a message up, and those that came back in the last 15 minutes); admins use `POST /check/notice` (`action`: `test` or `remove`) and `PUT /check/settings` (`auto`, `autoUsers`, `notice`, `autoSend`).

**Fix the file: replace or delete a movie's or an episode's file from the Aurora app (1.101.0).** On a movie's or a show's page in the Aurora app, administrators get a **Fix the file** button (each episode has a ⋯ button, and the episode list a **Fix the whole season** button). It works through the Content Manager connection to Radarr and Sonarr, so they must be connected there first. Moderators, resellers and customers never see it, and the Guard refuses them.
- **Replace the file**: the Guard deletes the file in Radarr or Sonarr, finds the release it came from in the history (by the file's name, or when it was brought in) and marks it as failed, so it goes on the blocklist and is never picked again, makes sure the movie or episodes are monitored again (deleting can unmonitor them), and starts a search (`MoviesSearch`, `EpisodeSearch` or `SeasonSearch`). With no file there, it only searches.
- **Pick a copy yourself**: the copies Radarr or Sonarr can find, as in Interactive Search, with the reasons it would not pick one by itself (reasons about the file there now are left out, since it is deleted first). The copy there now is marked and can't be chosen. The chosen copy is grabbed first, then the old file is deleted and blocked, so nothing is deleted if the copy can't be had.
- **Delete**: a movie or a show is deleted with its files (with "don't add it back by itself" ticked, Radarr's import exclusion or Sonarr's import list exclusion); for an episode or a season, only the files are deleted and, ticked, the episodes are unmonitored so they are not fetched again.
- Each of these asks for the administrator's own password first, like deleting in Content Manager (the same 15 minutes), and is written to the Audit log as "Content Manager, Radarr: Fix the file, ...".
- Emby is told at once that the old file is gone (`POST /Library/Media/Updated`), so customers are not offered a file that is no longer there. The Guard then follows the new copy (searching, found, downloading with the time left, being copied in, or a problem such as a stuck import) every minute for up to 3 days; when it is in, it tells Emby about the new file and leaves a note in the administrator's bell.
- Routes, administrators only: `GET /arr/fix/info?item=<Emby id>[&season=N]`, `GET /arr/fix/releases`, `GET /arr/fix/job?id=`, and `POST /arr/fix/replace`, `/arr/fix/pick` (`guid` from the list, for half an hour) and `/arr/fix/delete` (`what`: `title` or `files`, `noReAdd`). The title is found in Radarr by its TMDB number (Sonarr: TVDB), then IMDb, the file or folder name, or the title and year.

**Finding VLC (1.100.1).** "Where vlc.exe is" in Admin → Channel reports takes the folder too (`C:\Program Files\VideoLAN\VLC`), with or without quotes: 1.100.0 took a folder named VLC for the program and said VLC was not found. With the box empty, the Guard also asks Windows where the VLC installer put it (the registry), and when it still can't find it, it says where it looked.

**Channel reports tested from the server in VLC (1.100.0).** Before a channel problem is believed, the Guard plays the channel itself in VLC on this PC (install VLC from videolan.org; it is found in `C:\Program Files\VideoLAN\VLC` by itself, or set its path in Admin → Channel reports): first the provider's answer to the stream's address, then 15 seconds of playing (no window, no sound) while VLC's own counters are read through its web interface on 127.0.0.1 with a one-time password: data received, picture frames and sound frames decoded, and seconds the picture froze. Two tests 2 minutes apart must both fail for **Confirmed** (No picture, No sound, Channel is down or Buffering, whichever the test found); a channel that plays is "Plays fine on the server" (the customer's connection), and a provider that refuses the extra connection (401, 403, 429, 458, 503, 509) puts the test off for 10 minutes, up to 3 times, instead of counting as a failure. "Wrong channel" is not tested. Customers' own reports, and an automatic one once a second customer has the same channel within the hour, are tested; so is a channel that won't play for 2 customers within 10 minutes (kept as a report even with automatic sending off). One test at a time, at most 20 an hour.
- Nothing goes to the provider because of a test: Admin → Channel reports shows each report's result and readings, and **Send to provider** (or **Send the confirmed to the provider**) files it as the problem the server found, with both tests' readings at the start of the report (the Report Center keeps 400 characters). With automatic sending switched on, only confirmed reports go by themselves.
- The customer who reported it hears the result in the bell (found the problem / plays fine from our server), unless switched off. When the provider marks a sent report Fixed, the server tests it again: "Fixed: plays on the server", or "Still broken" with an alert and a Send again button.
- `GET /check/info`, `PUT /check/settings` (`on`, `seconds` 10/15/20/30, `twice`, `tell`, `vlcPath`), `POST /check/test` (`channel`: plays it now and answers what it found; nothing is sent). Administrators only. `POST /report` answers `checking: true` when the server will test it.

**Your channels in the provider's own groups (1.99.1).** In Admin → Channels, Add a channel and Import a playlist now offer the provider's groups (USA Locals, USA Sports…) as well as your own categories. A channel of yours keeps `pcat` (the group's id as the provider gives it: an Xtream category number or an M3U group name) and `pcatName` instead of `cat`, and the apps add it to that group after the provider's channels (in the guide, channel tiles, search and Sports). A group the customer's plan doesn't show keeps it out too. Apps older than this show such a channel only after updating; channels in your own categories work as before.

**Which programs are using the processor (1.99.0).** Admin → Server health lists the busiest programs on the PC, not just the total: Emby converting (ffmpeg, which also makes Emby's thumbnails and chapter pictures), Emby itself, Radarr, Sonarr, download programs, Windows Security, Windows Update and so on, each with its share of the processor and its memory. `GET /server/top` (administrators): on Windows, two readings of Windows' own process counters (`Win32_PerfRawData_PerfProc_Process`, no special rights, any language of Windows) 1.5 seconds apart through PowerShell; on Linux and macOS, `ps` (each program's share since it started). It runs only while an administrator has the page open, at most every 20 seconds, and answers within 8 seconds with what it last measured when the PC is too busy to answer sooner.

**Content Manager: Radarr and Sonarr from the website (1.98.0).** content.aurora-streaming.org (the website's `/content/` page) lets Aurora's administrators work Radarr (movies) and Sonarr (TV) the way those apps do: the library, Add New, Search and Interactive Search (grab any release, also one they would skip), Refresh & Scan, Preview Rename, monitoring of movies, seasons and episodes, Edit, Delete, the queue (remove, remove and block), History (also "by your admins"), Blocklist, Wanted (missing and cutoff unmet), Calendar and System (health, disk space, tasks). Sign in with an Aurora administrator's login; moderators are refused.
- Setup, once: Content Manager, Settings, paste each address (like `http://192.168.4.31:7878`) and API key (Radarr or Sonarr, Settings, General, Security), Test, Save. The keys are kept only in `data/arr.json` on this PC and are never sent back to a browser (only their last 4 characters).
- The Guard passes on only what the page needs (`/arr/radarr/api/...`, `/arr/sonarr/api/...` to `/api/v3/...` with the key in the `X-Api-Key` header) and streams the answers, so large libraries come through whole. Settings (indexers, download clients, profiles, the host config) and commands such as updating Radarr itself are refused.
- Every change is written to the Audit log as "Content Manager, Radarr: ..." with the administrator's name, and listed under History, By your admins.
- Deleting a movie, a show or a file, and the setup, ask the administrator for their own Emby username and password again (1.98.1; it was the Admin PIN). It must be the account they are signed in with, and an administrator; wrong tries count toward the usual sign-in lock. After that they are not asked again for 15 minutes while they keep working (`POST /arr/confirm`).

**Leaving a refused Report Center login alone (1.97.1).** When the Report Center refuses the sign-in (401 or 403), the guard makes no sign-ins of its own for six hours: no status checks, no automatic reports, no automatic channel requests. Saving the settings, Test, Check now or sending a report by hand tries again at once. When the Report Center's list says reports from this login are paused (`report_block`), the safety stop switches automatic sending off and the owner is told. Status checks run every 30 minutes (were 10). A report the owner sent by hand no longer counts toward the "working for us" stop.

**Whose limit converted it (1.97.0).** As a movie or show starts, the app tells the guard which limit it is asking for and why (`POST /play-limit`: the customer's own quality choice, the admin's limit, or the speed test; kept in memory for half a day, by account and device). Minutes converted because a file was over the limit are then also counted under that cause, and `GET /convert-report` returns them as `limits`, and per device with the limit in bits per second. Devices on an older app, and the iPhone and Apple TV apps, count as not known.

**The safety stop on automatic reports (1.96.0).** Everything sent to the provider without the owner pressing a button goes through one gate. A report the app makes by itself (buffering, a channel that stopped) waits for a second customer on the same channel within the hour; before, one customer's buffering was filed straight away. The same channel goes at most once in six hours. Two reports in ten minutes with a third following, six in a day, or two provider answers of "working for us" in a day trip the stop (the first start on 1.96.0 also switches automatic sending off once, so it only returns when the owner turns it on again): automatic sending switches itself off (kept in `provider.json`, so a restart does not clear it), a Discord alert goes out, Admin → Channel reports shows why, and it stays off until the owner turns it back on (`POST /provider/fuse/reset`). Reports are still kept and can be sent one by one.

**Lite follows the main app's Send (1.95.0).** Update control for Aurora Lite was separate and off by default, so Lite and Lite 5 devices were offered every new build while the main app waited for Send. `GET /release?app=lite` now answers with the main app's build unless Lite's own control is switched on. All three apps share build numbers.

**Channel requests sent by themselves (1.95.0).** "Send customers' channel requests to the provider automatically" in Admin → Channel reports is on unless unticked. A new request is then filed in the Report Center at once, in the customer's words, at most 15 a day; one the site refuses, or over the limit, waits for the owner as before. Requests made before the update are not sent on their own.

**Channel requests (1.94.0).** A customer asks for a missing channel from the Requests page (`POST /channel-request`, three a day for each account; `GET /channel-requests/mine` shows theirs). It is kept for the owner in Admin → Channel reports. Nothing goes to the provider by itself: "Send to provider" files it in the Report Center as a channel request under the saved login (`POST /api/content-requests`; the customer's name is not sent, and the words can be changed first), or the owner declines it with a note. The provider's answer (Added, Already there, Declined) is read back every 30 minutes while a request is open and the customer is told once in their bell.

**Report status tracking (1.94.0).** With a Report Center login, the guard reads that login's own report list every ten minutes while any sent report is still open (`GET /api/fix-requests/mine`, nothing is written). Each kept report gets the provider's status (Received, Working on it, Fixed, Working for us, Can't fix ...) and its short answer, shown in Admin → Channel reports. A customer who reported a channel by hand gets the answer once in their bell; automatic reports tell nobody. Reports sent from Playback problems are kept too, so they can be followed.

**Channels that fail, reported by themselves (1.93.0).** With automatic sending on, a live channel that would not play for two different customers within ten minutes is filed with the provider as 'Channel is down' without anyone pressing a button: once per channel in six hours, at most 25 a day. It is listed in Admin → Channel reports as an automatic report from 'Aurora'. Problems recorded before the switch was on are never sent on their own.

**Sending reports by hand.** "Send customers' reports to the provider automatically" is off unless ticked. While it is off nothing goes to the provider on its own: reports are kept, and the owner presses "Report to provider" on a live channel in Admin → Playback problems, or on a kept report in Admin → Channel reports (`POST /provider/send`, owner only, 40 an hour). The channel, the reason and the note can be changed before sending.

**Channel reports with the provider's Report Center login.** For a provider that gives a web login to its Report Center (reports.shadowstream.org) instead of an API key: in Admin → Channel reports choose "Report Center login" and type the username and password.

- The Guard signs in with that login, finds the reported channel in the Report Center's list by name, and files the report the way the site's own page does. The sign-in is reused for 20 hours.
- The password is kept only in `data/provider.json` on this PC. Admin is told whether one is set, never what it is.
- Reasons map to the site's own: Buffering, No picture (black screen), No sound, Wrong channel, Channel is down (won't play), Other.
- The customer's username is not sent. The note says the report came from the Aurora app and from which device.
- A channel that isn't in the Report Center's list is marked "the provider did not accept it" in Admin, with the reason in the Guard log.
- "Send a test" signs in and reads this login's own reports. It files nothing.
- The rule from before still holds: an automatic "Channel is down" is only passed on when a second customer reports the same channel within the hour.

## 1.91.2

The "TV guide" line in Server health is shorter ("7,198 channels, updated 12 min ago"), so it fits its tile on the Admin overview.

## 1.91.1

Fixes "TV guide could not be kept: invalid block type" (also "invalid stored block lengths", "invalid code lengths set") in Guard activity. The Guard lost pieces of the provider's guide while checking whether it was zipped, so unzipping failed and the apps fell back to downloading the guide themselves. The answer is now read in order, and a guide that is zipped twice (as a file and again by the web server) is handled.

## 1.91.0

**Gift links.** In Admin → Resellers, "Send a gift" makes a link (`aurora-streaming.org/gift#CODE`) to send to a reseller. They tap an animated envelope, read your note (To, From), press Continue to gift, and type their reseller username to claim the credits.

- **Only the owner:** gifts are behind the Admin PIN, like the Resellers tab. With no PIN set, nobody can make gifts.
- **One claim per link.** After that the page says it was already claimed. An unclaimed gift can be cancelled; a link expires after the days you choose (30 by default).
- A gift can be locked to one reseller, or left open to any reseller account.
- Wrong usernames get the same answer whatever the reason, with limits: 8 tries per gift an hour, 12 per internet address an hour.
- The credits show in the reseller's credit history as "Gift from …". Making, cancelling and claiming go in the audit log, and a claim sends an alert.
- Looks: Christmas, Halloween, Birthday, Aurora.

## 1.90.1

Remote Help is quicker and lasts longer. Button presses no longer wait for the device's next picture (that took 5 to 6 seconds on a TV stick): the app keeps a request open (`POST /help/keys`) that is answered the moment support presses something. A help code now works for 30 minutes (was 10) and a session can last an hour (was 30 minutes).

## 1.90.0

**Remote Help: Apps.** During a help session the administrator can open an Apps tab:

- **See** the apps the customer installed (not the ones that came with the device), biggest first, and how full the storage is.
- **Uninstall:** opens the device's own "Do you want to uninstall this app?" screen. The customer presses OK or Cancel. Aurora itself can't be picked.
- **Install:** Aurora (newest), Aurora Lite or Aurora Lite 5. The app downloads it and opens the device's Install screen; the customer confirms. Only files from this project's releases can be sent: the app refuses any other address.
- Every request is written in the audit log. Nothing is installed or removed without the customer pressing the button on their own device.

## 1.89.0

**Remote Help.** A customer who is stuck opens Settings → Get help from support in the Aurora app (Android, Android TV, Fire TV) and reads you a six-digit code. In Admin → Support you type it, see who it is, and then see their Aurora screen (a picture about once a second) and press their remote for them.

- Only the Aurora app is seen and steered, never the rest of the device or other apps.
- Nothing is sent before you connect. The customer sees a red bar the whole time, and their Back button ends it at once.
- A code works for 10 minutes. A session lasts 30 minutes at most and ends after 45 seconds without an answer from the app. Nothing is stored; the start and end go in the audit log.
- Administrators only (not moderators). At most 12 codes an hour per customer and 30 tries in ten minutes per administrator.
- The picture stops while a film or channel is playing full screen.
- `"remoteHelp": false` in `config.json` switches it off.

## 1.88.0

**Customers hear where their requests stand.** Every ten minutes the Guard reads the newest requests from Seerr (it needs `requestsApiKey`, the same key the customer import uses) and, when one changes, puts a note in the asker's bell in the app:

- **Approved:** "Your request was approved: Title. We are getting it now."
- **Ready:** "Ready to watch: Title."
- **Partly ready** (a show with only some episodes so far).
- **Declined:** "We can't add this one: Title." Decline a request in Admin → Requests and the customer is told.
- **Taking longer:** approved for 7 days and still not there. The customer is told once that it is taking longer, and you get an alert so you can chase it or decline it. `"requestsSlowDays": 10` changes the 7.

Requests that already existed when this version first runs are not announced. Notes stay in the bell for 14 days. `"requestUpdates": false` switches it off.

## 1.87.0

**The device limit no longer signs anyone out. It counts only devices that are playing, and the extra one is told "Access denied".**

Before, any device that had talked to the server in the last five minutes took a slot, and the newest one over the limit was signed out, so a TV left on the home screen could get a third TV signed out while only two were being watched.

- A device counts when Emby says it is playing a film or show, when Aurora's live player noted a channel on it in the last three minutes, or when the account has Live TV open through the server (a browser).
- Aurora's apps ask the Guard before anything plays (`GET /check?phase=play`). With the limit's worth of other devices already playing, the answer is no, and the app shows "Access denied" with the reason and which devices are playing.
- Signing in is never refused for the limit.
- Every minute, a device found playing beyond the limit gets the same message through Emby and its playback is stopped (Emby's own apps obey this; an Aurora app that slipped past the first check keeps playing until it starts something new). One alert per device per five minutes.
- Live TV is seen up to a minute late.
- `"limitCountsIdle": true` in `config.json` brings back the old rule (every active device counts, extras are signed out).
- `GET /status/users` also gives `playingDevices`; `over` now follows it.
## 1.86.2

**Your own "what's new" for an app update.** When you press Send in Admin → Updates you can now write what customers read on the update screen, one change per line (up to 12). The box starts with the build notes so you can cut them down to your own words. `GET /release` hands the lines to the app, and you can change them later without sending again. With update control on and no lines written, the app shows only the notes of the build on offer, not of every build in between (customers were seeing "30 changes" for one or two).

## 1.86.1

Safety fixes for the TV guide kept by the Guard (1.86.0): an error while the provider's guide is being downloaded can no longer reach the process as an unhandled error, a person can ask for it at most 40 times an hour, and no more than two different guides are fetched at the same time (a third asker is told to try again in a minute).

## 1.86.0

**The TV guide is kept once for everyone.** The Android apps used to each download the provider's whole guide file (tens of megabytes) and read it themselves, which is slow on a TV stick and a lot of load on the provider.

- New `GET /guide?u=<guide address>`: the Guard downloads the guide once (gzip, redirects followed), keeps the next 14 hours of every channel in the same compact format the app saves, compresses it and hands it to every device that asks. Signed-in accounts only, and only for an address that belongs to one of the TV providers (the same rule as Live TV through the server).
- A copy younger than three hours is served as it is; an older one is served while the Guard asks the provider again in the background. The first request after a restart waits for the download: the app is told "still working" and asks again, for up to eight minutes.
- If the Guard cannot get it, the app falls back to downloading from the provider, as before. Older apps are not affected.
- Admin → Server health shows a "TV guide (kept for the apps)" line with how many channels and when it was fetched.
- Switch it off with `"guideKeep": false` in `config.json`.

## 1.85.0

**Live TV trouble notice.** When the TV provider is having problems, everyone now sees a notice by itself, and it names the channels when the Guard knows them.

- The apps tell the Guard which live channel would not play (`POST /live-fail`, signed-in accounts only, at most 30 a hour each).
- When the **same channel fails for two different people within ten minutes**, the notice reads: "Some Live TV channels are having problems right now: ABC, CBS and FOX. We're working on it."
- When the provider fails **many requests in five minutes** (at least 5, and 30% or more of them), it reads: "Live TV is having problems right now…", with the channel names added when known. A few failed requests (like 3 out of 640) do nothing.
- The notice goes away by itself after ten quiet minutes. It shows as the usual announcement banner and in the bell. It is not stored, so there is nothing to delete.
- Admin → Server health shows a "Live TV channels" line while it is on.
- Settings in `config.json`: `"liveIssueNotice": false` switches it off; `"liveIssueUsers": 3` asks for more people to hit the same channel first (default 2).

## 1.84.4

Some Emby versions answer `GET /Users/Me` with a 500 for certain devices; the Guard already asks by id instead. That expected 500 no longer counts as "Emby answered with an error" in Guard activity (it made up most of the count).

## 1.84.3

When the TV provider answers 458 or 429 while a channel is opening (usually the old stream still counted after a channel change), the Guard waits 1.5 seconds and asks once more before it shows an error. The "too many connections" entry now says what was being opened and explains that the limit can also be how fast requests arrive, not only how many are open.

## 1.84.2

The "Emby answered with an error" entry in Guard activity now names the calls Emby fails on (most often first, without ids), so a repeating fault can be traced.

## 1.84.1

`GET /release/builds` (admin) gives the app builds from GitHub, cached for 5 minutes. Admin → Updates uses it, so the list no longer fails when GitHub's allowance for a phone's internet address runs out.

## 1.84.0 (activity and health; made as 1.82.0)

**Guard activity and health.** Admin → Guard activity shows whether the guard is well, what it is doing, and what went wrong, in plain words.

- **Health strip:** one light (all good, working with things to look at, needs you), the version, how long it has been running, how many people are watching, how many Live TV streams are going through the server, how many problems need you, and how many things the guard fixed by itself this week.
- **Checks:** Emby (and how fast it answers), the TV provider (from the last 10 minutes of Live TV through the server), Live TV through the server (open streams against the limit), Rotten Tomatoes (OMDb), the library fixer, whether a guard update is waiting, disk space and the saved data file.
- **What it is doing:** a feed of events: payments, sign-ins that were blocked, Live TV streams closed for a person with too many open, stuck playing sessions it ended, library fixer runs.
- **Error center:** problems from the last 7 days grouped by kind (Emby not answering or slow, the TV provider refusing or running out of connections, Live TV through the server refusing viewers or a viewer over the channel-list limit, OMDb problems, PayPal not starting, library fixer failures), each with how many times, when, what happened and what to do. A problem that an earlier guard version had and this one fixes is marked Fixed. "Copy report for support" and "Hide this one" are on each. Problems survive a restart.
- **Alerts:** when a problem that needs you appears, the guard sends one alert (the one already set up for the admin), and no more than one every 6 hours for the same problem.
- Routes (administrators only): `GET /guard-health`, `POST /guard-health/errors/:code/hide`. (`/health` stays the plain "is it alive" answer.)

## 1.81.1

**Rotten Tomatoes status.** Admin → Library now ends with a "Rotten Tomatoes scores" card that says whether the key is set, whether OMDb is answering, how many of today's lookups are used, and, when something is wrong, why in plain words (key not valid or not activated, today's lookups used up, OMDb not reachable). `GET /ratings/status` (administrators only) feeds it.

## 1.83.0

Update control. `GET /release?app=full|lite` (public) says which app build customers may be offered: `{on, code, required, paused}`. While `on`, the apps only offer
builds up to `code`; `required` makes that build a must-install. `paused` hides every update prompt. Admin: `GET /release/admin` and `PUT /release`
(`{app, on, code, name, required, paused}`). Off by default, so nothing changes until the admin turns it on in Admin → Updates.

## 1.81.0

**Library fixer.** Once a night, at the hour chosen in Admin → Library (2 to 5 am), the guard looks through the movies and shows in Emby and fixes what it can with Emby's own tools: it asks Emby to fetch missing posters, backdrops, descriptions and years again, and it gives titles that look like file names (`The.Long.Harbor.2024.1080p.BluRay-GRP`) their real name, year and picture by searching Emby's metadata sources and applying the best match. It is off until the administrator switches it on.

- **Careful by design.** "How sure it must be" (very sure, sure, fairly sure) decides how close the name and year must match before a rename. A title that two matches fit equally, or that has no year and more than one match, is left alone and the log says why. Nothing that Emby already matched and named is renamed.
- **Gentle.** At most `libFixMax` (60) titles a night, with a pause of `libFixPauseMs` (1.5 s) between them. A title is tried again after 14 days and given up on after 3 tries.
- **The log.** Every change is kept (last 500), with the old name. A rename has an Undo that puts the old name and ids back and locks the name so a refresh does not change it again; the fixer then leaves that title alone for good.
- **Routes (administrators only):** `GET/PUT /libfix` (on, hour, sure, tell), `POST /libfix/run` (check now), `POST /libfix/undo/:id`. When "tell me" is on, the guard sends one alert if anything was left alone or could not be done.

## 1.80.1

**"Too many channel list requests" fixed.** A browser (and the iPhone app) gets its channel list and guide through the guide, and each person was allowed 40 of those an hour. Opening Live TV, pressing Try again, or scrolling the guide (which asks for what's on channel by channel) used them up, and then that person saw "We couldn't load the channels. Too many channel list requests" for the rest of the hour. Two changes: channel lists and guide answers are now kept for 90 seconds and shared between everyone, so the provider is asked once instead of once per person and per screen, and the limit is 1,200 an hour per person (a safety net against a stuck page, not something a normal viewer reaches). Restarting the guard also clears anyone who is blocked now.

## 1.80.0

**Rotten Tomatoes critics scores.** Posters and the movie or show page can show a critics score with a fresh tomato (60% or more) or a splat. The app uses the critics rating Emby already has; for the rest it asks the guard (`GET /ratings?imdb=tt1,tt2`, up to 40 ids, signed-in customers). The guard asks OMDb once per title and keeps the answer: a score for 30 days, "no score" for 3 days. Put a free key from omdbapi.com in `config.json` as `"omdbApiKey"`; without it nothing is shown. `"omdbDailyLimit"` (default 900) stops lookups for the day before the free key's 1,000 is used; an OMDb "limit reached" or "invalid key" answer also stops them for the day. Admin → Playback has a "Rotten Tomatoes scores" switch (On by default) to turn them off for everyone. A title with no score shows only the star rating.

## 1.79.1

**Live TV through the server no longer fills up and refuses everyone.** The guard counted the plain Live TV streams it passes on with a running total. When one person had more streams open than allowed (flipping through channels fast, or split screen), the oldest was closed but never taken off the total, so the total crept up until it reached the limit and the guard then answered "The server is busy with other viewers" to every viewer using Live TV through the server, until the guard was restarted. It now counts the streams that are really open each time, so the number cannot drift. The limits are also a little higher by default: 4 streams per person (was 3, so split screen with four channels no longer closes one) and 120 in all (was 60). If you set `liveRelayPerUser` or `liveRelayMax` in `config.json`, yours are kept.

## 1.79.0

**Taking credits back from a sub-reseller.** A reseller could already send credits to a sub-reseller; now they can also take some back (`POST /reseller/subs/:id/take` with `{amount}`). The credits move from the sub-reseller back to the reseller who is taking them, never more than the sub-reseller has. It is written to both credit histories and to the audit log. In the reseller website panel, Sub-resellers → open one → type a number → Send credits or Take back credits. Only the reseller above a sub-reseller can do it; resellers cannot change credits on customers.

## 1.78.0

**No Requests for a reseller's customers.** A customer who belongs to a reseller no longer has the movie and show Requests page: the app hides it (`/account` says `noRequests`), and the guard no longer imports them into Seerr. Admins' own customers are not affected. To give reseller customers Requests again, set `"requestsForResellerCustomers": true` in `config.json`. Customers who were already imported into Seerr stay there (their request history is kept); the app just no longer shows them the page. Remove them in Seerr itself if you want their access closed there too.

## 1.77.0

**Paying on the account page.** New and returning customers can pay on `aurora-streaming.org/account` (a reseller's page link is `/account/?r=CODE`). No Stripe: each reseller turns on their own ways to be paid in the reseller panel (Settings → Paying on the account page), and the money goes straight to them. The guard never holds it and never sees a card number.

- **PayPal (automatic).** The reseller pastes the client ID and secret of their own PayPal Business app. The guard checks them with PayPal before saving; the secret is stored here and never sent back to the panel. The customer pays on PayPal's page, comes back to the account page, and the guard captures the payment itself. The account is switched on only when PayPal says COMPLETED for exactly the price and currency. The reseller can turn automatic activation off and approve every payment by hand.
- **Cash App, Venmo, Zelle, Apple Cash (one tap).** These cannot tell the guard about a payment. The customer sends it and taps "I've paid", the reseller is alerted, checks their app and taps Approve (or Not received) in the panel.
- **Credits.** Each activation uses the reseller's credits as a renewal or a new customer does today, and is recorded in their payments list. A page whose reseller has no credits left takes no payments.
- **New customers.** The Emby account is made when they start to pay (so the password goes straight to Emby, not into the guard) and stays off until paid. An unpaid account is removed when the customer cancels on PayPal, when the reseller marks "Not received", and after 3 days.
- **Brand.** `PUT /reseller/brand` now also takes `color` (`#rrggbb`) and `logo` (a small png, jpeg or webp data address). The account page and sign-in show the reseller's name, logo, colour and welcome text.
- New routes: `GET /checkout/info`, `POST /checkout/order`, `POST /checkout/capture`, `GET /checkout/order`, `POST /checkout/cancel` (public, rate limited); `GET/PUT /reseller/checkout`, `GET /reseller/checkout/orders`, `POST /reseller/checkout/orders/:id/approve|deny` (reseller only; helpers cannot use them). The administrator can switch the feature off for a reseller with the `checkout` option.
- `config.json`: `siteUrl` (where PayPal sends the customer back to, default `https://aurora-streaming.org`) and `checkoutCurrency` (default `USD`).

## 1.76.0

**Why movies and shows get converted.** Each minute a movie or show is playing, the Guard counts it as direct, repackaged only, or converted, and counts a converted minute under every reason Emby gives, the device, and the file's container, picture and sound format. Admin → Playback shows it for the last 3, 7, 14 or 30 days (`GET /convert-report?days=7`, admin only). It starts counting from the moment you update, so give it a few days. Kept for about two months.

## 1.75.0

**Live TV categories for one customer.** Admin → Users → a customer now has a Live TV categories card: choose their categories from the full list, give them packages, or put them back on the categories their plan allows (`PUT /limits/:id/categories` with `{ categories: [ids] }`, `{ packs: [ids] }` or `{ categories: null }`). Works for any account, yours, a reseller's or an administrator's (an administrator sees every category unless you choose some for them, and the Admin tools always show everything), is admin-only, and is written to the audit log. A customer set by hand keeps the choice through renewals. Needs an Xtream provider, as plans do.

## 1.74.0

**Gone-quiet playback.** A movie or show that Emby still lists as playing after its app closed or lost connection is told to stop, and its conversion is ended, after 30 minutes with no sign of life (`staleSessionMinutes`, 0 = off). Nobody is signed out. Details are in the list of rules below.

## 1.73.0

**Reseller applications.** The public Become a reseller page (`/resellers` on the website) sends applications to `POST /reseller-apply` (no sign-in: limited to 5 a day per internet address, a hidden field catches robots, the same email applying twice updates one application). Administrators read them with `GET /reseller-apps` and change them with `PUT /reseller-apps/:id` (`status` new or handled) and `DELETE`, behind the Admin PIN when one is set. `/admin-inbox` counts new ones.

## 1.72.0

**Credits for sub-resellers, and free trials need credits.** `POST /reseller/subs` now refuses (400, `Send at least N credits with a new sub-reseller. The account was not created.`) unless `credits` is at least the smallest number the owner sets in Admin, Resellers, Reseller features (`subMinCredits`, 2 by default, `PUT /reseller-defaults`). The check runs before anything is created. Free trials (`POST /reseller/customers` with a trial, helpers too, and the reseller's trial link) are refused (403) while the reseller has no credits; the trial link cannot be switched on then, and `/trial/info` says `paused`. `/reseller/me` adds `trialsBlocked` and `subMinCredits`; the trial link state adds `paused`. The reseller rules version is now 2026-12-05, so every reseller agrees again.

## 1.71.0

**Move a customer to a reseller.** `PUT /limits/:userId/reseller` with `{ "reseller": "<reseller id>" }` makes that account the reseller's customer; an empty `reseller` makes it the owner's own customer again. Administrators only (moderators and resellers can't reach it). Administrators, moderators and reseller accounts can't be moved. The plan, end date and limits stay as they are; the move is written to the audit log.

`POST /resellers/:id/transfer` with `{ "to": "<reseller id>" or "", "userIds": [...] }` moves a reseller's customers to another reseller (or to the owner with an empty `to`): all of them when `userIds` is left out, otherwise just the ones listed (only customers that belong to that reseller are moved). One audit line per move.

## 1.70.0

**Downloader page: live, and it shows the errors.** `GET /sab/status` now asks SABnzbd its three questions (queue, history, warnings) at the same time instead of one after another, and always reads SABnzbd's warnings and errors (it used to skip them when SABnzbd's own count said none). Newer SABnzbd answers warnings as `{ type, text }` objects, which used to turn into "[object Object]"; both kinds are now read as text. New `POST /sab/clear-warnings`. The Downloader page on the website asks again 5 seconds after each answer, gives up on a request that hangs after 12 seconds, refreshes at once when you come back to the tab, says how fresh the numbers are, and shows red boxes for a lost connection, failed downloads (with SABnzbd's reason) and SABnzbd errors and warnings (with a Clear button).

## 1.69.0

**Download progress on Requests.** `POST /requests/progress` takes the titles a signed-in person requested and answers, for those titles only, how far SABnzbd has got (percent, speed, time left, episodes done, or the error). Other people's release names are never sent. SABnzbd is asked at most once every 3 seconds however many people are watching. Needs `sabnzbdUrl` and `sabnzbdApiKey` in `config.json`.

## 1.67.0

**Customers' app logs.** Each device now sends its recent app log (errors and warnings, plus a little of what led up to them) to the guard by itself, a minute or so after something goes wrong and once shortly after the app opens, so an administrator can read any customer's log without asking for it. Admin, App log has a new **Customers' app logs** section: find a customer, open them and read each device's lines (about 14 days, up to 80 lines per device, 3 devices per account). Keys, tokens and passwords are removed on the device and again on the guard. Stored in `data/applogs.json`. New endpoints: `POST /applog` (a signed-in account, its own log), and for administrators `GET /applogs`, `GET /applogs/<userId>`, `DELETE /applogs/<userId>`. Devices only send after they update to this version.

## 1.66.0

**Subtitles from the internet.** `POST /subtitles/search` (`itemId`, `language` as a three-letter code) lists matching subtitles and `POST /subtitles/download` (`itemId`, `subtitleId`) adds one to the title. The guard asks Emby with its own key, so it works for every account (the account only has to be allowed to see the title), with limits of 60 searches and 15 downloads a day per account. It needs a subtitle source in Emby (Settings, Subtitles: OpenSubtitles); without one the app is told so in plain words. In the apps: the movie page has a **Subtitles** button, and the web player's Playback settings has **Find subtitles online**.

## 1.65.0

The **Dangerous** tab is behind its own **6-digit PIN**, apart from the Reseller PIN. Until a PIN is set the tab stays shut; the first time, Admin asks you to choose one. It is asked again after 15 quiet minutes, 5 wrong tries lock it for 15 minutes, easy PINs like 123456 or 111111 are refused, and the Dangerous tab has Lock now and Change the PIN buttons. Forgot it: set `"resetDangerPin": true` in config.json, restart the guard, then set it back to false. Every action under `/danger` needs the PIN on the server too, not just in the app (so the tab's go back, close everything and open everything now run as `/danger` actions). The plain **Restart the guard** card in Admin, Server health has no PIN (`POST /restart-guard`). New: `GET`, `PUT` `/danger-pin`, `POST /danger-pin/unlock`, `POST /danger-pin/lock`.

## 1.64.0

A restart button and a **Dangerous** tab in Admin (Server group). Admin, Server health has a **Restart the guard** card (the guard stops and its watcher starts it again; Admin waits and tells you when it is back; it needs the guard to be started with `node aurora-guard.js`, which is how the Aurora Guard task runs it). The Dangerous tab adds: go back to the previous guard version, save the data now, clear the temporary memory, send a test alert, restart Emby, scan all libraries, stop every stream, sign everyone out (administrators are never touched), close everything for customers with maintenance mode (and open it again), switch Radio off or on for everyone, clear the radio listening history, and clear the activity feed. Each asks to confirm, the hard-to-undo ones ask you to type a word, and each is written to the Audit log. New endpoints (administrators only, never moderators): `GET /danger`, `POST /danger/<action>`.

## 1.63.0

Radio: a **Radio** tab next to Sports in the apps, with free internet stations. Stations come from your own list first, then from the free community directory at radio-browser.info, which the Guard asks (once an hour per search) so the apps never talk to it themselves. Only direct https streams are offered. Admin, Radio: switch Radio off for everyone, choose the directory's country, add your own stations (name, https stream link, picture, genre, and team names so a game on the Sports tab gets a **Listen on radio** button), and show stations you hid. Hide a directory station with the Hide button on the Radio tab (administrators see it). Radio can also be switched off for one account (Admin, Users, the account's page: **Radio**) and by a reseller for their own customers (the **Radio** button on a customer); the administrator's switch wins.

- `GET /radio/stations?tag=&q=` (any signed-in account that has Radio), `GET /radio/teams` (stations with team names).
- `GET /radio/admin`, `PUT /radio/config` `{ enabled, country }`, `POST /radio/stations`, `DELETE /radio/stations/:id`, `POST /radio/hide` `{ id, name, hide }` (administrators).
- `PUT /limits/:id/radio` `{ on }` (administrator), `POST /reseller/customers/:id/radio` `{ on }` (reseller).
- `/account` says `radio: true | false`.
- Who is listening: the apps send `POST /radio/now` `{ id, name, device }` every 45 seconds while a station plays (and `{ stop: true }` when it stops). Admin, **Radio overview** (`GET /radio/listening`, administrators) shows who is listening now (kept for two minutes after the last word), listeners and radio time per day for a week, and the top stations. The Admin Overview's Watching now tile counts radio listeners too. The day totals are kept for two weeks.

The Android apps play radio in a service so it carries on with the screen off, with a notification to pause or stop it and song titles from the stream. Other apps (web, Windows, iPhone) play it while the app is open.

## 1.62.0

Resellers can switch Live TV off or on for their own customers: the **Live TV** button on a customer, on the reseller website and in the app. It uses its own switch next to the administrator's: Live TV is on only when neither has switched it off. If the administrator switched it off, the reseller sees "(by your provider)" and cannot switch it back on. `GET /reseller/me` customers now carry `live` and `liveLocked`. The reseller "What's new" pop-up announces it.

- `POST /reseller/customers/:id/live` with `{ on: true | false }`.

## 1.61.0

Live TV can be switched off for one account. Admin, Users, the account's page: **Live TV**, "Let (name) watch Live TV". It is on for everyone by default. When it is off, the Live TV menu and rows are gone for that account in the apps, Aurora Guard refuses that account's Live TV streams (`/relay`), and `GET /account` says `live: false`. Movies and shows are not affected. Administrators always have Live TV.

- `PUT /limits/:id/live` with `{ on: true | false }` (administrator).

## 1.60.2

An administrator now sees every announcement the provider sent, also the ones aimed at one plan or one reseller (before, only the ones for everyone). On the TV app, announcements work better: warnings and outages stay up for an administrator too (there is no close button on a remote), and an information notice stays 45 seconds instead of 20 and comes back the next time Aurora opens.

## 1.60.1

The customer account page's "Your devices" no longer fails with "Can't reach the Aurora server right now" when Emby is slow to answer the per-person device question: it asks for the whole list instead and, if that fails too, shows the devices signed in right now. The real reason is written to the Guard log. "New this week" no longer lists download folders and release names (UNPACK_..., Show.S04E02.1080p...).

## 1.60.0

A reseller's own customer page. In Sales tools the reseller gets a link like `aurora-streaming.org/account/?r=ABCD2345`. The account sign-in page and the setup guide, opened from that link, show the reseller's business name, welcome text and contact details. The code is private to the reseller (they can make a new one) and only shows what the reseller already shows their customers.

- `POST /reseller/page-link` (`{ regenerate: true }` for a new code) returns `{ pageCode }`; `GET /reseller/me` includes `pageCode`.
- `GET /brand/info?code=` is public and rate-limited: `{ valid, name, welcome, support }`.

## 1.59.0

The "What's new" pop-up for resellers now announces Pulse (the live strip at the top of Overview, with one-tap WhatsApp reminders) and the new customer Home. The Pulse and Home changes themselves are in the app and the website; this release only carries the announcement.

## 1.58.1

Security fix: the Live TV relay no longer opens addresses on your home network for a provider that a customer typed into their own settings. Before, any signed-in customer could point their own provider at the router, Emby or another device in the house and read the answer through the relay. Only providers the administrator set up (the main provider, backups and added channels) may be on a private address now; a customer's own provider must be on the internet. Update the Guard from Admin, Server.

## 1.58.0

A reseller can keep chosen Live TV groups (for example pay-per-view) off their free trials. Settings, "Keep channels off free trials", on the reseller website and in the app. It applies to new trials (made by the reseller, a helper or the trial link) and to the reseller's running trials. A trial that buys a plan gets what the plan includes. Needs an Xtream provider.

- `PUT /reseller/trial-hide` with `{ hide: [group ids] }` (at least one group must stay visible); `GET /reseller/me` returns `trialHide`.

## 1.57.0

The reseller panel now keeps its sections in a menu (a hamburger button at the top that shows where you are and how many things are waiting), on the website and in the app. When a new version of the panel is released, each reseller sees a "What's new" pop-up once, listing in plain words what changed (up to the last three releases they have not seen). It waits until they have agreed to the current rules. "What's new" in the menu shows recent changes again.

- `GET /reseller/me` now includes `whatsNew: { unseen, recent }`.
- `POST /reseller/whats-new/seen` marks the newest release as seen for that reseller (not blocked by the rules gate).
- To announce a future release, add an entry at the top of `RESELLER_NEWS` in `aurora-guard.js`.

## 1.56.0

- **More tools for resellers** (each can be switched off for everyone by the administrator, `GET`/`PUT /reseller-defaults`, and per reseller, `PUT /reseller/options`, with the keys `health`, `staff`, `scheduling`, `branding`). **Customer health:** `GET /reseller/health` lists customers worth a look: owing money, plans that ended in the last 7 days, buffering or failing channels (from the playback numbers the apps report), and no sign-in or watching for 14 days. **Helpers:** `GET`/`POST /reseller/staff`, `PUT`/`DELETE /reseller/staff/:id`, `POST /reseller/staff/:id/password` (up to 5). A helper is an Emby login that acts for one reseller: they get a smaller `/reseller/me` (no credits, prices, payments, settings or customer notes) and only the routes their rights allow (`view`, `tickets`, `passwords`, `trials`); anything else is refused, a trial they add is always free, and their actions are logged as "Name (helper of Reseller)". **Scheduling:** `POST /reseller/customers/:id/hold` takes `until` (a date within 120 days) and `keepTime` to pause a customer and let them back by themselves, adding the paused days back to the end date; `GET`/`POST`/`DELETE /reseller/schedule` schedules a renewal (uses the credits that day; skipped and the reseller told if short) or a message for a date and hour; `POST /reseller/bulk` puts up to 50 customers on hold, releases them, adds or removes a label, or gives 1 to 31 free days. The Guard checks every minute. **Branding:** `PUT /reseller/brand` (`name`, `welcome`); customers get `brand` on `/account` and the trial page gets the name and `welcome`.

## 1.55.0

- **Updated reseller rules (version 2026-11-26).** The rules page has three new sections (getting paid; offers, coupons and referral rewards; messages, reminders and imports), updated wording on free trials and customer details, and a "What changed in this version" card at the top. Every reseller must agree again: until they do, changes are refused. `GET /reseller/me` has `rules.updated`, `rules.previous` (they agreed to an older version) and `rules.changes` (the short list shown in the panel, kept in `RESELLER_RULES_CHANGES`), so a reseller sees what is new without reading the whole page. When the Guard starts with a new rules version, it puts one note in each reseller's Aurora inbox (once) and writes it to the audit log. Change `RESELLER_RULES_VERSION` and `RESELLER_RULES_CHANGES` to make resellers agree again next time.

## 1.54.0

- **Growth tools for resellers.** Four things, all under `/reseller/`, limited to the reseller's own customers. The administrator sets what is on for everyone (`GET`/`PUT /reseller-defaults`: `reminders`, `pay`, `bundles`, `referrals`, `remindDays`, `reward`), and each reseller can override it for their own customers (`GET`/`PUT /reseller/options`, where `null` goes back to the default). **Renewal reminders:** the reseller's own reminder days (up to 6) replace the standard 7, 3, 1 for their customers (a customer's own days still win), or reminders are switched off. **Payment instructions:** `PUT /reseller/pay` (`text`, https `url`); customers get `pay` on `/account` and can send `paid: true` and `paidMethod` with their renewal request; approving a paid request writes the amount into the reseller's payment record. **Offers:** `GET`/`POST /reseller/bundles`, `DELETE /reseller/bundles/:id` (up to 8: `name`, `planId`, `times` 2 to 24, `price`, optional `credits`); customers get `bundles` on `/account` and send `bundleId` with `/extension`; approving renews the plan `times` times and uses the offer's credits. **Referral rewards:** when a customer of a reseller with rewards on uses a friend's code (`/referral/redeem`), nothing is given automatically; the reseller sees it at `GET /reseller/referrals` and gives the reward with `POST /reseller/referrals/:id/reward` (free days, or a one-use percent coupon, to the referrer and, by default, the friend) or `/dismiss`. Customers are told in their inbox. Changes are written to the audit log.

## 1.53.0

- **No daily free trial limit for chosen resellers.** `PUT /resellers/:id` accepts `trialsUnlimited: true|false`. A reseller with it on is not held to `resellerTrialsPerDay` (5) for new trials, nor for their trial link. The reseller's `/reseller/me` then has `trialsUnlimited: true` and `trialsLeft: null`. The limit of trial sign-ups from one internet address a day (`resellerTrialLinkPerIpPerDay`) still applies to trial links. Changes are written to the audit log. In the app: Admin → Resellers → Edit → "No daily limit on free trials".

## 1.52.0

- **Live TV in a web browser and in the Windows app.** `GET /relay` lets Aurora fetch a TV provider's channel list (`kind=list`), pictures (`kind=img`, the token may be in the address because an image tag cannot send headers) and streams (the default) through the Guard, because a secure page cannot use a provider's plain `http` streams or read what it sends. It is not an open proxy: it needs a signed-in, unexpired account, and only reaches addresses of the main provider, the other providers, the administrator's own channels, this person's own Live TV provider, addresses inside a provider's own channel list (kept for 6 hours) and parts of an HLS playlist (every address in a playlist is rewritten to a signed `/relay` address). Redirects are followed, but a redirect to a private network address, and any address that is not one of the providers' own, is refused. Each person keeps at most 3 streams open (the oldest closes when a 4th opens), there are 60 in all, and a stream that stops sending for 45 seconds is closed. Settings in `config.json`: `liveRelay` (true), `liveRelayPerUser` (3), `liveRelayMax` (60). `GET /relay/info` says whether it is on. Video passes through the Guard PC's internet connection, and every viewer uses one of the provider's connections, like on Android.

## 1.51.0

- More reseller tools, all limited to the reseller's own customers. **Labels:** `PUT /reseller/customers/:id/labels` (up to 5 private labels each), returned as `labels` on every customer. **Timeline:** `GET /reseller/customers/:id/timeline` (renewals, password resets, device removals, payments). **Payments:** `POST /reseller/customers/:id/payments` (`{ amount, paid, method, note, date }`), `GET /reseller/payments?months=3` (payments, monthly totals, who owes what), `POST /reseller/payments/:id/paid`, `DELETE /reseller/payments/:id`; recorded cash also appears in `GET /reseller/reports`. **Coupons:** `GET|POST /reseller/coupons`, `POST /reseller/coupons/:id/toggle`, `DELETE /reseller/coupons/:id` (percent or money off, optional end date, use limit and plans, up to 20). A customer checks a code with `GET /coupon/check?code=` and sends it with the renewal request (`POST /extension` `{ coupon }`); the reseller sees the code and the price after the discount on the request, and a use is counted when they approve it. **Inactive customers:** `GET /reseller/inactive?days=14`. **Import:** `POST /reseller/import` (`{ planId, rows: [{ full, email, phone, note, username? }] }`, up to 50 at a time, paid plans only, usernames made from the name when missing). **Messages to chosen customers:** `POST /reseller/messages` (`{ ids, text }`, up to 40 customers, 10 sends an hour), `GET /reseller/messages`; they show in the customer's inbox for 30 days.

## 1.50.0

- Reseller tools. All under `/reseller/` and limited to the reseller's own customers (and the rules agreement gates changes). `PUT /reseller/customers/:id/details` edits a customer's name, email, phone and note. Support inbox for their own customers: `GET /reseller/tickets`, `POST /reseller/tickets/:id/reply|solve|reopen` (the administrator sees and can answer the same thread). `GET /reseller/problems` groups the last 7 days of channel problems their customers reported. `GET /reseller/reports?months=6` returns added, renewed, trials, credits used and an income estimate per month. Income and profit come from the prices the reseller enters (`PUT /reseller/prices` with `{ prices: { planId: number }, creditCost }`), so they are estimates. `GET /reseller/activity` (their own audit entries), `GET /reseller/ledger` (up to 500 credit entries, for a statement). `PUT /reseller/templates` keeps their welcome, reminder, ending and expired messages. `POST /reseller/trial-link` (`{ on, regenerate }`) makes or switches off the reseller's free-trial link.
- Free-trial link, public: `GET /trial/info?code=` and `POST /trial` (`{ code, username, email, password, agree }`). It makes a free trial (2 days, 1 device by default, `signupTrialDays` and `signupTrialConnections`) that belongs to the reseller, counts against their daily trial limit (`resellerTrialsPerDay`, 5), allows 3 trials a day from one internet address (`resellerTrialLinkPerIpPerDay`), one per email, and only works while the reseller is active and has agreed to the rules.
- Credit entries now record the plan, so reports can estimate income.

## 1.49.0

- Stricter rules. (1) Website sign-in lock: after 5 wrong passwords in a row (`loginLockTries`) the website sign-in for that account is locked for 15 minutes (`loginLockMinutes`); this covers the website pages and the password change, not Emby's own sign-in from the apps. (2) Idle devices: a customer's device not used for 30 days (`idleDeviceDays`, `0` = off) is signed out; administrators are skipped. (3) Reseller warnings: `POST /resellers/:id/warnings` (`{ reason }`), `GET` the list, `DELETE /resellers/:id/warnings/:wid`. Three warnings may be active at once (`resellerWarningsMax`), each lasting 90 days (`resellerWarningDays`); the fourth suspends the reseller automatically and alerts you. (4) Reseller rules and regulations: a reseller must agree (`POST /reseller/rules/accept`) before any change (`resellerRulesRequired`, default true); when the rules text changes, bump `RESELLER_RULES_VERSION` and everyone agrees again. `GET /reseller/me` reports `rules`, `warnings` and `warningsMax`. Credits already could not go below zero: any add or renewal that costs more than the reseller has is refused.

## 1.48.0

- Change your own password. `POST /account/password` (`{ current, next }`) checks the current password, then sets the new one (8 to 64 characters). Limited to 8 tries an hour per account. Used by the website account page, which also shows the viewing summary (`/stats`), messages (`/inbox`), support chat (`/support`) and referral code (`/referral`) with the routes that were already there.

## 1.47.0

- Customer account page support. `GET /account/devices` lists the signed-in customer's own devices (name, app, last seen, whether in use right now), and `POST /account/devices/remove` (`{ deviceId }`) signs one out, which frees its connection. Only the customer's own devices can be reached. The website page `/account/` uses these together with `/account` and `/extension`.

## 1.46.0

- More than one provider for Live TV. Providers added under Admin -> Channels -> Other providers can now show their channels in the apps, not just serve as backups. `GET /channels/providers/:id/groups` lists a provider's groups (with counts); `POST /channels/providers/:id/import` (`{ groups: [...] }`) turns each chosen group into a category named "Provider · Group" whose channels play from that provider; `POST .../sync` refreshes what was imported (new channels added, changed addresses fixed, dropped channels removed; also done every 6 hours); `DELETE .../import` stops showing them. Adult-looking groups come in as adult categories (behind the adult switch and PIN). Aurora keeps up to 80 categories and 4000 channels in all. Removing a provider removes what it showed.

## 1.45.0

- Gone-quiet playback (1.74.0). A movie or TV show that Emby still lists as playing, but has not heard from for 30 minutes (`"staleSessionMinutes": 30` in `config.json`, `0` switches it off), is told to stop and its conversion is ended where Emby says which one it is. This is for an app that closed or lost its connection without saying it stopped. Nobody is signed out. Paused titles, live TV and administrators are left alone. It is a best effort: Emby does not always drop a session whose app has gone, and the admin lists already hide such a session after 15 minutes.
- Paused too long. A movie or TV show that has been paused for 2 hours (`"pausedKillMinutes": 120` in `config.json`, `0` switches it off) is stopped and the device is signed out, with a message saying why, which frees the connection for someone else. The timer starts when the Guard first sees the show paused and restarts if the viewer resumes, changes what they are watching, or the Guard restarts. Live TV is never touched, and neither are administrators. The sign-out shows in Admin -> Users like any other the Guard does (`paused for 2 hours`).

## 1.44.0

- A fuller public status page. `GET /status/public` (no sign-in, nothing about any person) returns whether the Guard and the Aurora server answer, the Guard's version and how long it has been running, the server's response time, the last 24 hours and 90 days of checks, uptime percentages, recent outages, the Live TV and sports-score state, whether sign-ups are open, and the administrator's status message. The website's `/status/` page shows it. History builds up from the day the Guard is updated.

## 1.43.0

- The SABnzbd page shows more: SABnzbd's version, free disk space, the estimated finish time, how much was downloaded today, this week, this month and in total, the load, any warnings, and for each download its category, priority, age and (once finished) the time it took. You can move a download to the top, change its priority, retry a failed one, and set a speed limit (`POST /sab/limit`, `{ limit: "5M" }` or `"0"` for none).

## 1.42.0

- SABnzbd downloader page. Put `"sabnzbdUrl": "http://your-address:8080"` and `"sabnzbdApiKey": "..."` (SABnzbd -> Config -> General) in `config.json`. The website's `/sabnzbd/` page (administrators only) then shows the queue, speed and history and lets you add a link or an NZB file, pause, resume and remove. The Guard makes the calls (`GET /sab/status`, `POST /sab/add`, `/sab/upload`, `/sab/pause`, `/sab/resume`, `/sab/item`), so the address and the key never reach a web page.

## 1.41.0

- Named packages. An administrator groups Live TV categories under a name (Sports, Kids, 24/7): `GET /packages` (also lists the categories to choose from), `POST /packages`, `PUT /packages/:id`, `DELETE /packages/:id`. A reseller lists them with `GET /reseller/packages` and gives a customer one or more with `POST /reseller/customers/:id/packages` (`{ packs: ["id", ...] }`, or an empty list to go back to the plan). The customer sees the categories of their packages together. Changing or deleting a package updates everyone who has it. Packages never include adult categories (those stay behind the adult switch), and choosing categories by hand takes the packages off.

## 1.40.0

- Channel categories chosen by resellers. `GET /reseller/categories` lists the Live TV categories a reseller can hand out (Xtream providers only; categories marked adult are left out, they stay behind the adult switch). `POST /reseller/customers/:id/categories` (`{ categories: ["12","40"] }`, or `null` for the customer's plan) sets which Live TV categories one of the reseller's own customers sees, for example the 24/7 channels. A customer's own choice stays when they are renewed. The customer list shows how many categories each customer has.

## 1.39.0

- Feature requests. The website's `/requests/` page sends a request to `POST /feature-request` (no sign-in, 5 a day per internet address, a hidden field catches robots; needs a username and a short title). It also sends one alert through your alert channels. Administrators read them with `GET /feature-requests`, set a status (`new`, `planned`, `done`, `declined`) with `PUT /feature-requests/:id`, and remove one with `DELETE`. The last 1000 are kept.

## 1.38.0

- Clean up old accounts. `GET /limits/expired?days=30` lists customers whose end date was at least that many days ago (never administrators, moderators, resellers, or accounts with no end date). `POST /limits/expired` (`{ days, ids }`) deletes the chosen ones from the server and the Guard, checking each again first, and writes one line to the audit log. Behind the Admin PIN like the rest of Users.

## 1.37.3

- The survey needs the person's Aurora username (`user`). A second submission from the same username replaces the first, so each customer counts once.

## 1.37.2

- The survey grew to 30 questions: `POST /survey` now keeps `q1` to `q30` (it was `q1` to `q15`).

## 1.37.1

- The website sign-in for admin pages (discount codes, survey results) now says plainly what to do when the account is not an administrator.

## 1.37.0

- Customer survey. The website's `/survey/` page (15 questions) sends answers to `POST /survey`, which needs no sign-in and is limited to 6 a day per internet address (a hidden field catches robots). Only questions `q1` to `q15` are kept; the last 3000 responses are stored in `store.surveys`.
- `GET /survey/results` (administrators) returns every response; `DELETE /survey/results?id=` removes one and is written to the audit log. The website's `/survey/results/` page (sign in as an administrator) shows averages, the recommend score, a breakdown by provider, the written answers and a CSV download.

## 1.36.0

- The PIN (now called the Admin PIN) also covers the Users tab. While it is set and not typed, `/limits` (the whole Users list and each user's page and changes), `/vod/all` and `/remind-default` answer 423, next to Resellers and credit requests. Devices and the other Admin pages stay open. The app shows a PIN pad in place of the Users tab. Note: an Emby administrator can still open Emby's own dashboard; the PIN protects what Aurora holds (limits, plans, contact details, reminders, resellers, credits).

## 1.35.0

- Administrators from the app. `PUT /limits/:id/admin` (`{ on }`) turns Emby's administrator switch on or off for an account, from Admin -> Users (the "Admins and moderators" card, or the Administrator switch on a user's page). Behind the Reseller PIN when one is set (answers 423 until it is typed). It refuses to remove your own access, to remove the last administrator, or to make a reseller an administrator; making someone an administrator clears their moderator flag. Written to the audit log.
- The app now decides who is an administrator from Emby (the account's own administrator switch) instead of a fixed list of names, so a new administrator sees the Admin menu straight away.

## 1.34.0

- Reseller PIN. A 4-digit PIN in front of Admin -> Resellers and the credit requests, so another administrator you add can't open them. Set it in Admin -> Resellers (do it before you add anyone). The Guard enforces it: `/resellers` and `/credit-requests` answer 423 until the PIN is typed. It is tied to each administrator's own sign-in, asked again after 30 quiet minutes, and kept only as a salted hash. 5 wrong tries per sign-in, 10 per internet address or 30 in all lock it for 15 minutes. Changing or removing it needs the current PIN. Setting, changing, removing and wrong tries go in the audit log. The Inbox shows "behind the Reseller PIN" for credit requests while locked.
- Forgot the PIN? Put `"resetResellerPin": true` in `config.json`, restart the Guard (it removes the PIN), then set it back to `false`.

## 1.33.0

More ways for a reseller to look after their own customers (all limited to the customers that reseller made):

- Playback quality: `GET /reseller/customers/:id/quality`, the same report an administrator sees in Admin -> Users.
- Devices: `GET /reseller/customers/:id/devices` lists where a customer is signed in, and `POST /reseller/customers/:id/device-remove` (`{ deviceId }`) signs out and removes just that one.
- Notices: `GET/POST /reseller/notices` and `DELETE /reseller/notices/:id`. A notice shows at the top of the app for that reseller's customers only, 1 hour to 14 days, up to 5 at a time (an announcement with the audience set to the reseller).
- Contact details: `PUT /reseller/support` (name, phone, WhatsApp, email, a short note). `/account` returns them as `support` to that reseller's customers (a sub-reseller with none shows the reseller above), and the app shows them under Help & support with WhatsApp, call and email buttons.

## 1.32.0

- Playback quality. The app (Android, Fire TV and iPhone) now reports a few numbers after each viewing: minutes watched, stalls, how fast channels started, stream speed, the Live TV buffer setting, failed channels, and the same for movies and shows. No titles are sent. The Guard keeps 14 days per customer (`POST /quality`, signed-in customer for themselves, 120 a minute at most). Admin -> Users -> a customer shows a "Playback quality" card for the last 7 days next to everyone else's average, with plain-words hints (use the Large buffer, slow stream speed, provider trouble). `GET /limits/:id/quality`, administrators only.

## 1.31.0

- Resellers can see what their own customers are watching right now. `GET /reseller/watching` returns, for the signed-in reseller's customers only, each playing title (movie, show and episode, or live channel), the device, and whether it is paused. Emby sessions plus Aurora's own live player (from the once-a-minute provider connection count). The reseller website and the in-app Reseller panel show a "Watching now" card and a green line on each customer, refreshed every 20 seconds. Other resellers' customers, and customers' own accounts, are refused.

## 1.30.0

Backup streams for channels.

- Every channel (your own, or a provider's with a fix) can have up to 3 backups: `backups: [{ label, url, src? }]`. A backup is a pasted link, or a channel
  picked from another provider (`src` is that provider's id; its address carries that provider's login, so the editors only ever see its label).
- Other providers: `GET|POST /channels/providers`, `DELETE /channels/providers/<id>` (administrators only; the login is checked on the way in and never
  returned). `GET /channels/sources` (administrators and moderators) lists provider names. `GET /channels/provider?src=<id|main>&q=` searches any of them.
- Backups: `POST /channels/backup { item | key, src + ref | url + label }`, `DELETE /channels/backup?item=<id>|key=<key>&i=<n>`.
- `GET /channels` (customers) carries the backup addresses with each channel; the apps give them to the player, which switches after the main address has
  failed its retries (and its other format), then gives the backup a fresh run. The main address is tried first again the next time the channel is tuned.

## 1.29.0

- The website's channel editor (`/channels/` on the Aurora website) for administrators and moderators. `/site-login` now also says `mod: true` for a moderator.
- `GET /channels/provider?q=&limit=` (administrators and moderators): the guard reads the provider's channel list with the Live TV settings an administrator saved
  (cached 10 minutes) and returns names, numbers, groups and pictures only, with any fix next to each channel. The website needs no provider login this way.

## 1.28.0

Your own channels, and fixes to the provider's (Admin → Channels, for admins and moderators).

- The guard keeps: categories (`cats`), channels of your own (`items`: name, stream address, picture, number, guide ID, on/off), and fixes to provider channels
  (`edits`, keyed `x<stream id>` for an Xtream provider or `n:<name>` for a playlist: name, picture, number, guide ID, another stream address, hidden).
  Stream and picture addresses must be http(s) without spaces.
- `GET /channels` (any signed-in account) gives the enabled channels, categories and fixes; the apps merge them into the provider's list. Every change
  bumps `v`, so apps pick it up within about three minutes. Admin and moderator routes: `GET /channels/all`, `POST /channels/cats`, `PUT|DELETE /channels/cats/<id>`,
  `POST /channels/items`, `POST /channels/items/bulk` (import, up to 1000 at a time), `PUT|DELETE /channels/items/<id>`, `PUT /channels/edit`, `DELETE /channels/edit?key=`.
- A category can be marked adult: it follows the adult switch and PIN like the provider's adult categories, and is never shown in the iPhone or Apple TV apps.
- Limits: 80 categories, 4000 channels, 4000 fixes. Changes are written in the audit log.
- Not in the native Apple TV app yet (it reads the provider's list only); the Android, Fire TV, iPhone and website apps show them.

## 1.27.0

Moderators.

- An admin can flag an ordinary account as a moderator (`PUT /limits/<id>/mod {"on":true}`, in Admin → Users → the customer). Administrators and
  resellers can't be moderators.
- A moderator is **not** an Emby administrator, so Emby itself refuses everything else. In the guard, a moderator signs in with its own Emby token and
  `modUser=<its id>`, and may use only: the inbox (support messages only), support, announcements, the plan names, the requests import status,
  channel reports (read-only, never the provider login), usage, sharing (addresses shortened), sports, and a small read-only Emby window
  (`/mod/emby`: the user list as id and name, the activity log without details, customers' feedback and problem notes, and removing a note).
  Users, limits, resellers, credits, server health, updates, the audit log, plans, maintenance, the provider settings and Live TV settings are refused.
- Changes a moderator makes are written in the audit log as "<name> (moderator)".
- `/account` now says `mod: true` for a moderator, which is how the app shows the Admin menu with only the allowed pages.

## 1.26.0

Renewal reminders.

- Each customer can have their own reminder days (1 to 5 numbers, each 1 to 60), for example 10, 5 and 2 days before the end date. Accounts without a list
  use the default (set by the admin; 7, 3 and 1 until then). The customer sees the notice in the Aurora app as before, just on those days.
  `PUT /limits/<id>/remind {"days":[10,5,2]}` (or `{"days":null}` for the default), `PUT /remind-default {"days":[...]}`, and for resellers
  `POST /reseller/customers/<id>/remind`. `/limits` and the reseller's customer list now include `remind` and `remindDefault`.
- A reseller's daily "customers ending soon" message follows their own days ahead (up to 4 numbers; 3 until they choose). One message per day ahead.
  Saved with `endingDays` on `PUT /reseller/notify`.
- The apps (Admin → Users → customer, and the reseller panel) show a ready-made message ("Hi Sam, your Aurora plan ends on Dec 3 ... Reply here to renew")
  to copy into Messenger, Text or WhatsApp. Nothing is sent automatically to customers.

## 1.20.1

The "Review account" switch added in 1.20.0 is gone: an account is never shown a different app from the others. (An account's libraries are
set in Emby, as before.)
