import uuid
from datetime import timezone as dt_timezone, timedelta

from django.core.cache import cache
from django.db import transaction
from django.db.models import F
from django.utils import timezone

from .models import DailyStats, DailyVisit, SiteVisit, University

# Cameroon is UTC+1 all year, so a new counting day starts at local midnight.
CAMEROON = dt_timezone(timedelta(hours=1))


def visit_date():
    return timezone.localdate(timezone=CAMEROON)


class SiteVisitMiddleware:
    """Count each visitor once per university per day, on successful page loads.

    A visitor is recognised by a long-lived browser cookie, which survives
    login and logout, and also by account when signed in, so one person using
    two devices is counted once.
    """

    EXCLUDED_PREFIXES = ("/admin/", "/static/", "/media/", "/health", "/api/")
    # Monitors and crawlers keep no cookies, so each hit would look like a new person.
    BOT_AGENTS = ("cron-job.org", "uptimerobot", "pingdom", "bot", "crawler",
                  "spider", "curl", "wget", "python-requests", "go-http-client",
                  "render/")
    COOKIE_NAME = "unimap_visitor"
    COOKIE_MAX_AGE = 60 * 60 * 24 * 365
    UNIVERSITY_CACHE_SECONDS = 600
    VISIT_TOUCH_SECONDS = 600

    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        response = self.get_response(request)
        try:
            if self._is_page_view(request, response):
                self._count(request, response)
        except Exception:
            # Analytics are non-critical: never prevent the requested page loading.
            pass
        return response

    def _is_page_view(self, request, response):
        agent = request.headers.get("User-Agent", "").lower()
        purpose = (request.headers.get("Sec-Purpose", "")
                   + request.headers.get("Purpose", "")).lower()
        return (
            request.method == "GET"
            and not request.path.startswith(self.EXCLUDED_PREFIXES)
            and response.status_code == 200
            and response.get("Content-Type", "").startswith("text/html")
            and bool(agent)
            and not any(bot in agent for bot in self.BOT_AGENTS)
            and "prefetch" not in purpose
        )

    def _count(self, request, response):
        university = self._get_university(request.path)
        if university is None:
            return

        visitor = request.get_signed_cookie(self.COOKIE_NAME, default=None)
        if not visitor:
            visitor = uuid.uuid4().hex
            response.set_signed_cookie(
                self.COOKIE_NAME, visitor, max_age=self.COOKIE_MAX_AGE,
                httponly=True, samesite="Lax",
                secure=request.is_secure()
                or request.headers.get("X-Forwarded-Proto") == "https",
            )

        user = getattr(request, "user", None)
        account = f"user:{user.pk}" if user and user.is_authenticated else None
        today = visit_date()
        touch_key = f"unimap:visit:{today}:{visitor}:{account}:{university.pk}"
        if cache.add(touch_key, "1", timeout=self.VISIT_TOUCH_SECONDS):
            try:
                self._record_visit(university.pk, visitor, account, today)
            except Exception:
                cache.delete(touch_key)
                raise

    @classmethod
    def _get_university(cls, path):
        parts = [part for part in path.strip("/").split("/") if part]
        prefix = parts[0].lower() if parts else "__default__"
        cache_key = f"unimap:visit-university:{prefix}"
        university_id = cache.get(cache_key)
        if university_id is None:
            university = None
            if prefix != "__default__":
                university = University.objects.filter(
                    short_name__iexact=prefix, active=True
                ).only("id").first()
            if university is None:
                university = University.objects.filter(active=True).only("id").order_by("id").first()
            university_id = university.pk if university else 0
            cache.set(cache_key, university_id, cls.UNIVERSITY_CACHE_SECONDS)
        return University(pk=university_id) if university_id else None

    @staticmethod
    def _record_visit(university_id, visitor, account, today):
        with transaction.atomic():
            visit, created = SiteVisit.objects.get_or_create(
                session_key=visitor,
                defaults={"university_id": university_id},
            )
            if not created:
                SiteVisit.objects.filter(pk=visit.pk).update(
                    last_visit=timezone.now(), university_id=university_id
                )

            # Count only if neither this browser nor this account was seen today.
            # The unique constraint on DailyVisit stops concurrent double counts.
            is_new = [
                DailyVisit.objects.get_or_create(
                    session_key=key, university_id=university_id, date=today
                )[1]
                for key in (visitor, account) if key
            ]
            if all(is_new):
                stats, _ = DailyStats.objects.get_or_create(
                    university_id=university_id, date=today
                )
                DailyStats.objects.filter(pk=stats.pk).update(visitors=F("visitors") + 1)
