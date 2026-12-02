# EcoSync backups and import alerts — setup

One Google Apps Script, run by your Google Workspace account. It does not need any PC to be switched on.

- **Every night (about 2 am Adelaide time):** saves every EcoSync table to Google Drive > **EcoSync Backups** > *date*. The spray records are also saved as GeoJSON, which opens in QGIS, ArcGIS Pro or RustGIS. It keeps the last 30 nights.
- **Every hour:** copies any new photos and signatures to **EcoSync Backups > photos**. These are kept for good.
- **Every hour:** checks the ArcGIS import. If none has succeeded for 3 hours, it emails you, with one reminder a day. It emails again once the import is working.

It signs in as a **Viewer**, so it can read everything but can never change or delete anything.

## 1. Make the backup account (2 min)

1. In EcoSync, go to **Team > Invite someone**.
2. Invite `jayme+backup@fieldpointenvironmental.com.au` as a **Viewer**, with **All jobs**.
   Gmail delivers "+backup" addresses to the jayme@ inbox, so no new mailbox is needed.
3. Open the invite email and choose a long password. Keep it for step 3.

## 2. Make the script (3 min)

Do this signed in to Google as **jayme@** (info@ isn't its own Google account), so the backups sit in your Drive.

1. Go to <https://script.google.com> and click **New project**.
2. Rename it **EcoSync Backup** (click "Untitled project").
3. Delete what's in `Code.gs`. Open `EcoSyncBackup.gs` from this folder in Notepad, press **Ctrl+A** then **Ctrl+C**, paste it into `Code.gs`, and press **Ctrl+S**.

## 3. Add the settings

Click **Project Settings** (the cog on the left). Under **Script Properties**, add:

| Property | Value |
|---|---|
| `SUPABASE_URL` | `https://ochrxvsglrsbzrbuzpvx.supabase.co` |
| `SUPABASE_KEY` | the publishable key (`sb_publishable_…`), the same one the app uses |
| `BACKUP_EMAIL` | `jayme+backup@fieldpointenvironmental.com.au` |
| `BACKUP_PASSWORD` | the password from step 1 |
| `ALERT_TO` | `info@fieldpointenvironmental.com.au,jayme@fieldpointenvironmental.com.au` |

Script properties can only be seen by people who can edit the script.

## 4. Switch it on

1. Back in the **Editor** (the `< >` on the left), choose **setup** in the function list at the top and click **Run**.
2. Google asks for permission to use Drive, send email, connect to an external service (EcoSync) and run on a timer. Click **Review permissions**, choose jayme@, then **Allow**. If you see "Google hasn't verified this app", click **Advanced > Go to EcoSync Backup**. It's your own script.
3. You'll get an email: **"EcoSync backups and import alerts are on"**.
4. Optional: choose **nightlyBackup** and click **Run** to make the first copy now. Then choose **syncPhotos** and run it to start copying photos. A big first batch carries on by itself every hour.

## Checking on it

- **Drive > EcoSync Backups** has a dated folder per night, and **README.txt** in each one lists how many rows were saved.
- **script.google.com > EcoSync Backup > Executions** (the list icon) shows every run and any errors.
- If the backup password is ever changed, update `BACKUP_PASSWORD` in Script Properties.
