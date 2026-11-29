from django.shortcuts import render, get_object_or_404
from django.http import HttpResponse
from django.conf import settings as django_settings
import hmac
from rest_framework import generics
from rest_framework.decorators import api_view
from rest_framework.response import Response
from django.core.cache import cache
from django.utils.cache import patch_vary_headers
from .models import Building, University
from .serializers import BuildingSerializer
from unimap_project import settings
from openrouteservice import convert
import requests
import json
#make sure you always check this urls becouse they mail me thea last time with new url and when its change the route wont work again 
ORS_URL = "https://api.heigit.org/openrouteservice/v2/directions/foot-walking"

class BuildingList(generics.ListAPIView):
    """
    API endpoint to list buildings for a given university.

    Query Params:
    - university: short_name of the university (case-insensitive)

    If no university is provided, all buildings are returned.
    """

    serializer_class = BuildingSerializer
    cache_timeout = 300

    def get_queryset(self):
        qs = Building.objects.select_related("university").all()
        uni_short = (self.request.query_params.get("university") or "").strip()
        if uni_short:
            qs = qs.filter(university__short_name__iexact=uni_short)
        return qs.order_by("id")

    def list(self, request, *args, **kwargs):
        # The serializer may return absolute media URLs, so include the host in
        # the cache key. A version token lets model signals invalidate all old
        # building payloads without flushing unrelated route-cache entries.
        uni_short = (request.query_params.get("university") or "").strip().casefold()
        version = cache.get("campus:building_cache_version", 1)
        cache_key = f"campus:buildings:v{version}:{request.get_host().lower()}:{uni_short or 'all'}"
        payload = cache.get(cache_key)
        if payload is None:
            queryset = self.filter_queryset(self.get_queryset())
            payload = self.get_serializer(queryset, many=True).data
            # Store plain JSON-compatible data, not a DRF Response object.
            payload = list(payload)
            cache.set(cache_key, payload, self.cache_timeout)
        response = Response(payload)
        patch_vary_headers(response, ("Host",))
        response["Cache-Control"] = "public, max-age=60"
        return response

# Campus map view
def campus_map(request, short_name=None):
    """
    Render campus map.
    If short_name is provided → load that university.
    If not → load first active university.
    """

    # Get university
    if short_name:
        university = get_object_or_404(
            University,
            short_name__iexact=short_name, # Use case-insensitive lookup so URLs work regardless of case
            active=True
        )
    else:
        # Logged-in users stay scoped to their own university.
        # Guests fall back to the first active university.
        profile = getattr(request.user, "profile", None) if request.user.is_authenticated else None
        university = (
            profile.university
            if profile and profile.university and profile.university.active
            else University.objects.filter(active=True).first()
        )

    # If no university exists
    if not university:
        return render(request, "campus_map.html", {
            "error": "No active university found."
        })

    # Build rectangular boundary (only if values exist)
    campus_boundary = []

    if all([
        university.min_lat,
        university.max_lat,
        university.min_lng,
        university.max_lng
    ]):
        campus_boundary = [
            [university.min_lat, university.min_lng],  # Bottom (south) → copy latitude → this is your min_lat
            [university.min_lat, university.max_lng],  # Top (north) → copy latitude → this is your max_lat
            [university.max_lat, university.max_lng],  # Right (east) → copy longitude → this is your max_lng
            [university.max_lat, university.min_lng],  # Left (west) → copy longitude → this is your min_lng
        ]

    # Splash branding: use the user's school logo when available,
    # otherwise the university logo, otherwise the UNIMAP logo in the template.
    splash_logo_url = None
    if request.user.is_authenticated:
        profile = getattr(request.user, "profile", None)
        school = getattr(profile, "school", None) if profile else None
        if school and getattr(school, "logo", None):
            try:
                if school.logo:
                    splash_logo_url = school.logo.url
            except ValueError:
                splash_logo_url = None

    if not splash_logo_url and getattr(university, "logo", None):
        try:
            if university.logo:
                splash_logo_url = university.logo.url
        except ValueError:
            splash_logo_url = None

    # Pass JSON to template
    context = {
        "university": university,
        "profile": getattr(request.user, "profile", None) if request.user.is_authenticated else None,
        "campus_boundary_json": json.dumps(campus_boundary),
        "splash_logo_url": splash_logo_url,
        "show_unimap_splash": request.session.pop("show_unimap_splash", False),
    }

    return render(request, "campus_map.html", context)
