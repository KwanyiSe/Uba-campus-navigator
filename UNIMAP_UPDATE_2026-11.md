# UNIMAP update — keep-alive, analytics, scrolling and community popup

## Included

1. GitHub Actions workflow `.github/workflows/unimap-keepalive.yml` runs every 9 minutes and calls the lightweight `/health/` endpoint. The endpoint is excluded from visit analytics, so automated checks do not inflate visitor counts.
2. `DailyVisit` records one unique Django browser session per university per local calendar day. A database uniqueness constraint prevents concurrent requests or multiple web workers from counting the same session twice. `DailyStats.visitors` is incremented only when that unique record is first created.
3. Every admin dashboard now receives the same campus-wide visitor totals and registered-account totals. The Daily Stats list is shared across admin accounts.
4. The document scrolling baseline uses root viewport scrolling and `overflow-x: clip` rather than `overflow-x: hidden`, which can force vertical overflow into an unexpected scroll container. Modal-specific scroll locks remain available while a viewer is open.
5. The WhatsApp community popup is available to guests and logged-in users. “Maybe later” hides it for the current Django session; after a user selects “I've joined”, it will not be shown again for that browser/user. WhatsApp membership cannot be checked automatically, so this is a self-confirmation.
6. About page now includes a SynkCore group section. Member names and photos are pending because no member list or image files were included with this update request.

## Deployment

1. Merge/copy the project files into the repository's default branch, including the root `.github/` folder.
2. Deploy the Django backend to Render.
3. Run the new migration:

   ```bash
   python manage.py migrate
   ```

4. Collect static files if your deployment process does not already do so:

   ```bash
   python manage.py collectstatic --noinput
   ```

5. In GitHub, open Actions and enable workflows if prompted. Run **UNIMAP keep-alive** manually once to verify it. Scheduled runs are best-effort and GitHub may delay them; they cannot guarantee the Render instance never sleeps.

## Visit-count definition

A “daily visitor” is a unique Django session/browser cookie for that university on that local date. Moving between pages in the same browser session does not add more visitors. Reloading pages does not add more visitors. The same browser session may count again on the next local day. A different browser, private window, cleared cookies, or a new session counts as a separate visitor. This is a session-based estimate, not a person-level identity count.

## Test checklist

- `python manage.py check`
- `python manage.py makemigrations --check --dry-run`
- `python manage.py migrate`
- `python manage.py test`
- Open `/health/`; expected body is `ok` and HTTP 200.
- Open several frontend pages in one browser session; daily visitor count should increase only once.
- Refresh and navigate across pages; count should remain unchanged.
- Open a private window; it should count as a separate session.
- Sign in as two different admin users; both should see the same global totals and Daily Stats records.
- Open the app as a guest and as a logged-in user; community popup should appear. “Maybe later” suppresses it for the current session. “I've joined” suppresses it for that browser/user.
- Check scrolling on a long page using mouse wheel, Page Down, Page Up, and the scrollbar. Also test after closing News image/profile viewers.

## Important Render note

Render's official documentation says free web services spin down after 15 minutes without inbound HTTP traffic and can take about a minute to start again. The GitHub scheduled ping is a best-effort workaround, not an uptime guarantee. Scheduled workflows may be delayed or skipped, and Render can restart services for other reasons. For reliable production availability, use a paid always-on service. Review current limits before relying on a keep-alive workflow.
