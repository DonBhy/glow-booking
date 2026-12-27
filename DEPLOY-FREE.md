# Glow Booking: free test setup (Render + Supabase)

This puts Glow Booking online for free so you can test it. You need no terminal
and no card. Three free accounts are used:

- **GitHub** holds the code.
- **Supabase** holds the permanent database (PostgreSQL).
- **Render** runs the app and gives it a web address.

This setup has not been run on Render or Supabase by the builder, because it
needs your own accounts. If a step does not match your screen, note what you
see and ask.

## What free means here

- Render's free app goes to sleep after 15 minutes with no visitors. Step 5
  keeps it awake. Without step 5, reminders and the 7:30 AM and 8:00 PM reports
  will not go out while it sleeps.
- Render says its free apps are not meant for real customers. Use this for
  testing. Before a real salon depends on it, change the app's plan in Render to
  the paid one. Nothing else changes.
- A free Supabase project is paused if it has no activity for about 7 days.
  While the app is awake it uses the database every minute, so this should not
  happen. If it does, open Supabase and press Restore.
- Supabase's free database holds 500 MB and has no backups.

## Step 1. Put the code on GitHub

1. Create a free account at github.com and sign in.
2. Press **+** (top right) > **New repository**. Name it `glow-booking`, choose
   **Private**, and press **Create repository**.
3. On the next page, press **uploading an existing file**.
4. Unzip the Glow Booking zip on your computer. Open the `glow-booking` folder,
   select **everything inside it**, and drag it onto the GitHub page.
   Important: `package.json` and `render.yaml` must end up at the top of the
   repository, not inside another folder.
5. Press **Commit changes**.

## Step 2. Create the database on Supabase

1. Create a free account at supabase.com and press **New project**.
2. Name it `glow-booking`. For the database password, use **letters and numbers
   only** (symbols break the address in step 3). Save the password somewhere safe.
3. Region: choose **Central EU (Frankfurt)**, the same region as the app.
4. Press **Create new project** and wait until it is ready.

## Step 3. Copy the database address

1. In the Supabase project, press **Connect** (top of the page).
2. Find **Session pooler** and copy its address. It starts with `postgresql://`
   and contains `pooler.supabase.com:5432`.
   Use the Session pooler address, not "Direct connection". The direct one does
   not work from Render's free plan.
3. In the copied address, replace `[YOUR-PASSWORD]` with the password from step 2.

Keep this address private. Anyone who has it can read the database.

## Step 4. Start the app on Render

1. Create a free account at render.com. Signing up with GitHub is the simplest.
2. Press **New** > **Blueprint**.
3. Connect your GitHub account if asked, and pick the `glow-booking` repository.
4. Render reads `render.yaml` and asks for one value, `DATABASE_URL`. Paste the
   address from step 3.
5. Press **Apply** (or **Deploy Blueprint**) and wait. The first start takes a
   few minutes. When it says **Live**, the app is running.
6. Open the `glow-booking` service. Its web address is at the top and looks like
   `https://glow-booking-xxxx.onrender.com`.

Check it: open `https://YOUR-ADDRESS/healthz`. You should see `"ok":true`.

## Step 5. Keep it awake

Create a free account with an uptime monitor such as UptimeRobot. Add one
monitor of type HTTP(s) for `https://YOUR-ADDRESS/healthz`, checking every
5 minutes. That is enough to stop the app from going to sleep.

## Step 6. Log in

In Render, open the service > **Environment**. Render made up three values for you:

- `SEED_ADMIN_PASSWORD` is the password for the salon dashboard.
  Open `https://YOUR-ADDRESS/admin` and log in with `owner@glowdemo.local`.
- `PLATFORM_ADMIN_PASSWORD` is the password for your onboarding page at
  `https://YOUR-ADDRESS/platform`.
- `WHATSAPP_VERIFY_TOKEN` is needed in step 7.

The app is in practice mode. Nothing is sent to WhatsApp yet. Use the
**Try it** tab in the dashboard to test bookings.

In the dashboard, open **Settings** and enter the owner's WhatsApp number and
the salon's booking number.

## Step 7. Connect WhatsApp (when your Meta app is ready)

1. In Render > **Environment**, add `WHATSAPP_TOKEN` and `WHATSAPP_APP_SECRET`
   from Meta, and change `WHATSAPP_MODE` to `live`. Save. The app restarts.
2. In Meta, under WhatsApp > Configuration, set:
   - Callback URL: `https://YOUR-ADDRESS/webhook`
   - Verify token: the value of `WHATSAPP_VERIFY_TOKEN` from Render
   - Subscribe to the **messages** field.
3. Open `/platform`, press **WhatsApp** on the salon, and enter its WhatsApp
   Business number and Phone number ID.
4. Create the six message templates listed in `README.md` and wait for Meta to
   approve them.
5. Work through the real-phone list at the end of `LAUNCH-CHECKLIST.md`.

## Later: use your own address

To use an address such as `booking.donsima.com`: in Render, open the service >
**Settings** > **Custom Domains**, add the name, and Render shows one DNS record.
Add that record in your domain's DNS settings at your domain host. Then use the
new address in Meta's Callback URL.

## If something goes wrong

- **The deploy fails:** open the service > **Logs** in Render. The last lines
  say why. The usual cause is a wrong database address or password.
- **"package.json not found":** the files were uploaded inside a folder. See
  step 1, point 4.
- **The first page is slow:** the app was asleep. Check step 5.