# Route API
@api_view(["GET"])
def get_route(request):
    start = request.GET.get("start")
    end = request.GET.get("end")

    if not start or not end:
        return Response(
            {"error": "start and end parameters required"},
            status=400
        )

    ors_key = getattr(settings, "ORS_KEY", "").strip()

    if not ors_key:
        return Response(
            {"error": "Routing service API key is not configured."},
            status=503
        )

    try:
        # Parse coordinates
        start_parts = start.split(",")
        end_parts = end.split(",")

        if len(start_parts) != 2 or len(end_parts) != 2:
            raise ValueError("Invalid coordinate format")

        start_lat, start_lng = map(float, start_parts)
        end_lat, end_lng = map(float, end_parts)

        values = (start_lat, start_lng, end_lat, end_lng)

        if (
            not all(-90 <= values[i] <= 90 for i in (0, 2))
            or not all(-180 <= values[i] <= 180 for i in (1, 3))
        ):
            return Response(
                {"error": "Coordinates are outside valid latitude/longitude ranges."},
                status=400
            )

        # Normalize coordinates for caching
        normalized = tuple(round(value, 5) for value in values)

        cache_key = "route:v3:" + ":".join(
            f"{value:.5f}" for value in normalized
        )

        cached = cache.get(cache_key)

        if cached is not None:
            response = Response(cached)
            response["Cache-Control"] = "private, max-age=60"
            return response

        start_lat, start_lng, end_lat, end_lng = normalized

        # ORS requires longitude, latitude order
        payload = {
            "coordinates": [
                [start_lng, start_lat],
                [end_lng, end_lat]
            ]
        }

        headers = {
            "Authorization": ors_key,
            "Content-Type": "application/json",
            "Accept": "application/json"
        }

        # Request walking directions
        ors_response = requests.post(
            ORS_URL,
            json=payload,
            headers=headers,
            timeout=(5, 25)
        )

        if not ors_response.ok:
            print(
                "UNIMAP ORS ERROR:",
                ors_response.status_code,
                ors_response.text[:1000]
            )

            if ors_response.status_code in (401, 403):
                return Response(
                    {"error": "OpenRouteService rejected the API key."},
                    status=502
                )

            if ors_response.status_code == 429:
                return Response(
                    {"error": "Routing request limit reached. Try again later."},
                    status=503
                )

            if ors_response.status_code in (400, 404, 422):
                return Response(
                    {"error": "No walking route was found between these locations."},
                    status=422
                )

            return Response(
                {"error": "The routing service is temporarily unavailable."},
                status=502
            )

        data = ors_response.json()

        if not data.get("routes"):
            return Response(
                {"error": "No walking route was returned."},
                status=422
            )

        route = data["routes"][0]
        geometry = route.get("geometry")
        summary = route.get("summary")

        if not geometry or not summary:
            return Response(
                {"error": "The routing service returned incomplete route data."},
                status=502
            )

        # Decode route geometry
        decoded = convert.decode_polyline(geometry)
        coordinates = decoded.get("coordinates", [])

        if not coordinates:
            return Response(
                {"error": "The returned route contains no coordinates."},
                status=502
            )

        result = {
            "coordinates": coordinates,
            "distance": summary["distance"],
            "duration": format_duration(summary["duration"])
        }

        # Cache successful results for 10 minutes
        cache.set(cache_key, result, 600)

        response = Response(result)
        response["Cache-Control"] = "private, max-age=60"

        return response

    except (TypeError, ValueError) as exc:
        print("UNIMAP COORDINATE ERROR:", repr(exc))

        return Response(
            {"error": "Coordinates must be supplied as lat,lng pairs."},
            status=400
        )

    except requests.exceptions.Timeout as exc:
        print("UNIMAP ORS TIMEOUT:", repr(exc))

        return Response(
            {"error": "The routing service took too long to respond."},
            status=504
        )

    except requests.exceptions.ConnectionError as exc:
        print("UNIMAP ORS CONNECTION ERROR:", repr(exc))

        return Response(
            {"error": "Could not connect to the routing service."},
            status=502
        )

    except requests.exceptions.RequestException as exc:
        print("UNIMAP ORS REQUEST ERROR:", repr(exc))

        return Response(
            {"error": "An error occurred while contacting the routing service."},
            status=502
        )

    except Exception as exc:
        print("UNIMAP ROUTING ERROR:", repr(exc))

        return Response(
            {"error": "An unexpected error occurred while creating the route."},
            status=500
        )
# Helper
def format_duration(seconds: float):
    seconds = int(seconds)
    if seconds < 60:
        return f"{seconds} sec"
    minutes = seconds // 60
    remaining = seconds % 60
    return f"{minutes} min" if remaining == 0 else f"{minutes} min {remaining} sec"



def health_check(request):
    """Lightweight uptime endpoint; excluded from visitor analytics.

    When HEALTH_CHECK_TOKEN is configured, monitoring providers must send it
    in the X-UNIMAP-HEALTH-TOKEN header. The endpoint deliberately avoids DB
    queries so it can report application-process availability independently.
    """
    expected = getattr(django_settings, "HEALTH_CHECK_TOKEN", "")
    if expected:
        supplied = request.headers.get("X-UNIMAP-HEALTH-TOKEN", "")
        if not supplied or not hmac.compare_digest(str(supplied), str(expected)):
            return HttpResponse("unauthorized", status=401, content_type="text/plain")
    return HttpResponse("ok", content_type="text/plain")
